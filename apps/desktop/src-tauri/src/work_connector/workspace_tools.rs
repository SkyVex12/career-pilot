//! Stdio MCP served by a short-lived copy of the installed app, before UI or account startup.
use super::{ProjectAccess, context, meeting_context, project_files, project_history, repository};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

const MODE: &str = "--coruby-project-tools";
const MAX_FRAME: usize = 64 * 1024;

// Only the work computer's configured servers are considered. Some older Slack and
// Atlassian servers omit MCP annotations, so recognize their specific retrieval operations.
pub(super) fn allows_work_tool(name: &str, annotations: &Value) -> bool {
    if annotations.get("destructiveHint").is_some_and(|hint| hint != false) {
        return false;
    }
    if let Some(read_only) = annotations.get("readOnlyHint") {
        return read_only == true;
    }
    matches!(
        name,
        "slack_search_messages"
            | "slack_search_public"
            | "slack_search_public_and_private"
            | "slack_search_all"
            | "slack_search_channels"
            | "slack_search_users"
            | "slack_list_channels"
            | "slack_list_user_channels"
            | "slack_get_channel_history"
            | "slack_get_thread_replies"
            | "slack_read_channel"
            | "slack_read_thread"
            | "slack_read_file"
            | "slack_read_user_profile"
            | "atlassianUserInfo"
            | "getAccessibleAtlassianResources"
            | "lookupJiraAccountId"
            | "listJiraProjects"
            | "getVisibleJiraProjects"
            | "searchJiraIssuesUsingJql"
            | "getJiraIssue"
            | "getConfluencePage"
            | "getConfluencePageAncestors"
            | "getConfluencePageFooterComments"
            | "getConfluenceSpaces"
            | "searchConfluenceUsingCql"
            | "searchAtlassian"
            | "fetchAtlassian"
            | "jira_get_user_profile"
            | "jira_get_all_projects"
            | "jira_search_projects"
            | "jira_get_issue"
            | "jira_search"
            | "confluence_get_page"
            | "confluence_search"
    )
}

#[derive(Clone, Serialize)]
pub(super) struct WorkspaceServer {
    pub(super) command: String,
    pub(super) args: Vec<String>,
}

impl WorkspaceServer {
    pub(super) fn bind_access(
        &mut self,
        sources: &ProjectAccess,
        meeting: Option<&Path>,
    ) -> Result<Option<tempfile::NamedTempFile>, String> {
        if sources == &ProjectAccess::default() && meeting.is_none() {
            return Ok(None);
        }
        let lease =
            tempfile::NamedTempFile::new().map_err(|_| "Couldn't prepare work sources for this question.")?;
        lease.as_file().try_lock().map_err(|_| "Couldn't activate work sources for this question.")?;
        let path = lease.path().to_str().ok_or("The work access lease path is not valid Unicode.")?;
        self.args
            .extend([serde_json::to_string(sources).map_err(|_| "Invalid project access.")?, path.into()]);
        if sources.work_context {
            self.args.push(
                serde_json::to_string(&project_history::HistoryHomes::from_owner())
                    .map_err(|_| "The work agent configuration path is unavailable.")?,
            );
        }
        if let Some(reader_path) = meeting {
            self.args.push(
                reader_path.to_str().ok_or("The meeting context reader path is not valid Unicode.")?.into(),
            );
        }
        Ok(Some(lease))
    }
}

struct HostedAccess {
    sources: ProjectAccess,
    lease: PathBuf,
    homes: project_history::HistoryHomes,
    meeting: Option<meeting_context::Endpoint>,
}

impl HostedAccess {
    // The asking process holds the exclusive lock for this turn. Cancellation and a crashed
    // parent release it, including when an agent or its helper survives the parent.
    fn active(&self) -> bool {
        std::fs::File::open(&self.lease)
            .is_ok_and(|f| matches!(f.try_lock_shared(), Err(std::fs::TryLockError::WouldBlock)))
    }

