use super::context;
use serde_json::{Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

// A binary inside the granted project is project data, not an installed tool.
fn executable(name: &str, root: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> =
        std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    #[cfg(unix)]
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    #[cfg(windows)]
    if let Some(p) = std::env::var_os("ProgramFiles") {
        let p = PathBuf::from(p);
        dirs.extend([p.join("Git/cmd"), p.join("GitHub CLI")]);
    }
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    dirs.into_iter()
        .filter(|p| p.is_absolute() && !p.starts_with(root))
        .filter_map(|p| p.join(&file).canonicalize().ok())
        .find(|p| p.is_file() && !p.starts_with(root))
}

async fn run(mut cmd: Command, args: &[&str]) -> Result<(bool, String), String> {
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Couldn't start the repository tool.")?;
    tokio::time::timeout(Duration::from_secs(12), async {
        let mut buf = Vec::new();
        let mut output = child.stdout.take().ok_or("Repository output is unavailable.")?.take(256 * 1024 + 1);
        output.read_to_end(&mut buf).await.map_err(|_| "Couldn't read repository information.")?;
        if buf.len() > 256 * 1024 {
            return Err("Repository output exceeded the limit. Narrow the request.".into());
        }
        let status = child.wait().await.map_err(|_| "The repository tool did not finish.")?;
        Ok((status.success(), String::from_utf8_lossy(&buf).trim().to_owned()))
    })
    .await
    .map_err(|_| "The repository lookup timed out.".to_owned())?
}

fn git(root: &Path) -> Result<Command, String> {
    context::check_granted_folder(root).map_err(|_| "The selected project folder is unavailable.")?;
    let mut cmd = Command::new(
        executable("git", root).ok_or("Install Git on the project computer to inspect this checkout.")?,
    );
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.current_dir(root)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "protocol.allow=never",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "log.showSignature=false",
        ])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "");
    Ok(cmd)
}

const UNSAFE_LAYOUT: &str = "Git could not verify that this checkout owns its repository metadata.";

// Check metadata without following symbolic links or Windows directory junctions.
fn plain_metadata(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_file() || meta.is_dir()
}

fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>, String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if plain_metadata(&meta) => Ok(Some(meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err(UNSAFE_LAYOUT.into()),
    }
}

// Enumerate metadata entries only. Packed objects are normally a handful of files.
// A large, loose or unusual store must not make a meeting wait indefinitely.
fn verify_git_tree(
    path: PathBuf,
    remaining: &mut usize,
    deadline: std::time::Instant,
) -> Result<bool, String> {
    let Some(meta) = metadata(&path)? else { return Ok(true) };
    if !meta.is_dir() {
        return Err(UNSAFE_LAYOUT.into());
    }
    let mut dirs = vec![path];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).map_err(|_| UNSAFE_LAYOUT)? {
            if *remaining == 0 || std::time::Instant::now() >= deadline {
                return Ok(false);
            }
            *remaining -= 1;
            let entry = entry.map_err(|_| UNSAFE_LAYOUT)?;
            #[cfg(windows)]
            if !entry.metadata().is_ok_and(|m| plain_metadata(&m)) {
                return Err(UNSAFE_LAYOUT.into());
            }
            let kind = entry.file_type().map_err(|_| UNSAFE_LAYOUT)?;
            if kind.is_dir() {
                dirs.push(entry.path());
            } else if !kind.is_file() {
                return Err(UNSAFE_LAYOUT.into());
            }
        }
    }
    Ok(true)
}

struct Layout {
    admin: PathBuf,
    common: PathBuf,
    check_submodule: bool,
    refs_verified: bool,
    history_verified: bool,
}

