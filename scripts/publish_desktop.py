"""Publish built desktop artifacts to GCS; latest.json is the final conditional write."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import subprocess
from pathlib import Path

from desktop_release import ROOT, Git, newer, parse_version, preview_generation, storage_object

WINDOWS = "windows-x86_64"
MACS = ("darwin-aarch64", "darwin-x86_64")
DMGS = ("Copilot-universal.dmg", "Copilot-aarch64.dmg", "Copilot-x86_64.dmg")
FRESH = "no-cache, max-age=0"
IMMUTABLE = "public, max-age=31536000, immutable"


def upload(bucket: str, key: str, file: Path, cache: str, generation: str, **metadata: str) -> None:
    args = [
        "gcloud",
        "storage",
        "cp",
        f"--cache-control={cache}",
        f"--if-generation-match={generation}",
    ]
    if metadata:
        args.append("--custom-metadata=" + ",".join(f"{k}={v}" for k, v in metadata.items()))
    subprocess.run([*args, str(file), f"gs://{bucket}/{key}"], check=True)


def digest(file: Path) -> str:
    with file.open("rb") as stream:
        return base64.b64encode(hashlib.file_digest(stream, "md5").digest()).decode("ascii")


def put_immutable(bucket: str, key: str, file: Path, info: dict) -> None:
    if str(info["generation"]) == "0":
        upload(bucket, key, file, IMMUTABLE, "0")
    elif info.get("md5Hash") != digest(file):
        raise ValueError(f"Immutable artifact already exists with different bytes: {key}")


def publish_preview(bucket: str, directory: Path, sha: str, run: str, version: str) -> None:
    git = Git(ROOT)
    for name in DMGS:
        file = directory / name
        historical = f"desktop/previews/{sha}/{run}/{name}"
        put_immutable(bucket, historical, file, storage_object(bucket, historical))
        alias = "desktop/previews/" + name
        # Manual and numbered builds can update these aliases from different workflow jobs.
        for attempt in range(3):
            observed = storage_object(bucket, alias)
            generation = preview_generation(git, observed, sha, version)
            if generation == "skip":
                break
            try:
                upload(
                    bucket,
                    alias,
                    file,
                    FRESH,
                    generation,
                    **{"source-sha": sha, "preview-version": version},
                )
                break
            except subprocess.CalledProcessError:
                if attempt == 2 or storage_object(bucket, alias)["generation"] == generation:
                    raise


def verify_release(directory: Path, bucket: str, version: str, preview: bool) -> dict:
    manifest = json.loads((directory / "latest.json").read_text(encoding="utf-8"))
    platforms = manifest["platforms"]
    if manifest["version"] != version or set(platforms) != {WINDOWS, *MACS}:
        raise ValueError(
            "Expected Windows, Apple Silicon and Intel in one manifest for this release"
        )
    if platforms[MACS[0]] != platforms[MACS[1]]:
        raise ValueError("Both Mac architectures must receive the same signed Universal archive")
    base = f"https://storage.googleapis.com/{bucket}/desktop/{version}/"
    suffix = "_universal-preview" if preview else "_universal"
    names = {
        WINDOWS: f"Copilot-Desktop_{version}_x64-setup.exe",
        MACS[0]: f"Copilot-Desktop_{version}{suffix}.app.tar.gz",
    }
    for platform, name in names.items():
        entry = platforms[platform]
        artifact = directory / version / name
        signature = (artifact.parent / (name + ".sig")).read_text(encoding="utf-8").strip()
        if (
            entry["url"] != base + name
            or not signature
            or entry["signature"] != signature
            or not artifact.stat().st_size
        ):
            raise ValueError(f"Incorrect release URL, payload or detached signature for {platform}")
    return manifest


def signed_mac_identity(directory: Path, manifest: dict) -> str:
    """Bind the Mac runner's Apple identity checks to the files being promoted."""
    receipt = json.loads((directory / "mac-release-identity.json").read_text(encoding="utf-8"))
    identity = receipt["identity"]
    if not isinstance(identity, str) or not re.fullmatch(r"[A-Z0-9]{10}\.[0-9a-f]{64}", identity):
        raise ValueError("Invalid Developer ID signing identity receipt")
    version = manifest["version"]
    mac_name = manifest["platforms"][MACS[0]]["url"].rsplit("/", 1)[1]
    dmg = directory / version / f"Copilot-Desktop_{version}_universal.dmg"
    for path, wanted in [
        (directory / version / mac_name, receipt["updaterSha256"]),
        (dmg, receipt["dmgSha256"]),
        *((directory / name, receipt["dmgSha256"]) for name in DMGS),
    ]:
        with path.open("rb") as artifact:
            if hashlib.file_digest(artifact, "sha256").hexdigest() != wanted:
                raise ValueError(f"{path.name} differs from the verified Developer ID build")
    return identity


