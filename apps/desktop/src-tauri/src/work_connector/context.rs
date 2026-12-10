use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use cap_std::fs::Dir;
use ignore::WalkBuilder;
use serde::Serialize;

use super::agent::HistoryEntry;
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

pub(super) fn eligible(path: &Path) -> bool {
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

pub(super) fn visible(entry: &ignore::DirEntry) -> bool {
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

fn terms(text: &str) -> impl DoubleEndedIterator<Item = String> + '_ {
    text.split(|c: char| !c.is_alphanumeric())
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
                    | "where"
                    | "show"
                    | "related"
                    | "files"
                    | "file"
                    | "please"
                    | "those"
                    | "these"
                    | "okay"
                    | "mean"
            )
        })
        .map(|mut term| {
            // Match a request for “connectors” to a connector's singular filename.
            if term.is_ascii()
                && term.len() > 4
                && term.ends_with('s')
                && !["ss", "us", "is"].iter().any(|ending| term.ends_with(ending))
            {
                term.pop();
            }
            term
        })
}

struct Search {
    current: Vec<String>,
    prior: Vec<String>,
    cited: std::collections::HashSet<String>,
}

const CURRENT_MATCH_WEIGHT: usize = 12;
const MAX_PRIOR_MATCHES: usize = 3;

struct TermMatches {
    current: u64,
    score: usize,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Rank {
    current_terms: u32,
    score: usize,
}

impl Search {
    fn new(question: &str, history: &[HistoryEntry], summary: Option<&str>, meeting: Option<&str>) -> Self {
        let mut current: Vec<_> = terms(question).take(u64::BITS as usize).collect();
        current.sort_unstable();
        current.dedup();
        let mut prior = Vec::new();
        for exchange in history.iter().rev().take(3) {
            prior.extend(terms(&exchange.question).take(12));
            // A prior answer can name the subject even when its question only said "why?".
            prior.extend(terms(&exchange.answer).take(8));
        }
        if let Some(summary) = summary {
            prior.extend(terms(summary).take(64));
        }
        if let Some(discussion) = meeting {
            // The latest subject helps rank files for short questions such as "is it ready?".
            prior.extend(terms(discussion).rev().filter(|word| word.len() <= 96).take(48));
        }
        let mut cited = std::collections::HashSet::new();
        for text in history.iter().rev().take(3).map(|e| e.answer.as_str()).chain(summary) {
            for word in text.split(|c: char| c.is_whitespace() || "`[](){},;\"'<>".contains(c)) {
                let path = word.split([':', '#']).next().unwrap_or_default().trim_end_matches('.');
                if eligible(Path::new(path)) {
                    cited.insert(path.trim_start_matches("./").replace('\\', "/").to_lowercase());
                }
            }
        }
        prior.sort_unstable();
        prior.dedup();
        prior.retain(|term| !current.contains(term));
        Self { current, prior, cited }
    }

