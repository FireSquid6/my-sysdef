import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const python = process.env.AGENT_SAFE_TEST_PYTHON ?? "python3";
const source = path.resolve("nix/packages/agent-safe/resolve.py");
function check(code: string) {
  const result = spawnSync(
    python,
    [
      "-c",
      `
import importlib.util, os, pathlib, sys, tempfile
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("resolver", ${JSON.stringify(source)})
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)
${code}`,
    ],
    { encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

test("accept full profile attribute lists, not expressions, flakes or duplicate attributes", () => {
  check(`
valid = ["bashInteractive", "python3Packages.pytest", "nodejs_22"]
assert resolver.validate_attributes(valid) == valid
invalid = ["gh", ["github:user/project#foo"], ["/tmp/project"],
           ["(import ./.)"], ["foo\\nbar"], ["foo", "foo"], [1]]
for attributes in invalid:
    try:
        resolver.validate_attributes(attributes)
    except ValueError:
        pass
    else:
        raise AssertionError(attributes)
assert resolver.validate_attributes([]) == []
`);
});

test("audit all executable locations, including bundled gh outside bin/PATH", () => {
  check(`
with tempfile.TemporaryDirectory() as temporary:
    root = pathlib.Path(temporary) / "hash-carrier-1"
    nested = root / "lib" / "hidden"
    nested.mkdir(parents=True)
    executable = nested / "gh"
    executable.write_text("#!/bin/sh\\n")
    executable.chmod(0o755)
    try:
        resolver.audit_closure([str(root)], "pi")
    except ValueError as error:
        assert "forbidden executable" in str(error)
    else:
        raise AssertionError("transitive bundled gh accepted")
    executable.chmod(0o644)
    resolver.audit_closure([str(root)], "pi")
`);
});

test("reject unselected clients and gh packages even without exported commands", () => {
  check(`
for selected in resolver.CLIENTS:
    for forbidden in {"gh", *resolver.CLIENTS - {selected}}:
        assert resolver.forbidden_name(forbidden, selected)
        assert resolver.forbidden_name("." + forbidden + "-wrapped", selected)
        assert resolver.forbidden_name(forbidden + "-2.0", selected)
        for name in [forbidden + "-2.0", "agent-safe-" + forbidden + "-2.0"]:
            try:
                resolver.audit_closure(["/nix/store/hash-" + name], selected)
            except ValueError:
                pass
            else:
                raise AssertionError(name)
    assert not resolver.forbidden_name(selected, selected)
    assert not resolver.forbidden_name("ghc", selected)
    assert not resolver.forbidden_name("light", selected)
`);
});

test("refuse unsafe or reused GC root directories before invoking Nix", () => {
  check(`
with tempfile.TemporaryDirectory() as temporary:
    session = pathlib.Path(temporary)
    session.chmod(0o755)
    try:
        resolver.resolve({}, "pi", [], str(session))
    except ValueError:
        pass
    else:
        raise AssertionError("unsafe directory accepted")
    session.chmod(0o700)
    (session / "runtime-root").symlink_to("/missing")
    try:
        resolver.resolve({}, "pi", [], str(session))
    except ValueError:
        pass
    else:
        raise AssertionError("reused GC root accepted")
`);
});

// Bun 1.3.3 ignores timeout=0 in its test API; run Nix integration with --timeout 0.
const resolverBinary = process.env.AGENT_SAFE_TEST_RESOLVER;
test.skipIf(!resolverBinary)(
  "real Nix: each official client, full profiles, GC roots and forbidden gh",
  () => {
    const temporary = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-safe-package-test-"),
    );
    function resolve(client: string, attributes: string[], name: string) {
      const session = path.join(temporary, name);
      fs.mkdirSync(session, { mode: 0o700 });
      const result = spawnSync(
        resolverBinary!,
        [
          "--client",
          client,
          "--packages-json",
          JSON.stringify(attributes),
          "--session-root",
          session,
        ],
        { encoding: "utf8" },
      );
      if (result.error) throw result.error;
      return result;
    }
    try {
      for (const client of ["pi", "claude", "opencode"]) {
        const first = resolve(
          client,
          ["bashInteractive", "coreutils"],
          `${client}-shell`,
        );
        expect(first.stderr.includes("closure resolution failed")).toBe(false);
        expect(first.status).toBe(0);
        const shell = JSON.parse(first.stdout);
        expect(shell.storePaths.length).toBeGreaterThan(1);
        expect(fs.realpathSync(shell.gcRoot)).toBe(shell.manifestPath);
        expect(shell.pathRoots).toContain(`${shell.clientRoot}/bin`);
        expect(shell.resolverOrigin.rev).toMatch(/^[0-9a-f]{40}$/);
        const tools = JSON.parse(
          fs.readFileSync(
            path.resolve(
              resolverBinary!,
              "../../share/agent-safe/host-tools.json",
            ),
            "utf8",
          ),
        );
        const registered = spawnSync(
          tools.nixStore,
          ["--query", "--roots", shell.manifestPath],
          { encoding: "utf8" },
        );
        expect(registered.status).toBe(0);
        expect(registered.stdout).toContain(shell.gcRoot);
        const closure = spawnSync(
          tools.nixStore,
          ["--query", "--requisites", shell.manifestPath],
          { encoding: "utf8" },
        );
        expect(closure.status).toBe(0);
        expect(closure.stdout.trim().split("\n").sort()).toEqual(
          shell.storePaths,
        );
        check(`
try:
    resolver.audit_closure(
        ${JSON.stringify(shell.storePaths)},
        ${JSON.stringify(client === "pi" ? "opencode" : "pi")})
except ValueError:
    pass
else:
    raise AssertionError("actual unselected client closure accepted")
`);
        const version = spawnSync(shell.binary, ["--version"], {
          encoding: "utf8",
          env: { HOME: temporary, PATH: shell.pathRoots.join(":") },
        });
        expect(version.status).toBe(0);
        expect(version.stdout).toContain(shell.version);
        const second = resolve(client, ["jq"], `${client}-jq`);
        expect(second.status).toBe(0);
        const switched = JSON.parse(second.stdout);
        expect(switched.attributes).toEqual(["jq"]);
        expect(switched.packageRoots).not.toContain(shell.packageRoots[0]);
        expect(switched.pathRoots).not.toContain(
          `${shell.packageRoots[0]}/bin`,
        );
      }
      const forbidden = resolve("pi", ["gh"], "forbidden-gh");
      expect(forbidden.status).toBe(1);
      expect(forbidden.stderr).toContain("forbidden");
      expect(
        fs.existsSync(path.join(temporary, "forbidden-gh/runtime-root")),
      ).toBe(false);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  },
);
