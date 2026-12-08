"""Run the packaged Mac lifecycle check with fresh and access-controlled synthetic cache keys."""

import base64
import os
import secrets
import shlex
import signal
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

SECURITY = "/usr/bin/security"
SWIFT = Path(__file__).with_name("macos-reopen.swift").resolve()


def security(action, *args):
    result = subprocess.run([SECURITY, action, *args], text=True, stdout=subprocess.PIPE)
    if result.returncode:
        # The synthetic password and item value can occur in argv. Keep them out of the log.
        raise RuntimeError(f"security {action} exited with status {result.returncode}")
    return result.stdout


def remove_keychain(path):
    if path.exists():
        security("delete-keychain", path)


def check(app):
    search = shlex.split(security("list-keychains", "-d", "user"))
    default = shlex.split(security("default-keychain", "-d", "user"))
    if len(default) != 1 or not search:
        raise RuntimeError("Could not determine the Mac runner's current user Keychains")

    with (
        tempfile.TemporaryDirectory(prefix="coruby-lifecycle-") as temporary,
        ExitStack() as restore,
    ):
        # security create/delete/default-keychain can also change the search list. Delete
        # our temporary Keychains first, then restore the default and the exact original list.
        restore.callback(security, "list-keychains", "-d", "user", "-s", *search)
        restore.callback(security, "default-keychain", "-d", "user", "-s", *default)
        for restricted in (False, True):
            mode = "restricted" if restricted else "fresh"
            keychain = Path(temporary).resolve() / f"{mode}.keychain-db"
            restore.callback(remove_keychain, keychain)
            password = secrets.token_urlsafe(32)
            security("create-keychain", "-p", password, keychain)
            security("unlock-keychain", "-p", password, keychain)
            security("list-keychains", "-d", "user", "-s", keychain)
            security("default-keychain", "-d", "user", "-s", keychain)
            if restricted:
                value = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
                security(
                    "add-generic-password",
                    "-a",
                    "data-cache-key-v1",
                    "-s",
                    "com.copilot.desktop",
                    "-w",
                    value,
                    "-T",
                    SECURITY,
                    keychain,
                )
            print(f"Checking the packaged app with a {mode} user Keychain", flush=True)
            subprocess.run(["/usr/bin/swift", SWIFT, app], check=True)


if __name__ == "__main__":
    if sys.platform != "darwin" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Run this check on an isolated macOS Actions runner")
    if len(sys.argv) != 2:
        raise SystemExit("Expected a path to the packaged CoRuby app")

    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    check(Path(sys.argv[1]).resolve(strict=True))