    async fn while_active<T>(&self, operation: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let expired = "Access to work sources for this question has ended.";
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
    mut access: tokio::sync::watch::Receiver<ProjectAccess>,
    ask: impl FnOnce(ProjectAccess) -> F,
) -> Result<String, String> {
    let sources = access.borrow_and_update().clone();
    let extended = sources != ProjectAccess::default();
    tokio::select! {
        biased;
        _ = access.changed(), if extended => Err("Work source access changed on the project computer. Retry the question.".into()),
        result = ask(sources) => result,
    }
}

pub(crate) fn run_if_requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(MODE)) {
        return false;
    }
    let Some(root) = args.next().map(PathBuf::from) else { return true };
    let hosted = match (args.next(), args.next()) {
        (Some(settings), Some(lease)) => {
            let Some(sources) = settings.to_str().and_then(|s| serde_json::from_str::<ProjectAccess>(s).ok())
            else {
                return true;
            };
            let homes = if sources.work_context {
                let Some(homes) =
                    args.next().and_then(|arg| arg.to_str().and_then(|s| serde_json::from_str(s).ok()))
                else {
                    return true;
                };
                homes
            } else {
                Default::default()
            };
            let meeting = match args.next() {
                Some(arg) => match meeting_context::Endpoint::load(Path::new(&arg)) {
                    Some(reader) => Some(reader),
                    None => return true,
                },
                None => None,
            };
            Some(HostedAccess { sources, lease: lease.into(), homes, meeting })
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
        Some("tools/list") => json!({"tools":definitions(repo.filter(|a| a.active()))}),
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

fn definitions(host: Option<&HostedAccess>) -> Vec<Value> {
    let access = host.map(|h| &h.sources);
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
    if access.is_some_and(|a| a.github_repository.is_some()) {
        tools.push(tool(
            "list_pull_requests",
            concat!(
                "Check open, closed and merged PRs in this project's authorized GitHub repository. ",
                "For a feature or ticket, first search title words or the ticket ID across head branches. ",
                "Keep any target branch the user specified. If the title search is empty, check ",
                "relevant branch names found in the checkout. For an exact branch question, use its branch filter."
            ),
            json!({
                "base":{"type":"string","description":"Exact target branch."},
                "head":{"type":"string","description":"Exact source branch. Omit for a feature search across source branches."},
                "title":{"type":"string","minLength":1,"maxLength":80,"description":"Feature words or a ticket ID to match in PR titles."},
                "check_authorship":{"type":"boolean","default":false,"description":"For a question about who opened a PR, compare its author to the connected GitHub account on the project computer."},
                "limit":limit(100)
            }),
            &[],
        ));
    }
    if access.is_some_and(|a| a.work_context) {
        tools.push(tool("search_project_chats", "List or search earlier Claude Code and Codex conversations saved for this exact project on the work computer. Use when a question refers to prior discussions or decisions.",
            json!({"query":{"type":"string","maxLength":256},"limit":limit(20)}),&[]));
        tools.push(tool("read_project_chat", "Read user and assistant messages from a matching saved project conversation. Use a session handle returned by search_project_chats.",
            json!({"session":{"type":"string"},"limit":limit(50),"before":{"type":"string","description":"Pass the next_before cursor from the previous page to read earlier messages."}}),&["session"]));
    }
    if host.is_some_and(|h| h.meeting.is_some()) {
        tools.push(tool(
            "read_meeting_context",
            "Read the full discussion captured up to this question. Page forward with next_start, or find a case-sensitive literal phrase.",
            json!({
                "start":{"type":"integer","minimum":0,"description":"Unicode character offset; defaults to zero."},
                "query":{"type":"string","minLength":1,"maxLength":256},
                "limit":limit(6000)
            }),
            &[],
        ));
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
    ReadMeetingContext {
        start: Option<usize>,
        query: Option<String>,
        limit: Option<usize>,
    },
    SearchProjectChats {
        query: Option<String>,
        limit: Option<usize>,
    },
    ReadProjectChat {
        session: String,
        limit: Option<usize>,
        before: Option<String>,
    },
    ListPullRequests {
        base: Option<String>,
        head: Option<String>,
        title: Option<String>,
        limit: Option<usize>,
        #[serde(default)]
        check_authorship: bool,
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
        Tool::ReadMeetingContext { start, query, limit } => {
            let (host, reader) = repo
                .and_then(|a| a.meeting.as_ref().map(|r| (a, r)))
                .ok_or("The full meeting context reader is unavailable for this question.")?;
            host.while_active(reader.read(start.unwrap_or(0), query.as_deref(), limit.unwrap_or(4000)))
                .await?
        }
        Tool::SearchProjectChats { query, limit } => {
            let access = repo
                .filter(|a| a.sources.work_context)
                .ok_or("Project chat history is unavailable to this agent on the project computer.")?;
            access
                .while_active(project_history::list(
                    root,
                    query.as_deref(),
                    limit.unwrap_or(10).clamp(1, 20),
                    &access.homes,
                ))
                .await?
        }
        Tool::ReadProjectChat { session, limit, before } => {
            let access = repo
                .filter(|a| a.sources.work_context)
                .ok_or("Project chat history is unavailable to this agent on the project computer.")?;
            access
                .while_active(project_history::read(
                    root,
                    &session,
                    limit.unwrap_or(16).clamp(1, 50),
                    before.as_deref(),
                    &access.homes,
                ))
                .await?
        }
        Tool::ListPullRequests { base, head, title, limit, check_authorship } => {
            let repo = repo.ok_or("This project connection has no verified github.com origin.")?;
            let origin = repo
                .sources
                .github_repository
                .as_deref()
                .ok_or("This project connection has no verified github.com origin.")?;
            repo.while_active(repository::pull_requests(
                root,
                origin,
                base.as_deref(),
                head.as_deref(),
                title.as_deref(),
                limit.unwrap_or(30).clamp(1, 100),
                check_authorship,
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
            call(&root, None, "list_pull_requests", json!({"check_authorship":true})).await.unwrap_err(),
            "This project connection has no verified github.com origin."
        );
        assert_eq!(
            call(&root, None, "list_pull_requests", json!({"check_authorship":"true"})).await.unwrap_err(),
            "Unknown project tool or invalid arguments."
        );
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
        let sources = ProjectAccess {
            github_repository: Some("owner/project".into()),
            work_context: true,
            ..Default::default()
        };
        let guard = server.bind_access(&sources, None).unwrap().unwrap();
        let hosted = HostedAccess {
            sources: serde_json::from_str(&server.args[2]).unwrap(),
            lease: server.args[3].clone().into(),
            homes: serde_json::from_str(&server.args[4]).unwrap(),
            meeting: None,
        };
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
        let (owner, access) =
            tokio::sync::watch::channel(ProjectAccess { work_context: true, ..Default::default() });
        let (started, running) = tokio::sync::oneshot::channel();
        let ask = tokio::spawn(with_access(access, |sources| async move {
            assert!(sources.work_context);
            started.send(()).unwrap();
            std::future::pending().await
        }));
        running.await.unwrap();
        owner.send_replace(Default::default());
        assert!(ask.await.unwrap().unwrap_err().contains("Work source access changed"));
    }

    #[test]
    fn work_operations_require_read_only_metadata_or_a_known_lookup() {
        assert!(allows_work_tool("lookup", &json!({"readOnlyHint":true})));
        for read in [
            "slack_read_thread",
            "slack_list_user_channels",
            "slack_search_public",
            "slack_search_public_and_private",
            "atlassianUserInfo",
            "getAccessibleAtlassianResources",
            "getVisibleJiraProjects",
            "listJiraProjects",
            "lookupJiraAccountId",
            "searchJiraIssuesUsingJql",
            "jira_get_user_profile",
            "jira_get_all_projects",
            "jira_search_projects",
            "jira_search",
        ] {
            assert!(allows_work_tool(read, &Value::Null));
            assert!(!allows_work_tool(read, &json!({"readOnlyHint":false})));
            assert!(!allows_work_tool(read, &json!({"destructiveHint":true})));
        }
        assert!(allows_work_tool("getJiraIssue", &json!({})));
        for name in [
            "lookup",
            "send_message",
            "slack_read_thread_and_post",
            "jira_create_issue",
            "editJiraIssue",
            "executeWrite",
            "executeDestructive",
            "searchJiraIssuesUsingJqlAndUpdate",
        ] {
            assert!(!allows_work_tool(name, &Value::Null));
        }
        assert!(!allows_work_tool("getJiraIssue", &json!({"readOnlyHint":false})));
        assert!(!allows_work_tool("slack_read_thread", &json!({"readOnlyHint":true,"destructiveHint":true})));
    }

    #[tokio::test]
    async fn chat_history_is_only_available_with_an_active_work_grant() {
        let root = tempfile::tempdir().unwrap();
        let mut server = server(root.path()).unwrap();
        let sources = ProjectAccess { work_context: true, ..Default::default() };
        let lease = server.bind_access(&sources, None).unwrap().unwrap();
        let access =
            HostedAccess { sources, lease: lease.path().into(), homes: Default::default(), meeting: None };
        let list = json!({"id":1,"method":"tools/list","params":{}});
        let advertised = |response: Value| {
            response["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "search_project_chats")
        };
        let mut ready = true;
        assert!(advertised(reply(root.path(), Some(&access), &mut ready, &list).await.unwrap()));
        assert!(!advertised(reply(root.path(), None, &mut ready, &list).await.unwrap()));
        drop(lease);
        assert!(!advertised(reply(root.path(), Some(&access), &mut ready, &list).await.unwrap()));
        assert!(
            call(root.path(), Some(&access), "read_project_chat", json!({"session":"outside"}))
                .await
                .unwrap_err()
                .contains("has ended")
        );
    }

    #[tokio::test]
    async fn long_meeting_discussion_is_searchable_only_for_its_own_live_turn() {
        let root = tempfile::tempdir().unwrap();
        let mut server = server(root.path()).unwrap();
        let transcript = format!(
            "Alex: Opening {}秘密の合意 🟢{}Jay: Last question",
            "𝄞".repeat(8000),
            "à".repeat(48_000)
        );
        let inline = meeting_context::preview(&transcript);
        assert!(inline.starts_with("Alex: Opening") && inline.ends_with("Jay: Last question"));
        assert!(!inline.contains("秘密の合意"));
        let reader = meeting_context::LiveReader::for_overflow(Some(&transcript)).await.unwrap().unwrap();
        // Even a plain selected-folder grant can read this turn's discussion.
        let sources = ProjectAccess::default();
        let descriptor = reader.path().to_owned();
        let lease = server.bind_access(&sources, Some(&descriptor)).unwrap().unwrap();
        assert_eq!(Path::new(server.args.last().unwrap()), descriptor);
        let secrets: Value = serde_json::from_slice(&std::fs::read(&descriptor).unwrap()).unwrap();
        assert!(secrets.get("meeting_context").is_none());
        let args = serde_json::to_string(&server).unwrap();
        for secret in [
            secrets["request_key"].as_str().unwrap(),
            secrets["response_key"].as_str().unwrap(),
            "秘密の合意",
            "Alex: Opening",
        ] {
            assert!(!args.contains(secret));
        }
        let access = HostedAccess {
            sources,
            lease: lease.path().into(),
            homes: Default::default(),
            meeting: meeting_context::Endpoint::load(&descriptor),
        };
        assert!(definitions(Some(&access)).iter().any(|t| t["name"] == "read_meeting_context"));
        assert!(!definitions(None).iter().any(|t| t["name"] == "read_meeting_context"));
        let query = json!({"query":"秘密の合意","limit":60});
        let found = call(root.path(), Some(&access), "read_meeting_context", query.clone()).await.unwrap();
        let found: Value = serde_json::from_str(&found).unwrap();
        assert!(found["text"].as_str().unwrap().contains("秘密の合意 🟢"));
        let next = found["next_start"].as_u64().unwrap();
        let page =
            call(root.path(), Some(&access), "read_meeting_context", json!({"start":next, "limit":20}))
                .await
                .unwrap();
        let page: Value = serde_json::from_str(&page).unwrap();
        assert_eq!(page["text"], transcript.chars().skip(next as usize).take(20).collect::<String>());
        assert!(call(root.path(), None, "read_meeting_context", query.clone()).await.is_err());
        drop(reader);
        assert!(!descriptor.exists());
        assert!(call(root.path(), Some(&access), "read_meeting_context", query).await.is_err());
    }
}
