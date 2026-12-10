use super::agent::{AgentSettings, Diagnostic, Provider, command, finished_text};
use super::{
    provider_error,
    usage::{self, Publisher},
};
use serde_json::{Value, json};
use std::future::Future;
use std::path::Path;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

mod repo_mcp;
mod work_mcp;

const MAX_EVENT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ANSWER_CHARS: usize = 16_000;

pub(super) async fn event(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<Value>, String> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let length = (&mut *reader)
            .take(MAX_EVENT_BYTES + 1)
            .read_until(b'\n', &mut buf)
            .await
            .map_err(|_| "Couldn't read the local agent stream.")?;
        if length == 0 {
            return Ok(None);
        }
        if length as u64 > MAX_EVENT_BYTES {
            return Err("The local agent sent an oversized event.".into());
        }
        if buf.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        return serde_json::from_slice(&buf)
            .map(Some)
            .map_err(|_| "The local agent sent an invalid event.".into());
    }
}

fn bounded(value: &str) -> String {
    value.chars().take(MAX_ANSWER_CHARS).collect()
}

#[derive(Default)]
pub(super) struct Draft {
    pub(super) text: String,
    length: usize,
}

impl Draft {
    fn push(&mut self, delta: &str) {
        for c in delta.chars().take(MAX_ANSWER_CHARS - self.length) {
            self.text.push(c);
            self.length += 1;
        }
    }

    pub(super) fn append(&mut self, delta: &str, partial: &Publisher) {
        let old = self.length;
        self.push(delta);
        if self.length != old {
            partial.send_modify(|snapshot| snapshot.text.clone_from(&self.text));
        }
    }
}

