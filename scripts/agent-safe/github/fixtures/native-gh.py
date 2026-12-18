#!@python@
"""Private transport wrapper; every accepted command executes the original gh."""
import json
import os
import stat
import sys


def main():
    arguments = sys.argv[1:]
    environment = os.environ.copy()
    if arguments[:1] == ["auth"]:
        root = f"/run/user/{os.getuid()}/agent-safe-native-fixture"
        config = root + "/home/.config/gh"
        if ("GH_TOKEN" in environment or "GITHUB_TOKEN" in environment
                or environment.get("GH_CONFIG_DIR") != config):
            raise ValueError("Non-fixture credential source")
        directory = os.lstat(root)
        if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid()
                or stat.S_IMODE(directory.st_mode) != 0o700 or os.path.realpath(root) != root):
            raise ValueError("Unsafe fixture directory")
        descriptor = os.open(root + "/control.json", os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor) as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096):
                raise ValueError("Unsafe fixture control")
            control = json.load(source)
        if (set(control) != {"port", "ca"} or type(control["port"]) is not int
                or not 0 < control["port"] < 65536 or control["ca"] != "@ca@"):
            raise ValueError("Invalid fixture control")
        if arguments == ["auth", "status", "--active", "--hostname", "github.com", "--json", "hosts"]:
            command = "status"
        elif arguments == ["auth", "git-credential", "get"]:
            command = "helper"
        else:
            raise ValueError("Non-fixed authentication command")
        with open(config + "/native-command-log", "a") as log:
            log.write(command + "\n")
        proxy = f'http://127.0.0.1:{control["port"]}'
        environment.update(HTTPS_PROXY=proxy, HTTP_PROXY=proxy, NO_PROXY="",
                           SSL_CERT_FILE="@ca@",
                           DBUS_SESSION_BUS_ADDRESS="unix:path=" + root + "/no-keyring-bus")
    os.execve("@gh@", ["@gh@", *arguments], environment)


try:
    main()
except (OSError, ValueError, TypeError, KeyError):
    sys.exit("Private native fixture unavailable")
