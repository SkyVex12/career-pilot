//! Stdio MCP served by a short-lived copy of the installed app, before UI or account startup.
use super::{context, project_files, repository};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

const MODE: &str = "--coruby-project-tools";
const MAX_FRAME: usize = 64 * 1024;

#[derive(Clone, Serialize)]
pub(super) struct WorkspaceServer {
    pub(super) command: String,
    pub(super) args: Vec<String>,
}

impl WorkspaceServer {
    pub(super) fn bind_github(
        &mut self,
        repo: Option<String>,
    ) -> Result<Option<tempfile::NamedTempFile>, String> {
        let Some(repo) = repo else { return Ok(None) };
        let lease = tempfile::NamedTempFile::new()
            .map_err(|_| "Couldn't prepare GitHub access for this question.")?;
        lease.as_file().try_lock().map_err(|_| "Couldn't activate GitHub access for this question.")?;
        let path = lease.path().to_str().ok_or("The GitHub access lease path is not valid Unicode.")?;
        self.args.extend([repo, path.into()]);
        Ok(Some(lease))
    }
}

struct HostedAccess {
    repo: String,
    lease: PathBuf,
}

impl HostedAccess {
    // The asking process holds the exclusive lock for this turn. Cancellation and a crashed
    // parent release it, including when an agent or its helper survives the parent.
    fn active(&self) -> bool {
        std::fs::File::open(&self.lease)
            .is_ok_and(|f| matches!(f.try_lock_shared(), Err(std::fs::TryLockError::WouldBlock)))
    }

    async fn while_active<T>(&self, operation: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let expired = "GitHub access for this question has ended.";
        if !self.active() {
            return Err(expired.into());
        }
        let revoked = async {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                if !self.active() {
                    return;
                }
            }
        };
        tokio::select! {
            biased;
            _ = revoked => Err(expired.into()),
            result = operation => if self.active() { result } else { Err(expired.into()) },
        }
    }
}

pub(super) fn server(root: &Path) -> Result<WorkspaceServer, String> {
    let exe = std::env::current_exe().map_err(|_| "Couldn't locate CoRuby's project tools.")?;
    #[cfg(test)]
    let exe = std::env::var_os("CORUBY_TEST_PROJECT_TOOLS_BINARY").map(PathBuf::from).unwrap_or(exe);
    Ok(WorkspaceServer {
        command: exe.to_str().ok_or("The CoRuby installation path is not valid Unicode.")?.into(),
        args: vec![
            MODE.into(),
            root.to_str().ok_or("The selected folder path is not valid Unicode.")?.into(),
        ],
    })
}

pub(super) async fn with_access<F: Future<Output = Result<String, String>>>(
    mut access: tokio::sync::watch::Receiver<Option<String>>,
    ask: impl FnOnce(Option<String>) -> F,
) -> Result<String, String> {
    let repo = access.borrow_and_update().clone();
    let hosted = repo.is_some();
    tokio::select! {
        biased;
        _ = access.changed(), if hosted => Err("GitHub access changed on the project computer. Retry the question.".into()),
        result = ask(repo) => result,
    }
}

pub(crate) fn run_if_requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(MODE)) {
        return false;
    }
    let Some(root) = args.next().map(PathBuf::from) else { return true };
    let hosted = match (args.next(), args.next()) {
        (Some(repo), Some(lease)) => {
            let Ok(repo) = repo.into_string() else { return true };
            Some(HostedAccess { repo, lease: lease.into() })
        }
        (None, None) => None,
        _ => return true,
    };
    if args.next().is_some() {
        return true;
    }
    let Some(root) = helper_root(&root) else { return true };
    if let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
        let _ = serve(&runtime, &root, hosted.as_ref(), std::io::stdin().lock(), std::io::stdout().lock());
    }
    true
}

fn helper_root(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let actual = path.canonicalize().ok()?;
    // Providers on Windows can normalize the verbatim prefix when forwarding argv.
    if dunce::simplified(&actual) != dunce::simplified(path) {
        return None;
    }
    context::check_directory(&actual).ok()?;
    Some(actual)
}

