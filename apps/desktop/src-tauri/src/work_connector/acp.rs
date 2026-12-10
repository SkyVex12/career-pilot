use super::agent::{Diagnostic, command, finished_text};
use super::approvals::WorkApprovals;
use super::project_files;
use super::stream::{Draft, event, rpc};
use super::usage::{self, Publisher};
use super::workspace_tools::WorkspaceServer;
use crate::agent_hub::AgentLaunch;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use tokio::io::{AsyncBufRead, AsyncWrite, BufReader};

pub(super) fn verify(launch: &AgentLaunch) -> Result<(), String> {
    if !launch.program.is_absolute() || !launch.program.is_file() {
        return Err(
            "The registered agent executable is unavailable. Choose it again on the work laptop.".into()
        );
    }
    Ok(())
}

/// Windows credential records have a small size limit. Pin the full invocation without
/// duplicating arbitrarily long local argv in the grant. Argument boundaries are included.
pub(crate) fn fingerprint(launch: &mut AgentLaunch) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    verify(launch)?;
    launch.program =
        std::fs::canonicalize(&launch.program).map_err(|_| "Choose an accessible local agent executable.")?;
    let invocation = serde_json::to_vec(&(&launch.program, &launch.args))
        .map_err(|_| "Choose a valid local agent executable.")?;
    Ok(format!("{:x}", Sha256::digest(invocation)))
}

pub(super) async fn answer(
    launch: &AgentLaunch,
    project: &Path,
    prompt: &str,
    publish: &Publisher,
    server: &WorkspaceServer,
    work_context: bool,
    approvals: &WorkApprovals,
) -> Result<String, String> {
    verify(launch)?;
    let mut cmd = command(&launch.program, project)?;
    cmd.args(&launch.args);
    let mut child = cmd.spawn().map_err(|_| "Couldn't start the registered agent on the work laptop.")?;
    let mut diagnostic = Diagnostic::capture(&mut child);
    let mut input = child.stdin.take().ok_or("The registered agent has no input pipe.")?;
    let mut output = BufReader::new(child.stdout.take().ok_or("The registered agent has no output pipe.")?);
    match converse(
        &mut output,
        &mut input,
        project,
        prompt,
        publish,
        server,
        work_context.then_some(approvals),
    )
    .await
    {
        Ok(answer) => Ok(answer),
        Err(error) => Err(diagnostic.failure(error).await),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRead {
    session_id: String,
    path: String,
    line: Option<usize>,
    limit: Option<usize>,
}

#[derive(Default)]
struct WorkCall {
    name: Option<String>,
    kind: Option<String>,
    annotations: Value,
}

impl WorkCall {
    fn update(&mut self, update: &Value) {
        if let Some(name) = update["name"].as_str() {
            self.name = (name.len() <= 256).then(|| name.to_owned());
        }
        if let Some(kind) = update["kind"].as_str() {
            self.kind = Some(kind.chars().take(32).collect());
        }
        if let Some(hints) = update.get("annotations") {
            let mut annotations = serde_json::Map::new();
            for key in ["readOnlyHint", "destructiveHint"] {
                if let Some(value) = hints.get(key) {
                    annotations
                        .insert(key.into(), json!(value.as_bool().unwrap_or(key == "destructiveHint")));
                }
            }
            self.annotations = Value::Object(annotations);
        }
    }

    fn permitted(&self) -> Option<(&str, &str)> {
        let (server, tool) = self.name.as_deref()?.strip_prefix("mcp__")?.split_once("__")?;
        if !matches!(self.kind.as_deref(), None | Some("read" | "search" | "fetch" | "other")) {
            return None;
        }
        super::workspace_tools::allows_work_tool(tool, &self.annotations).then_some((server, tool))
    }
}

async fn client_response(
    method: &str,
    id: &Value,
    params: Value,
    project: &Path,
    session: Option<&str>,
    work_calls: Option<&mut std::collections::HashMap<String, WorkCall>>,
    approvals: Option<&WorkApprovals>,
) -> Value {
    let error =
        |code: i32, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
    match method {
        "session/request_permission" => {
            if let Some(calls) = work_calls
                && session.is_some()
                && params["sessionId"].as_str() == session
                && let Some(call_id) = params["toolCall"]["toolCallId"].as_str()
            {
                let mut call = calls.remove(call_id).unwrap_or_default();
                call.update(&params["toolCall"]);
                let permitted = call.permitted();
                if permitted.is_none()
                    && let (Some(approvals), Some(name)) = (approvals, call.name.as_deref())
                {
                    approvals.policy_blocked(name);
                }
                if let Some((server, tool)) = permitted
                    && let Some(approvals) = approvals
                    && let Some(option) = params["options"].as_array().and_then(|opts| {
                        opts.iter().find(|o| o["kind"] == "allow_once").and_then(|o| o["optionId"].as_str())
                    })
                    && approvals.allow(server, tool).await
                {
                    return json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"selected","optionId":option}}});
                }
            }
            json!({"jsonrpc":"2.0","id":id,"result":{"outcome":{"outcome":"cancelled"}}})
        }
        "fs/read_text_file" => {
            let Ok(request) = serde_json::from_value::<FileRead>(params) else {
                return error(-32602, "Invalid file read parameters.");
            };
            if session != Some(&request.session_id) || !Path::new(&request.path).is_absolute() {
                return error(-32602, "The active session and an absolute project path are required.");
            }
            let root = project.to_owned();
            let read = tokio::task::spawn_blocking(move || {
                project_files::read_file(
                    &root,
                    &request.path,
                    request.line.unwrap_or(1),
                    request.limit.unwrap_or(usize::MAX),
                )
            })
            .await;
            match read {
                Ok(Ok(content)) => json!({"jsonrpc":"2.0","id":id,"result":{"content":content}}),
                Ok(Err(message)) => error(-32000, &message),
                Err(_) => error(-32603, "The project file read was interrupted."),
            }
        }
        _ => error(-32601, "Unsupported client capability"),
    }
}

