"""Run the production updater in two isolated macOS app bundles using an ephemeral test key."""

import functools
import json
import os
import plistlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager, suppress
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

OLD = "0.0.0-ci"
NEW = "0.0.1"
APP = "Copilot Desktop.app"
DESKTOP = Path(__file__).resolve().parents[1]


def run(*args, env=None, quiet=False):
    subprocess.run(
        args, env=env, cwd=DESKTOP, check=True, stdout=subprocess.DEVNULL if quiet else None
    )


@contextmanager
def launch(executable, env):
    # The restarted app inherits this isolated process group.
    process = subprocess.Popen([executable, "--background"], env=env, start_new_session=True)
    try:
        yield
    finally:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)


def wait_for(journal, text):
    deadline = time.monotonic() + 75
    while time.monotonic() < deadline:
        if journal.exists() and text in journal.read_text():
            print(text, flush=True)
            return
        time.sleep(0.25)
    lines = journal.read_text() if journal.exists() else "(no updater journal)"
    raise RuntimeError(f"Timed out waiting for {text!r}\n{lines}")


def build(version, root, env, identifier, preview):
    overlay = root / f"tauri-{version}.json"
    command = [
        "node",
        "scripts/release.mjs",
        "config",
        "--platform",
        "darwin-universal",
        "--version",
        version,
        "--out",
        overlay,
    ]
    if preview:
        command.append("--preview")
    run(*command, env=env)
    config = json.loads(overlay.read_text())
    config["identifier"] = identifier
    config["build"] = {"beforeBuildCommand": ""}
    overlay.write_text(json.dumps(config))
    # Link natively for speed. The release feature enables the production updater.
    run(
        "pnpm",
        "exec",
        "tauri",
        "build",
        "--debug",
        "--features",
        "release",
        "--bundles",
        "app",
        "--config",
        overlay,
        env=env,
    )


def check(root, port):
    origin = f"http://127.0.0.1:{port}"
    key = root / "test.key"
    run(
        "pnpm",
        "exec",
        "tauri",
        "signer",
        "generate",
        "--ci",
        "--password",
        "",
        "--write-keys",
        key,
        quiet=True,
    )
    identifier = "com.coruby.update-smoke-" + uuid.uuid4().hex
    cfg = root / "release.json"
    cfg.write_text(
        json.dumps(
            {
                "stage": "Local update test",
                "api_url": origin + "/v1",
                "gateway_url": f"ws://127.0.0.1:{port}/v1/session",
                "update_url": origin + "/latest.json",
                "updater_pubkey": key.with_suffix(".key.pub").read_text().strip(),
            }
        )
    )
    env = {
        **os.environ,
        "COPILOT_RELEASE_CONFIG": str(cfg),
        "APPLE_SIGNING_IDENTITY": "-",
        "TAURI_SIGNING_PRIVATE_KEY": str(key),
        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "",
    }
    metadata = json.loads(
        subprocess.check_output(
            ["cargo", "metadata", "--no-deps", "--format-version", "1"], cwd=DESKTOP
        )
    )
    bundle = Path(metadata["target_directory"]) / "debug" / "bundle" / "macos"
    installed = root / "Applications" / APP
    installed.parent.mkdir()
    build(OLD, root, env, identifier, preview=True)
    run("ditto", bundle / APP, installed)
    build(NEW, root, env, identifier, preview=False)
    payload = APP + ".tar.gz"
    shutil.copyfile(bundle / payload, root / "feed" / "update.app.tar.gz")
    signature = (bundle / (payload + ".sig")).read_text().strip()
    entry = {"url": origin + "/update.app.tar.gz", "signature": signature}
    platforms = {f"darwin-{arch}": entry for arch in ["aarch64", "x86_64"]}
    manifest = root / "feed" / "latest.json"
    plist = installed / "Contents" / "Info.plist"
    executable = (
        installed / "Contents" / "MacOS" / plistlib.loads(plist.read_bytes())["CFBundleExecutable"]
    )
    journal = Path.home() / "Library" / "Logs" / identifier / "updates.log"
    settings = Path.home() / "Library" / "Application Support" / identifier / "settings.json"
    settings.parent.mkdir(parents=True, exist_ok=False)
    settings.write_text(json.dumps({"update_mode": "auto", "last_version": OLD}))

    # A valid archive signed for NEW must be rejected if the manifest promises a different version.
    manifest.write_text(json.dumps({"version": "0.0.2", "platforms": platforms}))
    with launch(executable, env):
        wait_for(
            journal, f"signed for version {NEW} but the update endpoint announced version 0.0.2"
        )
        assert plistlib.loads(plist.read_bytes())["CFBundleShortVersionString"] == OLD
    manifest.write_text(json.dumps({"version": NEW, "platforms": platforms}))
    with launch(executable, env):
        wait_for(journal, f"{NEW} downloaded and verified")
        wait_for(journal, f"updated to {NEW} (from {OLD})")
        assert plistlib.loads(plist.read_bytes())["CFBundleShortVersionString"] == NEW
        run("codesign", "--verify", "--strict", "--deep", installed)
    for directory in [journal.parent, settings.parent]:
        if directory.exists():
            shutil.rmtree(directory)


if __name__ == "__main__":
    if sys.platform != "darwin" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Run this check on an isolated macOS Actions runner.")
    with tempfile.TemporaryDirectory(prefix="coruby-update-") as directory:
        root = Path(directory)
        feed = root / "feed"
        feed.mkdir()
        handler = functools.partial(SimpleHTTPRequestHandler, directory=str(feed))
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                check(root, server.server_port)
            finally:
                server.shutdown()
