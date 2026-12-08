import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import "./macos-bundle-checks.mjs";

const script = fileURLToPath(new URL("./release.mjs", import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "copilot-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = join(dir, "release.json");
  writeFileSync(cfg, JSON.stringify({ stage: "test", api_url: "https://example.com/api", gateway_url: "wss://example.com", update_url: "https://example.com/desktop/latest.json", updater_pubkey: "test" }));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, COPILOT_RELEASE_CONFIG: cfg } });
  return { dir, run };
}

test("Mac config selects DMG and app and signs updater archives for numbered versions", (t) => {
  const { dir, run } = fixture(t);
  for (const platform of ["darwin-aarch64", "darwin-x86_64", "darwin-universal", "windows-x86_64"]) {
    const out = join(dir, `${platform}.json`);
    const result = run("config", "--version", "1.2.3", "--platform", platform, "--out", out);
    assert.equal(result.status, 0, result.stderr);
    const cfg = JSON.parse(readFileSync(out));
    assert.deepEqual(cfg.bundle.targets, platform.startsWith("darwin") ? ["app", "dmg"] : ["nsis"]);
    assert.equal(cfg.bundle.createUpdaterArtifacts, true);
  }
  const out = join(dir, "preview.json");
  assert.equal(run("config", "--version", "0.0.0-ci", "--platform", "darwin-aarch64", "--preview", "--out", out).status, 0);
  assert.equal(JSON.parse(readFileSync(out)).bundle.createUpdaterArtifacts, false);
  assert.equal(run("config", "--version", "1.2.3", "--platform", "darwin-universal", "--preview", "--out", out).status, 0);
  const preview = JSON.parse(readFileSync(out));
  assert.equal(preview.bundle.createUpdaterArtifacts, true);
  assert.equal(preview.plugins.updater.requireSignedVersion, true);
  assert.notEqual(run("config", "--version", "1.2.3", "--platform", "typo", "--out", out).status, 0);
});

test("Windows release bundles CoRuby progress artwork and updates silently in the current user profile", (t) => {
  const { dir, run } = fixture(t);
  const out = join(dir, "windows.json");
  const result = run("config", "--version", "1.2.3", "--platform", "windows-x86_64", "--out", out);
  assert.equal(result.status, 0, result.stderr);
  const cfg = JSON.parse(readFileSync(out));
  // Quiet updates cannot request elevation: keep the installer per-user.
  assert.equal(cfg.bundle.windows.nsis.installMode, "currentUser");
  assert.equal(cfg.plugins.updater.windows.installMode, "quiet");
  assert.equal(cfg.plugins.updater.requireSignedVersion, true);

  const tauri = new URL("../src-tauri/", import.meta.url);
  const base = JSON.parse(readFileSync(new URL("tauri.conf.json", tauri), "utf8"));
  const windows = JSON.parse(readFileSync(new URL("tauri.windows.conf.json", tauri), "utf8"));
  const nsis = { ...windows.bundle.windows.nsis, ...cfg.bundle.windows.nsis };
  // Installed paths and the release manifest retain the original product identity.
  assert.equal(base.productName, "Copilot Desktop");
  assert.ok(base.bundle.icon.includes(nsis.installerIcon));
  assert.equal(nsis.uninstallerIcon, nsis.installerIcon);
  assert.equal(nsis.uninstallerHeaderImage, nsis.headerImage);
  const header = readFileSync(new URL(nsis.headerImage, tauri));
  assert.equal(header.toString("ascii", 0, 2), "BM");
  assert.equal(header.readInt32LE(18), 150);
  assert.equal(Math.abs(header.readInt32LE(22)), 57);
  assert.equal(header.readUInt16LE(28), 24);
  assert.ok(nsis.languages.includes("English"));
  for (const asset of [nsis.installerIcon, nsis.installerHooks, nsis.customLanguageFiles.English]) {
    assert.ok(readFileSync(new URL(asset, tauri)).length, asset);
  }
});

