"""Offline native SecretService component proof; only run in the fixture namespace."""
import asyncio
import json
import os
from pathlib import Path
import stat
import sys

LOGIN = "agent-safe-keyring-fixture"
TOKEN = "obviously-fake-agent-safe-keyring-token-never-valid"


async def main():
    tools = json.loads(Path(sys.argv[1]).read_text())
    runtime = Path(os.environ["XDG_RUNTIME_DIR"])
    runtime.chmod(0o700)
    home = Path(os.environ["HOME"])
    # EXTERNAL authentication needs NSS identity, never the host account database.
    Path("/etc/passwd").write_text(
        f"fixture:x:{os.getuid()}:{os.getgid()}:Fixture:{home}:/nonexistent\n"
    )
    Path("/etc/group").write_text(f"fixture:x:{os.getgid()}:\n")
    config = home / ".config/gh"
    config.mkdir(parents=True, mode=0o700)
    # Skip gh's legacy migration, which otherwise removes token-free host entries.
    general = config / "config.yml"
    general.write_text('version: "1"\n')
    hosts = config / "hosts.yml"
    hosts.write_text(
        f"github.com:\n    git_protocol: https\n    user: {LOGIN}\n"
        f"    users:\n        {LOGIN}: {{}}\n"
    )
    original_config = hosts.read_bytes()
    bus = runtime / "bus"
    bus_config = home / "dbus.conf"
    bus_config.write_text(
        '<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" '
        '"http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">'
        f'<busconfig><type>session</type><listen>unix:path={bus}</listen>'
        '<auth>EXTERNAL</auth><policy context="default">'
        '<allow user="*"/><allow send_destination="*"/><allow receive_sender="*"/>'
        '<allow own="*"/></policy></busconfig>'
    )
    env = dict(os.environ, DBUS_SESSION_BUS_ADDRESS=f"unix:path={bus}",
               GH_CONFIG_DIR=str(config), GH_HOST="github.com", GH_PROMPT_DISABLED="1",
               GH_NO_UPDATE_NOTIFIER="1", PATH="")
    children = []

    async def start(args, input_pipe=False):
        child = await asyncio.create_subprocess_exec(
            *args, env=env, stdin=asyncio.subprocess.PIPE if input_pipe else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        children.append(child)
        return child

    async def invoke(args, payload=b"", allowed=(0,)):
        child = await start(args, True)
        stdout, stderr = await child.communicate(payload)
        if child.returncode not in allowed:
            raise RuntimeError(f"{Path(args[0]).name} exit {child.returncode}: "
                               + stderr.decode(errors="replace").replace(TOKEN, "[fake secret]"))
        return stdout

    async def ready_or_exit(awaitable, child, label):
        ready = asyncio.create_task(awaitable)
        exited = asyncio.create_task(child.wait())
        try:
            done, _ = await asyncio.wait((ready, exited), return_when=asyncio.FIRST_COMPLETED)
            if exited in done:
                raise RuntimeError(f"{label} exited before readiness: {child.returncode}: "
                                   + (await child.stderr.read()).decode(errors="replace"))
            return await ready
        finally:
            for task in (ready, exited):
                if not task.done():
                    task.cancel()
            await asyncio.gather(ready, exited, return_exceptions=True)

    async def credential(allow_absent=True):
        return await invoke([tools["gh"], "auth", "git-credential", "get"],
                            f"protocol=https\nhost=github.com\nusername={LOGIN}\n\n".encode(),
                            (0, 1) if allow_absent else (0,))

    try:
        daemon = await start([tools["dbus"], "--nofork", "--nopidfile", "--print-address=1",
                              f"--config-file={bus_config}"])
        address = await ready_or_exit(daemon.stdout.readline(), daemon, "private dbus")
        if not address.decode().startswith(f"unix:path={bus}"):
            raise RuntimeError("Unexpected private bus readiness address")
        if not stat.S_ISSOCK(bus.stat().st_mode) or bus.stat().st_uid != os.getuid():
            raise RuntimeError("Private bus ownership/type mismatch")
        keyring = await start([tools["keyring"], "--foreground", "--components=secrets", "--unlock",
                               f"--control-directory={runtime}/keyring"], True)
        keyring.stdin.write(b"obviously-fake-fixture-unlock-password\n")
        await keyring.stdin.drain()
        keyring.stdin.close()
        # gdbus waits for NameOwnerChanged, not a polling/sleep readiness guess.
        await ready_or_exit(invoke([tools["gdbus"], "wait", "--session", "org.freedesktop.secrets"]),
                            keyring, "gnome-keyring")
        if b"password=" in await credential():
            raise RuntimeError("Credential unexpectedly existed before seeding")
        attributes = ["service", "gh:github.com", "username", LOGIN]
        await invoke([tools["secretTool"], "store", "--label=agent-safe obvious fake GitHub token",
                      *attributes], TOKEN.encode())
        stored = await invoke([tools["secretTool"], "lookup", *attributes])
        if stored.rstrip(b"\n") != TOKEN.encode():
            raise RuntimeError("libsecret could not read its seeded fixture secret")
        unlocked = await invoke([
            tools["gdbus"], "call", "--session", "--dest", "org.freedesktop.secrets",
            "--object-path", "/org/freedesktop/secrets",
            "--method", "org.freedesktop.Secret.Service.Unlock",
            "['/org/freedesktop/secrets/collection/login']",
        ])
        active = await invoke([tools["gh"], "config", "get", "user", "--host", "github.com"])
        if active.strip().decode() != LOGIN:
            raise RuntimeError("Native gh did not load the fixture active user")
        answer = (await credential(False)).decode()
        fields = answer.rstrip("\n").split("\n")
        expected = {"protocol=https", "host=github.com", f"username={LOGIN}", f"password={TOKEN}"}
        if len(fields) != 4 or set(fields) != expected:
            keys = [field.partition("=")[0] for field in fields]
            raise RuntimeError(f"Native gh credential mismatch: field keys={keys}, bytes={len(answer)}, "
                               f"login unlock={unlocked.decode()}")
        if (hosts.read_bytes() != original_config or b"oauth_token" in original_config
                or TOKEN.encode() in original_config or general.read_text() != 'version: "1"\n'):
            raise RuntimeError("Token-free gh configuration changed")
        await invoke([tools["secretTool"], "clear", *attributes])
        if b"password=" in await credential():
            raise RuntimeError("Credential survived SecretService item deletion")
        version = (await invoke([tools["gh"], "--version"])).decode().splitlines()[0]
        if not version.startswith("gh version 2.93.0 "):
            raise RuntimeError("Pinned native gh version mismatch")
        print(json.dumps({"component": "native-gh-secretservice", "gh": version,
                          "credentialFieldsVerified": True, "tokenFreeConfig": True,
                          "absentBeforeSeedAndAfterClear": True, "privateBus": str(bus),
                          "networkNamespace": "unshared", "fullBrokerAcceptance": False}))
    finally:
        failed = sys.exc_info()[0] is not None
        for child in reversed(children):
            if child.returncode is None:
                child.kill()
            await child.wait()
            if failed:
                diagnostic = (await child.stderr.read()).decode(errors="replace")
                if diagnostic:
                    print(diagnostic.replace(TOKEN, "[fake secret]"), file=sys.stderr)


if __name__ == "__main__":
    asyncio.run(main())
