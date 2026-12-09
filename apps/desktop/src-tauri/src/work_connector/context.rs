use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use cap_std::fs::Dir;
use ignore::WalkBuilder;
use serde::Serialize;

use crate::support_reports::{Code, Project, Recorder};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReadError {
    Denied,
    Unavailable,
    NoReadableText,
    ScanInterrupted,
}

impl From<std::io::Error> for ReadError {
    fn from(error: std::io::Error) -> Self {
        if error.kind() == std::io::ErrorKind::PermissionDenied { Self::Denied } else { Self::Unavailable }
    }
}

impl ReadError {
    pub(super) fn report(self, diagnostics: &Recorder) -> String {
        let (code, message) = match self {
            Self::ScanInterrupted => {
                (Project::ScanInterrupted, "The project scan stopped. Try the question again.")
            }
            Self::Denied => (
                Project::FolderDenied,
                "CoRuby needs permission to read this folder. Select it again and allow folder access if prompted.",
            ),
            Self::Unavailable => (
                Project::FolderUnavailable,
                "This project folder moved or is unavailable. Select its folder again.",
            ),
            Self::NoReadableText => {
                (Project::NoReadableText, "No readable project text was found in the shared folder.")
            }
        };
        diagnostics.code(Code::Project(code));
        message.to_owned()
    }
}

/// A path can resolve on macOS even when listing its contents requires folder access.
pub(super) fn check_directory(path: &Path) -> Result<(), ReadError> {
    fs::read_dir(path)?.next().transpose()?;
    Ok(())
}

pub(super) fn check_granted_folder(root: &Path) -> Result<(), ReadError> {
    if fs::canonicalize(root)? != root {
        return Err(ReadError::Unavailable);
    }
    check_directory(root)
}

#[derive(Serialize)]
pub(super) struct Excerpt {
    path: String,
    line: usize,
    text: String,
}

fn eligible(path: &Path) -> bool {
    let extension = path.extension().and_then(|v| v.to_str()).unwrap_or_default().to_lowercase();
    matches!(
        extension.as_str(),
        "md" | "mdx"
            | "txt"
            | "rst"
            | "adoc"
            | "rs"
            | "py"
            | "js"
            | "jsx"
            | "ts"
            | "tsx"
            | "go"
            | "java"
            | "kt"
            | "swift"
            | "c"
            | "cpp"
            | "h"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "sql"
            | "graphql"
            | "proto"
            | "html"
            | "css"
            | "svelte"
            | "vue"
            | "toml"
            | "yml"
            | "yaml"
            | "json"
    )
}

fn visible(entry: &ignore::DirEntry) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    if entry.path_is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // WalkBuilder retains the Windows metadata returned while enumerating the directory.
        if !entry.metadata().is_ok_and(|meta| meta.file_attributes() & 0x400 == 0) {
            return false;
        }
    }
    let name = entry.file_name().to_string_lossy().to_lowercase();
    !name.starts_with('.')
        && !matches!(
            name.as_str(),
            "node_modules"
                | "target"
                | "build"
                | "dist"
                | "vendor"
                | "venv"
                | "__pycache__"
                | "coverage"
                | "pnpm-lock.yaml"
                | "package-lock.json"
                | "private_keys"
                | "auth.json"
        )
        && ![".min.js", ".min.css"].iter().any(|suffix| name.ends_with(suffix))
        && !["credential", "secret", "private-key", "private_key", "id_rsa", "id_ed25519"]
            .iter()
            .any(|s| name.contains(s))
}

