use super::{AgentLaunch, ApprovalEdit, HubState, Profile, available, change, main_window, read, root, view};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
#[derive(Clone, Deserialize)]
struct Package {
    package: String,
    #[serde(default)]
    args: Vec<String>,
}
#[derive(Clone, Deserialize)]
struct Artifact {
    archive: String,
    cmd: String,
    sha256: String,
    #[serde(default)]
    args: Vec<String>,
}
#[derive(Clone, Deserialize)]
struct Entry {
    id: String,
    name: String,
    version: String,
    website: String,
    npm: Option<Package>,
    #[serde(default)]
    binary: BTreeMap<String, Artifact>,
}
#[derive(Serialize)]
pub(crate) struct CatalogItem<'a> {
    id: &'a str,
    name: &'a str,
    version: &'a str,
    method: &'a str,
    source: &'a str,
}
static ITEMS: LazyLock<Vec<Entry>> =
    LazyLock::new(|| serde_json::from_str(include_str!("catalog.json")).expect("bundled ACP catalog"));
static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_EXPANDED: u64 = 900 * 1024 * 1024;
fn target() -> String {
    let os = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    format!("{os}-{}", std::env::consts::ARCH)
}
fn entry(id: &str) -> Result<&'static Entry, String> {
    ITEMS.iter().find(|e| e.id == id).ok_or_else(|| "Unknown catalog agent.".into())
}
fn canonical_id(id: &str) -> &str {
    if id == "opencode-v2" { "opencode" } else { id }
}

pub(super) fn launch_available(launch: &AgentLaunch, catalog_id: Option<&str>) -> bool {
    if !available(&launch.program) {
        return false;
    }
    let Some(first) = launch.args.first().map(Path::new) else { return true };
    // Managed npm installations launch Node with an absolute entry point in node_modules.
    // User-supplied arguments and the pinned native binaries have different lifecycles.
    let npm_script = first.is_absolute()
        && first.ancestors().any(|dir| dir.ends_with("node_modules"))
        && catalog_id.and_then(|id| entry(id).ok()).is_some_and(|item| item.npm.is_some());
    !npm_script || first.is_file()
}

