import { expect, test } from "bun:test";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const root = process.env.AGENT_SAFE_KEYRING_FIXTURE_ROOT;

test.skipIf(!root)("native gh private SecretService and kernel bounds", () => {
  expect(root).toMatch(/^\/nix\/store\//);
  const result = spawnSync(`${root}/bin/agent-safe-keyring-fixture`, [], {
    env: {}, encoding: "utf8", maxBuffer: 65536,
  });
  if (result.error || result.status !== 0)
    throw Error(`Native keyring fixture failed: ${result.stderr || result.error?.message}`);
  const reports = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const { bounds, nativeBwrap } = reports[0];
  const proof = reports[1];
  expect(reports.length).toBe(2);

  expect(nativeBwrap).toBe("523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6");
  expect(Number(bounds.memory)).toBeLessThanOrEqual(1024 ** 3);
  expect(bounds.swap).toBe("0");
  expect(Number(bounds.tasks)).toBeLessThanOrEqual(128);
  const [quota, period] = bounds.cpu.split(" ").map(Number);
  expect(quota / period).toBeLessThanOrEqual(1);

  expect(proof.component).toBe("native-gh-secretservice");
  expect(proof.gh).toMatch(/^gh version 2\.93\.0 /);
  expect(proof.credentialFieldsVerified).toBe(true);
  expect(proof.tokenFreeConfig).toBe(true);
  expect(proof.absentBeforeSeedAndAfterClear).toBe(true);

  expect(proof.privateBus).toBe(`/run/user/${process.getuid!()}/bus`);
  expect(proof.networkNamespace).toBe("unshared");
  expect(proof.fullBrokerAcceptance).toBe(false);
  expect(result.stdout).not.toContain("obviously-fake-agent-safe-keyring-token");

  const events = `/sys/fs/cgroup${bounds.cgroup}/cgroup.events`;
  if (fs.existsSync(events)) expect(fs.readFileSync(events, "utf8")).toMatch(/^populated 0$/m);
}, 0);