pub(super) fn retrieve(root: &Path, question: &str) -> Result<Vec<Excerpt>, ReadError> {
    check_granted_folder(root)?;
    // Relative opens through this directory capability also confine files if a
    // path component changes between enumeration and open.
    let directory = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    let mut terms: Vec<_> = question
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.chars().count() >= 3)
        .map(str::to_lowercase)
        .filter(|s| {
            !matches!(
                s.as_str(),
                "the"
                    | "and"
                    | "are"
                    | "can"
                    | "what"
                    | "which"
                    | "how"
                    | "with"
                    | "from"
                    | "that"
                    | "this"
                    | "our"
                    | "for"
                    | "does"
                    | "have"
            )
        })
        .take(64)
        .collect();
    terms.sort_unstable();
    terms.dedup();
    const MAX_BYTES: usize = 32 * 1024 * 1024;
    const MAX_FILE_BYTES: usize = 128 * 1024;
    // A meeting question gets the best evidence found within this foreground budget.
    // Keep time for opening and ranking files even on a slow or very large tree.
    let started = Instant::now();
    let enumerate_until = started + Duration::from_millis(650);
    let deadline = started + Duration::from_millis(1800);
    let entries = WalkBuilder::new(root)
        .follow_links(false)
        .max_depth(Some(24))
        .require_git(false)
        .git_global(false)
        .parents(false)
        .sort_by_file_path(|a, b| {
            b.extension().is_some().cmp(&a.extension().is_some()).then_with(|| a.cmp(b))
        })
        .filter_entry(visible)
        .build();
    let mut files = Vec::new();
    for entry in entries.filter_map(Result::ok).take(20_000) {
        if !files.is_empty() && Instant::now() >= enumerate_until || Instant::now() >= deadline {
            break;
        }
        let path = entry.path();
        if !entry.file_type().is_some_and(|t| t.is_file()) || !eligible(path) {
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else { continue };
        let name = relative.to_string_lossy().replace('\\', "/");
        let lower = name.to_lowercase();
        let path_score = terms.iter().filter(|term| lower.contains(term.as_str())).count() * 4
            + usize::from(lower.ends_with(".md"))
            + usize::from(lower == "readme.md") * 2;
        let Ok(metadata) = entry.metadata() else { continue };
        let bytes = metadata.len().min(MAX_FILE_BYTES as u64) as usize;
        if bytes > 0 {
            files.push(Candidate { relative: relative.to_owned(), name, path_score, bytes });
        }
    }
    // Spend the bounded read budget on likely matches first, keeping ordering deterministic.
    files.sort_unstable_by(|a, b| b.path_score.cmp(&a.path_score).then_with(|| a.name.cmp(&b.name)));
    let mut bytes_left = MAX_BYTES;
    files.retain_mut(|file| {
        file.bytes = file.bytes.min(bytes_left);
        bytes_left -= file.bytes;
        file.bytes > 0
    });
    let next = AtomicUsize::new(0);
    let workers = std::thread::available_parallelism().map_or(1, usize::from).min(6).min(files.len());
    let mut best = std::thread::scope(|scope| {
        let mut threads = Vec::new();
        for _ in 0..workers {
            threads.push(scope.spawn(|| {
                let mut best_files = Vec::new();
                let mut buffer = Vec::new();
                while Instant::now() < deadline {
                    let Some(file) = files.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                    if let Some(excerpt) = best_excerpt(&directory, file, &terms, &mut buffer) {
                        best_files.push(excerpt);
                        keep_best(&mut best_files);
                    }
                }
                best_files
            }));
        }
        let mut best = Vec::new();
        for thread in threads {
            best.extend(thread.join().map_err(|_| ReadError::ScanInterrupted)?);
        }
        Ok::<_, ReadError>(best)
    })?;
    keep_best(&mut best);
    if best.is_empty() {
        return Err(ReadError::NoReadableText);
    }
    Ok(best.into_iter().map(|(_, excerpt)| excerpt).collect())
}

struct Candidate {
    relative: PathBuf,
    name: String,
    path_score: usize,
    bytes: usize,
}

fn keep_best(matches: &mut Vec<(usize, Excerpt)>) {
    matches.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    matches.truncate(10);
}

