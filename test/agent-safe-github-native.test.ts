import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { nativeCredentialFixtureBoundedGithubService } from "../scripts/agent-safe/github/service";
import { startNativeCredentialFixture } from "../scripts/agent-safe/github/fixtures/native-fixture";
import type { GithubHostOptions } from "../scripts/agent-safe/github/service";
import { readNativeFixtureControl } from "../scripts/agent-safe/github/fixtures/native-control";

const output = path.dirname(import.meta.dir);
const settings = path.join(
  output,
  "lib/agent-safe/github/fixtures/native-settings.json",
);
const packaged =
  output.startsWith("/nix/store/") &&
  fs.existsSync(path.join(output, "share/base-tools.json")) &&
  fs.existsSync(settings) &&
  fs.readFileSync(settings, "utf8") ===
    JSON.stringify({ gh: `${output}/bin/gh`, ca: `${output}/share/cert.pem` }) +
      "\n";

if (fs.existsSync(path.join(output, "bin/test-native")) && !packaged)
  throw Error("Incomplete immutable native fixture; refusing a silent skip");

// Ordinary repo discovery skips; the exact immutable fixture layout must execute this test.
(packaged ? test : test.skip)(
  "actual native gh source selection inside the production bounded worker, offline",
  async () => {
    expect("GH_TOKEN" in process.env || "GITHUB_TOKEN" in process.env).toBe(
      false,
    );
    const fixture = await startNativeCredentialFixture();
    const options: GithubHostOptions = {
      tools: fixture.tools,
      budget: { cpuPercent: 100, memoryBytes: 1024 ** 3, tasks: 256 },
      launch: {
        session: "native-fixture",
        workspace: "owner/repo",
        ghConfigDirectory: fixture.config,
        keyringSocket: `/run/user/${process.getuid!()}/bus`,
        policy: {
          enabled: true,
          groups: {
            workspace_read: "allow",
            public_read: "allow",
            workspace_branch_push: "deny",
            issues: "deny",
            pull_requests: "deny",
            actions_view: "deny",
            workflow_definition_push: "deny",
            default_branch_update: "deny",
            other_private_read: "deny",
            other_repo_write: "deny",
          },
          extraProtectedBranches: [],
        },
        tls: fixture.tls,
      },
      authority: () => ({
        authorize: async () => false,
        list: async () => [],
        revoke: async () => {},
      }),
    };
    let service:
      | Awaited<ReturnType<typeof nativeCredentialFixtureBoundedGithubService>>
      | undefined;
    try {
      const controlPath = path.join(fixture.home, "../control.json");
      expect(readNativeFixtureControl(fixture.tls.ca).port).toBeGreaterThan(0);
      fs.chmodSync(controlPath, 0o644);
      expect(() => readNativeFixtureControl(fixture.tls.ca)).toThrow(
        "Unsafe native fixture control",
      );
      await expect(
        nativeCredentialFixtureBoundedGithubService(options),
      ).rejects.toThrow();
      expect(fixture.counts().users).toBe(0);
      fs.chmodSync(controlPath, 0o600);
      await expect(
        nativeCredentialFixtureBoundedGithubService({
          ...options,
          launch: { ...options.launch, account: "bob" },
        }),
      ).rejects.toThrow();
      expect(fixture.counts().work).toBe(0);
      service = await nativeCredentialFixtureBoundedGithubService(options);
      expect(service.identity.account).toBe("alice");
      const proof = service.lastProof()!;
      expect(proof.limits.cpu).toBe("100000 100000");
      expect(proof.limits.memory).toBe(String(1024 ** 3));
      expect(proof.limits.swap).toBe("0");
      expect(proof.limits.tasks).toBe("256");
      expect(fixture.counts().users).toBeGreaterThan(0);
      expect(fixture.commandLog()).toContain("status\nhelper\n");
      const result = (await service.handle({
        session: "native-fixture",
        kind: "gh",
        argv: ["repo", "view"],
      })) as { stdout: string };
      expect(result.stdout).toContain("native fixture");
      expect(result.stdout).not.toContain("fixture-not-a-real-token");
      const before = fixture.counts().work;
      fixture.setAccount("bob");
      await expect(
        service.handle({
          session: "native-fixture",
          kind: "gh",
          argv: ["repo", "view"],
        }),
      ).rejects.toThrow();
      expect(fixture.counts().work).toBe(before);
      fixture.setAccount("alice");
      fixture.setLogin("bob");
      await expect(
        service.handle({
          session: "native-fixture",
          kind: "gh",
          argv: ["repo", "view"],
        }),
      ).rejects.toThrow();
      expect(fixture.counts().work).toBe(before);
      fixture.setLogin("alice");
      fixture.setCredentialLogin("bob");
      const phases = fixture.counts();
      const commandsBefore = fixture.commandLog().length;
      await expect(
        service.handle({
          session: "native-fixture",
          kind: "gh",
          argv: ["repo", "view"],
        }),
      ).rejects.toThrow();
      expect(fixture.commandLog().slice(commandsBefore)).toBe(
        "status\nhelper\n",
      );
      expect(fixture.counts().credentialUsers).toBe(phases.credentialUsers + 1);
      expect(fixture.counts().work).toBe(before);
      fixture.setCredentialLogin(undefined);
      const holding = fixture.holdIdentity();
      const abort = new AbortController();
      const failure = service
        .handle(
          { session: "native-fixture", kind: "gh", argv: ["repo", "view"] },
          abort.signal,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await holding;
      abort.abort();
      expect(await failure).toBeInstanceOf(Error);
      expect(fixture.counts().work).toBe(before);
      await service.close();
      service = undefined;
      const procs = `/sys/fs/cgroup/${proof.limits.cgroup}/cgroup.procs`;
      if (fs.existsSync(procs))
        expect(fs.readFileSync(procs, "utf8").trim()).toBe("");
    } finally {
      await service?.close();
      await fixture.close();
    }
  },
);