pub(super) fn require_manual_entry(id: &str) -> Result<(), String> {
    let item = entry(id)?;
    if item.binary.contains_key(&target()) || item.npm.is_some() {
        return Err("Install this agent from the catalog.".into());
    }
    Ok(())
}
#[tauri::command]
pub(crate) fn agent_hub_catalog(window: WebviewWindow) -> Result<Vec<CatalogItem<'static>>, String> {
    main_window(&window)?;
    let platform = target();
    Ok(ITEMS
        .iter()
        .map(|e| CatalogItem {
            id: &e.id,
            name: &e.name,
            version: &e.version,
            method: if e.binary.contains_key(&platform) {
                "binary"
            } else if e.npm.is_some() {
                "npm"
            } else {
                "manual"
            },
            source: &e.website,
        })
        .collect())
}
#[tauri::command]
pub(crate) fn agent_hub_open_guide(window: WebviewWindow, app: AppHandle, id: String) -> Result<(), String> {
    main_window(&window)?;
    let url = match id.as_str() {
        "codex" => "https://developers.openai.com/codex/cli/",
        "claude" => "https://code.claude.com/docs/en/setup",
        v => &entry(v)?.website,
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open the agent’s installation guide.".into())
}
fn local_path(value: &str) -> Result<PathBuf, String> {
    let normalized = value.replace('\\', "/");
    let invalid = || "The archive contains an unsafe path.".to_string();
    if normalized.starts_with('/') {
        return Err(invalid());
    }
    let mut path = PathBuf::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".."
            || part.ends_with([' ', '.'])
            || part.chars().any(|ch| ch.is_control() || ":*?\"<>|".contains(ch))
        {
            return Err(invalid());
        }
        // Windows applies DOS aliases even with extensions, including superscript device digits.
        let stem = part.split('.').next().unwrap_or(part).trim_end().to_ascii_uppercase();
        let device_number = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"));
        if matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$")
            || device_number.is_some_and(|n| {
                matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            })
        {
            return Err(invalid());
        }
        path.push(part);
    }
    if path.as_os_str().is_empty() {
        return Err(invalid());
    }
    Ok(path)
}
fn unpack_file(
    base: &Path,
    name: &str,
    mode: u32,
    source: &mut impl Read,
    budget: &mut u64,
) -> Result<(), String> {
    let path = base.join(local_path(name)?);
    let parent = path.parent().ok_or("Invalid archive path.")?;
    std::fs::create_dir_all(parent).map_err(|_| "Could not create agent directories.")?;
    let mut out = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&path)
        .map_err(|_| "Could not create a unique agent file.")?;
    let copied =
        std::io::copy(&mut source.take(*budget + 1), &mut out).map_err(|_| "Could not unpack the agent.")?;
    *budget = budget.checked_sub(copied).ok_or("The expanded agent exceeds the installation size limit.")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if mode & 0o111 != 0 {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .map_err(|_| "Could not apply executable permissions.")?;
        }
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}
fn unpack(archive: std::fs::File, spec: &Artifact, base: &Path) -> Result<AgentLaunch, String> {
    let mut budget = MAX_EXPANDED;
    if spec.archive.ends_with(".zip") {
        let mut zip = zip::ZipArchive::new(archive).map_err(|_| "Could not open the ZIP archive.")?;
        if zip.len() > 40_000 {
            return Err("The agent contains too many files.".into());
        }
        for i in 0..zip.len() {
            let mut file = zip.by_index(i).map_err(|_| "Invalid ZIP entry.")?;
            if file.is_dir() || file.is_symlink() {
                continue;
            }
            let name = file.name().to_owned();
            let mode = file.unix_mode().unwrap_or(0);
            unpack_file(base, &name, mode, &mut file, &mut budget)?;
        }
    } else {
        let mut archive = tar::Archive::new(
            flate2::read::GzDecoder::new(archive).take(MAX_EXPANDED + 40_000 * 1024 + 1024),
        );
        for (i, entry) in archive.entries().map_err(|_| "Could not open the agent archive.")?.enumerate() {
            if i >= 40_000 {
                return Err("The agent contains too many files.".into());
            }
            let mut file = entry.map_err(|_| "Invalid archive entry.")?;
            if !file.header().entry_type().is_file() {
                continue;
            }
            let name = file.path().map_err(|_| "Invalid archive path.")?.to_string_lossy().into_owned();
            let mode = file.header().mode().unwrap_or(0);
            unpack_file(base, &name, mode, &mut file, &mut budget)?;
        }
    }
    let program = base.join(local_path(&spec.cmd)?);
    if !available(&program) {
        return Err("The published executable is missing. Open the provider’s installation guide.".into());
    }
    Ok(AgentLaunch { program, args: spec.args.clone() })
}
async fn install_binary(spec: Artifact, base: PathBuf) -> Result<AgentLaunch, String> {
    let http = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(150))
        .build()
        .map_err(|_| "Could not initialize download.")?;
    let mut res = http
        .get(&spec.archive)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Could not download the agent. Check your connection or use the provider guide.")?;
    if res.content_length().is_some_and(|n| n > MAX_ARCHIVE) {
        return Err("This agent exceeds the download size limit.".into());
    }
    let mut tmp = tempfile::tempfile().map_err(|_| "Could not create a temporary archive.")?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    while let Some(bytes) = res.chunk().await.map_err(|_| "The download was interrupted.")? {
        size += bytes.len() as u64;
        if size > MAX_ARCHIVE {
            return Err("This agent exceeds the download size limit.".into());
        }
        hash.update(&bytes);
        tmp.write_all(&bytes).map_err(|_| "Could not save the download.")?;
    }
    if format!("{:x}", hash.finalize()) != spec.sha256 {
        return Err("The agent download did not match its published checksum.".into());
    }
    tmp.rewind().map_err(|_| "Could not open the downloaded file.")?;
    tokio::task::spawn_blocking(move || unpack(tmp, &spec, &base))
        .await
        .map_err(|_| "Agent extraction stopped.")?
}