    fn matches(&self, lower: &str) -> TermMatches {
        let mut current = 0_u64;
        for (i, term) in self.current.iter().enumerate() {
            if lower.contains(term.as_str()) {
                current |= 1 << i;
            }
        }
        let prior =
            self.prior.iter().filter(|term| lower.contains(term.as_str())).take(MAX_PRIOR_MATCHES).count();
        TermMatches { current, score: current.count_ones() as usize * CURRENT_MATCH_WEIGHT + prior }
    }
}

pub(super) fn retrieve(
    root: &Path,
    question: &str,
    history: &[HistoryEntry],
    summary: Option<&str>,
    meeting: Option<&str>,
) -> Result<Vec<Excerpt>, ReadError> {
    check_granted_folder(root)?;
    // Relative opens through this directory capability also confine files if a
    // path component changes between enumeration and open.
    let directory = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    let search = Search::new(question, history, summary, meeting);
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
        // Citations only rank already-enumerated eligible files inside the authorized root.
        let filename = lower.rsplit('/').next().unwrap_or(&lower);
        let cited = search.cited.contains(&lower) || search.cited.contains(filename);
        let path_matches = search.matches(&lower);
        let path_score = path_matches.score * 4
            + usize::from(cited) * 5
            + usize::from(lower.ends_with(".md"))
            + usize::from(lower == "readme.md") * 2;
        let Ok(metadata) = entry.metadata() else { continue };
        let bytes = metadata.len().min(MAX_FILE_BYTES as u64) as usize;
        if bytes > 0 {
            files.push(Candidate {
                relative: relative.to_owned(),
                name,
                current_matches: path_matches.current,
                path_score,
                bytes,
            });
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
                    if let Some(excerpt) = best_excerpt(&directory, file, &search, &mut buffer) {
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
    current_matches: u64,
    path_score: usize,
    bytes: usize,
}

fn keep_best(matches: &mut Vec<(Rank, Excerpt)>) {
    matches.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    matches.truncate(10);
}

fn best_excerpt(
    directory: &Dir,
    file: &Candidate,
    search: &Search,
    bytes: &mut Vec<u8>,
) -> Option<(Rank, Excerpt)> {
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
        let hits = search.matches(&lower);
        // Repeating "connector" in the path and body should rank below a distinct "Jira connector" match.
        let rank = Rank {
            current_terms: (file.current_matches | hits.current).count_ones(),
            score: file.path_score + hits.score * 3,
        };
        if selected.as_ref().is_none_or(|(old, _, _)| rank > *old) {
            selected = Some((rank, start + 1, chunk.clone()));
            if hits.score
                == search.current.len() * CURRENT_MATCH_WEIGHT + search.prior.len().min(MAX_PRIOR_MATCHES)
            {
                break;
            }
        }
    }
    selected.map(|(rank, line, text)| (rank, Excerpt { path: file.name.clone(), line, text }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_an_empty_project_a_missing_folder_and_denied_access() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        assert!(check_granted_folder(&root).is_ok());
        assert_eq!(retrieve(&root, "overview", &[], None, None).err(), Some(ReadError::NoReadableText));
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
        let results = retrieve(&root, "What blocks the rollout?", &[], None, None).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, "rollout.md");
        assert_eq!(results[0].line, 1);
        fs::write(root.join("rollout.md"), "Canary ready").unwrap();
        assert!(retrieve(&root, "rollout", &[], None, None).unwrap()[0].text.contains("Canary ready"));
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
        let top = &retrieve(&root, "chargeback threshold", &[], None, None).unwrap()[0];
        assert_eq!(top.path, "module/worker.rs");
        assert_eq!(top.line, 19);
        assert!(top.text.contains("chargeback threshold"));
    }

    #[test]
    fn followup_retrieval_uses_prior_topics_and_respects_an_explicit_change_of_subject() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for name in ["adp-connector.ts", "aws-connector.ts"] {
            fs::write(root.join(name), "export const kind = 'integration connector';").unwrap();
        }
        fs::write(root.join("worker.ts"), "export const kind = 'Jira integration connector';").unwrap();
        let previous = HistoryEntry {
            question: "Is AWS integration complete?".into(),
            answer: "The adapter exists in `aws-connector.ts:1`.".into(),
        };
        let immediate = HistoryEntry {
            question: "Okay, where are the related files?".into(),
            answer: "There are several.".into(),
        };
        let question = "I mean the connectors on integration";
        let history = [previous, immediate];
        assert_eq!(retrieve(&root, question, &history, None, None).unwrap()[0].path, "aws-connector.ts");
        let summary = Some("AWS integration was the subject of an earlier turn.");
        assert_eq!(
            retrieve(&root, question, &history[1..], summary, None).unwrap()[0].path,
            "aws-connector.ts"
        );
        assert_eq!(
            retrieve(&root, question, &[], None, Some("Colleague: Let's look at our AWS connectors"))
                .unwrap()[0]
                .path,
            "aws-connector.ts"
        );
        let new_topic = retrieve(&root, "Show me the Jira connector", &history, summary, None).unwrap();
        assert_eq!(new_topic[0].path, "worker.ts");
    }

    #[test]
    fn old_citations_rank_only_granted_files_and_use_their_current_contents() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::write(root.join("a.ts"), "unrelated").unwrap();
        fs::write(root.join("z.ts"), "current code").unwrap();
        fs::write(root.join("credentials.json"), "excluded").unwrap();
        let summary = Some("See `z.ts:42`, `../outside.rs:1`, and `credentials.json:1`.");
        let results = retrieve(&root, "Show me that file", &[], summary, None).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].path, "z.ts");
        assert_eq!(results[0].text.trim(), "current code");
        assert_eq!(results[0].line, 1);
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
        let results = retrieve(&project.canonicalize().unwrap(), "outside private", &[], None, None).unwrap();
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
        assert_eq!(retrieve(&root, "private", &[], None, None).unwrap().len(), 1);
    }
}