pub(super) fn claude_command(
    binary: &Path,
    root: &Path,
    settings: &AgentSettings,
    server: &super::workspace_tools::WorkspaceServer,
    project_settings: Option<&super::claude_mcp::ProjectSettings>,
) -> Result<tokio::process::Command, String> {
    let mut cmd = command(binary, root)?;
    // Surface a failure on the first request. Retrying is an explicit action in meeting chat.
    cmd.env("CLAUDE_CODE_MAX_RETRIES", "0")
        .env_remove("CLAUDE_CODE_RETRY_WATCHDOG")
        .env("ENABLE_TOOL_SEARCH", "false")
        .env("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "1");
    // Claude detects whether its cwd is a checkout. Keep that accurate without collecting
    // an ambient Git status snapshot, walking up to an unrelated checkout, or running hooks.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    if let Some(parent) = root.parent() {
        cmd.env("GIT_CEILING_DIRECTORIES", parent);
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_COUNT", "2")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
        .env("GIT_CONFIG_VALUE_0", "false")
        .env("GIT_CONFIG_KEY_1", "core.hooksPath")
        .env("GIT_CONFIG_VALUE_1", binary);
    let mut policy = json!({"disableAllHooks":true,"autoMemoryEnabled":false,"claudeMdExcludes":["**/**"],
        "includeGitInstructions":false,"permissions":{"deny":["Read"],"blockReadsOutsideWorkingDirectories":true}});
    if project_settings.is_some() {
        // Headless Claude automatically runs every project .mcp.json when project settings
        // are enabled. Supply only the owner's previously approved project configuration.
        cmd.args([
            "--input-format",
            "stream-json",
            "--setting-sources",
            "user,local",
            "--permission-mode",
            "default",
            "--permission-prompt-tool",
            "stdio",
        ]);
    } else {
        policy["disableClaudeAiConnectors"] = json!(true);
        cmd.args(["--strict-mcp-config", "--setting-sources", "", "--permission-mode", "dontAsk"]);
    }
    cmd.args(Provider::Claude.args()).arg("--settings").arg(policy.to_string()).arg("--mcp-config");
    if let Some(file) = project_settings.and_then(|p| p.config_file.as_ref()) {
        cmd.arg(file.path());
    }
    cmd.arg(json!({"mcpServers": {"coruby_project": server}}).to_string());
    if let Some(model) = &settings.model {
        cmd.args(["--model", model]);
    }
    if let Some(effort) = &settings.effort {
        cmd.args(["--effort", effort]);
    }
    Ok(cmd)
}

const CLAUDE_NO_RESPONSE: &str = "Claude Code exited before starting its response.";
const CLAUDE_INTERRUPTED: &str = "Claude Code closed the stream before finishing its answer.";

pub(super) async fn claude(
    binary: &Path,
    root: &Path,
    prompt: impl Future<Output = Result<String, String>>,
    settings: &AgentSettings,
    partial: &Publisher,
    server: &super::workspace_tools::WorkspaceServer,
    work: Option<(String, &super::approvals::WorkApprovals)>,
) -> Result<String, String> {
    let project = match work {
        Some((question, approvals)) => Some((super::claude_mcp::prepare(root).await?, question, approvals)),
        None => None,
    };
    let mut cmd =
        claude_command(binary, root, settings, server, project.as_ref().map(|(config, _, _)| config))?;
    let mut child = cmd.spawn().map_err(|_| "Couldn't start Claude Code on the work laptop.")?;
    let mut diagnostic = Diagnostic::capture(&mut child);
    let mut input = child.stdin.take().ok_or("Claude Code input unavailable.")?;
    let output = child.stdout.take().ok_or("Claude Code output unavailable.")?;
    let mut reader = BufReader::new(output);
    // Older CLIs expand @file directly from prompt text, even with built-in tools disabled.
    let prompt = async { Ok::<_, String>(prompt.await?.replace('@', r"\u0040")) };
    let outcome = if let Some((project, question, approvals)) = project {
        let mut work =
            super::claude_mcp::configure(project, server, &question, &mut input, &mut reader).await?;
        let request = format!(
            "Claude work MCP status on the project computer: {}. This inventory covers Claude's external services. CoRuby's project tools, including any authorized GitHub PR lookup, are listed separately. For a missing work service, report the specific connection or tool limitation.\n{}",
            work.availability(),
            prompt.await?
        );
        rpc(&mut input, json!({"type":"user","message":{"role":"user","content":request}})).await?;
        let result =
            read_claude_with_tools(&mut reader, partial, Some((&mut input, &mut work, approvals))).await;
        drop(input);
        result
    } else {
        let write = async move {
            let request = prompt.await?;
            input.write_all(request.as_bytes()).await.map_err(|_| "Couldn't write to Claude Code.")?;
            input.shutdown().await.map_err(|_| "Couldn't finish writing to Claude Code.".to_string())
        };
        tokio::try_join!(write, read_claude(&mut reader, partial)).map(|(_, text)| text)
    };
    let text = match outcome {
        Ok(result) => result,
        Err(error) => {
            let error = diagnostic.failure(error).await;
            if matches!(error.as_str(), CLAUDE_NO_RESPONSE | CLAUDE_INTERRUPTED)
                && let Ok(Some(status)) = child.try_wait()
            {
                if let Some(code) = status.code().filter(|code| *code != 0) {
                    return Err(format!("{error} Exit code {code}."));
                }
                #[cfg(unix)]
                if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
                    return Err(format!("{error} Process signal {signal}."));
                }
            }
            return Err(error);
        }
    };
    if !child.wait().await.map_err(|_| "Couldn't wait for Claude Code.")?.success() {
        return Err(diagnostic.failure("Claude Code couldn't answer. Check the selected model, sign-in and usage limit on the work laptop.".into()).await);
    }
    Ok(text)
}

pub(super) async fn read_claude(
    reader: &mut (impl AsyncBufRead + Unpin),
    partial: &Publisher,
) -> Result<String, String> {
    read_claude_with_tools(reader, partial, None).await
}