fn best_excerpt(
    directory: &Dir,
    file: &Candidate,
    terms: &[String],
    bytes: &mut Vec<u8>,
) -> Option<(usize, Excerpt)> {
    // Reopen through the project directory capability even if the enumerated path changed.
    let input = directory.open(&file.relative).ok()?;
    if !input.metadata().ok()?.is_file() {
        return None;
    }
    bytes.clear();
    input.take(file.bytes as u64).read_to_end(bytes).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let text = String::from_utf8_lossy(bytes);
    let mut selected = None;
    let mut lines = text.lines().enumerate().peekable();
    let mut chunk = String::with_capacity(2100);
    while let Some(&(start, _)) = lines.peek() {
        chunk.clear();
        let mut remaining = 2000;
        for (_, line) in lines.by_ref().take(18) {
            if remaining == 0 {
                continue;
            }
            for c in line.chars().take(480).chain(std::iter::once('\n')).take(remaining) {
                chunk.push(c);
                remaining -= 1;
            }
        }
        if chunk.trim().is_empty() {
            continue;
        }
        let lower = chunk.to_lowercase();
        let hits = terms.iter().filter(|term| lower.contains(term.as_str())).count();
        if selected.as_ref().is_none_or(|(old, _, _)| hits > *old) {
            selected = Some((hits, start + 1, chunk.clone()));
            if hits == terms.len() {
                break;
            }
        }
    }
    selected.map(|(hits, line, text)| {
        (file.path_score + hits * 3, Excerpt { path: file.name.clone(), line, text })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_an_empty_project_a_missing_folder_and_denied_access() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        assert!(check_granted_folder(&root).is_ok());
        assert_eq!(retrieve(&root, "overview").err(), Some(ReadError::NoReadableText));
        assert_eq!(check_granted_folder(&root.join("missing")), Err(ReadError::Unavailable));
        assert_eq!(
            ReadError::from(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            ReadError::Denied
        );
    }
    #[test]
    fn reads_fresh_text_without_hidden_ignored_or_sensitive_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::write(root.join("rollout.md"), "Canary rollout pending").unwrap();
        fs::write(root.join("credentials.json"), "SENSITIVE_MARKER").unwrap();
        fs::write(root.join(".gitignore"), "internal.md\n").unwrap();
        fs::write(root.join("internal.md"), "IGNORED_MARKER").unwrap();
        let results = retrieve(&root, "What blocks the rollout?").unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, "rollout.md");
        assert_eq!(results[0].line, 1);
        fs::write(root.join("rollout.md"), "Canary ready").unwrap();
        assert!(retrieve(&root, "rollout").unwrap()[0].text.contains("Canary ready"));
    }

    #[test]
    fn ranks_deep_content_matches_and_keeps_their_original_line_numbers() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for index in 0..22 {
            fs::write(root.join(format!("file-{index}.txt")), "Unrelated prose").unwrap();
        }
        fs::create_dir(root.join("module")).unwrap();
        fs::write(root.join("module/worker.rs"), "A prelude\n".repeat(18) + "A chargeback threshold")
            .unwrap();
        let top = &retrieve(&root, "chargeback threshold").unwrap()[0];
        assert_eq!(top.path, "module/worker.rs");
        assert_eq!(top.line, 19);
        assert!(top.text.contains("chargeback threshold"));
    }

    #[cfg(windows)]
    #[test]
    fn does_not_follow_a_directory_junction_out_of_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        let outside = tmp.path().join("outside");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(project.join("visible.md"), "visible").unwrap();
        fs::write(outside.join("outside.md"), "private").unwrap();
        // Directory junctions work on standard Windows accounts without the
        // symbolic-link privilege. All arguments are fixed fixture names.
        let create = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/j", r"project\neighbor", "outside"])
            .current_dir(tmp.path())
            .output()
            .unwrap();
        assert!(create.status.success(), "could not create the NTFS fixture");
        assert!(project.join("neighbor/outside.md").is_file());
        let results = retrieve(&project.canonicalize().unwrap(), "outside private").unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, "visible.md");
    }

    #[cfg(unix)]
    #[test]
    fn never_reads_linked_neighbor() {
        let temp = tempfile::tempdir().unwrap();
        let owner = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("visible.md"), "visible").unwrap();
        fs::write(owner.path().join("outside.md"), "private").unwrap();
        std::os::unix::fs::symlink(owner.path().join("outside.md"), root.join("linked.md")).unwrap();
        std::os::unix::fs::symlink(owner.path(), root.join("other")).unwrap();
        assert_eq!(retrieve(&root, "private").unwrap().len(), 1);
    }
}
