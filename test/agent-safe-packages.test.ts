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
    scoped = root / "bin" / "gh"
    scoped.parent.mkdir()
    scoped.write_text("#!/bin/sh\\n")
    scoped.chmod(0o755)
    resolver.audit_closure([str(root)], "pi", str(root))
    executable.chmod(0o755)
    try:
        resolver.audit_closure([str(root)], "pi", str(root))
    except ValueError:
        pass
    else:
        raise AssertionError("scoped wrapper exception permitted bundled gh")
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

test("Git discovery uses only explicit profile roots and rejects outside-closure symlinks", () => {
  check(`
with tempfile.TemporaryDirectory() as temporary:
    selected = pathlib.Path(temporary) / "profile"
    dependency = pathlib.Path(temporary) / "dependency"
    for root in [selected, dependency]:
        (root / "bin").mkdir(parents=True)
    git = dependency / "bin/git"
    git.write_text("#!/bin/sh\\n")
    git.chmod(0o755)
    assert resolver.profile_git([str(selected)], [str(selected), str(dependency)]) is None
    (selected / "bin/git").symlink_to(git)
    assert resolver.profile_git([str(selected)], [str(selected), str(dependency)]) == str(selected / "bin/git")
    try:
        resolver.profile_git([str(selected)], [str(selected)])
    except ValueError:
        pass
    else:
        raise AssertionError("out-of-closure Git accepted")
    git.chmod(0o644)
    assert resolver.profile_git([str(selected)], [str(selected), str(dependency)]) is None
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
  "host-only OpenCode worker publishes the complete immutable production contract",
  () => {
    const packageRoot = path.resolve(resolverBinary!, "../..");
    const tools = JSON.parse(fs.readFileSync(
      `${packageRoot}/share/agent-safe/host-tools.json`, "utf8",
    ));
    if (tools.system !== "x86_64-linux") {
      expect(tools.opencodeAuthWorker).toBeUndefined();
      return;
    }
    expect(fs.existsSync(tools.opencodeAuthWorker)).toBe(true);
    const workerRuntime = JSON.parse(fs.readFileSync(tools.opencodeAuthRuntime, "utf8"));
    expect(workerRuntime.schema).toBe(1);
    expect(workerRuntime.kind).toBe("production");
    expect(workerRuntime.workerBinary).toBe(tools.opencodeAuthWorker);
    expect(workerRuntime.bun).toBe(tools.bun);
    expect(workerRuntime.controller).toBe(
      path.resolve(tools.opencodeAuthWorker, "../../lib/opencode-auth/controller.ts"),
    );
    const closure = spawnSync(tools.nixStore,
      ["--query", "--requisites", path.resolve(tools.opencodeAuthWorker, "../..")],
      { encoding: "utf8" },
    );
    expect(closure.status).toBe(0);
    const roots = closure.stdout.trim().split("\n");
    for (const artifact of [workerRuntime.bun, workerRuntime.bunfig,
      workerRuntime.workerBinary, workerRuntime.bootstrap, workerRuntime.controller]) {
      expect(fs.existsSync(artifact)).toBe(true);
      expect(roots).toContain(artifact.match(/^\/nix\/store\/[^/]+/)?.[0]);
    }
    expect(tools.opencodeAuthOrigin.rev).toBe("9bbb8ce18c80f099e0e448775f59d965ead40a21");
    expect(tools.opencodeAuthOrigin.workerSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(tools.opencodeAuthOrigin.entrySha256).toMatch(/^[0-9a-f]{64}$/);
  },
);
test.skipIf(!resolverBinary)(
  "real Nix: ignore ambient home overlays while resolving the pinned package set",
  () => {
    check(`
import json, re, subprocess
script = pathlib.Path(${JSON.stringify(resolverBinary)}).read_text()
config_path = re.search(r"AGENT_SAFE_RESOLVER_CONFIG=(/nix/store/[^\\s]+)", script).group(1)
config = json.loads(pathlib.Path(config_path).read_text())
with tempfile.TemporaryDirectory() as temporary:
    home = pathlib.Path(temporary)
    overlays = home / ".config/nixpkgs/overlays.nix"
    overlays.parent.mkdir(parents=True)
    overlays.write_text('builtins.abort "AGENT_SAFE_AMBIENT_OVERLAY_LOADED"')
    environment = {"HOME": str(home), "PATH": str(pathlib.Path(config["nix"]).parent),
                   "NIX_REMOTE": "daemon"}
    expression = '(import %s { system = %s; config.allowUnfree = true; }).hello.name' % (
        config["nixpkgsPath"], json.dumps(config["system"]))
    control = subprocess.run([config["nix"], "--extra-experimental-features", "nix-command",
                              "eval", "--impure", "--raw", "--expr", expression],
                             env=environment, text=True, capture_output=True)
    assert control.returncode != 0 and "AGENT_SAFE_AMBIENT_OVERLAY_LOADED" in control.stderr
    def fake_home_run(command):
        return subprocess.check_output(command, env=environment, text=True,
                                       stderr=subprocess.PIPE).strip()
    resolver.run = fake_home_run
    session = home / "session"
    session.mkdir(mode=0o700)
    manifest = resolver.resolve(config, "pi", ["hello"], str(session))
    assert manifest["attributes"] == ["hello"]
    assert pathlib.Path(manifest["gcRoot"]).resolve() == pathlib.Path(manifest["manifestPath"])
`);
  },
);
test.skipIf(!resolverBinary)(
  "real Nix: each official client, full profiles, GC roots and forbidden gh",
  async () => {
    const temporary = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-safe-package-test-"),
    );
    function resolve(client: string, attributes: string[], name: string, github = false) {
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
          ...(github ? ["--github"] : []),
        ],
        { encoding: "utf8" },
      );
      if (result.error) throw result.error;
      return result;
    }
    const project = path.join(temporary, "untrusted-project");
    fs.mkdirSync(project);
    const preloadMarker = path.join(project, "preload-ran");
    fs.writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    fs.writeFileSync(path.join(project, ".env"), "AGENT_SAFE_SESSION=untrusted\n");
    fs.writeFileSync(path.join(project, "tsconfig.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { graphql: ["./preload.ts"] } },
    }));
    fs.writeFileSync(path.join(project, "preload.ts"),
      `await Bun.write(${JSON.stringify(preloadMarker)}, "unsafe");`,
    );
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
        expect(shell.resolverOrigin.rev).not.toBe(shell.helperBunOrigin.rev);
        expect(shell.helperBunOrigin.rev).toBe(
          "c555305170f8bdcc9d420912c04cdf3d6d61d08c",
        );
        expect(shell.helperBunOrigin.version).toBe("1.4.4");

        expect(shell.storePaths).toContain(shell.integrationRoot);
        expect(shell.storePaths).toContain(shell.helperRoot);
        expect(shell.storePaths).toContain(
          path.dirname(path.dirname(shell.helperBun)),
        );

        expect(shell.pathRoots).toContain(`${shell.helperRoot}/bin`);
        expect(shell.pathRoots).not.toContain(`${shell.integrationRoot}/bin`);
        expect(shell.githubRoot).toBeUndefined();
        expect(fs.readdirSync(`${shell.helperRoot}/bin`)).toEqual([
          "request_access",
        ]);

        const immutable = JSON.parse(fs.readFileSync(shell.manifestPath, "utf8"));
        expect(immutable.helperBinary).toBe(shell.helperBinary);
        expect(immutable.helperBunOrigin).toEqual(shell.helperBunOrigin);
        const helperVersion = spawnSync(shell.helperBun, ["--version"], {
          encoding: "utf8",
        });
        expect(helperVersion.stdout.trim()).toBe("1.4.4");
        const preload = spawnSync(shell.helperBun, ["-e", "void 0"], {
          encoding: "utf8", cwd: project,
        });
        expect(preload.status).toBe(0);
        expect(fs.existsSync(preloadMarker)).toBe(true);
        fs.unlinkSync(preloadMarker);
        const requestHelp = spawnSync(
          `${shell.helperRoot}/bin/request_access`, ["--help"],
          { encoding: "utf8", cwd: project },
        );
        expect(requestHelp.status).toBe(0);
        expect(requestHelp.stdout).toContain("Host approval is always separate");
        expect(fs.existsSync(preloadMarker)).toBe(false);
        const proxyHelp = spawnSync(
          `${shell.helperRoot}/bin/request_access`, ["--help"],
          {
            encoding: "utf8", cwd: project,
            env: {
              ...process.env,
              AGENT_SAFE_ACCESS_URL: "http://127.0.0.1:1/request-access",
              HTTP_PROXY: "http://127.0.0.1:1",
            },
          },
        );
        expect(proxyHelp.status).toBe(0);
        expect(proxyHelp.stdout).toContain("Host approval is always separate");
        expect(fs.existsSync(preloadMarker)).toBe(false);
        const tools = JSON.parse(
          fs.readFileSync(
            path.resolve(
              resolverBinary!,
              "../../share/agent-safe/host-tools.json",
            ),
            "utf8",
          ),
        );
        expect(fs.existsSync(tools.authfs)).toBe(true);
        expect(tools.authfsOrigin.nixpkgs.rev).toBe(shell.resolverOrigin.rev);
        expect(tools.authfsOrigin.daemonSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(tools.authfsOrigin.storeSha256).toMatch(/^[0-9a-f]{64}$/);
        const packageRoot = path.resolve(resolverBinary!, "../..");
        const hostHelp = spawnSync(`${packageRoot}/bin/agent-safe`, ["--help"], {
          cwd: project, encoding: "utf8",
          env: {
            ...process.env, BUN_OPTIONS: "--preload ./preload.ts",
            NODE_OPTIONS: "--require ./preload.ts",
          },
        });
        expect(hostHelp.status).toBe(0);
        expect(hostHelp.stdout).toContain("Usage:");
        expect(fs.existsSync(preloadMarker)).toBe(false);
        for (const args of [
          ["--preload", "./preload.ts"],
          ["--eval", `await Bun.write(${JSON.stringify(preloadMarker)}, "unsafe");`],
        ]) {
          const refused = spawnSync(`${packageRoot}/bin/agent-safe`, args, {
            cwd: project,
            encoding: "utf8",
          });
          expect(refused.status).toBe(1);
          expect(fs.existsSync(preloadMarker)).toBe(false);
        }
        const generated = fs.readFileSync(
          `${packageRoot}/lib/agent-safe/packaged.ts`, "utf8",
        );
        const options = generated.match(/^export const packaged = (.*);$/m)![1];
        const packaged = JSON.parse(options);
        expect(JSON.parse(fs.readFileSync(
          `${packageRoot}/share/agent-safe/runtime-options.json`, "utf8",
        ))).toEqual(packaged);
        const helper = JSON.parse(fs.readFileSync(
          `${packaged.helperRoot}/helper.json`, "utf8",
        ));
        expect(helper.binary).toBe(shell.helperBinary);
        expect(helper.binRoot).toBe(shell.helperRoot);
        expect(helper.bunOrigin).toEqual(shell.helperBunOrigin);
        expect(helper.storePaths).toContain(helper.bunfig);
        expect(fs.readFileSync(helper.bunfig, "utf8")).toBe("");
        const metadataClosure = spawnSync(tools.nixStore,
          ["--query", "--requisites", packaged.helperRoot], { encoding: "utf8" },
        );
        expect(metadataClosure.status).toBe(0);
        const recordedPaths = [...new Set(metadataClosure.stdout.trim().split("\n"))];
        expect(recordedPaths.sort()).toEqual(helper.storePaths);
        const graphql = JSON.parse(fs.readFileSync(
          `${packageRoot}/lib/node_modules/graphql/package.json`, "utf8",
        ));
        expect(graphql.version).toBe("16.12.0");
        expect(fs.existsSync(`${packageRoot}/lib/agent-safe/approvals/pins.py`)).toBe(true);
        const helperClosure = spawnSync(
          tools.nixStore, ["--query", "--requisites", shell.integrationRoot],
          { encoding: "utf8" },
        );
        expect(helperClosure.status).toBe(0);
        for (const root of helperClosure.stdout.trim().split("\n")) {
          expect(shell.storePaths).toContain(root);
          expect(path.basename(root)).not.toMatch(
            /-(?:gh|git|systemd|nix|python3|agent-safe-(?:resolve|authfs|opencode-auth|opencode-core|pi|claude|opencode)|source)(?:-|$)/,
          );
        }
        expect(fs.readdirSync(`${shell.integrationRoot}/lib`).sort()).toEqual([
          "guest.js", "request_access.js",
        ]);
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
      const enabled = resolve("pi", [], "scoped-github", true);
      expect(enabled.status).toBe(0);
      const scoped = JSON.parse(enabled.stdout);
      expect(scoped.storePaths).toContain(scoped.githubRoot);
      expect(scoped.pathRoots[0]).toBe(`${scoped.githubRoot}/bin`);
      expect(scoped.githubGitBinary).toBeNull();
      expect(fs.readdirSync(`${scoped.githubRoot}/bin`).sort()).toEqual([
        "gh", "git-remote-agent-safe",
      ]);
      const noGit = spawnSync(scoped.githubGitRemoteBinary, ["origin", "owner/repo"], {
        encoding: "utf8", cwd: project,
        env: { AGENT_SAFE_REPOSITORY: "owner/repo" },
      });
      expect(noGit.status).toBe(1);
      expect(noGit.stderr).toMatch(/Git.*(profile|unavailable)/i);
      expect(fs.existsSync(preloadMarker)).toBe(false);
      const selectedGit = resolve("pi", ["git"], "scoped-profile-git", true);
      expect(selectedGit.status).toBe(0);
      const gitProfile = JSON.parse(selectedGit.stdout);
      expect(gitProfile.attributes).toEqual(["git"]);
      expect(gitProfile.packageRoots.map((root: string) => `${root}/bin/git`)).toContain(
        gitProfile.githubGitBinary,
      );
      expect(fs.existsSync(gitProfile.githubGitBinary)).toBe(true);
      let directRequests = 0;
      let proxyRequests = 0;
      const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
        directRequests++;
        const payload = await request.json() as { kind: string };
        return Response.json(payload.kind === "git-refs"
          ? { refs: {}, defaultBranch: null }
          : { stdout: "scoped-fixture", exitCode: 0 });
      } });
      const modelProxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
        proxyRequests++;
        return new Response("wrong relay", { status: 503 });
      } });
      try {
        const proxy = modelProxy.url.toString();
        for (const operation of [
          {
            binary: scoped.githubBinary, args: ["repo", "view"],
            input: "", output: "scoped-fixture",
          },
          {
            binary: scoped.githubGitRemoteBinary, args: ["origin", "owner/repo"],
            input: "list\n", output: "\n",
          },
        ]) {
          const direct = Bun.spawn([operation.binary, ...operation.args], {
            cwd: project, stdin: "pipe", stdout: "pipe", stderr: "pipe",
            env: {
              AGENT_SAFE_SESSION: "scoped-fixture",
              AGENT_SAFE_REQUEST_PORT: String(broker.port),
              AGENT_SAFE_REPOSITORY: "owner/repo",
              AGENT_SAFE_GIT_BIN: gitProfile.githubGitBinary,
              GIT_DIR: path.join(project, ".git"),
              HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
              http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
              NO_PROXY: "", no_proxy: "",
              BUN_OPTIONS: "--preload ./preload.ts",
              NODE_OPTIONS: "--require ./preload.ts",
            },
          });
          direct.stdin.write(operation.input);
          direct.stdin.end();
          const [stdout, stderr, status] = await Promise.all([
            new Response(direct.stdout).text(),
            new Response(direct.stderr).text(),
            direct.exited,
          ]);
          expect(status).toBe(0);
          expect(stderr).toBe("");
          expect(stdout).toBe(operation.output);
          expect(fs.existsSync(preloadMarker)).toBe(false);
        }
        expect(directRequests).toBe(2);
        expect(proxyRequests).toBe(0);
      } finally {
        broker.stop(true);
        modelProxy.stop(true);
      }
      const denied = spawnSync(scoped.githubBinary, ["repo", "view"], {
        encoding: "utf8", env: {}, cwd: project,
      });
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("scoped GitHub request channel");
      expect(fs.existsSync(preloadMarker)).toBe(false);
      const forbiddenEnabled = resolve("pi", ["gh"], "forbidden-gh-enabled", true);
      expect(forbiddenEnabled.status).toBe(1);
      expect(forbiddenEnabled.stderr).toContain("forbidden");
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