async fn read_claude_with_tools(
    reader: &mut (impl AsyncBufRead + Unpin),
    partial: &Publisher,
    mut work: Option<(
        &mut tokio::process::ChildStdin,
        &mut super::claude_mcp::WorkTools,
        &super::approvals::WorkApprovals,
    )>,
) -> Result<String, String> {
    let mut draft = Draft::default();
    let mut last_message = None;
    let mut model = None;
    let mut provider_failure: Option<&str> = None;
    let mut saw_event = false;
    loop {
        let incoming = if let Some((input, policy, approvals)) = work.as_mut() {
            policy.next_event(*input, reader, approvals).await
        } else {
            event(reader).await
        };
        let Some(msg) = incoming.map_err(|error| provider_failure.map_or(error, str::to_owned))? else {
            break;
        };
        saw_event = true;
        if msg["type"] == "control_request" {
            continue;
        }
        if !msg["parent_tool_use_id"].is_null() {
            continue;
        }
        usage::claude_event(partial, &msg, &mut model);
        match msg["type"].as_str() {
            Some("system") if msg["subtype"] == "init" => {
                let connected = msg["mcp_servers"].as_array().is_some_and(|servers| {
                    servers.iter().any(|s| s["name"] == "coruby_project" && s["status"] == "connected")
                });
                if !connected {
                    return Err("Claude Code couldn't connect to this folder's CoRuby project tools. Check that the folder is available, then retry.".into());
                }
            }
            Some("assistant") if !msg["error"].is_null() => {
                provider_failure = provider_error::from_event(&msg).or(provider_failure);
            }
            Some("rate_limit_event" | "error") => {
                provider_failure = provider_error::from_event(&msg).or(provider_failure);
            }
            Some("stream_event") if msg["event"]["type"] == "error" => {
                provider_failure = provider_error::from_event(&msg["event"]).or(provider_failure);
            }
            Some("stream_event")
                if msg.pointer("/event/type").and_then(Value::as_str) == Some("content_block_delta")
                    && msg.pointer("/event/delta/type").and_then(Value::as_str) == Some("text_delta") =>
            {
                if let Some(text) = msg.pointer("/event/delta/text").and_then(Value::as_str) {
                    draft.append(text, partial);
                }
            }
            Some("assistant") => {
                if let Some(blocks) = msg.pointer("/message/content").and_then(Value::as_array) {
                    let texts: Vec<_> = blocks
                        .iter()
                        .filter(|b| b["type"] == "text")
                        .filter_map(|b| b["text"].as_str())
                        .collect();
                    if !texts.is_empty() {
                        last_message = Some(bounded(&texts.join("\n")));
                    }
                }
            }
            Some("result") => {
                if msg["is_error"] == true || msg["subtype"] != "success" {
                    if let Some(guidance) = provider_error::from_event(&msg).or(provider_failure) {
                        return Err(guidance.into());
                    }
                    return Err("Claude Code couldn't answer. Check the selected model, sign-in and usage limit on the work laptop.".into());
                }
                return finished_text(
                    msg["result"].as_str().or(last_message.as_deref()).unwrap_or(&draft.text),
                );
            }
            _ => {}
        }
    }
    // A partial answer or a clean pipe close cannot confirm a completed turn.
    Err(provider_failure.unwrap_or(if saw_event { CLAUDE_INTERRUPTED } else { CLAUDE_NO_RESPONSE }).into())
}

pub(super) async fn rpc(input: &mut (impl AsyncWrite + Unpin), msg: Value) -> Result<(), String> {
    let mut line = msg.to_string();
    line.push('\n');
    input.write_all(line.as_bytes()).await.map_err(|_| "Couldn't write to the local agent.")?;
    input.flush().await.map_err(|_| "Couldn't flush the local agent request.".into())
}

async fn reject_request(input: &mut (impl AsyncWrite + Unpin), msg: &Value) -> Result<(), String> {
    if msg.get("method").is_some()
        && let Some(id) = msg.get("id")
    {
        rpc(input, json!({"id":id,"error":{"code":-32601,"message":"CoRuby does not grant tool requests."}}))
            .await?;
    }
    Ok(())
}

async fn response(
    reader: &mut (impl AsyncBufRead + Unpin),
    input: &mut (impl AsyncWrite + Unpin),
    id: i32,
) -> Result<Value, String> {
    while let Some(msg) = event(reader).await? {
        if msg.get("method").is_none() && msg["id"] == id {
            return msg
                .get("result")
                .cloned()
                .ok_or_else(|| "The installed Codex CLI rejected the isolated streaming session.".into());
        }
        reject_request(input, &msg).await?;
    }
    Err("Codex closed before the session was ready.".into())
}