fn verify_reftable_manifest(admin: &Path) -> Result<(), String> {
    let directory = admin.join("reftable");
    let Some(kind) = metadata(&directory)? else { return Ok(()) };
    if !kind.is_dir() {
        return Err(UNSAFE_LAYOUT.into());
    }
    let manifest = directory.join("tables.list");
    let Some(kind) = metadata(&manifest)? else { return Ok(()) };
    if !kind.is_file() || kind.len() > 256 * 1024 {
        return Err(UNSAFE_LAYOUT.into());
    }
    let mut content = String::new();
    std::fs::File::open(manifest)
        .map_err(|_| UNSAFE_LAYOUT)?
        .take(256 * 1024 + 1)
        .read_to_string(&mut content)
        .map_err(|_| UNSAFE_LAYOUT)?;
    if content.len() > 256 * 1024 {
        return Err(UNSAFE_LAYOUT.into());
    }
    for name in content.lines() {
        if name.starts_with('.')
            || name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
            || !(name.ends_with(".ref") || name.ends_with(".log"))
            || !metadata(&directory.join(name))?.is_some_and(|m| m.is_file())
        {
            return Err(UNSAFE_LAYOUT.into());
        }
    }
    Ok(())
}

fn checkout_layout(root: &Path, entry_budget: Option<usize>) -> Result<Option<Layout>, String> {
    context::check_granted_folder(root).map_err(|_| "The selected project folder is unavailable.")?;
    let dotgit = root.join(".git");
    let Some(marker) = metadata(&dotgit)? else { return Ok(None) };
    let admin = if marker.is_file() {
        small_file(&dotgit)
            .and_then(|p| {
                root.join(p.trim_end_matches(['\r', '\n']).strip_prefix("gitdir: ")?).canonicalize().ok()
            })
            .ok_or(UNSAFE_LAYOUT)?
    } else {
        dotgit.clone()
    };
    if !metadata(&admin)?.is_some_and(|m| m.is_dir()) {
        return Err(UNSAFE_LAYOUT.into());
    }
    let common_file = admin.join("commondir");
    let linked = metadata(&common_file)?.is_some();
    let common = if linked {
        let common = small_file(&common_file)
            .and_then(|p| admin.join(p.trim_end_matches(['\r', '\n'])).canonicalize().ok())
            .ok_or(UNSAFE_LAYOUT)?;
        let backlink = small_file(&admin.join("gitdir"))
            .and_then(|p| admin.join(p.trim_end_matches(['\r', '\n'])).canonicalize().ok());
        // A registered linked checkout has both pointers and an entry under the
        // common repository's worktrees directory. A commondir alone is insufficient.
        if !marker.is_file()
            || admin.parent() != Some(common.join("worktrees").as_path())
            || backlink.as_deref() != Some(dotgit.as_path())
            || metadata(&common.join("commondir"))?.is_some()
        {
            return Err(UNSAFE_LAYOUT.into());
        }
        common
    } else {
        admin.clone()
    };
    verify_reftable_manifest(&common)?;
    if linked {
        verify_reftable_manifest(&admin)?;
    }
    for path in [
        common.join("config"),
        common.join("config.worktree"),
        admin.join("config.worktree"),
        admin.join("HEAD"),
        common.join("HEAD"),
        common.join("packed-refs"),
        common.join("shallow"),
    ] {
        if metadata(&path)?.is_some_and(|m| !m.is_file()) {
            return Err(UNSAFE_LAYOUT.into());
        }
    }
    let mut refs_verified = false;
    let mut history_verified = false;
    if let Some(mut remaining) = entry_budget {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        refs_verified = verify_git_tree(common.join("reftable"), &mut remaining, deadline)?
            && verify_git_tree(common.join("refs"), &mut remaining, deadline)?
            && (!linked
                || (verify_git_tree(admin.join("refs"), &mut remaining, deadline)?
                    && verify_git_tree(admin.join("reftable"), &mut remaining, deadline)?));
        history_verified =
            refs_verified && verify_git_tree(common.join("objects"), &mut remaining, deadline)?;
        // Git follows these indirections independently of the verified common directory.
        if history_verified {
            for name in ["alternates", "http-alternates"] {
                if metadata(&common.join("objects/info").join(name))?.is_some() {
                    return Err(
                        "This checkout uses an alternate Git object store outside the supported layout."
                            .into(),
                    );
                }
            }
        }
    }
    let check_submodule = !linked && !admin.starts_with(root);
    Ok(Some(Layout { admin, common, check_submodule, refs_verified, history_verified }))
}

