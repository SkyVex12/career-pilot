"""Run native desktop checks against disposable macOS user Keychains on CI."""

import base64
import json
import os
import secrets
import shlex
import signal
import subprocess
import sys
import tempfile
from contextlib import ExitStack, contextmanager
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


@contextmanager
def isolated_keychain(mode):
    search = shlex.split(security("list-keychains", "-d", "user"))
    default = shlex.split(security("default-keychain", "-d", "user"))
    if len(default) != 1 or not search:
        raise RuntimeError("Could not determine the Mac runner's current user Keychains")

    with (
        tempfile.TemporaryDirectory(prefix="coruby-lifecycle-") as temporary,
        ExitStack() as restore,
    ):
        # security create/delete/default-keychain can also change the search list. Delete
        # our temporary Keychain first, then restore the default and the exact original list.
        restore.callback(security, "list-keychains", "-d", "user", "-s", *search)
        restore.callback(security, "default-keychain", "-d", "user", "-s", *default)
        keychain = Path(temporary).resolve() / f"{mode}.keychain-db"
        restore.callback(remove_keychain, keychain)
        password = secrets.token_urlsafe(32)
        security("create-keychain", "-p", password, keychain)
        security("unlock-keychain", "-p", password, keychain)
        security("list-keychains", "-d", "user", "-s", keychain)
        security("default-keychain", "-d", "user", "-s", keychain)
        yield keychain


def check(app):
    for mode in ("fresh", "restricted"):
        with isolated_keychain(mode) as keychain:
            if mode == "restricted":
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


def check_login_reads():
    fixture = ["cargo", "test", "--locked", "-p", "copilot-client", "--test", "macos_auth_keychain"]
    # Compile before changing the CI user's default Keychain. Only the native check needs it.
    build = subprocess.run(
        [*fixture, "--no-run", "--message-format=json-render-diagnostics"],
        stdout=subprocess.PIPE,
        text=True,
        check=True,
    )
    [executable] = [
        message["executable"]
        for line in build.stdout.splitlines()
        if (message := json.loads(line)).get("reason") == "compiler-artifact"
        and message["target"]["name"] == "macos_auth_keychain"
        and message.get("executable")
    ]
    with isolated_keychain("login") as keychain:
        service = "com.coruby.test.login." + secrets.token_hex(12)
        for account in ("email-refresh:restricted", "restricted-deletion"):
            security(
                "add-generic-password",
                "-s",
                service,
                "-a",
                account,
                "-w",
                secrets.token_urlsafe(32),
                "-T",
                SECURITY,
                keychain,
            )
        # Run the compiled process directly so a blocked SecurityAgent request
        # is terminated before restoring the default and search list.
        try:
            subprocess.run(
                [executable, "--include-ignored"],
                env={
                    **os.environ,
                    "CORUBY_TEST_KEYCHAIN": str(keychain),
                    "CORUBY_TEST_SERVICE": service,
                },
                timeout=30,
                check=True,
            )
        except subprocess.TimeoutExpired:
            raise RuntimeError(
                "The native login check did not return without user interaction"
            ) from None


if __name__ == "__main__":
    if sys.platform != "darwin" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Run this check on an isolated macOS Actions runner")
    if len(sys.argv) != 2:
        raise SystemExit("Expected --login-reads or a path to the packaged CoRuby app")

    def terminate(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, terminate)
    if sys.argv[1] == "--login-reads":
        check_login_reads()
    else:
        check(Path(sys.argv[1]).resolve(strict=True))
