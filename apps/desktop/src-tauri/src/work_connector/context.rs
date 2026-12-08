use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

use cap_std::fs::Dir;
use ignore::WalkBuilder;
use serde::Serialize;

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
    let Ok(meta) = fs::symlink_metadata(entry.path()) else { return false };
    if meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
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

pub(super) fn retrieve(root: &Path, question: &str) -> Result<Vec<Excerpt>, String> {
    if !root.is_dir() || fs::canonicalize(root).ok().as_deref() != Some(root) {
        return Err("The shared project moved or is unavailable. Select its folder again.".into());
    }
    // Relative opens through this directory capability also confine files if a
    // path component changes between enumeration and open.
    let directory = Dir::open_ambient_dir(root, cap_std::ambient_authority())
        .map_err(|_| "Couldn't open the shared project.")?;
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
    let mut remaining = 32 * 1024 * 1024usize;
    let deadline = Instant::now() + Duration::from_secs(10);
    let entries = WalkBuilder::new(root)
        .follow_links(false)
        .max_depth(Some(24))
        .require_git(false)
        .git_global(false)
        .parents(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(visible)
        .build();
    let mut best = Vec::new();
    for entry in entries.filter_map(Result::ok).take(20_000) {
        if remaining == 0 || Instant::now() >= deadline {
            break;
        }
        let path = entry.path();
        if !entry.file_type().is_some_and(|t| t.is_file()) || !eligible(path) {
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else { continue };
        let Ok(file) = directory.open(relative) else { continue };
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            continue;
        }
        let mut bytes = Vec::new();
        if file.take(remaining.min(128 * 1024) as u64).read_to_end(&mut bytes).is_err() {
            continue;
        }
        remaining -= bytes.len();
        if bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let filename = relative.to_string_lossy().replace('\\', "/");
        let lowername = filename.to_lowercase();
        let path_score = terms.iter().filter(|t| lowername.contains(t.as_str())).count() * 4
            + usize::from(lowername.ends_with(".md"))
            + usize::from(lowername == "readme.md") * 2;
        let mut selected = None;
        let mut lines = text.lines().enumerate().peekable();
        while let Some(&(start, _)) = lines.peek() {
            let mut chunk = String::new();
            for (_, line) in lines.by_ref().take(18) {
                chunk.extend(line.chars().take(480));
                chunk.push('\n');
            }
            let chunk: String = chunk.chars().take(2000).collect();
            let lower = chunk.to_lowercase();
            let score = path_score + terms.iter().filter(|term| lower.contains(term.as_str())).count() * 3;
            if !chunk.trim().is_empty() && selected.as_ref().is_none_or(|(old, _, _)| score > *old) {
                selected = Some((score, start + 1, chunk));
            }
        }
        if let Some((score, line, text)) = selected {
            best.push((score, Excerpt { path: filename, line, text }));
            best.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
            best.truncate(10);
        }
    }
    if best.is_empty() {
        return Err("No readable project text was found in the shared folder.".into());
    }
    Ok(best.into_iter().map(|(_, excerpt)| excerpt).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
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