fn serve(
    runtime: &tokio::runtime::Runtime,
    root: &Path,
    repo: Option<&HostedAccess>,
    mut input: impl BufRead,
    mut output: impl Write,
) -> std::io::Result<()> {
    let mut initialized = false;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = input.by_ref().take(MAX_FRAME as u64 + 1).read_until(b'\n', &mut line)?;
        if n == 0 || n > MAX_FRAME {
            return Ok(());
        }
        let response = match serde_json::from_slice::<Value>(&line) {
            Ok(request) => runtime.block_on(reply(root, repo, &mut initialized, &request)),
            Err(_) => Some(error(&Value::Null, -32700, "Invalid JSON.")),
        };
        if let Some(response) = response {
            serde_json::to_writer(&mut output, &response)?;
            writeln!(output)?;
            output.flush()?;
        }
    }
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

async fn reply(
    root: &Path,
    repo: Option<&HostedAccess>,
    initialized: &mut bool,
    request: &Value,
) -> Option<Value> {
    let id = request.get("id")?;
    let params = &request["params"];
    let result = match request["method"].as_str() {
        Some("initialize") => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26" | "2025-06-18"))
                .unwrap_or("2025-11-25");
            *initialized = true;
            json!({"protocolVersion":version,"capabilities":{"tools":{}},
                "serverInfo":{"name":"coruby_project","version":env!("CARGO_PKG_VERSION")}})
        }
        Some("ping") => json!({}),
        _ if !*initialized => return Some(error(id, -32002, "Initialize the project tools first.")),
        Some("tools/list") => json!({"tools":definitions(repo.is_some_and(HostedAccess::active))}),
        Some("tools/call") => {
            let Some(name) = params["name"].as_str() else {
                return Some(error(id, -32602, "Missing tool name."));
            };
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let (failed, text) = match call(root, repo, name, arguments).await {
                Ok(value) => (false, value),
                Err(message) => (true, message),
            };
            json!({"content":[{"type":"text","text":text}],"isError":failed})
        }
        _ => return Some(error(id, -32601, "Unknown method.")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn definitions(hosted: bool) -> Vec<Value> {
    let path = json!({"type":"string","description":"Path relative to the selected project."});
    let limit = |max| json!({"type":"integer","minimum":1,"maximum":max});
    let tool = |name: &str, desc: &str, props: Value, required: &[&str]| {
        json!({"name":name,"description":desc,"inputSchema":{"type":"object","properties":props,
            "required":required,"additionalProperties":false},"annotations":{"readOnlyHint":true}})
    };
    let mut tools = vec![
        tool(
            "list_files",
            "Find project files below a relative directory.",
            json!({"path":path,"limit":limit(200)}),
            &[],
        ),
        tool(
            "search_files",
            "Find literal text in the selected project's readable files.",
            json!({"query":{"type":"string"},"limit":limit(100)}),
            &["query"],
        ),
        tool(
            "read_file",
            "Read lines from a file in the selected project.",
            json!({"path":path,"line":{"type":"integer","minimum":1},"limit":limit(200)}),
            &["path"],
        ),
        tool(
            "git_info",
            "Inspect this checkout's current branch, HEAD, recent commits and local branch names.",
            json!({}),
            &[],
        ),
    ];
    if hosted {
        tools.push(tool("list_pull_requests","Check open, closed and merged GitHub pull requests in this project's authorized repository. Filter by title words when the branch name is unknown. Use exact base or head branch names when known.",
            json!({"base":{"type":"string"},"head":{"type":"string"},"title":{"type":"string","minLength":1,"maxLength":80,"description":"Plain words to match in the PR title, for example AWS integration."},"limit":limit(100)}),&[]));
    }
    tools
}

#[derive(Deserialize)]
#[serde(tag = "name", content = "arguments", rename_all = "snake_case", deny_unknown_fields)]
enum Tool {
    ListFiles {
        path: Option<String>,
        limit: Option<usize>,
    },
    SearchFiles {
        query: String,
        limit: Option<usize>,
    },
    ReadFile {
        path: String,
        line: Option<usize>,
        limit: Option<usize>,
    },
    GitInfo {},
    ListPullRequests {
        base: Option<String>,
        head: Option<String>,
        title: Option<String>,
        limit: Option<usize>,
    },
}

async fn call(
    root: &Path,
    repo: Option<&HostedAccess>,
    name: &str,
    arguments: Value,
) -> Result<String, String> {
    let args = serde_json::from_value(json!({"name":name,"arguments":arguments}))
        .map_err(|_| "Unknown project tool or invalid arguments.")?;
    let result = match args {
        Tool::ListFiles { path, limit } => project_files::list_files(
            root,
            path.as_deref().unwrap_or("."),
            limit.unwrap_or(100).clamp(1, 200),
        )?,
        Tool::SearchFiles { query, limit } => {
            project_files::search_files(root, &query, limit.unwrap_or(30).clamp(1, 100))?
        }
        Tool::ReadFile { path, line, limit } => {
            return project_files::read_file(
                root,
                &path,
                line.unwrap_or(1),
                limit.unwrap_or(80).clamp(1, 200),
            );
        }
        Tool::GitInfo {} => repository::info(root).await?,
        Tool::ListPullRequests { base, head, title, limit } => {
            let repo =
                repo.ok_or("Enable GitHub pull request access for this project on its work laptop.")?;
            repo.while_active(repository::pull_requests(
                root,
                &repo.repo,
                base.as_deref(),
                head.as_deref(),
                title.as_deref(),
                limit.unwrap_or(30).clamp(1, 100),
            ))
            .await?
        }
    };
    Ok(result.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_path_spelling_preserves_the_selected_folder() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        assert_eq!(helper_root(&root), Some(root.clone()));
        assert_eq!(helper_root(dunce::simplified(&root)), Some(root));
        assert!(helper_root(Path::new(".")).is_none());
    }

    #[tokio::test]
    async fn a_file_grant_can_call_tools_but_cannot_select_a_hosted_repository() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        std::fs::write(root.join("changed.rs"), "new workspace content").unwrap();
        let mut ready = false;
        let request = |method: &str, p| json!({"jsonrpc":"2.0","id":1,"method":method,"params":p});
        let init =
            reply(&root, None, &mut ready, &request("initialize", json!({"protocolVersion":"2025-03-26"})))
                .await
                .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        let list = reply(&root, None, &mut ready, &request("tools/list", json!({}))).await.unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 4);
        let hosted = reply(
            &root,
            None,
            &mut ready,
            &request("tools/call", json!({"name":"list_pull_requests","arguments":{}})),
        )
        .await
        .unwrap();
        assert_eq!(hosted["result"]["isError"], true);
        assert_eq!(
            call(&root, None, "list_pull_requests", json!({"repository":"someone/else"})).await.unwrap_err(),
            "Unknown project tool or invalid arguments."
        );
        let read = call(&root, None, "read_file", json!({"path":"changed.rs"})).await.unwrap();
        assert!(read.contains("new workspace content"));
    }

    #[tokio::test]
    async fn a_helper_that_outlives_its_caller_loses_hosted_access() {
        let mut server = server(Path::new(".")).unwrap();
        let guard = server.bind_github(Some("owner/project".into())).unwrap().unwrap();
        let hosted = HostedAccess { repo: server.args[2].clone(), lease: server.args[3].clone().into() };
        assert!(hosted.active());
        assert_eq!(hosted.while_active(async { Ok(42) }).await.unwrap(), 42);
        let interrupted = hosted.while_active(std::future::pending::<Result<(), String>>());
        let (_, result) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                drop(guard);
            },
            interrupted
        );
        assert!(result.unwrap_err().contains("has ended"));
        assert!(!hosted.active());
    }

    #[tokio::test]
    async fn revoking_hosted_access_interrupts_an_authorized_question() {
        let (owner, access) = tokio::sync::watch::channel(Some("owner/project".to_owned()));
        let (started, running) = tokio::sync::oneshot::channel();
        let ask = tokio::spawn(with_access(access, |repo| async move {
            assert_eq!(repo.as_deref(), Some("owner/project"));
            started.send(()).unwrap();
            std::future::pending().await
        }));
        running.await.unwrap();
        owner.send_replace(None);
        assert!(ask.await.unwrap().unwrap_err().contains("GitHub access changed"));
    }
}
