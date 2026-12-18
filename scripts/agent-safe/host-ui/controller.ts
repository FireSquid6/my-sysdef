import type { createSession, SessionRun } from "../session";

type Session = Pick<
  ReturnType<typeof createSession>,
  "launch" | "waitForApprovedRestart" | "restartApproved" | "close"
>;
type Event =
  | { kind: "ready" }
  | { kind: "exit"; code: number }
  | { kind: "error"; error: unknown };
interface Engine<Run> {
  launch(): Promise<Run>;
  waitForApprovedRestart(signal?: AbortSignal): Promise<void>;
  restartApproved(): Promise<Run>;
  close(): Promise<void>;
}

/** The engine owns the persisted-result barrier, exact identity and complete old-scope stop. */
export async function controlSession<
  Run extends { completed: Promise<number> },
>(
  session: Engine<Run>,
  onRun: (run?: Run) => void,
  signal?: AbortSignal,
): Promise<number> {
  const observation = new AbortController();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= session.close());
  let interrupt!: (event: Event) => void;
  const interrupted = new Promise<Event>((resolve) => {
    interrupt = resolve;
  });
  const abort = () => {
    observation.abort(signal?.reason);
    interrupt({
      kind: "error",
      error: signal?.reason ?? Error("Session interrupted"),
    });
    void close().catch(() => {}); // The finally block awaits and reports cleanup failures.
  };
  signal?.addEventListener("abort", abort, { once: true });
  const watch = () =>
    session.waitForApprovedRestart(observation.signal).then<Event, Event>(
      () => ({ kind: "ready" }),
      (error) => ({ kind: "error", error }),
    );
  try {
    signal?.throwIfAborted();
    let ready = watch();
    let run = await session.launch();
    signal?.throwIfAborted();
    onRun(run);
    while (true) {
      const completed = run.completed.then<Event, Event>(
        (code) => ({ kind: "exit", code }),
        (error) => ({ kind: "error", error }),
      );
      const event = await Promise.race([ready, completed, interrupted]);
      signal?.throwIfAborted();
      if (event.kind === "error") throw event.error;
      if (event.kind === "exit") return event.code;
      onRun();
      run = await session.restartApproved();
      ready = watch();
      onRun(run);
    }
  } finally {
    observation.abort();
    signal?.removeEventListener("abort", abort);
    try {
      onRun();
    } finally {
      await close();
    }
  }
}

export async function interactiveSession(session: Session): Promise<number> {
  let active: SessionRun | undefined;
  let writing = false,
    finished = false;
  let interruptCode: number | undefined, interruptReason: Error | undefined;
  const cancellation = new AbortController();
  const raw = process.stdin.isRaw;
  const resume = () => {
    if (active && !writing && !finished && !cancellation.signal.aborted)
      process.stdin.resume();
  };
  const input = (data: Buffer) => {
    const target = active;
    if (!target) return;
    process.stdin.pause();
    writing = true;
    void target.boundary
      .input(data)
      .then(
        () => {},
        (error) => {
          if (active === target) cancellation.abort(error);
        },
      )
      .finally(() => {
        writing = false;
        resume();
      });
  };
  const interrupt = (code: number) => {
    interruptCode = code;
    interruptReason = Error("Host interrupted session");
    cancellation.abort(interruptReason);
  };
  const sigint = () => interrupt(130),
    sigterm = () => interrupt(143);
  process.stdin.pause();
  process.stdin.on("data", input);
  process.once("SIGINT", sigint);
  process.once("SIGTERM", sigterm);
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    return await controlSession(
      session,
      (run) => {
        active = run;
        if (run) {
          run.boundary.process.stdout.pipe(process.stdout, { end: false });
          run.boundary.process.stderr.pipe(process.stderr, { end: false });
        } else process.stdin.pause();
        resume();
      },
      cancellation.signal,
    );
  } catch (error) {
    if (interruptCode !== undefined && error === interruptReason)
      return interruptCode;
    throw error;
  } finally {
    finished = true;
    process.stdin.off("data", input);
    process.stdin.pause();
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
    if (process.stdin.isTTY) process.stdin.setRawMode(!!raw);
  }
}
