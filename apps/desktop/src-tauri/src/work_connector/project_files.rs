//! File tools run on the computer that owns the connected project.
use super::context;
use cap_std::fs::{Dir, File};
use ignore::{Walk, WalkBuilder};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

const UNAVAILABLE: &str = "That file or folder is unavailable in the connected project.";
const RESPONSE_BYTES: usize = 48 * 1024;
const MAX_ENTRIES: usize = 20_000;
const SCAN_TIME: Duration = Duration::from_millis(1800);

fn open_root(root: &Path) -> Result<Dir, String> {
    context::check_granted_folder(root).map_err(|_| "The connected project folder is unavailable.")?;
    Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|_| UNAVAILABLE.into())
}

fn relative_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let path = dunce::simplified(Path::new(path));
    let relative = if path.is_absolute() {
        path.strip_prefix(dunce::simplified(root)).map_err(|_| UNAVAILABLE)?
    } else {
        path
    };
    let mut safe = PathBuf::new();
    for component in relative.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(name) => {
                let text = name.to_string_lossy();
                if text.contains('\0') || (cfg!(windows) && text.contains(':')) {
                    return Err(UNAVAILABLE.into());
                }
                safe.push(name);
            }
            _ => return Err(UNAVAILABLE.into()),
        }
    }
    Ok(safe)
}

// Walk from the grant even for an explicit file so nested ignore rules and
// exclusions apply before opening the file through the directory handle.
fn walk(root: &Path, target: &Path) -> Walk {
    let target = root.join(target);
    WalkBuilder::new(root)
        .follow_links(false)
        .require_git(false)
        .git_global(false)
        .parents(false)
        .filter_entry(move |entry| {
            context::visible(entry) && (target.starts_with(entry.path()) || entry.path().starts_with(&target))
        })
        .build()
}

fn source_file(path: &Path) -> bool {
    context::eligible(path)
        || matches!(
            path.file_name().and_then(|n| n.to_str()),
            Some("Makefile" | "Dockerfile" | "Jenkinsfile" | "CMakeLists.txt")
        )
        || matches!(
            path.extension().and_then(|n| n.to_str()),
            Some(
                "sh" | "bash"
                    | "zsh"
                    | "ps1"
                    | "mjs"
                    | "cjs"
                    | "mts"
                    | "cts"
                    | "xml"
                    | "tf"
                    | "hcl"
                    | "gradle"
                    | "kts"
                    | "scala"
                    | "lua"
                    | "dart"
                    | "clj"
                    | "ex"
                    | "exs"
                    | "zig"
                    | "r"
                    | "R"
            )
        )
}

fn open_file(directory: &Dir, relative: &Path) -> Result<File, String> {
    if directory.canonicalize(relative).ok().as_deref() != Some(relative)
        || !directory.symlink_metadata(relative).is_ok_and(|metadata| metadata.is_file())
    {
        return Err(UNAVAILABLE.into());
    }
    let file = directory.open(relative).map_err(|_| UNAVAILABLE)?;
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return Err(UNAVAILABLE.into());
    }
    Ok(file)
}

pub(super) fn read_file(root: &Path, path: &str, line: usize, limit: usize) -> Result<String, String> {
    if line == 0 || limit == 0 {
        return Err("Use a positive starting line and line count.".into());
    }
    let directory = open_root(root)?;
    let relative = relative_path(root, path)?;
    let target = root.join(&relative);
    if !source_file(&relative) || !walk(root, &relative).flatten().any(|entry| entry.path() == target) {
        return Err(UNAVAILABLE.into());
    }
    const SCAN_BYTES: u64 = 8 * 1024 * 1024;
    let mut input = BufReader::new(open_file(&directory, &relative)?.take(SCAN_BYTES + 1));
    let mut answer = String::new();
    let mut buffer = Vec::new();
    let mut bytes = 0;
    for index in 1..=line.saturating_add(limit - 1) {
        buffer.clear();
        let length = input.read_until(b'\n', &mut buffer).map_err(|_| UNAVAILABLE)?;
        if length == 0 {
            break;
        }
        bytes += length;
        if bytes > SCAN_BYTES as usize {
            return Err("This requested range exceeds the project file scan limit.".into());
        }
        if buffer.contains(&0) {
            return Err("This project file is not UTF-8 text.".into());
        }
        if index >= line {
            if answer.len() + length > RESPONSE_BYTES {
                return Err("The requested text is too large. Request a smaller line range.".into());
            }
            answer
                .push_str(std::str::from_utf8(&buffer).map_err(|_| "This project file is not UTF-8 text.")?);
        }
    }
    Ok(answer)
}