def preserve_identity(info: dict, identity: str | None) -> None:
    prior = (info.get("metadata") or {}).get("mac-signing-identity")
    if prior and prior != identity:
        raise ValueError("Cannot change the published Mac team's designated requirement")


def verify_advance(current: dict, metadata: dict, version: str, sha: str, preview: bool) -> None:
    if not current:
        return
    live_version = current["version"]
    if newer(live_version, version):
        raise ValueError(f"A newer release {live_version} is already published")
    prior_source = (metadata.get("metadata") or {}).get("source-sha")
    if version == live_version and prior_source and sha != prior_source:
        raise ValueError("This version is already published from a different commit")
    mac_urls = [entry["url"] for platform in MACS if (entry := current["platforms"].get(platform))]
    if (
        not preview
        and version == live_version
        and any(url.endswith("_universal-preview.app.tar.gz") for url in mac_urls)
    ):
        raise ValueError("Publish a higher version to migrate existing previews to Developer ID")
    if preview and any(not url.endswith("_universal-preview.app.tar.gz") for url in mac_urls):
        raise ValueError(
            "A Developer ID Mac update is live; publish a notarized release to advance"
        )


def publish_release(args: argparse.Namespace) -> None:
    bucket, version, directory = args.bucket, args.version, args.directory
    preview = bool(args.preview_dmgs)
    manifest = verify_release(directory, bucket, version, preview)
    identity = None if preview else signed_mac_identity(directory, manifest)
    identity_metadata = {"mac-signing-identity": identity} if identity else {}
    key = "desktop/latest.json"
    observed = storage_object(bucket, key)
    preserve_identity(observed, identity)
    # A signed download can already be public after a partially completed promotion.
    # Protect it even if the shared updater document still advertises a preview.
    for name in DMGS:
        signed_alias = storage_object(bucket, "desktop/" + name)
        if preview and str(signed_alias["generation"]) != "0":
            raise ValueError("A Developer ID Mac installer is live; publish a notarized release")
        preserve_identity(signed_alias, identity)
    generation = str(observed["generation"])
    current = storage_object(bucket, key, generation) if generation != "0" else {}
    verify_advance(current, observed, version, args.sha, preview)

    # Keep the usual versioned URLs. A retry can rebuild non-identical signed bytes after
    # an interrupted upload. Use a fresh immutable directory for that set of artifacts.
    files = sorted((directory / version).iterdir())
    prefix = "desktop/" + version
    existing = {f.name: storage_object(bucket, f"{prefix}/{f.name}") for f in files}
    if any(
        str(existing[f.name]["generation"]) != "0" and existing[f.name].get("md5Hash") != digest(f)
        for f in files
    ):
        prefix += "/" + args.run
        existing = {f.name: storage_object(bucket, f"{prefix}/{f.name}") for f in files}
    for file in files:
        put_immutable(bucket, f"{prefix}/{file.name}", file, existing[file.name])
    for entry in manifest["platforms"].values():
        name = entry["url"].rsplit("/", 1)[1]
        entry["url"] = f"https://storage.googleapis.com/{bucket}/{prefix}/{name}"

    # Observe alias generations inside the serialized release publication. Each upload
    # is conditional in case an external publisher updates the same object concurrently.
    aliases = ["Copilot-setup.exe"]
    if preview:
        publish_preview(bucket, args.preview_dmgs, args.sha, args.run, version)
    else:
        aliases.extend(DMGS)
        aliases.extend("previews/" + name for name in DMGS)
    for name in aliases:
        alias = "desktop/" + name
        info = storage_object(bucket, alias)
        preserve_identity(info, identity)
        prior = (info.get("metadata") or {}).get("release-version")
        if prior and newer(prior, version):
            raise ValueError(f"{alias} already points to {prior}")
        upload(
            bucket,
            alias,
            directory / Path(name).name,
            FRESH,
            str(info["generation"]),
            **{"release-version": version, "source-sha": args.sha},
            **(identity_metadata if name.endswith(".dmg") else {}),
            **({"preview-version": version} if name.startswith("previews/") else {}),
        )

    candidate = directory / "publish-latest.json"
    candidate.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    upload(
        bucket, key, candidate, FRESH, generation, **{"source-sha": args.sha}, **identity_metadata
    )
    print(f"Published {version} for Windows, Apple Silicon and Intel")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("release", "preview"))
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--preview-dmgs", type=Path)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--run", required=True, help="Actions run ID and attempt, e.g. 1234-2")
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.sha) or not re.fullmatch(
        r"[1-9][0-9]*-[1-9][0-9]*", args.run
    ):
        parser.error("Invalid Actions build or source commit")
    if parse_version(args.version) is None:
        parser.error("Invalid desktop version")
    if args.command == "preview":
        publish_preview(args.bucket, args.directory, args.sha, args.run, args.version)
    else:
        publish_release(args)


if __name__ == "__main__":
    main()