/// App-server lacks exec's ignore-user-config flag. Inspect the effective layers before starting
/// a thread; use the existing isolated exec path for custom execution settings we can't suppress.
pub(super) fn isolated_thread_config(result: &Value) -> Option<Value> {
    let mut out = serde_json::Map::new();
    let effective = &result["config"];
    let enabled = &effective["features"];
    let layers = result["layers"].as_array()?;
    for layer in layers {
        if layer["name"]["type"] == "sessionFlags" || layer["disabledReason"].is_string() {
            continue;
        }
        if layer["name"]["type"] == "project" && !layer["config"].as_object()?.is_empty() {
            return None;
        }
        for (key, value) in layer["config"].as_object()? {
            match key.as_str() {
                "model"
                | "model_reasoning_effort"
                | "model_reasoning_summary"
                | "model_verbosity"
                | "personality"
                | "service_tier"
                | "desktop"
                | "notice"
                | "tui"
                | "projects"
                | "cli_auth_credentials_store"
                | "mcp_oauth_credentials_store"
                | "mcp_oauth_callback_port"
                | "forced_login_method"
                | "forced_chatgpt_workspace_id"
                | "hide_agent_reasoning"
                | "show_raw_agent_reasoning"
                | "history"
                | "check_for_update_on_startup" => {}
                // This name belongs to CoRuby's command-line settings. Merged user
                // configuration must never add environment, transport or other fields.
                "mcp_servers" if value.get("coruby_project").is_none() => {}
                // Desktop/UI metadata has no effect on the stdio server. Extensions and
                // notifications are permitted in user config only after verifying our overrides.
                "notify" if effective["notify"].as_array()?.is_empty() => {}
                "apps" if enabled["apps"] == false => {}
                "plugins" | "marketplaces"
                    if enabled["plugins"] == false && enabled["remote_plugin"] == false => {}
                "windows"
                    if value
                        .as_object()?
                        .keys()
                        .all(|k| matches!(k.as_str(), "sandbox" | "sandbox_private_desktop")) => {}
                "features"
                    if value.as_object()?.iter().all(|(name, setting)| {
                        setting.as_bool() == Some(false)
                            || (enabled[name] == false
                                && matches!(
                                    name.as_str(),
                                    "hooks"
                                        | "apps"
                                        | "plugins"
                                        | "shell_tool"
                                        | "unified_exec"
                                        | "in_app_browser"
                                        | "browser_use"
                                        | "computer_use"
                                        | "view_image"
                                        | "remote_plugin"
                                        | "remote_control"
                                ))
                    }) => {}
                _ => return None,
            }
        }
    }
    if let Some(servers) = result["config"]["mcp_servers"].as_object() {
        for name in servers.keys() {
            if name == "coruby_project" {
                continue;
            }
            if !valid_server_name(name) {
                return None;
            }
            out.insert(format!("mcp_servers.{name}.enabled"), Value::Bool(false));
        }
    }
    Some(Value::Object(out))
}