fn display_path(relative: &Path) -> String {
    relative.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")
}

pub(super) fn list_files(root: &Path, path: &str, limit: usize) -> Result<Value, String> {
    let directory = open_root(root)?;
    let scope = relative_path(root, path)?;
    let target = root.join(&scope);
    let started = Instant::now();
    let mut found = false;
    let mut paths = Vec::new();
    let mut bytes = 0;
    let mut truncated = false;
    for (index, entry) in walk(root, &scope).enumerate() {
        if index >= MAX_ENTRIES || started.elapsed() >= SCAN_TIME {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            truncated = true;
            continue;
        };
        if entry.path() == target && entry.file_type().is_some_and(|kind| kind.is_dir()) {
            found = true;
        }
        if !entry.file_type().is_some_and(|kind| kind.is_file()) || !source_file(entry.path()) {
            continue;
        }
        let relative = entry.path().strip_prefix(root).map_err(|_| UNAVAILABLE)?;
        if directory.canonicalize(relative).ok().as_deref() != Some(relative) {
            truncated = true;
            continue;
        }
        let path = display_path(relative);
        bytes += path.len() + 4;
        if paths.len() >= limit.clamp(1, 200) || bytes > RESPONSE_BYTES {
            truncated = true;
            break;
        }
        paths.push(path);
    }
    if !found {
        return Err(UNAVAILABLE.into());
    }
    paths.sort_unstable();
    Ok(json!({ "files": paths, "truncated": truncated }))
}