async fn checkout(root: &Path, entry_budget: Option<usize>) -> Result<Option<Layout>, String> {
    let project = root.to_owned();
    let Some(layout) = tokio::task::spawn_blocking(move || checkout_layout(&project, entry_budget))
        .await
        .map_err(|_| "The Git metadata check stopped.")??
    else {
        return Ok(None);
    };
    if layout.check_submodule {
        // A submodule pins its working tree in its own config. Do not follow config
        // includes or derive this ownership check from the process working directory.
        let config = layout.admin.join("config");
        let (ok, worktree) = run(
            git(root)?,
            &[
                "config",
                "--file",
                dunce::simplified(&config).to_str().ok_or(UNSAFE_LAYOUT)?,
                "--no-includes",
                "--get",
                "core.worktree",
            ],
        )
        .await?;
        if !ok
            || worktree.is_empty()
            || layout.admin.join(worktree).canonicalize().ok().as_deref() != Some(root)
        {
            return Err(UNSAFE_LAYOUT.into());
        }
    }
    let (success, paths) = run(
        git(root)?,
        &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
    )
    .await?;
    let mut paths = paths.lines();
    let expected = [layout.admin.as_path(), layout.common.as_path(), root];
    if !success
        || !expected
            .into_iter()
            .all(|path| paths.next().and_then(|p| std::fs::canonicalize(p).ok()).as_deref() == Some(path))
        || paths.next().is_some()
    {
        return Err("Git could not verify the selected folder as a worktree.".into());
    }
    Ok(Some(layout))
}

fn small_file(path: &Path) -> Option<String> {
    let metadata = metadata(path).ok()??;
    if !metadata.is_file() || metadata.len() > 8192 {
        return None;
    }
    let mut value = String::new();
    std::fs::File::open(path).ok()?.take(8193).read_to_string(&mut value).ok()?;
    (value.len() <= 8192).then_some(value)
}