fn node_and_npm() -> Result<(PathBuf, PathBuf), String> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&path).filter(|p| p.is_absolute()).collect();
    #[cfg(unix)]
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"].map(PathBuf::from));
    #[cfg(windows)]
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        dirs.push(PathBuf::from(program_files).join("nodejs"));
    }
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = dirs
        .iter()
        .map(|dir| dir.join(node_name))
        .find(|path| available(path))
        .ok_or("Install Node.js with npm on this laptop to install this agent.")?;
    let node = node.canonicalize().map_err(|_| "Could not open the local Node.js installation.")?;
    // npm.cmd and shell shims cannot launch an agent over a native stdio pipe.
    // Find npm's JavaScript entry point in official Node, OS package, and Homebrew layouts.
    let mut candidates = Vec::new();
    if let Some(bin) = node.parent() {
        candidates.extend([
            bin.join("node_modules/npm/bin/npm-cli.js"),
            bin.join("../lib/node_modules/npm/bin/npm-cli.js"),
            bin.join("../share/nodejs/npm/bin/npm-cli.js"),
        ]);
    }
    candidates.extend(dirs.iter().map(|dir| dir.join("npm")));
    let npm = candidates
        .into_iter()
        .filter_map(|p| p.canonicalize().ok())
        .find(|p| p.is_file() && p.ends_with("npm/bin/npm-cli.js"))
        .ok_or("Install npm alongside Node.js on this laptop, then retry.")?;
    // Node cannot load its main module from a verbatim Win32 drive path.
    Ok((dunce::simplified(&node).to_owned(), dunce::simplified(&npm).to_owned()))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum NpmBins {
    Single(String),
    Named(BTreeMap<String, String>),
}

#[derive(Deserialize)]
struct InstalledPackage {
    name: String,
    version: String,
    bin: NpmBins,
}

fn npm_launch(base: &Path, spec: &Package, node: &Path) -> Result<AgentLaunch, String> {
    let (name, version) = spec.package.rsplit_once('@').ok_or("Missing pinned npm version.")?;
    let directory = base
        .join("node_modules")
        .join(local_path(name)?)
        .canonicalize()
        .map_err(|_| "npm did not install the requested package.")?;
    let root = base.canonicalize().map_err(|_| "Could not open the private install directory.")?;
    if !directory.starts_with(&root) {
        return Err("The npm package resolves outside its install directory.".into());
    }
    let metadata =
        std::fs::read(directory.join("package.json")).map_err(|_| "Missing npm package metadata.")?;
    let installed: InstalledPackage = serde_json::from_slice(&metadata)
        .map_err(|_| "The npm package did not publish a supported command.")?;
    if installed.name != name || installed.version != version {
        return Err("npm installed a different package or version from the catalog entry.".into());
    }
    let bin = match installed.bin {
        NpmBins::Single(path) => path,
        NpmBins::Named(bins) => {
            let short_name = name.rsplit('/').next().unwrap_or(name);
            bins.get(short_name)
                .or_else(|| {
                    let first = bins.values().next()?;
                    bins.values().all(|v| v == first).then_some(first)
                })
                .cloned()
                .ok_or("The published package has no unambiguous agent command.")?
        }
    };
    let executable = directory
        .join(local_path(&bin)?)
        .canonicalize()
        .map_err(|_| "The npm agent command is missing. Use the provider's installation guide.")?;
    if !executable.starts_with(&directory) || !executable.is_file() {
        return Err("The published agent command resolves outside its npm package.".into());
    }
    let mut header = [0u8; 256];
    let read = std::fs::File::open(&executable)
        .and_then(|mut f| f.read(&mut header))
        .map_err(|_| "Could not open the package's agent command.")?;
    let head = &header[..read];
    let extension = executable.extension().and_then(|e| e.to_str()).unwrap_or("");
    let node_shebang = head.starts_with(b"#!")
        && String::from_utf8_lossy(head)
            .lines()
            .next()
            .unwrap_or_default()
            .split_ascii_whitespace()
            .any(|word| word.trim_start_matches("#!").rsplit('/').next() == Some("node"));
    if matches!(extension, "js" | "cjs" | "mjs") || node_shebang {
        let script = dunce::simplified(&executable)
            .to_str()
            .ok_or("Choose an installation path representable as text.")?;
        let mut args = vec![script.to_owned()];
        args.extend(spec.args.iter().cloned());
        return Ok(AgentLaunch { program: node.to_owned(), args });
    }
    if !head.starts_with(b"#!") && available(&executable) {
        return Ok(AgentLaunch { program: executable, args: spec.args.clone() });
    }
    Err("This package needs a different launcher. Open the provider's installation guide.".into())
}