pub(super) fn search_files(root: &Path, query: &str, limit: usize) -> Result<Value, String> {
    if query.trim().is_empty() || query.len() > 512 {
        return Err("Use a search term between 1 and 512 bytes.".into());
    }
    const FILE_BYTES: usize = 256 * 1024;
    const SEARCH_BYTES: usize = 16 * 1024 * 1024;
    let directory = open_root(root)?;
    let needle = query.to_lowercase();
    let started = Instant::now();
    let mut read = 0;
    let mut response_bytes = 0;
    let mut truncated = false;
    let mut matches = Vec::new();
    let mut buffer = Vec::new();
    'files: for (index, entry) in walk(root, Path::new("")).enumerate() {
        if index >= MAX_ENTRIES || started.elapsed() >= SCAN_TIME || read >= SEARCH_BYTES {
            truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            truncated = true;
            continue;
        };
        if !entry.file_type().is_some_and(|kind| kind.is_file()) || !source_file(entry.path()) {
            continue;
        }
        let relative = entry.path().strip_prefix(root).map_err(|_| UNAVAILABLE)?;
        let Ok(file) = open_file(&directory, relative) else {
            truncated = true;
            continue;
        };
        buffer.clear();
        let n = FILE_BYTES.min(SEARCH_BYTES - read);
        if file.take(n as u64 + 1).read_to_end(&mut buffer).is_err() {
            truncated = true;
            continue;
        }
        read += buffer.len();
        if buffer.contains(&0) {
            continue;
        }
        if buffer.len() > n {
            truncated = true;
            buffer.truncate(n);
        }
        let text = String::from_utf8_lossy(&buffer);
        for (line_index, line) in text.lines().enumerate() {
            let lower = line.to_lowercase();
            let Some(position) = lower.find(&needle) else { continue };
            let start = lower[..position].chars().count().saturating_sub(100);
            let excerpt: String = line.chars().skip(start).take(360).collect();
            let path = display_path(relative);
            response_bytes += path.len() + excerpt.len() + 48;
            if matches.len() >= limit.clamp(1, 100) || response_bytes > RESPONSE_BYTES {
                truncated = true;
                break 'files;
            }
            matches.push(json!({ "path": path, "line": line_index + 1, "text": excerpt }));
        }
    }
    Ok(json!({ "matches": matches, "truncated": truncated }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn tools_read_current_project_text_and_respect_nested_ignores_and_folder_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.ts"), "first\r\nAWS connector\r\nlast").unwrap();
        fs::write(root.join("src/.gitignore"), "ignored.ts\n").unwrap();
        for path in ["src/ignored.ts", "src/credentials.json", ".hidden.md"] {
            fs::write(root.join(path), "same needle").unwrap();
            assert_eq!(read_file(&root, path, 1, 5).unwrap_err(), UNAVAILABLE);
        }
        let other = temp.path().join("outside.ts");
        fs::write(&other, "private").unwrap();
        for path in ["../outside.ts", other.to_str().unwrap(), "src/main.ts:stream"] {
            assert_eq!(read_file(&root, path, 1, 3).unwrap_err(), UNAVAILABLE);
        }
        assert_eq!(list_files(&root, ".", 10).unwrap(), json!({"files":["src/main.ts"],"truncated":false}));
        assert_eq!(read_file(&root, "src/main.ts", 2, 1).unwrap(), "AWS connector\r\n");
        assert_eq!(
            search_files(&root, "aws CONNECTOR", 2).unwrap(),
            json!({
                "matches":[{"path":"src/main.ts", "line":2,"text":"AWS connector"}],"truncated":false
            })
        );
        assert_eq!(search_files(&root, "same needle", 1).unwrap()["matches"], json!([]));
        fs::write(root.join("src/main.ts"), "updated").unwrap();
        assert_eq!(read_file(&root, "src/main.ts", 1, 4).unwrap(), "updated");
        fs::write(root.join("src/main.ts"), "a\nb\nc\n").unwrap();
        assert_eq!(read_file(&root, "src/main.ts", 5, 1).unwrap(), "");
        fs::write(root.join("src/main.ts"), "a".repeat(RESPONSE_BYTES + 1)).unwrap();
        assert!(read_file(&root, "src/main.ts", 1, 1).is_err());
        fs::write(root.join("src/main.ts"), b"\0binary").unwrap();
        assert!(read_file(&root, "src/main.ts", 1, 1).is_err());
    }

    #[test]
    fn links_to_neighbors_are_unavailable_to_reads_lists_and_searches() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("project");
        let other = temp.path().join("outside");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&other).unwrap();
        fs::write(other.join("private.ts"), "outside content").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, root.join("neighbor")).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd.exe")
                .args(["/d", "/c", "mklink", "/j", r"project\neighbor", "outside"])
                .current_dir(temp.path())
                .output()
                .unwrap()
                .status
                .success()
        );
        assert!(root.join("neighbor/private.ts").is_file());
        assert_eq!(read_file(&root, "neighbor/private.ts", 1, 10).unwrap_err(), UNAVAILABLE);
        assert_eq!(list_files(&root, "neighbor", 10).unwrap_err(), UNAVAILABLE);
        assert_eq!(search_files(&root, "outside content", 10).unwrap()["matches"], json!([]));
    }

    #[test]
    fn limited_results_distinguish_a_partial_search_from_an_exhaustive_one() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("a.md"), "target\na second target\n").unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/b.md"), "another target\n").unwrap();
        let files = list_files(&root, ".", 1).unwrap();
        assert_eq!(files["files"].as_array().unwrap().len(), 1);
        assert_eq!(files["truncated"], true);
        assert_eq!(
            list_files(&root, "nested", 5).unwrap(),
            json!({"files":["nested/b.md"],"truncated":false})
        );
        let partial = search_files(&root, "TARGET", 1).unwrap();
        assert_eq!(partial["matches"].as_array().unwrap().len(), 1);
        assert_eq!(partial["truncated"], true);
        assert_eq!(search_files(&root, "absent", 5).unwrap(), json!({"matches":[],"truncated":false}));
    }
}