fn valid_server_name(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn project_transport(transport: &Value, server: &super::workspace_tools::WorkspaceServer) -> bool {
    transport["command"] == server.command
        && transport["args"] == json!(server.args)
        && transport["url"].is_null()
        && transport["cwd"].is_null()
        && (transport["env"].is_null() || transport["env"] == json!({}))
        && (transport["env_vars"].is_null() || transport["env_vars"] == json!([]))
        && (transport["environment_id"].is_null() || transport["environment_id"] == "local")
}

// exec ignores the user config but still merges system/managed MCP tables. Enumerate
// names before sending the prompt, disable inherited transports, and keep the locally
// constructed CoRuby helper as the only enabled server. The inventory is never logged.
const CODEX_TOOL_CONFIG_ERROR: &str =
    "Codex couldn't isolate its project tools. Check the Codex installation on this computer.";

async fn legacy_server_list(
    binary: &Path,
    project: &Path,
    server: &super::workspace_tools::WorkspaceServer,
) -> Result<Vec<Value>, String> {
    let mut cmd = command(binary, project)?;
    cmd.args(["mcp", "list", "--json"]);
    Provider::codex_config(&mut cmd, Some(project), server)?;
    cmd.args(["-c", "mcp_oauth_credentials_store=\"file\""]);
    let mut child = cmd.spawn().map_err(|_| CODEX_TOOL_CONFIG_ERROR)?;
    let mut stdout = child.stdout.take().ok_or(CODEX_TOOL_CONFIG_ERROR)?.take(MAX_EVENT_BYTES + 1);
    // Stderr may contain local configuration details; do not return it to the meeting.
    let _drain = Diagnostic::capture(&mut child);
    let mut bytes = Vec::new();
    let inventory = async {
        stdout.read_to_end(&mut bytes).await.map_err(|_| CODEX_TOOL_CONFIG_ERROR)?;
        if bytes.len() as u64 > MAX_EVENT_BYTES
            || !child.wait().await.map_err(|_| CODEX_TOOL_CONFIG_ERROR)?.success()
        {
            return Err(CODEX_TOOL_CONFIG_ERROR);
        }
        serde_json::from_slice::<Vec<Value>>(&bytes).map_err(|_| CODEX_TOOL_CONFIG_ERROR)
    };
    tokio::time::timeout(std::time::Duration::from_secs(8), inventory)
        .await
        .map_err(|_| CODEX_TOOL_CONFIG_ERROR)?
        .map_err(str::to_owned)
}

fn exec_server_flags(
    entries: Vec<Value>,
    server: &super::workspace_tools::WorkspaceServer,
) -> Result<Vec<String>, String> {
    let mut flags = Vec::new();
    let mut found = false;
    for entry in entries {
        let name =
            entry["name"].as_str().filter(|name| valid_server_name(name)).ok_or(CODEX_TOOL_CONFIG_ERROR)?;
        let transport = &entry["transport"];
        if name == "coruby_project" {
            found = entry["enabled"] == true && project_transport(transport, server);
        } else {
            // A user-only entry disappears under --ignore-user-config. Give the
            // disabled override a valid inert transport even when it creates an entry.
            let inert = match (transport["command"].is_string(), transport["url"].is_string()) {
                (true, false) => format!("command={}", json!(server.command)),
                (false, true) => "url=\"http://127.0.0.1:1\"".to_owned(),
                _ => return Err(CODEX_TOOL_CONFIG_ERROR.into()),
            };
            flags.push(format!("mcp_servers.{name}={{{inert},enabled=false,required=false}}"));
        }
    }
    if !found {
        return Err(CODEX_TOOL_CONFIG_ERROR.into());
    }
    Ok(flags)
}

#[allow(
    clippy::too_many_arguments,
    reason = "The agent dispatch supplies the owner grant and meeting approval channel independently."
)]
pub(super) async fn codex(
    binary: &Path,
    project: &Path,
    prompt: impl Future<Output = Result<String, String>>,
    settings: &AgentSettings,
    partial: &Publisher,
    server: &super::workspace_tools::WorkspaceServer,
    work_context: bool,
    approvals: &super::approvals::WorkApprovals,
) -> Result<String, String> {
    let neutral = work_context
        .then(tempfile::tempdir)
        .transpose()
        .map_err(|_| "Couldn't create a working directory for Codex MCP discovery.")?;
    let initial_dir = neutral.as_ref().map_or(project, |temp| temp.path());
    let mut cmd = command(binary, initial_dir)?;
    cmd.args(["app-server", "--listen", "stdio://", "--strict-config"]);
    Provider::codex_config(&mut cmd, Some(project), server)?;
    let mut child = cmd.spawn().map_err(|_| "Couldn't start Codex on the work laptop.")?;
    let mut diagnostic = Diagnostic::capture(&mut child);
    let mut input = child.stdin.take().ok_or("Codex input unavailable.")?;
    let mut output = BufReader::new(child.stdout.take().ok_or("Codex output unavailable.")?);
    let mut inventory = None;
    let mut work_note = work_context.then_some(work_mcp::UNAVAILABLE);
    let setup = async {
        rpc(&mut input,json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"coruby","version":"1"},"capabilities":{"experimentalApi":work_context}}})).await?;
        response(&mut output, &mut input, 1).await?;
        rpc(&mut input, json!({"method":"initialized"})).await?;
        rpc(&mut input, json!({"id":2,"method":"config/read","params":{"includeLayers":true,"cwd":project}}))
            .await?;
        let mut config = response(&mut output, &mut input, 2).await?;
        let tool_config = &config["config"]["mcp_servers"]["coruby_project"];
        if tool_config["enabled"] != true || !project_transport(tool_config, server) {
            return Err("Codex could not verify this project's tool configuration.".to_string());
        }
        // Reuse this inventory when personal settings require isolated exec. Only
        // older CLIs that cannot answer config/read need another process.
        inventory = config["config"]["mcp_servers"].as_object().map(|servers| servers.iter()
            .map(|(name, settings)| json!({"name":name,"enabled":settings["enabled"],"transport":settings})).collect());
        let mut overrides =
            isolated_thread_config(&config).ok_or("Use isolated exec for customized local configuration.")?;
        let repo = if work_context {
            repo_mcp::read(binary, project, initial_dir, server, &config).await
        } else {
            repo_mcp::ProjectMcps::default()
        };
        for (name, spec) in &repo.entries {
            config["config"]["mcp_servers"][name] = spec.clone();
        }
        // Start with every external server disabled. Discovery and the actual answer thread
        // each need to verify the same read allowlist before the model sees a question.
        let work = if work_context && work_mcp::WorkMcps::configured(&config) {
            let mut candidate = overrides.clone();
            let discovery = work_mcp::WorkMcps::discover(
                &mut output,
                &mut input,
                &config,
                &mut candidate,
                initial_dir,
                &repo.entries,
            );
            match tokio::time::timeout(std::time::Duration::from_secs(7), discovery).await {
                Ok(Ok(work)) => {
                    overrides = candidate;
                    Some(work)
                }
                Ok(Err(e)) if e == work_mcp::NO_READ_TOOLS => {
                    work_note = Some(work_mcp::NO_READ_TOOLS);
                    None
                }
                _ => None,
            }
        } else {
            work_note = work_context.then_some(work_mcp::NOT_CONFIGURED);
            None
        };
        let approval_policy = if work.is_some() {
            json!({"granular":{"mcp_elicitations":true,"rules":false,"sandbox_approval":false,
                               "skill_approval":false,"request_permissions":false}})
        } else {
            json!("never")
        };
        rpc(
            &mut input,
            json!({"id":3,"method":"thread/start","params":{"cwd":project,"ephemeral":true,
            "model":settings.model, "approvalPolicy":approval_policy,"config":overrides}}),
        )
        .await?;
        let thread = response(&mut output, &mut input, 3).await?;
        let thread = thread
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| "Invalid Codex thread.".to_string())?;
        if let Some(work) = &work {
            work.verify(&mut output, &mut input, &thread).await?;
            work_note = work.partial(&config).then_some(
                "Some configured Codex work MCPs have no available read-only tools for this question.",
            );
        }
        if repo.skipped {
            work_note = Some(repo_mcp::LIMITED);
        }
        Ok::<_, String>((thread, work))
    };
    // No question reaches the model before setup completes. Fallback cannot duplicate it.
    let setup = async {
        let seconds = if work_context { 18 } else { 8 };
        Ok::<_, String>(
            tokio::time::timeout(std::time::Duration::from_secs(seconds), setup)
                .await
                .ok()
                .and_then(Result::ok),
        )
    };
    let (mut prompt, thread) = tokio::try_join!(prompt, setup)?;
    if let Some(note) = work_note {
        prompt.insert_str(0, &format!("{note} Use the available project tools and context. If the question requires an unavailable work source, explain that access limit and avoid claiming the source has no matching records. "));
    }
    let Some((thread, work)) = thread else {
        let _ = child.kill().await;
        let entries = match inventory {
            Some(entries) => entries,
            None => legacy_server_list(binary, project, server).await?,
        };
        let disabled = exec_server_flags(entries, server)?;
        return super::agent::codex_exec(binary, project, &prompt, settings, partial, server, &disabled)
            .await;
    };
    rpc(
        &mut input,
        json!({"id":4,"method":"turn/start","params":{"threadId":thread,
        "input":[{"type":"text","text":prompt}],"effort":settings.effort}}),
    )
    .await?;
    // Ask the same local CLI for account limits after dispatching the turn. A failed or slow
    // quota lookup cannot block tokens or completion, and never creates another model request.
    let _ = rpc(
        &mut input,
        json!({"id":5,"method":"account/rateLimits/read","params":{"excludeResetCreditDetails":true}}),
    )
    .await;
    match read_codex_turn(&mut output, &mut input, &thread, partial, work.as_ref().map(|w| (w, approvals)))
        .await
    {
        Ok(answer) => Ok(answer),
        Err(error) => Err(diagnostic.failure(error).await),
    }
}