async fn converse(
    output: &mut (impl AsyncBufRead + Unpin),
    input: &mut (impl AsyncWrite + Unpin),
    project: &Path,
    prompt: &str,
    publish: &Publisher,
    server: &WorkspaceServer,
    approvals: Option<&WorkApprovals>,
) -> Result<String, String> {
    rpc(input, json!({"jsonrpc":"2.0","id":1,"method":"initialize",
        "params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true}},"clientInfo":{"name":"coruby","version":env!("CARGO_PKG_VERSION")}}})).await?;
    let mut pending = 1;
    let mut session = None;
    let mut draft = Draft::default();
    let mut work_calls = std::collections::HashMap::<String, WorkCall>::new();
    while let Some(msg) = event(output).await? {
        if msg["jsonrpc"] != "2.0" {
            return Err("The registered agent returned an invalid ACP message.".into());
        }
        if let Some(method) = msg["method"].as_str() {
            if let Some(id) = msg.get("id") {
                let response = client_response(
                    method,
                    id,
                    msg["params"].clone(),
                    project,
                    session.as_deref(),
                    approvals.is_some().then_some(&mut work_calls),
                    approvals,
                )
                .await;
                rpc(input, response).await?;
            } else if method == "session/update"
                && pending == 3
                && msg["params"]["sessionId"].as_str() == session.as_deref()
            {
                let update = &msg["params"]["update"];
                match update["sessionUpdate"].as_str() {
                    Some("tool_call" | "tool_call_update") if approvals.is_some() => {
                        if let Some(id) = update["toolCallId"].as_str().filter(|s| s.len() <= 256) {
                            if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                                work_calls.remove(id);
                            } else if work_calls.contains_key(id) || work_calls.len() < 128 {
                                work_calls.entry(id.to_owned()).or_default().update(update);
                            }
                        }
                    }
                    Some("agent_message_chunk") if update["content"]["type"] == "text" => {
                        if let Some(text) = update["content"]["text"].as_str() {
                            draft.append(text, publish);
                        }
                    }
                    Some("usage_update") => usage::acp_context(publish, update),
                    _ => {}
                }
            }
            continue;
        }
        if msg["id"] != pending {
            continue;
        }
        if msg["error"].is_object() {
            let known = super::provider_error::from_event(&msg);
            let generic = if msg["error"]["code"] == -32000 {
                "Open and sign in to the registered agent on the work laptop, then retry."
            } else {
                "The registered agent rejected the request. Check its ACP setup on the work laptop."
            };
            return Err(known.unwrap_or(generic).into());
        }
        let result = &msg["result"];
        match pending {
            1 => {
                if result["protocolVersion"] != 1 {
                    return Err(
                        "The registered agent must support ACP version 1 over standard input and output."
                            .into(),
                    );
                }
                rpc(input,json!({"jsonrpc":"2.0","id":2,"method":"session/new","params":{
                    "cwd":dunce::simplified(project),
                    "mcpServers":[{"name":"coruby_project","command":server.command,"args":server.args,"env":[]}]
                }})).await?;
                pending = 2;
            }
            2 => {
                let id = result["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 1024)
                    .ok_or("The registered agent returned an invalid session.")?;
                session = Some(id.to_owned());
                rpc(input,json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":id,"prompt":[{"type":"text","text":prompt}]}})).await?;
                pending = 3;
            }
            _ => {
                return match result["stopReason"].as_str() {
                    Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal") => {
                        finished_text(&draft.text)
                    }
                    Some("cancelled") => Err("The registered agent cancelled the question.".into()),
                    _ => Err("The registered agent did not finish its answer.".into()),
                };
            }
        }
    }
    Err("The registered agent closed before finishing its answer.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::work_connector::usage::Progress;
    use tokio::io::{duplex, split};
    use tokio::sync::watch;

    #[test]
    fn grant_pin_covers_the_executable_and_argument_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("runner");
        std::fs::write(&program, b"local fixture").unwrap();
        let mut launch = AgentLaunch { program, args: vec!["a b".into()] };
        let pinned = fingerprint(&mut launch).unwrap();
        assert_eq!(pinned.len(), 64);
        assert_eq!(pinned, fingerprint(&mut launch).unwrap());
        launch.args = vec!["a".into(), "b".into()];
        assert_ne!(pinned, fingerprint(&mut launch).unwrap());
        launch.program = "relative".into();
        assert!(fingerprint(&mut launch).is_err());
    }

    #[tokio::test]
    async fn negotiated_session_reads_project_text_and_streams_only_answer_text() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let source = root.join("main.rs");
        std::fs::write(&source, "first\nsecond\nthird\n").unwrap();
        let server = super::super::workspace_tools::server(&root).unwrap();
        let (client, agent) = duplex(8192);
        let (client_read, mut client_write) = split(client);
        let (agent_read, mut agent_write) = split(agent);
        let mut agent_read = BufReader::new(agent_read);
        let mut client_read = BufReader::new(client_read);
        let (publish, mut meeting) = watch::channel(Progress::default());
        let local_agent = async {
            let init = event(&mut agent_read).await.unwrap().unwrap();
            assert_eq!(init["method"], "initialize");
            assert_eq!(init["params"]["clientCapabilities"], json!({"fs":{"readTextFile":true}}));
            rpc(&mut agent_write, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}))
                .await
                .unwrap();
            let open = event(&mut agent_read).await.unwrap().unwrap();
            assert_eq!(open["method"], "session/new");
            assert_eq!(open["params"]["cwd"], json!(dunce::simplified(&root)));
            assert_eq!(
                open["params"]["mcpServers"],
                json!([{"name":"coruby_project","command":server.command,"args":server.args,"env":[]}])
            );
            rpc(&mut agent_write, json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"local"}}))
                .await
                .unwrap();
            let prompt = event(&mut agent_read).await.unwrap().unwrap();
            assert_eq!(prompt["params"]["prompt"], json!([{"type":"text","text":"Grounded question"}]));
            for method in ["session/request_permission", "terminal/create", "fs/write_text_file"] {
                rpc(&mut agent_write, json!({"jsonrpc":"2.0","id":99,"method":method,"params":{}}))
                    .await
                    .unwrap();
                let denial = event(&mut agent_read).await.unwrap().unwrap();
                assert_eq!(denial["id"], 99);
                if method == "session/request_permission" {
                    assert_eq!(denial["result"]["outcome"]["outcome"], "cancelled");
                } else {
                    assert_eq!(denial["error"]["code"], -32601);
                }
            }
            for (session, path, allowed) in [
                ("another", source.as_path(), false),
                ("local", Path::new("main.rs"), false),
                ("local", root.parent().unwrap(), false),
                ("local", dunce::simplified(&source), true),
            ] {
                rpc(
                    &mut agent_write,
                    json!({"jsonrpc":"2.0","id":98,"method":"fs/read_text_file","params":{
                    "sessionId":session,"path":path,"line":2,"limit":1}}),
                )
                .await
                .unwrap();
                let result = event(&mut agent_read).await.unwrap().unwrap();
                if allowed {
                    assert_eq!(result["result"]["content"], "second\n");
                } else {
                    assert!(result["error"]["code"].is_number());
                }
            }
            for (session, kind, text) in [
                ("local", "agent_thought_chunk", "private"),
                ("another", "agent_message_chunk", "wrong"),
                ("local", "agent_message_chunk", "Early"),
            ] {
                rpc(&mut agent_write,json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}}})).await.unwrap();
            }
            meeting.changed().await.unwrap();
            assert_eq!(meeting.borrow_and_update().text, "Early");
            rpc(&mut agent_write,json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"local","update":{"sessionUpdate":"usage_update","size":1000,"used":40,"cost":{"amount":9,"currency":"USD"}}}})).await.unwrap();
            rpc(&mut agent_write,json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"local","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":" answer."}}}})).await.unwrap();
            rpc(&mut agent_write, json!({"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}))
                .await
                .unwrap();
        };
        let (_, result) = tokio::time::timeout(std::time::Duration::from_secs(4), async {
            tokio::join!(
                local_agent,
                converse(
                    &mut client_read,
                    &mut client_write,
                    &root,
                    "Grounded question",
                    &publish,
                    &server,
                    None
                )
            )
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap(), "Early answer.");
        assert_eq!(json!(meeting.borrow().usage), json!({"context_window":1000,"context_tokens":40}));
    }

    #[tokio::test]
    async fn work_access_approves_only_a_named_lookup_for_the_right_session_once() {
        let root = Path::new(".");
        let opts =
            json!([{"kind":"allow_always","optionId":"forever"},{"kind":"allow_once","optionId":"once"}]);
        for (name, session, enabled, user_approved, expected) in [
            ("mcp__atlassian__getJiraIssue", "meeting", true, true, "selected"),
            ("mcp__atlassian__getJiraIssue", "meeting", true, false, "cancelled"),
            ("mcp__atlassian__getJiraIssue", "other", true, true, "cancelled"),
            ("mcp__atlassian__getJiraIssue", "meeting", false, true, "cancelled"),
            ("mcp__slack__slack_send_message", "meeting", true, true, "cancelled"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let (recorder, recorded) = crate::support_reports::Recorder::capture_for_test(temp.path());
            let approvals = WorkApprovals::fixed(user_approved).with_recorder(recorder);
            let mut calls = std::collections::HashMap::new();
            calls
                .entry("call".into())
                .or_insert_with(WorkCall::default)
                .update(&json!({"name":name,"kind":"other"}));
            let params = json!({"sessionId":session,"toolCall":{"toolCallId":"call"},"options":opts});
            let result = client_response(
                "session/request_permission",
                &json!(8),
                params,
                root,
                Some("meeting"),
                enabled.then_some(&mut calls),
                Some(&approvals),
            )
            .await;
            assert_eq!(result["id"], 8);
            assert_eq!(result["result"]["outcome"]["outcome"], expected);
            if expected == "selected" {
                assert_eq!(result["result"]["outcome"]["optionId"], "once");
            }
            let events = recorded();
            if name == "mcp__slack__slack_send_message" {
                assert_eq!(events[0]["code"], "work_tool_policy_blocked");
            } else {
                assert_eq!(events, json!([]));
            }
        }
    }
}
