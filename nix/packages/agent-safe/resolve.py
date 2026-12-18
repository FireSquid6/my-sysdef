"""Host-only trusted profile resolver. Never evaluate a project flake."""

import argparse
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

CLIENTS = {"pi", "claude", "opencode"}
ATTRIBUTE = re.compile(r"[A-Za-z_][A-Za-z0-9_+-]*(?:\.[A-Za-z_][A-Za-z0-9_+-]*)*\Z")


def validate_attributes(attributes):
    if not isinstance(attributes, list) or any(
        not isinstance(attribute, str) or not ATTRIBUTE.fullmatch(attribute)
        for attribute in attributes
    ):
        raise ValueError("packages must be an array of Nix attribute names")
    if len(attributes) != len(set(attributes)):
        raise ValueError("duplicate package attribute")
    return attributes


def forbidden_name(name, selected):
    # Include hidden makeWrapper targets and versioned bundled executables.
    normalized = name.lstrip(".")
    for forbidden in {"gh", *CLIENTS - {selected}}:
        if re.fullmatch(
            re.escape(forbidden) + r"(?:\.exe|-wrapped|-[0-9].*)?", normalized
        ):
            return True
    return False


def audit_closure(store_paths, selected, scoped_github=None):
    for store_path in store_paths:
        root = Path(store_path)
        package_name = root.name.partition("-")[2]
        if forbidden_name(package_name.removeprefix("agent-safe-"), selected):
            raise ValueError(f"forbidden package in runtime closure: {root}")
        if package_name.startswith("claude-code-") and selected != "claude":
            raise ValueError(f"unselected client in runtime closure: {root}")
        if not root.is_dir():
            continue
        for directory, _, files in os.walk(root, followlinks=False):
            for filename in files:
                executable = Path(directory) / filename
                if scoped_github and executable == Path(scoped_github) / "bin/gh":
                    continue
                if forbidden_name(filename, selected) and os.access(
                    executable, os.X_OK
                ):
                    raise ValueError(
                        f"forbidden executable in runtime closure: {executable}"
                    )


def profile_git(package_roots, store_paths):
    for root in package_roots:
        executable = Path(root) / "bin/git"
        if not executable.is_file() or not os.access(executable, os.X_OK):
            continue
        canonical = executable.resolve(strict=True)
        if not any(canonical.is_relative_to(Path(path)) for path in store_paths):
            raise ValueError("selected profile Git is outside the audited closure")
        return str(executable)
    return None


def run(command):
    return subprocess.check_output(
        command,
        text=True,
        env={
            "PATH": str(Path(command[0]).parent),
            "HOME": pwd.getpwuid(os.getuid()).pw_dir,
            "NIX_REMOTE": "daemon",
        },
    ).strip()


def resolve(config, client, attributes, session_root, github=False):
    validate_attributes(attributes)
    if client not in CLIENTS:
        raise ValueError("unsupported client")
    session = Path(session_root)
    if not session.is_absolute() or session.resolve() != session:
        raise ValueError("session-root must be an absolute canonical directory")
    metadata = session.lstat()
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or metadata.st_uid != os.getuid()
        or stat.S_IMODE(metadata.st_mode) != 0o700
    ):
        raise ValueError("session-root must be user-owned with mode 0700")
    gc_root = session / "runtime-root"
    if os.path.lexists(gc_root):
        raise ValueError("runtime-root already exists; use a fresh session")
    # JSON is not Nix syntax (notably booleans); fromJSON keeps data out of code.
    expression = """
      let pkgs = import %s { system = %s; config.allowUnfree = true; overlays = []; };
      in import %s { inherit pkgs; client = %s;
        attributes = builtins.fromJSON %s;
        integration = builtins.fromJSON %s;
        scopedGithub = builtins.fromJSON %s; }
    """ % (
        config["nixpkgsPath"],
        json.dumps(config["system"]),
        config["runtimeExpression"],
        json.dumps(client),
        json.dumps(json.dumps(attributes)),
        json.dumps(json.dumps(config.get("integration"))),
        json.dumps(json.dumps(config["scopedGithub"] if github else None)),
    )
    try:
        run(
            [
                config["nix"],
                "--extra-experimental-features",
                "nix-command",
                "build",
                "--impure",
                "--expr",
                expression,
                "--out-link",
                str(gc_root),
            ]
        )
        manifest_path = gc_root.resolve(strict=True)
        manifest = json.loads(manifest_path.read_text())
        store_paths = sorted(
            run(
                [config["nixStore"], "--query", "--requisites", str(manifest_path)]
            ).splitlines()
        )
        audit_closure(store_paths, client, config["scopedGithub"] if github else None)
        if github:
            manifest["githubGitBinary"] = profile_git(manifest["packageRoots"], store_paths)
        roots = [
            *([manifest["githubRoot"]] if "githubRoot" in manifest else []),
            *([manifest["helperRoot"]] if "helperRoot" in manifest else []),
            manifest["clientRoot"],
            *manifest["packageRoots"],
        ]
        manifest.update(
            {
                "storePaths": store_paths,
                "pathRoots": list(
                    dict.fromkeys(
                        str(Path(root) / "bin")
                        for root in roots
                        if (Path(root) / "bin").is_dir()
                    )
                ),
                "gcRoot": str(gc_root),
                "manifestPath": str(manifest_path),
                "resolverOrigin": config["origin"],
                "system": config["system"],
            }
        )
        return manifest
    except BaseException:
        if gc_root.is_symlink():
            gc_root.unlink()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client", required=True, choices=sorted(CLIENTS))
    parser.add_argument("--packages-json", required=True)
    parser.add_argument("--session-root", required=True)
    parser.add_argument("--github", action="store_true", help="include the fixed scoped gh client")
    args = parser.parse_args()
    config = json.loads(Path(os.environ["AGENT_SAFE_RESOLVER_CONFIG"]).read_text())
    try:
        print(
            json.dumps(
                resolve(
                    config,
                    args.client,
                    json.loads(args.packages_json),
                    args.session_root,
                    args.github,
                ),
                sort_keys=True,
            )
        )
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"agent-safe closure resolution failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
