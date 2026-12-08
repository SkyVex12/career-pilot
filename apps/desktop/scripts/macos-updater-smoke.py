"""Verify a native automatic Mac upgrade, using an ephemeral feed or archived public installers."""

import argparse
import functools
import hashlib
import json
import os
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from contextlib import contextmanager, suppress
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

OLD = "0.0.0-ci"
NEW = "0.0.1"
APP = "Copilot Desktop.app"
DESKTOP = Path(__file__).resolve().parents[1]

PUBLIC_RELEASE = (
    "https://storage.googleapis.com/copilot-stage0-releases-career-pilot-512115/desktop"
)
ORIGINAL_DMG = (
    "/previews/5afb2743857c6f25c90bad4a7aeb2d70dcb0ffa0/48129634592-1/Copilot-universal.dmg"
)
ORIGINAL_SHA256 = "bcd8e9c168effed30f1768b8c5f1bb26c9daaa5cde1bea4618561c8858cb866f"
PRIOR_RELEASE = "0.4.10"
PRIOR_DMG = "/previews/482376f3dc4466ebe90fc0d13b2aa76e3f8373a4/48174491114-1/Copilot-universal.dmg"
PRIOR_SHA256 = "d0242fa98982f31c37504ae6faef2ee34c3374091c702eb5a1ce68ad2f004b75"


def run(*args, env=None, quiet=False):
    subprocess.run(
        args, env=env, cwd=DESKTOP, check=True, stdout=subprocess.DEVNULL if quiet else None
    )


@contextmanager
def launch(executable, env):
    if executable != executable.resolve(strict=True):
        raise RuntimeError(f"The updater test executable has a symlink in its path: {executable}")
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


def check_public_preview(root):
    with fetch(PUBLIC_RELEASE + "/latest.json") as response:
        manifest = json.load(response)
    version = manifest["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise RuntimeError(f"Expected a numbered production release, got {version!r}")
    for arch in ["aarch64", "x86_64"]:
        if not any(
            key in manifest["platforms"] for key in [f"darwin-{arch}-app", f"darwin-{arch}"]
        ):
            raise RuntimeError(f"The live manifest has no {arch} Mac package.")

    sources = [(OLD, ORIGINAL_DMG, ORIGINAL_SHA256)]
    if tuple(map(int, version.split("."))) > tuple(map(int, PRIOR_RELEASE.split("."))):
        sources.append((PRIOR_RELEASE, PRIOR_DMG, PRIOR_SHA256))
    for source_version, path, digest in sources:
        with tempfile.TemporaryDirectory(prefix=f"from-{source_version}-", dir=root) as directory:
            check_public_upgrade(Path(directory), version, source_version, path, digest)


def check_public_upgrade(root, version, source_version, path, expected_digest):
    dmg = root / "original.dmg"
    digest = hashlib.sha256()
    with fetch(PUBLIC_RELEASE + path) as response, dmg.open("wb") as output:
        while chunk := response.read(1024 * 1024):
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != expected_digest:
        raise RuntimeError(
            f"The public {source_version} installer differs from its pinned SHA-256."
        )
    print(f"Archived {source_version} DMG SHA-256 {digest.hexdigest()}", flush=True)
    mount = root / "mount"
    mount.mkdir()
    installed = root / "Applications" / APP
    installed.parent.mkdir()
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg)
    try:
        run("ditto", mount / APP, installed)
    finally:
        run("hdiutil", "detach", mount)
    run("codesign", "--verify", "--strict", "--deep", installed)
    info = plistlib.loads((installed / "Contents" / "Info.plist").read_bytes())
    if (
        info["CFBundleIdentifier"] != "com.copilot.desktop"
        or info["CFBundleShortVersionString"] != source_version
    ):
        raise RuntimeError(f"Expected the archived CoRuby {source_version} bundle.")

    home = root / "user"
    _, journal = enable_auto(home, info["CFBundleIdentifier"], source_version)
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": str(root)}
    verify_upgrade(installed, env, journal, version)
    print(
        f"Archived {source_version} automatically updated to live {version} and restarted.",
        flush=True,
    )


def fetch(url):
    request = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    return urllib.request.urlopen(request, timeout=60)


def enable_auto(home, identifier, source_version):
    journal = home / "Library" / "Logs" / identifier / "updates.log"
    settings = home / "Library" / "Application Support" / identifier / "settings.json"
    settings.parent.mkdir(parents=True, exist_ok=False)
    settings.write_text(json.dumps({"update_mode": "auto", "last_version": source_version}))
    return settings, journal


def verify_upgrade(installed, env, journal, version):
    plist = installed / "Contents" / "Info.plist"
    before = plistlib.loads(plist.read_bytes())
    executable = installed / "Contents" / "MacOS" / before["CFBundleExecutable"]
    source_version = before["CFBundleShortVersionString"]
    with launch(executable, env):
        wait_for(journal, f"{version} downloaded and verified")
        wait_for(journal, f"updated to {version} (from {source_version})")
        assert plistlib.loads(plist.read_bytes())["CFBundleShortVersionString"] == version
        run("codesign", "--verify", "--strict", "--deep", installed)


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
    settings, journal = enable_auto(Path.home(), identifier, OLD)

    # A valid archive signed for NEW must be rejected if the manifest promises a different version.
    manifest.write_text(json.dumps({"version": "0.0.2", "platforms": platforms}))
    with launch(executable, env):
        wait_for(
            journal, f"signed for version {NEW} but the update endpoint announced version 0.0.2"
        )
        assert plistlib.loads(plist.read_bytes())["CFBundleShortVersionString"] == OLD
    manifest.write_text(json.dumps({"version": NEW, "platforms": platforms}))
    verify_upgrade(installed, env, journal, NEW)
    for directory in [journal.parent, settings.parent]:
        if directory.exists():
            shutil.rmtree(directory)


if __name__ == "__main__":
    if sys.platform != "darwin" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Run this check on an isolated macOS Actions runner.")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public-preview", action="store_true")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="coruby-update-") as directory:
        # macOS gives TemporaryDirectory a /var path. Tauri requires a physical executable path.
        root = Path(directory).resolve(strict=True)
        if options.public_preview:
            check_public_preview(root)
            sys.exit(0)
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