fn github_slug(raw: &str) -> Option<String> {
    let path = if let Some(path) = raw.strip_prefix("git@github.com:") {
        path.to_owned()
    } else {
        let url = reqwest::Url::parse(raw).ok()?;
        if !matches!(url.scheme(), "https" | "ssh")
            || url.host_str()? != "github.com"
            || url.port().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        url.path().strip_prefix('/')?.to_owned()
    };
    let path = path.trim_end_matches('/');
    let (owner, name) = path.strip_suffix(".git").unwrap_or(path).split_once('/')?;
    if ![owner, name].iter().all(|part| {
        !part.is_empty()
            && part.len() <= 100
            && !part.starts_with(['.', '-'])
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    }) {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

pub(super) async fn github_origin(root: &Path) -> Result<String, String> {
    if checkout(root, None).await?.is_none() {
        return Err("Select the root of a Git checkout to enable GitHub access.".into());
    }
    let (ok, origin) =
        run(git(root)?, &["config", "--local", "--no-includes", "--get", "remote.origin.url"]).await?;
    if ok && let Some(slug) = github_slug(&origin) {
        return Ok(slug);
    }
    Err("This checkout needs a github.com origin for pull request access.".into())
}

pub(super) async fn info(root: &Path) -> Result<Value, String> {
    info_with_budget(root, 32_768).await
}

fn object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

// When even the ref tree is too large to verify, look up only the HEAD chain.
// Each ancestor is checked before visiting the next, including missing loose
// refs whose current value Git may have moved into packed-refs.
fn head_from_files(layout: &Layout) -> Result<(Option<String>, Option<String>), String> {
    use std::io::{BufRead, BufReader};
    let mut location = layout.admin.join("HEAD");
    let mut branch: Option<String> = None;
    for _ in 0..8 {
        if metadata(&location)?.is_none() {
            let name = branch.as_ref().ok_or(UNSAFE_LAYOUT)?;
            let full = format!("refs/heads/{name}");
            let packed = layout.common.join("packed-refs");
            if metadata(&packed)?.is_some() {
                let file = std::fs::File::open(packed).map_err(|_| UNSAFE_LAYOUT)?;
                // Keep path/branch answers available for unusually large packed stores.
                for line in BufReader::new(file.take(32 * 1024 * 1024)).lines() {
                    let line = line.map_err(|_| UNSAFE_LAYOUT)?;
                    if let Some((oid, reference)) = line.split_once(' ')
                        && reference == full
                        && object_id(oid)
                    {
                        return Ok((branch, Some(oid.to_owned())));
                    }
                }
            }
            return Ok((branch, None));
        }
        let value = small_file(&location).ok_or(UNSAFE_LAYOUT)?;
        let value = value.trim_end_matches(['\r', '\n']);
        if object_id(value) {
            return Ok((branch, Some(value.to_owned())));
        }
        let name = value.strip_prefix("ref: refs/heads/").ok_or(UNSAFE_LAYOUT)?;
        if name == ".invalid" {
            return Ok((None, None));
        } // reftable sentinel
        location = layout.common.clone();
        for part in ["refs", "heads"].into_iter().chain(name.split('/')) {
            if part.is_empty()
                || part.starts_with('.')
                || part.contains(['\\', ':'])
                || part.chars().any(char::is_control)
            {
                return Err(UNSAFE_LAYOUT.into());
            }
            location.push(part);
            metadata(&location)?;
        }
        branch = Some(name.to_owned());
    }
    Err(UNSAFE_LAYOUT.into())
}

async fn info_with_budget(root: &Path, entry_budget: usize) -> Result<Value, String> {
    let Some(layout) = checkout(root, Some(entry_budget)).await? else {
        return Ok(json!({"is_checkout_root":false}));
    };
    let (branch, head) = if layout.refs_verified {
        // HEAD and branch resolution do not need any Git objects. Keep these
        // requests independent of a large or incompletely verified object store.
        let objects = tempfile::tempdir().map_err(|_| "Couldn't prepare a bounded Git lookup.")?;
        let ref_command = || -> Result<Command, String> {
            let mut cmd = git(root)?;
            cmd.env("GIT_OBJECT_DIRECTORY", objects.path());
            Ok(cmd)
        };
        let (branch, head) = tokio::try_join!(
            run(ref_command()?, &["symbolic-ref", "--quiet", "HEAD"]),
            run(ref_command()?, &["rev-parse", "--verify", "HEAD"]),
        )?;
        (
            branch.1.strip_prefix("refs/heads/").map(str::to_owned),
            (head.0 && object_id(&head.1)).then_some(head.1),
        )
    } else {
        head_from_files(&layout)?
    };
    if !layout.history_verified {
        return Ok(json!({"is_checkout_root":true,"current_branch":branch,"head":head,
            "recent_commits":[],"local_branches":[],
            "detail_limit":"The Git metadata scan reached its limit. Only the available HEAD and current branch could be verified."}));
    }
    let (commits, refs) = tokio::try_join!(
        run(git(root)?, &["log", "-12", "--format=%h %s", "HEAD", "--"]),
        run(
            git(root)?,
            &[
                "for-each-ref",
                "--count=50",
                "--sort=-committerdate",
                "--format=%(refname:short)",
                "refs/heads"
            ]
        )
    )?;
    if !refs.0 || (!commits.0 && branch.is_none()) {
        return Err("Git couldn't read this checkout's refs.".into());
    }
    Ok(json!({"is_checkout_root":true,"current_branch":branch,"head":head,
        "recent_commits":commits.1.lines().map(|s|s.chars().take(300).collect::<String>()).collect::<Vec<_>>(),
        "local_branches":refs.1.lines().collect::<Vec<_>>()}))
}

fn title_search(text: &str) -> Result<String, String> {
    const INVALID: &str = "Use up to 80 characters of plain title words, without GitHub search qualifiers.";
    if text.chars().count() > 80 || !text.chars().all(|c| c.is_alphanumeric() || " ._-".contains(c)) {
        return Err(INVALID.into());
    }
    let mut search = String::from("in:title");
    for word in text.split_whitespace() {
        if !word.chars().any(char::is_alphanumeric) {
            return Err(INVALID.into());
        }
        search.push_str(&format!(" \"{word}\""));
    }
    if search == "in:title" {
        return Err(INVALID.into());
    }
    Ok(search)
}

fn scoped_pr_rows(origin: &str, raw: &str) -> Result<Vec<Value>, String> {
    let rows: Vec<Value> =
        serde_json::from_str(raw).map_err(|_| "GitHub returned unreadable pull request information.")?;
    // GitHub serves title searches through a cross-repository search endpoint.
    // Verify the canonical PR URL and number before exposing any search result.
    for row in &rows {
        let valid = row["number"].as_u64().filter(|&n| n > 0).is_some_and(|n| {
            row["url"]
                .as_str()
                .is_some_and(|url| url.eq_ignore_ascii_case(&format!("https://github.com/{origin}/pull/{n}")))
        });
        if !valid {
            return Err(
                "GitHub returned a pull request that could not be verified for this repository.".into()
            );
        }
    }
    Ok(rows)
}

fn github(binary: &Path) -> Command {
    let mut cmd = Command::new(binary);
    cmd.current_dir(std::env::temp_dir())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
        .env("GH_PAGER", "")
        .env_remove("GH_DEBUG");
    cmd
}

async fn connected_github_login(binary: &Path) -> Option<String> {
    let lookup = run(
        github(binary),
        &["api", "--hostname", "github.com", "--method", "GET", "user", "--jq", ".login // empty"],
    );
    let (ok, login) = tokio::time::timeout(Duration::from_secs(4), lookup).await.ok()?.ok()?;
    (ok && !login.is_empty()
        && login.len() <= 100
        && login.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
    .then_some(login)
}

async fn add_authorship(result: &mut Value, requested: bool, lookup: impl Future<Output = Option<String>>) {
    if !requested {
        return;
    }
    let Some(rows) = result["pull_requests"].as_array_mut().filter(|rows| !rows.is_empty()) else { return };
    let Some(login) = lookup.await else {
        result["authorship_note"] =
            json!("GitHub could not verify the connected account on the project computer.");
        return;
    };
    for row in rows {
        let matches = row["author"]["login"]
            .as_str()
            .filter(|author| !author.is_empty())
            .map(|author| author.eq_ignore_ascii_case(&login));
        row["authored_by_connected_account"] = json!(matches);
    }
    result["connected_account_login"] = json!(login);
}

pub(super) async fn pull_requests(
    root: &Path,
    permitted: &str,
    base: Option<&str>,
    head: Option<&str>,
    title: Option<&str>,
    limit: usize,
    check_authorship: bool,
) -> Result<Value, String> {
    let origin = github_origin(root).await?;
    if !origin.eq_ignore_ascii_case(permitted) {
        return Err(
            "The project's GitHub origin changed. Reconnect the project folder on the project computer to use its new origin."
                .into(),
        );
    }
    let binary = executable("gh", root)
        .ok_or("Install GitHub CLI and sign in on the project computer to check live pull requests.")?;
    let mut cmd = github(&binary);
    cmd.arg("pr").arg("list").arg("--repo").arg(format!("github.com/{origin}")).args([
        "--state",
        "all",
        "--json",
        "number,title,state,baseRefName,headRefName,url,author",
    ]);
    if let Some(title) = title {
        cmd.arg("--search").arg(title_search(title)?);
    }
    for (flag, value) in [("--base", base), ("--head", head)] {
        if let Some(value) = value {
            if value.is_empty()
                || value.starts_with('-')
                || value.len() > 255
                || value.chars().any(char::is_control)
                // With --search gh translates branch filters into search language.
                || (title.is_some() && !value.chars().all(|c| c.is_alphanumeric() || "-_./".contains(c)))
            {
                return Err("Supply an exact branch name.".into());
            }
            cmd.arg(flag).arg(value);
        }
    }
    let limit = limit.clamp(1, 100);
    cmd.arg("--limit").arg((limit + 1).to_string());
    let (ok, raw) = run(cmd, &[]).await?;
    if !ok {
        return Err("GitHub could not verify pull requests. Check GitHub CLI sign-in, access to this repository, and connectivity on the project computer.".into());
    }
    let mut result = pr_search_result(&origin, &raw, base, head, title, limit)?;
    add_authorship(&mut result, check_authorship, connected_github_login(&binary)).await;
    Ok(result)
}

fn pr_search_result(
    origin: &str,
    raw: &str,
    base: Option<&str>,
    head: Option<&str>,
    title: Option<&str>,
    limit: usize,
) -> Result<Value, String> {
    let mut rows = scoped_pr_rows(origin, raw)?;
    let more = rows.len() > limit;
    rows.retain(|row| {
        base.is_none_or(|b| row["baseRefName"] == b) && head.is_none_or(|h| row["headRefName"] == h)
    });
    rows.truncate(limit);
    let note = if more {
        Some("The lookup reached its result limit. Report only the matches shown or narrow the search.")
    } else if rows.is_empty() && head.is_some() {
        Some(
            "No PR matched these filters for this exact head branch. For a feature question, search its title words or ticket ID across head branches.",
        )
    } else if rows.is_empty() && title.is_some() {
        Some(
            "No PR title matched these filters. For a feature question, also check a related head branch found in the checkout.",
        )
    } else if rows.is_empty() && base.is_some() {
        Some("No PR matched this exact target branch. Other target branches were outside the search.")
    } else {
        None
    };
    let mut result = json!({"repository":origin,"base":base,"head":head,"title":title,"more_results":more,"pull_requests":rows});
    if let Some(note) = note {
        result["scope_note"] = json!(note);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture_git(root: &Path, args: &[&str]) {
        assert!(run(git(root).unwrap(), args).await.unwrap().0, "{args:?}");
    }

    #[tokio::test]
    async fn authorship_checks_only_requested_results_and_preserves_prs_when_identity_is_unknown() {
        let rows = json!([
            {"number":1, "url":"https://github.com/example/repo/pull/1", "author":{"login":"Fixture-User"}},
            {"number":2, "url":"https://github.com/example/repo/pull/2", "author":{"login":"another-user"}},
            {"number":3, "url":"https://github.com/example/repo/pull/3", "author":null}
        ]);
        let original = pr_search_result("example/repo", &rows.to_string(), None, None, None, 3).unwrap();
        for (requested, rows) in [(false, original.clone()), (true, json!({"pull_requests":[]}))] {
            let mut result = rows.clone();
            add_authorship(&mut result, requested, async { panic!("Unexpected account lookup") }).await;
            assert_eq!(result, rows);
        }
        let mut unavailable = original.clone();
        add_authorship(&mut unavailable, true, async { None }).await;
        assert_eq!(unavailable["pull_requests"], original["pull_requests"]);
        assert!(unavailable["authorship_note"].is_string());
        assert!(unavailable.get("connected_account_login").is_none());

        let mut result = original;
        add_authorship(&mut result, true, async { Some("fixture-user".into()) }).await;
        assert_eq!(result["connected_account_login"], "fixture-user");
        assert_eq!(result["pull_requests"][0]["authored_by_connected_account"], true);
        assert_eq!(result["pull_requests"][1]["authored_by_connected_account"], false);
        assert_eq!(result["pull_requests"][2]["authored_by_connected_account"], Value::Null);
    }

    #[test]
    fn title_search_uses_literal_words_and_verifies_every_prs_repository() {
        assert_eq!(title_search(" AWS  integration ").unwrap(), r#"in:title "AWS" "integration""#);
        assert_eq!(title_search("PPB-324 OR v2.1").unwrap(), r#"in:title "PPB-324" "OR" "v2.1""#);
        for invalid in ["", "  ", "...", "AWS OR repo:someone/else", "org:others", "\"AWS\"", "(AWS)", "PR\n"]
        {
            assert!(title_search(invalid).is_err(), "{invalid:?}");
        }
        assert!(title_search(&"x".repeat(81)).is_err());
        let repo = "owner/project";
        let row = json!({"number":12,"url":"https://github.com/Owner/Project/pull/12"});
        assert_eq!(scoped_pr_rows(repo, &json!([row]).to_string()).unwrap(), vec![row.clone()]);
        for url in [
            "https://github.com/owner/project-extra/pull/12",
            "https://github.com/owner/project/pull/13",
            "https://github.com.evil.test/owner/project/pull/12",
            "https://github.com/other/project/pull/12",
        ] {
            let mixed = json!([row, {"number":12,"url":url}]);
            assert!(scoped_pr_rows(repo, &mixed.to_string()).is_err(), "{url}");
        }
    }

    #[test]
    fn an_exact_head_miss_leaves_the_feature_open_for_a_title_search() {
        let repo = "example/project";
        let review = json!({
            "number":7, "url":"https://github.com/example/project/pull/7", "state":"OPEN",
            "title":"OPS-42 Device sync", "headRefName":"ops-42-device-sync-rc", "baseRefName":"release"
        });
        let rows = json!([review]).to_string();
        let exact =
            pr_search_result(repo, &rows, Some("release"), Some("ops-42-device-sync"), None, 10).unwrap();
        assert_eq!(exact["pull_requests"], json!([]));
        assert_eq!(exact["head"], "ops-42-device-sync");
        assert!(exact["scope_note"].as_str().unwrap().contains("this exact head branch"));

        let feature = pr_search_result(repo, &rows, Some("release"), None, Some("Device sync"), 10).unwrap();
        assert_eq!(feature["pull_requests"], json!([review]));
        assert!(feature["head"].is_null());
        assert_eq!(feature["base"], "release");
        assert!(feature.get("scope_note").is_none());

        let other_target =
            pr_search_result(repo, &rows, Some("main"), None, Some("Device sync"), 10).unwrap();
        assert_eq!(other_target["pull_requests"], json!([]));
        assert_eq!(other_target["base"], "main");
        assert!(other_target["scope_note"].as_str().unwrap().contains("title"));
    }

    #[test]
    fn a_truncated_page_cannot_establish_the_absence_of_a_pull_request() {
        let repo = "example/project";
        let raw = json!([
            {"number":1,"url":"https://github.com/example/project/pull/1","headRefName":"other"},
            {"number":2,"url":"https://github.com/example/project/pull/2","headRefName":"another"}
        ])
        .to_string();
        let result = pr_search_result(repo, &raw, None, Some("feature"), None, 1).unwrap();
        assert_eq!(result["pull_requests"], json!([]));
        assert_eq!(result["more_results"], true);
        assert!(result["scope_note"].as_str().unwrap().contains("result limit"));
    }

    #[test]
    fn parses_only_a_github_origin_and_never_returns_its_credentials() {
        for remote in [
            "git@github.com:Acme/pioneer.git",
            "https://user:secret@github.com/Acme/pioneer",
            "ssh://git@github.com/Acme/pioneer.git",
        ] {
            assert_eq!(github_slug(remote).as_deref(), Some("Acme/pioneer"));
        }
        for remote in [
            "https://evil.test/Acme/pioneer",
            "file:///tmp/repo",
            "https://github.com/x/a/b",
            "git@github.com:org/--other",
            "https://github.com/o/repo?token=x",
            "github.com/o/r",
        ] {
            assert!(github_slug(remote).is_none());
        }
    }

    #[tokio::test]
    async fn identifies_the_selected_worktree_and_pins_hosted_queries_to_its_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        assert_eq!(info(&root).await.unwrap()["is_checkout_root"], false);
        fixture_git(&root, &["init", "-b", "feature/aws-integration"]).await;
        fixture_git(
            &root,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "--allow-empty",
                "-m",
                "Add the AWS adapter",
            ],
        )
        .await;
        fixture_git(&root, &["remote", "add", "origin", "git@github.com:owner/pioneer.git"]).await;
        let facts = info(&root).await.unwrap();
        assert_eq!(facts["current_branch"], "feature/aws-integration");
        assert!(facts["recent_commits"][0].as_str().unwrap().contains("Add the AWS adapter"));
        let head = run(git(&root).unwrap(), &["rev-parse", "--verify", "HEAD"]).await.unwrap().1;
        assert_eq!(facts["head"], head);
        for budget in [0, 4] {
            let limited = info_with_budget(&root, budget).await.unwrap();
            assert_eq!(limited["current_branch"], "feature/aws-integration");
            assert_eq!(limited["head"], head);
            assert!(limited["detail_limit"].is_string());
            assert_eq!(limited["recent_commits"], json!([]));
        }
        fixture_git(&root, &["pack-refs", "--all"]).await;
        assert_eq!(info_with_budget(&root, 0).await.unwrap()["head"], head);
        assert_eq!(github_origin(&root).await.unwrap(), "owner/pioneer");
        assert!(
            pull_requests(&root, "owner/old", Some("qa"), None, None, 10, true)
                .await
                .unwrap_err()
                .contains("changed")
        );
        let linked_parent = tempfile::tempdir().unwrap();
        let linked = linked_parent.path().join("linked project");
        fixture_git(&root, &["worktree", "add", "-b", "qa", linked.to_str().unwrap(), "HEAD"]).await;
        let linked = linked.canonicalize().unwrap();
        assert_eq!(info(&linked).await.unwrap()["current_branch"], "qa");
        assert_eq!(github_origin(&linked).await.unwrap(), "owner/pioneer");
        fixture_git(&linked, &["checkout", "--detach", "HEAD"]).await;
        let detached = info_with_budget(&linked, 0).await.unwrap();
        assert_eq!(detached["current_branch"], Value::Null);
        assert_eq!(detached["head"], head);
        let outside = tempfile::tempdir().unwrap();
        let outside = outside.path().canonicalize().unwrap();
        std::fs::write(outside.join(".git"), format!("gitdir: {}", root.join(".git").display())).unwrap();
        assert!(info(&outside).await.is_err());
    }

    #[tokio::test]
    async fn accepts_an_absorbed_submodules_own_git_directory() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap();
        fixture_git(&parent, &["init", "-b", "main"]).await;
        let submodule = parent.join("modules").join("component");
        let admin = parent.join(".git/modules/component");
        std::fs::create_dir_all(&submodule).unwrap();
        std::fs::create_dir_all(admin.parent().unwrap()).unwrap();
        fixture_git(
            &submodule,
            &["init", "-b", "main", "--separate-git-dir", dunce::simplified(&admin).to_str().unwrap()],
        )
        .await;
        fixture_git(
            &submodule,
            &["config", "--local", "core.worktree", dunce::simplified(&submodule).to_str().unwrap()],
        )
        .await;
        fixture_git(&submodule, &["remote", "add", "origin", "https://github.com/example/component"]).await;
        assert_eq!(info(&submodule).await.unwrap()["current_branch"], "main");
        assert_eq!(github_origin(&submodule).await.unwrap(), "example/component");
    }

    #[tokio::test]
    async fn reftable_head_is_resolved_from_the_verified_table_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        if !run(git(&root).unwrap(), &["init", "--ref-format=reftable", "-b", "table-branch"])
            .await
            .unwrap()
            .0
        {
            return; // Older installed Git versions only support the files backend.
        }
        fixture_git(
            &root,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "--allow-empty",
                "-m",
                "Reftable commit",
            ],
        )
        .await;
        let facts = info(&root).await.unwrap();
        assert_eq!(facts["current_branch"], "table-branch");
        assert!(object_id(facts["head"].as_str().unwrap()));
        std::fs::write(root.join(".git/reftable/tables.list"), "nested/table.ref\n").unwrap();
        assert!(info(&root).await.unwrap_err().contains("owns"));
    }

    #[tokio::test]
    async fn rejects_unregistered_common_directories_and_uncontained_reference_metadata() {
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        let root = one.path().canonicalize().unwrap();
        let other = two.path().canonicalize().unwrap();
        fixture_git(&root, &["init", "-b", "main"]).await;
        fixture_git(&other, &["init", "-b", "other"]).await;
        std::fs::write(root.join(".git/commondir"), other.join(".git").to_str().unwrap()).unwrap();
        assert!(github_origin(&root).await.unwrap_err().contains("owns"));
        std::fs::remove_file(root.join(".git/commondir")).unwrap();
        std::fs::write(
            root.join(".git/objects/info/alternates"),
            other.join(".git/objects").to_str().unwrap(),
        )
        .unwrap();
        assert!(info(&root).await.unwrap_err().contains("alternate"));
        std::fs::remove_file(root.join(".git/objects/info/alternates")).unwrap();
        let fixture_directory = root.join("fixture-refs");
        std::fs::create_dir(&fixture_directory).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&fixture_directory, root.join(".git/refs/heads/link")).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd.exe")
                .args(["/d", "/c", "mklink", "/j", r".git\refs\heads\link", "fixture-refs"])
                .current_dir(&root)
                .output()
                .unwrap()
                .status
                .success()
        );
        assert!(info(&root).await.unwrap_err().contains("owns"));
    }
}