#[cfg(test)]
pub(super) async fn read_codex(
    reader: &mut (impl AsyncBufRead + Unpin),
    input: &mut (impl AsyncWrite + Unpin),
    thread: &str,
    partial: &Publisher,
) -> Result<String, String> {
    read_codex_turn(reader, input, thread, partial, None).await
}

async fn read_codex_turn(
    reader: &mut (impl AsyncBufRead + Unpin),
    input: &mut (impl AsyncWrite + Unpin),
    thread: &str,
    partial: &Publisher,
    work: Option<(&work_mcp::WorkMcps, &super::approvals::WorkApprovals)>,
) -> Result<String, String> {
    let mut active = String::new();
    let mut separate_item = false;
    let mut draft = Draft::default();
    let mut complete = Draft::default();
    let mut pending = work_mcp::PendingCalls::default();
    while let Some(msg) = event(reader).await? {
        usage::codex_event(partial, &msg, thread);
        if msg["id"] == 4 && msg.get("error").is_some() {
            if let Some(guidance) = provider_error::from_event(&msg) {
                return Err(guidance.into());
            }
            return Err("Codex rejected the question. Check the selected model, effort and sign-in.".into());
        }
        let p = &msg["params"];
        if p["threadId"].as_str() == Some(thread)
            && let Some((tools, approvals)) = work
        {
            pending.observe(tools, &msg);
            if msg["method"] == "mcpServer/elicitation/request"
                && let Some(id) = msg.get("id")
            {
                let allowed = if let Some((server, tool)) = pending.take_approval(p) {
                    approvals.allow(&server, &tool).await
                } else {
                    false
                };
                let reply = if allowed {
                    json!({"action":"accept","content":{}})
                } else {
                    json!({"action":"decline"})
                };
                rpc(input, json!({"id":id,"result":reply})).await?;
                continue;
            }
        }
        reject_request(input, &msg).await?;
        if p["threadId"].as_str() != Some(thread) {
            continue;
        }
        let item = &p["item"];
        let answer_item = item["type"] == "agentMessage"
            && matches!(item["phase"].as_str(), None | Some("partial_answer" | "final_answer"));
        match msg["method"].as_str() {
            Some("item/started") if answer_item => {
                active = item["id"].as_str().unwrap_or_default().to_string();
                separate_item = !draft.text.is_empty();
            }
            Some("item/agentMessage/delta") if !active.is_empty() && p["itemId"] == active => {
                if let Some(text) = p["delta"].as_str().filter(|text| !text.is_empty()) {
                    if separate_item {
                        draft.push("\n\n");
                        separate_item = false;
                    }
                    draft.append(text, partial);
                }
            }
            Some("item/completed") if answer_item => {
                if let Some(text) = item["text"].as_str() {
                    if !complete.text.is_empty() {
                        complete.push("\n\n");
                    }
                    complete.push(text);
                }
            }
            Some("error") => {
                if let Some(guidance) = provider_error::from_event(&msg)
                    && (p["willRetry"] == false || provider_error::requires_account_action(guidance))
                {
                    return Err(guidance.into());
                }
            }
            Some("turn/completed") => {
                if p["turn"]["status"] != "completed" {
                    if let Some(guidance) = provider_error::from_event(&msg) {
                        return Err(guidance.into());
                    }
                    return Err("Codex couldn't answer. Check the selected model, sign-in and usage limit on the work laptop.".into());
                }
                // The final item is authoritative, including on CLI versions that omit deltas.
                return finished_text(if complete.text.is_empty() { &draft.text } else { &complete.text });
            }
            _ => {}
        }
    }
    Err("Codex closed the stream before finishing its answer.".into())
}
