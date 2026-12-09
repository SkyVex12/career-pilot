"""scripts/desktop_release.py: the release-on-merge decision of release-desktop.yml, run
against a throwaway git repository shaped like this one (a dry run of the workflow's logic)."""

import argparse
import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "desktop_release.py"
spec = importlib.util.spec_from_file_location("desktop_release", SCRIPT)
assert spec
assert spec.loader
dr = importlib.util.module_from_spec(spec)
sys.modules["desktop_release"] = dr
spec.loader.exec_module(dr)
publish_spec = importlib.util.spec_from_file_location(
    "publish_desktop", SCRIPT.with_name("publish_desktop.py")
)
assert publish_spec
assert publish_spec.loader
pub = importlib.util.module_from_spec(publish_spec)
publish_spec.loader.exec_module(pub)


class Repo:
    """A main branch with merge commits the way GitHub makes them."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "ci@example.com")
        self.git("config", "user.name", "CI")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "tag.gpgsign", "false")
        self.prs = 0

    def git(self, *args: str) -> str:
        return subprocess.run(
            ["git", *args], cwd=self.path, check=True, capture_output=True, text=True
        ).stdout.strip()

    def write(self, files: dict[str, str]) -> None:
        for name, text in files.items():
            p = self.path / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        self.git("add", "-A")

    def commit(self, message: str, files: dict[str, str]) -> str:
        self.write(files)
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def merge_pr(self, title: str, files: dict[str, str]) -> str:
        self.prs += 1
        branch = f"pr-{self.prs}"
        self.git("checkout", "-q", "-b", branch)
        self.commit(f"work for {title}", files)
        self.git("checkout", "-q", "main")
        self.git(
            "merge", "-q", "--no-ff", branch,
            "-m", f"Merge pull request #{self.prs} from SkyVex12/{branch}", "-m", title,
        )  # fmt: skip
        return self.git("rev-parse", "HEAD")

    def squash_pr(self, title: str, files: dict[str, str]) -> str:
        self.prs += 1
        return self.commit(f"{title} (#{self.prs})", files)

    def tag(self, name: str, ref: str = "HEAD") -> None:
        self.git("tag", name, ref)

    def plan(self, sha: str = "HEAD", **kw: str) -> Any:
        return dr.plan(dr.Git(self.path), sha, **kw)


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    r = Repo(tmp_path)
    r.commit("initial", {"apps/desktop/src/App.tsx": "v1", "apps/api/main.py": "v1"})
    r.tag("desktop-v0.1.0")
    return r


def test_mac_download_alias_only_advances_and_uses_gcs_generation(repo: Repo) -> None:
    first = repo.git("rev-parse", "HEAD").strip()
    second = repo.commit("update desktop", {"apps/desktop/src/App.tsx": "v2"})
    git = dr.Git(repo.path)
    latest = {
        "generation": "1846432000123456",
        "metadata": {"source-sha": second, "preview-version": "1.0.0"},
    }
    assert dr.preview_generation(git, {"generation": "0"}, first, "0.0.0-ci") == "0"
    assert dr.preview_generation(git, {"generation": "578"}, second, "1.0.0") == "578"
    assert dr.preview_generation(git, latest, first, "9.0.0") == "skip"
    assert dr.preview_generation(git, latest, second, "0.0.0-ci") == "skip"
    assert dr.preview_generation(git, latest, second, "1.0.0") == latest["generation"]
    assert dr.preview_generation(git, latest, second, "1.0.1") == latest["generation"]
    third = repo.commit("update desktop again", {"apps/desktop/src/App.tsx": "v3"})
    assert dr.preview_generation(git, latest, third, "0.0.0-ci") == "skip"
    assert dr.preview_generation(git, latest, third, "1.0.2") == latest["generation"]


def test_a_merge_that_changes_the_app_releases_the_next_patch(repo: Repo) -> None:
    sha = repo.merge_pr(
        "Overlay: scroll the whole conversation", {"apps/desktop/src/App.tsx": "v2"}
    )
    p = repo.plan()
    assert p.release
    assert p.create_tag
    assert (p.version, p.previous, p.sha) == ("0.1.1", "desktop-v0.1.0", sha)
    assert p.notes == "CoRuby 0.1.1\n\n- Overlay: scroll the whole conversation (#1)"
    assert "apps/desktop/src/App.tsx" in p.reason


@pytest.mark.parametrize(
    "files",
    [
        {"apps/api/main.py": "v2"},
        {"README.md": "docs", "ARCHITECTURE.md": "docs", "apps/desktop/README.md": "docs"},
        {"apps/desktop/tests/session.test.ts": "t", "apps/desktop/core/tests/gateway.rs": "t"},
        {"packages/protocol/python/copilot_protocol/models.py": "py"},
        {"infra/gcp/envs/stage0/main.tf": "tf", ".github/workflows/deploy.yml": "ci"},
        {
            ".github/workflows/desktop-macos.yml": "ci",
            ".github/workflows/release-desktop.yml": "ci",
            "scripts/ci_changes.py": "ci",
        },
    ],
    ids=["backend", "docs", "tests", "protocol-python", "infra", "ci"],
)
def test_backend_docs_and_tests_only_skip(repo: Repo, files: dict[str, str]) -> None:
    repo.merge_pr("Backend only", files)
    p = repo.plan()
    assert not p.release
    assert not p.create_tag
    assert p.reason == "nothing the app ships changed since desktop-v0.1.0"


@pytest.mark.parametrize(
    "path",
    [
        "packages/protocol/protocol.schema.json",
        "packages/protocol/rust/src/generated.rs",
        "packages/protocol/src/generated.ts",
        "apps/desktop/release.json",
        "apps/desktop/src-tauri/src/release.rs",
        "apps/desktop/core/src/net/close.rs",
        "Cargo.lock",
        "pnpm-lock.yaml",
    ],
)
def test_what_ships(path: str) -> None:
    assert dr.ships(path)


def test_changes_since_the_last_release_add_up(repo: Repo) -> None:
    # A desktop change whose release never happened (its deploy was replaced by a newer one),
    # then a backend-only merge: the second still releases, with both in the notes.
    repo.merge_pr("Desktop: new settings", {"apps/desktop/src/App.tsx": "v2"})
    repo.merge_pr("API: faster", {"apps/api/main.py": "v2"})
    repo.squash_pr("Protocol: a new close code", {"packages/protocol/protocol.schema.json": "{}"})
    p = repo.plan()
    assert p.release
    assert p.version == "0.1.1"
    assert p.notes.splitlines()[2:] == [
        "- Desktop: new settings (#1)",
        "- Protocol: a new close code (#3)",
    ]


def test_a_tag_pushed_by_hand_sets_the_base_and_the_numbering(repo: Repo) -> None:
    repo.merge_pr("Desktop: big change", {"apps/desktop/src/App.tsx": "v2"})
    repo.tag("desktop-v0.2.0")
    p = repo.plan(tag="desktop-v0.2.0")
    assert p.release
    assert not p.create_tag
    assert (p.version, p.previous) == ("0.2.0", "desktop-v0.1.0")
    assert "Desktop: big change (#1)" in p.notes
    # The next merge that changes the app: 0.2.1, from the hand-pushed tag.
    repo.merge_pr("Desktop: small fix", {"apps/desktop/src/App.tsx": "v3"})
    p = repo.plan()
    assert (p.version, p.previous) == ("0.2.1", "desktop-v0.2.0")
    assert p.notes == "CoRuby 0.2.1\n\n- Desktop: small fix (#2)"


def test_a_published_version_without_its_tag_is_not_reused(repo: Repo) -> None:
    # 0.1.1 was published but its tag push failed: the next release is 0.1.2.
    repo.merge_pr("Desktop", {"apps/desktop/src/App.tsx": "v2"})
    assert repo.plan(published_version="0.1.1").version == "0.1.2"
    assert repo.plan(published_version="0.0.9").version == "0.1.1"


def test_an_older_commit_is_never_released(repo: Repo) -> None:
    old = repo.merge_pr("Desktop", {"apps/desktop/src/App.tsx": "v2"})
    repo.merge_pr("Desktop again", {"apps/desktop/src/App.tsx": "v3"})
    repo.tag("desktop-v0.1.1")
    p = repo.plan(old)  # deploy.yml run by hand with an older SHA
    assert not p.release
    assert "is not newer than desktop-v0.1.1" in p.reason


def test_the_released_commit_itself_has_nothing_new(repo: Repo) -> None:
    assert not repo.plan().release


def test_commits_pushed_straight_to_main_are_listed_without_prs(repo: Repo) -> None:
    repo.commit("Desktop: hotfix the hotkey", {"apps/desktop/src/App.tsx": "v2"})
    assert repo.plan().notes == "CoRuby 0.1.1\n\n- Desktop: hotfix the hotkey"


def test_versions() -> None:
    assert dr.next_patch(["desktop-v0.1.0", "desktop-v0.1.10", "desktop-v0.1.9"]) == "0.1.11"
    assert dr.next_patch(["desktop-v0.2.0-rc.1", "desktop-v0.1.4"]) == "0.2.0"
    assert dr.next_patch([]) == "0.1.0"
    assert dr.newer("0.1.10", "0.1.9")
    assert not dr.newer("0.1.0", "0.1.0")
    assert dr.newer("0.2.0", "0.2.0-rc.2")
    assert dr.newer("0.2.0-rc.10", "0.2.0-rc.9")
    assert dr.parse_version("desktop-v1.2") is None


def test_github_output_and_cli(repo: Repo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo.merge_pr("Desktop: multi\nline", {"apps/desktop/src/App.tsx": "v2"})
    out = tmp_path / "out.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    assert dr.main(["plan", "--sha", "HEAD", "--repo", str(repo.path), "--github-output"]) == 0
    text = out.read_text(encoding="utf-8")
    assert "release<<EOF_" in text
    assert "\ntrue\n" in text
    assert "\n0.1.1\n" in text
    assert dr.main(["newer", "0.1.1", "0.1.0"]) == 0
    assert dr.main(["newer", "0.1.0", "0.1.1"]) == 1


def test_repaired_published_tag_prevents_a_duplicate_release(repo: Repo) -> None:
    released = repo.merge_pr("Desktop update", {"apps/desktop/src/App.tsx": "v2"})
    # Publication succeeded, but the old workflow skipped its tagging job.
    repo.merge_pr("CI only", {".github/workflows/release-desktop.yml": "fixed"})
    assert repo.plan(published_version="0.1.1").release
    repo.tag("desktop-v0.1.1", released)
    p = repo.plan(published_version="0.1.1")
    assert not p.release
    assert p.previous == "desktop-v0.1.1"
    # Actual application changes must still produce the next version.
    repo.merge_pr("Next desktop update", {"apps/desktop/src/App.tsx": "v3"})
    assert repo.plan(published_version="0.1.1").version == "0.1.2"


def staged_update(directory: Path, *, preview: bool) -> argparse.Namespace:
    version, bucket = "1.2.3", "releases"
    dest = directory / version
    dest.mkdir()
    windows = f"Copilot-Desktop_{version}_x64-setup.exe"
    kind = "universal-preview" if preview else "universal"
    mac = f"Copilot-Desktop_{version}_{kind}.app.tar.gz"
    platforms = {}
    for arch, name in ((pub.WINDOWS, windows), (pub.MACS[0], mac), (pub.MACS[1], mac)):
        (dest / name).write_bytes(name.encode())
        (dest / (name + ".sig")).write_text(name + "-signature")
        platforms[arch] = {
            "signature": name + "-signature",
            "url": f"https://storage.googleapis.com/{bucket}/desktop/{version}/{name}",
        }
    (directory / "latest.json").write_text(json.dumps({"version": version, "platforms": platforms}))
    (directory / "Copilot-setup.exe").write_bytes((dest / windows).read_bytes())
    for name in pub.DMGS:
        (directory / name).write_bytes(b"universal disk image")
    if not preview:
        dmg = b"universal disk image"
        (dest / f"Copilot-Desktop_{version}_universal.dmg").write_bytes(dmg)
        (directory / "mac-release-identity.json").write_text(
            json.dumps(
                {
                    "identity": "A123456789." + "1" * 64,
                    "dmgSha256": hashlib.sha256(dmg).hexdigest(),
                    "updaterSha256": hashlib.sha256((dest / mac).read_bytes()).hexdigest(),
                }
            )
        )
    return argparse.Namespace(
        bucket=bucket,
        directory=directory,
        version=version,
        preview_dmgs=directory if preview else None,
        sha="a" * 40,
        run="123-1",
    )


class ReleaseBucket:
    def __init__(self) -> None:
        self.info: dict[str, dict] = {}
        self.data: dict[str, bytes] = {}
        self.writes: list[str] = []

    def read(self, bucket: str, key: str, generation: str | None = None) -> dict:
        assert bucket == "releases"
        if generation:
            assert generation == self.info[key]["generation"]
            return json.loads(self.data[key])
        return self.info.get(key, {"generation": "0"})

    def write(
        self, bucket: str, key: str, file: Path, cache: str, generation: str, **metadata: str
    ) -> None:
        assert self.read(bucket, key)["generation"] == generation
        self.writes.append(key)
        self.data[key] = file.read_bytes()
        self.info[key] = {
            "generation": str(len(self.writes)),
            "md5Hash": pub.digest(file),
            "metadata": metadata,
        }


@pytest.mark.parametrize("preview", [True, False])
def test_publish_writes_one_complete_manifest_last(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, preview: bool
) -> None:
    args = staged_update(tmp_path, preview=preview)
    bucket = ReleaseBucket()
    monkeypatch.setattr(pub, "storage_object", bucket.read)
    monkeypatch.setattr(pub, "upload", bucket.write)
    pub.publish_release(args)
    assert bucket.writes[-1] == "desktop/latest.json"
    result = json.loads(bucket.data[bucket.writes[-1]])
    assert result["platforms"][pub.MACS[0]] == result["platforms"][pub.MACS[1]]
    assert set(result["platforms"]) == {pub.WINDOWS, *pub.MACS}
    for entry in result["platforms"].values():
        path = entry["url"].removeprefix("https://storage.googleapis.com/releases/")
        assert bucket.data[path]
        assert bucket.data[path + ".sig"].decode() == entry["signature"]
    assert "desktop/Copilot-setup.exe" in bucket.data
    for name in pub.DMGS:
        assert ("desktop/" + name in bucket.data) is (not preview)
        assert bucket.data["desktop/previews/" + name] == b"universal disk image"


def test_official_promotion_protects_public_downloads_updates_and_legacy_links(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    official = tmp_path / "release"
    official.mkdir()
    args = staged_update(official, preview=False)
    bucket = ReleaseBucket()
    monkeypatch.setattr(pub, "storage_object", bucket.read)
    monkeypatch.setattr(pub, "upload", bucket.write)
    pub.publish_release(args)
    identity = json.loads((official / "mac-release-identity.json").read_text())["identity"]
    for key in ["desktop/latest.json", *(f"desktop/previews/{name}" for name in pub.DMGS)]:
        assert bucket.info[key]["metadata"]["mac-signing-identity"] == identity
    preview = tmp_path / "preview"
    preview.mkdir()
    preview_args = staged_update(preview, preview=True)
    before = dict(bucket.data)
    (preview / pub.DMGS[0]).write_bytes(b"an unsigned preview")
    # CI previews keep immutable URLs; an old marketing link retains the official DMG.
    pub.publish_preview(args.bucket, preview, "b" * 40, "456-1", "0.0.0-ci")
    assert all(bucket.data[k] == data for k, data in before.items())
    assert bucket.data[f"desktop/previews/{'b' * 40}/456-1/{pub.DMGS[0]}"] == b"an unsigned preview"
    with pytest.raises(ValueError, match=r"designated requirement|notarized"):
        pub.publish_release(preview_args)
    # A previously signed installer also survives a failed promotion of the updater manifest.
    del bucket.info["desktop/latest.json"]
    with pytest.raises(ValueError, match="notarized"):
        pub.publish_release(preview_args)
    path = official / "mac-release-identity.json"
    receipt = json.loads(path.read_text())
    receipt["identity"] = "B123456789." + "1" * 64
    path.write_text(json.dumps(receipt))
    with pytest.raises(ValueError, match="designated requirement"):
        pub.publish_release(args)


def test_rejects_an_updater_or_dmg_swapped_after_signature_checks(tmp_path: Path) -> None:
    args = staged_update(tmp_path, preview=False)
    manifest = pub.verify_release(tmp_path, args.bucket, args.version, False)
    archive = tmp_path / args.version / manifest["platforms"][pub.MACS[0]]["url"].rsplit("/", 1)[1]
    for file in [archive, tmp_path / pub.DMGS[0]]:
        original = file.read_bytes()
        file.write_bytes(b"a different artifact")
        with pytest.raises(ValueError, match="differs from the verified"):
            pub.signed_mac_identity(tmp_path, manifest)
        file.write_bytes(original)


def test_interrupted_upload_keeps_prior_signed_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    args = staged_update(tmp_path, preview=False)
    bucket = ReleaseBucket()
    monkeypatch.setattr(pub, "storage_object", bucket.read)
    monkeypatch.setattr(pub, "upload", bucket.write)
    name = f"Copilot-Desktop_{args.version}_x64-setup.exe"
    old = tmp_path / "partial"
    old.write_bytes(b"earlier signed build")
    key = f"desktop/{args.version}/{name}"
    bucket.write(args.bucket, key, old, pub.IMMUTABLE, "0")
    pub.publish_release(args)
    assert bucket.data[key] == old.read_bytes()
    live = json.loads(bucket.data["desktop/latest.json"])
    assert live["platforms"][pub.WINDOWS]["url"].endswith(f"/{args.run}/{name}")


def test_release_rejects_downgrade_and_missing_platform_before_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    args = staged_update(tmp_path, preview=True)
    manifest = json.loads((tmp_path / "latest.json").read_text())
    pub.verify_advance(
        {"version": "1.2.2", "platforms": {pub.WINDOWS: {}}}, {}, args.version, args.sha, True
    )
    with pytest.raises(ValueError, match="newer"):
        pub.verify_advance({**manifest, "version": "1.2.4"}, {}, args.version, args.sha, True)
    with pytest.raises(ValueError, match="different commit"):
        pub.verify_advance(
            manifest, {"metadata": {"source-sha": "b" * 40}}, args.version, args.sha, True
        )
    with pytest.raises(ValueError, match="higher version"):
        pub.verify_advance(manifest, {}, args.version, args.sha, False)
    manifest["platforms"][pub.MACS[0]]["url"] = "https://example.com/CoRuby_universal.app.tar.gz"
    with pytest.raises(ValueError, match="notarized"):
        pub.verify_advance(manifest, {}, args.version, args.sha, True)
    del manifest["platforms"][pub.MACS[0]]
    (tmp_path / "latest.json").write_text(json.dumps(manifest))
    monkeypatch.setattr(
        pub, "storage_object", lambda *_: pytest.fail("unverified release accessed storage")
    )
    with pytest.raises(ValueError, match="Apple Silicon"):
        pub.publish_release(args)


def test_concurrent_publication_cannot_replace_the_winning_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    args = staged_update(tmp_path, preview=False)
    bucket = ReleaseBucket()
    key = "desktop/latest.json"
    winner = {"version": "2.0.0", "platforms": {pub.WINDOWS: {"url": "newer-release"}}}

    def upload(
        bucket_name: str, dest: str, file: Path, cache: str, generation: str, **metadata: str
    ) -> None:
        if dest == key:
            # Another publisher completes after this publisher's initial version check.
            assert generation == "0"
            bucket.info[key] = {"generation": "98"}
            bucket.data[key] = json.dumps(winner).encode()
            raise subprocess.CalledProcessError(1, "gcloud", stderr="412 Precondition Failed")
        bucket.write(bucket_name, dest, file, cache, generation, **metadata)

    monkeypatch.setattr(pub, "storage_object", bucket.read)
    monkeypatch.setattr(pub, "upload", upload)
    with pytest.raises(subprocess.CalledProcessError):
        pub.publish_release(args)
    assert key not in bucket.writes
    assert json.loads(bucket.data[key]) == winner