test("packages both Mac architectures and Windows, merging all signed updater entries", (t) => {
  const { dir, run } = fixture(t);
  const manifests = [];
  for (const platform of ["windows-x86_64", "darwin-aarch64", "darwin-x86_64"]) {
    const mac = platform.startsWith("darwin");
    const arch = platform.split("-")[1];
    const root = join(dir, platform);
    const bundle = join(root, mac ? "macos" : "nsis");
    mkdirSync(bundle, { recursive: true });
    const source = join(bundle, mac ? "Copilot Desktop.app.tar.gz" : "Copilot Desktop_1.2.3_x64-setup.exe");
    writeFileSync(source, platform);
    writeFileSync(`${source}.sig`, `signed-${platform}`);
    if (mac) {
      mkdirSync(join(root, "dmg"));
      writeFileSync(join(root, "dmg", `Copilot Desktop_1.2.3_${arch === "x86_64" ? "x64" : "aarch64"}.dmg`), "disk image");
    }
    const out = join(root, "out");
    const result = run("manifest", "--version", "1.2.3", "--platform", platform, "--bundle-dir", bundle, "--out", out);
    assert.equal(result.status, 0, result.stderr);
    const manifest = join(out, "latest.json");
    manifests.push(manifest);
    const entry = JSON.parse(readFileSync(manifest)).platforms[platform];
    assert.equal(entry.signature, `signed-${platform}`);
    assert.equal(readFileSync(join(out, "1.2.3", entry.url.split("/").at(-1)), "utf8"), platform);
    assert.ok(readFileSync(join(out, mac ? `Copilot-${arch}.dmg` : "Copilot-setup.exe")).length);
  }
  const out = join(dir, "latest.json");
  const result = run("merge", "--version", "1.2.3", "--out", out, ...manifests);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(Object.keys(JSON.parse(readFileSync(out)).platforms).length, 3);
  assert.notEqual(run("merge", "--version", "1.2.3", "--out", out, manifests[0], manifests[0]).status, 0);
  assert.notEqual(run("merge", "--version", "1.2.4", "--out", out, ...manifests).status, 0);
});

test("missing signature stops packaging", (t) => {
  const { dir, run } = fixture(t);
  writeFileSync(join(dir, "Copilot Desktop.app.tar.gz"), "unsigned");
  const result = run("manifest", "--version", "1.2.3", "--platform", "darwin-aarch64", "--bundle-dir", dir, "--out", join(dir, "out"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TAURI_SIGNING_PRIVATE_KEY/);
});

test("a Universal release serves the same signed updater and DMG to both Mac architectures", t => {
  const { dir, run } = fixture(t);
  const bundle = join(dir, "bundle/macos");
  mkdirSync(bundle, { recursive: true });
  mkdirSync(join(dir, "bundle/dmg"));
  writeFileSync(join(bundle, "Copilot Desktop.app.tar.gz"), "Universal updater");
  writeFileSync(join(bundle, "Copilot Desktop.app.tar.gz.sig"), "signed-universal");
  writeFileSync(join(dir, "bundle/dmg/Copilot Desktop_1.2.3_universal.dmg"), "Universal DMG");
  const out = join(dir, "out");
  const result = run("manifest", "--version", "1.2.3", "--platform", "darwin-universal", "--bundle-dir", bundle, "--out", out);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(out, "latest.json")));
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ["darwin-aarch64", "darwin-x86_64"]);
  assert.deepEqual(manifest.platforms["darwin-aarch64"], manifest.platforms["darwin-x86_64"]);
  assert.equal(manifest.platforms["darwin-aarch64"].signature, "signed-universal");
  assert.match(manifest.platforms["darwin-aarch64"].url, /Copilot-Desktop_1\.2\.3_universal\.app\.tar\.gz$/);
  for (const alias of ["universal", "aarch64", "x86_64"]) {
    assert.equal(readFileSync(join(out, `Copilot-${alias}.dmg`), "utf8"), "Universal DMG");
  }
  const windows = join(dir, "windows.json");
  writeFileSync(windows, JSON.stringify({ version: "1.2.3", platforms: { "windows-x86_64": { url: "https://example.com/windows.exe", signature: "signed-windows" } } }));
  const merged = join(dir, "merged.json");
  assert.equal(run("merge", "--version", "1.2.3", "--out", merged, windows, join(out, "latest.json")).status, 0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(merged)).platforms).sort(), ["darwin-aarch64", "darwin-x86_64", "windows-x86_64"]);
});

test("a numbered Universal preview stages only its signed update under a distinct URL for both Macs", t => {
  const { dir, run } = fixture(t);
  const archive = join(dir, "Copilot Desktop.app.tar.gz");
  const out = join(dir, "out");
  const pack = version => run("manifest", "--preview", "--version", version, "--platform", "darwin-universal", "--bundle-dir", dir, "--out", out);
  writeFileSync(archive, "ad-hoc signed Universal bundle");
  assert.notEqual(pack("1.2.3").status, 0);
  writeFileSync(`${archive}.sig`, "");
  assert.notEqual(pack("1.2.3").status, 0);
  writeFileSync(`${archive}.sig`, "signed-archive");
  assert.notEqual(pack("0.0.0-ci").status, 0);
  const result = pack("1.2.3");
  assert.equal(result.status, 0, result.stderr);
  const name = "Copilot-Desktop_1.2.3_universal-preview.app.tar.gz";
  const entry = { signature: "signed-archive", url: `https://example.com/desktop/1.2.3/${name}` };
  assert.deepEqual(JSON.parse(readFileSync(join(out, "latest.json"))).platforms, {
    "darwin-aarch64": entry, "darwin-x86_64": entry,
  });
  assert.equal(readFileSync(join(out, "1.2.3", name), "utf8"), "ad-hoc signed Universal bundle");
  assert.equal(readFileSync(join(out, "1.2.3", name + ".sig"), "utf8"), "signed-archive");
});
