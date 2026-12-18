import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface Pin {
  token: string;
  path: string;
  kind: "file" | "directory";
}

/** Trusted host worker: its pipes and process must never be reachable by sandbox tools. */
export class DescriptorPins {
  private child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private waiting?: {
    resolve(value: any): void;
    reject(error: Error): void;
    ready?: () => void;
  };
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private reaped: Promise<void>;

  constructor(
    python: string,
    private onClose: () => void = () => {},
  ) {
    if (!python.startsWith("/"))
      throw Error("Use an absolute trusted Python executable");
    this.child = spawn(
      python,
      ["-I", fileURLToPath(new URL("./pins.py", import.meta.url))],
      {
        env: {},
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.reaped = new Promise(resolve => this.child.once("close", () => resolve()));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (data: string) => {
      this.buffer += data;
      if (this.buffer.length > 7 * 1048576) return this.close();
      while (this.buffer.includes("\n")) {
        const newline = this.buffer.indexOf("\n");
        const response = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const waiting = this.waiting;
        try {
          const parsed = JSON.parse(response);
          if (parsed.event === "bootstrap-ready") {
            waiting?.ready?.();
            continue;
          }
          this.waiting = undefined;
          if (!parsed.ok) throw Error("Target unavailable");
          waiting?.resolve(parsed.result);
        } catch {
          this.waiting = undefined;
          waiting?.reject(Error("Target unavailable"));
        }
      }
    });
    this.child.stderr.resume();
    this.child.on("error", () => this.close());
    this.child.on("exit", () => this.close());
    this.child.stdin.on("error", () => this.close());
  }

  private rpc(message: object, ready?: () => void): Promise<any> {
    const operation = this.tail.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.stopped)
            return reject(Error("Descriptor worker unavailable"));
          this.waiting = { resolve, reject, ready };
          this.child.stdin.write(JSON.stringify(message) + "\n");
        }),
    );
    // Target rejection must not poison the serial queue for later requests.
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  pin(path: string, recursive: boolean): Promise<Pin> {
    return this.rpc({ op: "pin", path, recursive });
  }
  verify(pin: Pin): Promise<boolean> {
    return this.rpc({ op: "verify", token: pin.token });
  }
  read(pin: Pin): Promise<string> {
    return this.rpc({ op: "read", token: pin.token });
  }
  release(pin: Pin): Promise<void> {
    return this.rpc({ op: "close", token: pin.token });
  }
  bootstrap(parameters: {
    directory: string;
    workerPid: number;
    session: string;
    ticket: string;
    grants: { token: string; path: string; mode: string; recursive: boolean }[];
  }) {
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const complete = this.rpc(
      { op: "bootstrap", ...parameters },
      resolveReady,
    ).catch((error) => {
      rejectReady(error);
      throw error;
    });
    return { ready, complete };
  }
  close(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.waiting?.reject(Error("Descriptor worker unavailable"));
      this.waiting = undefined;
      this.child.stdin.end();
      this.child.kill("SIGKILL");
      this.onClose();
    }
    return this.reaped;
  }
}