async fn install_npm(spec: &Package, base: &Path) -> Result<AgentLaunch, String> {
    let (node, npm) = node_and_npm()?;
    let base = dunce::simplified(base);
    std::fs::write(base.join("package.json"), r#"{"private":true}"#)
        .map_err(|_| "Could not create a private npm project.")?;
    let mut command = tokio::process::Command::new(&node);
    command
        .arg(npm)
        .arg("install")
        .arg("--prefix")
        .arg(base)
        .args(["--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", "--", &spec.package])
        .current_dir(base)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let status = tokio::time::timeout(Duration::from_secs(300), command.status())
        .await
        .map_err(|_| "The package installation timed out. Check your connection and retry.")?
        .map_err(|_| "Could not start the local npm installer.")?;
    if !status.success() {
        return Err("npm could not install the pinned package. Check your connection or open the provider's installation guide.".into());
    }
    npm_launch(base, spec, &node)
}

#[tauri::command]
pub(crate) async fn agent_hub_install(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
) -> Result<HubState, String> {
    main_window(&window)?;
    let item = entry(&id)?;
    let _guard = INSTALL.lock().await;
    let dir = root(&app)?;
    let registry = read(&dir)?;
    let binary = item.binary.get(&target());
    let same_entry = |p: &Profile| p.catalog_id.as_deref().map(canonical_id) == Some(canonical_id(&item.id));
    if registry.profiles.iter().any(|p| same_entry(p) && launch_available(&p.launch, p.catalog_id.as_deref()))
    {
        return Ok(view(registry));
    }
    let packages = dir.join("packages");
    std::fs::create_dir_all(&packages).map_err(|_| "Could not create the local agent packages folder.")?;
    let install = tempfile::Builder::new()
        .prefix(&format!("{}-", item.id))
        .tempdir_in(&packages)
        .map_err(|_| "Could not prepare a private agent install folder.")?;
    let launch = if let Some(binary) = binary {
        install_binary(binary.clone(), install.path().to_path_buf()).await?
    } else if let Some(npm) = &item.npm {
        install_npm(npm, install.path()).await?
    } else {
        return Err("Open this provider's guide to install an executable for this computer.".into());
    };
    let state = change(&app, |registry| {
        let approval = if let Some(existing) = registry.profiles.iter_mut().find(|p| same_entry(p)) {
            let approval = ApprovalEdit::approve(&existing.id, &launch)?;
            existing.launch = launch;
            approval
        } else {
            let profile_id = uuid::Uuid::now_v7().to_string();
            let approval = ApprovalEdit::approve(&profile_id, &launch)?;
            registry.profiles.push(Profile {
                id: profile_id,
                name: item.name.clone(),
                launch,
                catalog_id: Some(id),
            });
            approval
        };
        Ok(Some(approval))
    })?;
    // Keep package files only once the profile has been persisted.
    let _ = install.keep();
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_paths_stay_relative_and_portable() {
        for unsafe_name in [
            "../agent",
            "files\\..\\run.exe",
            "/bin/file",
            "C:\\Windows",
            "run.exe:stream",
            "a/nul.log",
            "lPt9",
            "COM¹.txt",
            "AUX .out",
            "file.",
            "file ",
            "x/conout$",
            "\\\\host\\a",
        ] {
            assert!(local_path(unsafe_name).is_err(), "{unsafe_name}");
        }
        assert_eq!(
            local_path("./goose-package\\goose.exe").unwrap(),
            Path::new("goose-package").join("goose.exe")
        );
    }

    #[test]
    fn a_managed_npm_install_requires_its_script_without_interpreting_custom_profile_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let package = dir.path().join("node_modules").join("agent");
        std::fs::create_dir_all(&package).unwrap();
        let script = package.join("cli.cjs");
        let launch = AgentLaunch {
            program: std::env::current_exe().unwrap(),
            args: vec![script.to_str().unwrap().to_owned()],
        };
        std::fs::write(&script, "").unwrap();
        assert!(launch_available(&launch, Some("pi-acp")));
        std::fs::remove_file(script).unwrap();
        assert!(!launch_available(&launch, Some("pi-acp")));
        assert!(launch_available(&launch, None));
        assert!(launch_available(&launch, Some("auggie")));
        assert_eq!(canonical_id("opencode"), canonical_id("opencode-v2"));
        assert_ne!(canonical_id("kimi"), canonical_id("kimi-code"));
    }

    #[test]
    fn registry_describes_pinned_release_artifacts() {
        let mut ids = std::collections::HashSet::new();
        for item in ITEMS.iter() {
            assert!(ids.insert(&item.id));
            assert!(item.id.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-'));
            assert!(item.website.starts_with("https://"));
            if let Some(npm) = &item.npm {
                let (name, version) = npm.package.rsplit_once('@').unwrap();
                assert!(!name.is_empty() && local_path(name).is_ok());
                assert_eq!(version, item.version, "{}", item.id);
                assert!(semver::Version::parse(version).is_ok());
            }
            for artifact in item.binary.values() {
                assert!(
                    artifact.archive.starts_with("https://")
                        && (artifact.archive.ends_with(".zip") || artifact.archive.ends_with(".tar.gz"))
                );
                assert_eq!(artifact.sha256.len(), 64);
                assert!(artifact.sha256.bytes().all(|ch| ch.is_ascii_hexdigit()));
                assert!(local_path(&artifact.cmd).is_ok());
            }
        }
    }

    #[test]
    fn pinned_npm_manifest_validates_version_and_resolves_file_without_a_shell() {
        let work = tempfile::tempdir().unwrap();
        let package = work.path().join("node_modules/@demo/agent");
        std::fs::create_dir_all(&package).unwrap();
        let spec = Package { package: "@demo/agent@1.2.3".into(), args: vec!["--acp".into()] };
        let node = Path::new("node");
        let metadata = |version: &str, bin: serde_json::Value| {
            let data = serde_json::json!({"name":"@demo/agent","version":version,"bin":bin});
            std::fs::write(package.join("package.json"), data.to_string()).unwrap();
        };
        std::fs::write(package.join("agent.cjs"), "").unwrap();
        metadata("1.2.3", serde_json::json!({"other":"optional.js", "agent":"./agent.cjs"}));
        let launch = npm_launch(work.path(), &spec, node).unwrap();
        assert_eq!(launch.program, node);
        assert_eq!(
            Path::new(&launch.args[0]).canonicalize().unwrap(),
            package.join("agent.cjs").canonicalize().unwrap()
        );
        assert_eq!(launch.args[1], "--acp");
        metadata("1.2.2", serde_json::json!("agent.cjs"));
        assert!(npm_launch(work.path(), &spec, node).is_err());
        metadata("1.2.3", serde_json::json!({"a":"one.js","b":"two.js"}));
        assert!(npm_launch(work.path(), &spec, node).is_err());
        metadata("1.2.3", serde_json::json!("../../outside.js"));
        assert!(npm_launch(work.path(), &spec, node).is_err());
    }

    #[tokio::test]
    #[ignore = "downloads pinned public release artifacts and installs npm dependencies"]
    async fn install_published_binary_and_npm_into_private_workspace() {
        let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../target");
        std::fs::create_dir_all(&target).unwrap();
        let work = tempfile::tempdir_in(target.canonicalize().unwrap()).unwrap();
        let binary = entry("amp-acp")
            .unwrap()
            .binary
            .get(&super::target())
            .expect("published test binary for this platform");
        let launch = install_binary(binary.clone(), work.path().to_owned()).await.unwrap();
        assert!(available(&launch.program));
        let private = work.path().join("npm");
        std::fs::create_dir(&private).unwrap();
        let spec = entry("pi-acp").unwrap().npm.as_ref().unwrap();
        let launch = install_npm(spec, &private).await.unwrap();
        assert!(available(&launch.program));
        assert!(Path::new(&launch.args[0]).is_file());
    }
}
