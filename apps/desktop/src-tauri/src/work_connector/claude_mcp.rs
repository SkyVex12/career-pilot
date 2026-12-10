//! Connect this turn to the work computer's configured Claude MCP servers over private stdio.
use super::stream::{event, rpc};
use super::workspace_tools::WorkspaceServer;
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeSet,
    fs::File,
    io::{self, Read},
    path::Path,
    time::Duration,
};
use tokio::io::{AsyncBufRead, AsyncWrite};

const CONFIG_ERROR: &str =
    "Couldn't read the work computer's Claude MCP configuration. Check Claude's MCP settings and retry.";
const TOOLS_ERROR: &str = "Couldn't verify read-only work tools in Claude Code. Check the connected MCP servers on the work computer and retry.";

fn config(file: io::Result<File>) -> Result<Value, String> {
    let file = match file {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Err(CONFIG_ERROR.into()),
    };
    if !file.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(CONFIG_ERROR.into());
    }
    const MAX: usize = 16 * 1024 * 1024;
    let mut bytes = Vec::new();
    file.take(MAX as u64 + 1).read_to_end(&mut bytes).map_err(|_| CONFIG_ERROR)?;
    if bytes.len() > MAX {
        return Err(CONFIG_ERROR.into());
    }
    serde_json::from_slice(&bytes).map_err(|_| CONFIG_ERROR.into())
}

fn project_config(dir: &cap_std::fs::Dir, name: &str) -> Result<Value, String> {
    let path = Path::new(name);
    let actual = match dir.canonicalize(path) {
        Ok(actual) => actual,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Err(CONFIG_ERROR.into()),
    };
    if actual != path || !dir.symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
        return Err(CONFIG_ERROR.into());
    }
    config(dir.open(path).map(cap_std::fs::File::into_std))
}

fn server_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.contains("__")
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn has(config: &Value, key: &str, name: &str) -> bool {
    config[key].as_array().is_some_and(|values| values.iter().any(|v| v == name))
}

fn same_path(key: &str, root: &Path) -> bool {
    let root = dunce::simplified(root);
    #[cfg(windows)]
    return key.replace('\\', "/").eq_ignore_ascii_case(&root.to_string_lossy().replace('\\', "/"));
    #[cfg(target_os = "macos")]
    return Path::new(key) == root
        || (Path::new(key).is_absolute() && Path::new(key).canonicalize().is_ok_and(|path| path == root));
    #[cfg(not(any(windows, target_os = "macos")))]
    return Path::new(key) == root;
}

pub(super) struct ProjectSettings {
    pub(super) config_file: Option<tempfile::NamedTempFile>,
    deny: Vec<String>,
    ask: Vec<String>,
}

fn project_settings(root: &Path) -> Result<ProjectSettings, String> {
    let home = std::env::home_dir().ok_or(CONFIG_ERROR)?;
    let config_dir = std::env::var_os("CLAUDE_CONFIG_DIR").map(std::path::PathBuf::from);
    let global = config(File::open(config_dir.as_deref().unwrap_or(&home).join(".claude.json")))?;
    let user = config(File::open(config_dir.unwrap_or_else(|| home.join(".claude")).join("settings.json")))?;
    let directory =
        cap_std::fs::Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(|_| CONFIG_ERROR)?;
    let project = global["projects"]
        .as_object()
        .and_then(|projects| projects.iter().find(|(key, _)| same_path(key, root)).map(|(_, value)| value))
        .unwrap_or(&Value::Null);
    let trusted = project["hasTrustDialogAccepted"] == true;
    // A checkout cannot approve its own executable simply by checking in a settings file.
    // Only a previously trusted CLI project may supply project/local approval preferences.
    let local =
        if trusted { project_config(&directory, ".claude/settings.local.json")? } else { Value::Null };
    let shared = if trusted { project_config(&directory, ".claude/settings.json")? } else { Value::Null };
    let settings = [&user, project, &local, &shared];
    let approvals = [&user, project, &local];
    let mut servers = Map::new();
    let mut import = |source: &Value| {
        for (name, def) in source.as_object().into_iter().flatten() {
            if !server_name(name)
                || name == "coruby_project"
                || project["mcpServers"].get(name).is_some()
                || settings.iter().any(|s| has(s, "disabledMcpServers", name))
                || settings.iter().any(|s| has(s, "disabledMcpjsonServers", name))
                || !approvals
                    .iter()
                    .any(|s| s["enableAllProjectMcpServers"] == true || has(s, "enabledMcpjsonServers", name))
            {
                continue;
            }
            let mut def = def.clone();
            if def["type"].is_null() && def["command"].is_string() {
                def["type"] = json!("stdio");
            }
            if matches!(def["type"].as_str(), Some("http" | "sse" | "stdio")) {
                servers.insert(name.clone(), def);
            }
        }
    };
    if trusted
        && approvals
            .iter()
            .any(|s| s["enableAllProjectMcpServers"] == true || s["enabledMcpjsonServers"].is_array())
    {
        import(&project_config(&directory, ".mcp.json")?["mcpServers"]);
    }
    let rules = |key: &str| {
        shared["permissions"][key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    };
    let config_file = if servers.is_empty() {
        None
    } else {
        // Claude's native config parser expands ${VAR} and applies its credential rules.
        // Dynamic SDK definitions skip that parser. Only copy the owner's approved project
        // entries with their unresolved references; sign-in, user- and managed credentials
        // stay with Claude. The file is private and dropped after the startup handshake.
        let file = tempfile::Builder::new()
            .prefix("coruby-mcp-")
            .suffix(".json")
            .tempfile()
            .map_err(|_| CONFIG_ERROR)?;
        serde_json::to_writer(file.as_file(), &json!({"mcpServers":servers})).map_err(|_| CONFIG_ERROR)?;
        Some(file)
    };
    Ok(ProjectSettings { config_file, deny: rules("deny"), ask: rules("ask") })
}

pub(super) async fn prepare(root: &Path) -> Result<ProjectSettings, String> {
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || project_settings(&root)).await.map_err(|_| CONFIG_ERROR)?
}

async fn control(
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
    request: Value,
) -> Result<Value, String> {
    let id = request["subtype"].as_str().ok_or(TOOLS_ERROR)?;
    let phase_error = match id {
        "initialize" => "Claude Code couldn't activate the read-only meeting policy.",
        "apply_flag_settings" => "Claude Code couldn't apply the read-only work tool permissions.",
        _ => TOOLS_ERROR,
    };
    rpc(input, json!({"type":"control_request","request_id":id,"request":request})).await?;
    loop {
        let msg = event(output).await?.ok_or(phase_error)?;
        if msg["type"] == "control_response" && msg["response"]["request_id"] == id {
            return if msg["response"]["subtype"] == "success" {
                Ok(msg["response"]["response"].clone())
            } else {
                Err(phase_error.into())
            };
        }
        if msg["type"] == "control_request" {
            rpc(input, json!({"type":"control_response","response":{"subtype":"error","request_id":msg["request_id"],"error":"Interactive MCP requests are unavailable in a meeting."}})).await?;
        }
    }
}

struct Inventory {
    allowed: BTreeSet<String>,
    denied: BTreeSet<String>,
    settled: BTreeSet<String>,
    availability: Map<String, Value>,
}

struct Refresh {
    id: String,
    deadline: tokio::time::Instant,
    waiters: Vec<Value>,
}

pub(super) struct WorkTools {
    inventory: Inventory,
    project_server: WorkspaceServer,
    attempted: BTreeSet<String>,
    refresh: Option<Refresh>,
}

impl WorkTools {
    pub(super) fn availability(&self) -> Value {
        json!(&self.inventory.availability)
    }

    // Multiplex the SDK control response on the same stream as partial text and native
    // permission requests. Only a tool call from a late server waits for verification.
    pub(super) async fn next_event(
        &mut self,
        input: &mut (impl AsyncWrite + Unpin),
        output: &mut (impl AsyncBufRead + Unpin),
        approvals: &super::approvals::WorkApprovals,
    ) -> Result<Option<Value>, String> {
        loop {
            let read = event(output);
            tokio::pin!(read);
            let msg = if let Some(refresh) = &self.refresh {
                tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(refresh.deadline) => {
                        self.finish_refresh(input, approvals).await?;
                        // Continue the same read even if only part of a JSON frame arrived.
                        read.await
                    }
                    msg = &mut read => msg,
                }
            } else {
                read.await
            };
            let Some(msg) = msg? else { return Ok(None) };
            if msg["type"] == "control_response" {
                let response = &msg["response"];
                if self.refresh.as_ref().is_some_and(|r| response["request_id"] == r.id) {
                    if response["subtype"] == "success" {
                        self.inventory = inventory(&response["response"], &self.project_server)?;
                    }
                    self.finish_refresh(input, approvals).await?;
                }
                continue;
            }
            if msg["type"] != "control_request" {
                return Ok(Some(msg));
            }
            if let Some(server) = self.late_server(&msg).map(str::to_owned) {
                // A stalled service can't hold an entire meeting turn or grow the queue.
                if self.refresh.is_none() {
                    let id = format!("coruby-mcp-status-{}", self.attempted.len());
                    rpc(
                        input,
                        json!({"type":"control_request", "request_id":id,"request":{"subtype":"mcp_status"}}),
                    )
                    .await?;
                    self.refresh = Some(Refresh {
                        id,
                        deadline: tokio::time::Instant::now() + Duration::from_secs(3),
                        waiters: Vec::new(),
                    });
                }
                if let Some(refresh) = &mut self.refresh {
                    self.attempted.insert(server);
                    refresh.waiters.push(msg);
                    continue;
                }
            }
            self.respond(input, &msg, approvals).await?;
        }
    }

    fn late_server<'a>(&self, msg: &'a Value) -> Option<&'a str> {
        let request = &msg["request"];
        let name = if pre_tool(request) {
            request["input"]["tool_name"].as_str()?
        } else if request["subtype"] == "can_use_tool" {
            request["tool_name"].as_str()?
        } else {
            return None;
        };
        let (server, tool) = name.strip_prefix("mcp__")?.split_once("__")?;
        if server == "coruby_project"
            || !server_name(server)
            || !server_name(tool)
            || self.inventory.settled.contains(server)
        {
            return None;
        }
        // Batch concurrent callbacks against one status response. A closed or timed-out
        // request never starts another verification for the same server on this turn.
        match &self.refresh {
            Some(r) if r.waiters.len() < 8 => Some(server),
            None if self.attempted.len() < 4 && !self.attempted.contains(server) => Some(server),
            _ => None,
        }
    }

    async fn finish_refresh(
        &mut self,
        input: &mut (impl AsyncWrite + Unpin),
        approvals: &super::approvals::WorkApprovals,
    ) -> Result<(), String> {
        if let Some(refresh) = self.refresh.take() {
            for msg in refresh.waiters {
                self.respond(input, &msg, approvals).await?;
            }
        }
        Ok(())
    }

    async fn respond(
        &self,
        input: &mut (impl AsyncWrite + Unpin),
        msg: &Value,
        approvals: &super::approvals::WorkApprovals,
    ) -> Result<(), String> {
        let request = &msg["request"];
        let pre_tool = pre_tool(request);
        let hook_tool = request["input"]["tool_name"].as_str().unwrap_or_default();
        // The hook never grants native permission; Claude applies its own policy next.
        let decision = if pre_tool && self.inventory.allowed.contains(hook_tool) {
            json!({})
        } else if request["subtype"] == "hook_callback" {
            if pre_tool {
                approvals.policy_blocked(hook_tool);
            }
            json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"CoRuby could not verify this tool as an available read for this question. Use another available read from the service if it covers the question."}})
        } else if request["subtype"] == "elicitation" {
            json!({"action":"decline"})
        } else if request["subtype"] == "can_use_tool" {
            let name = request["tool_name"].as_str().unwrap_or_default();
            let components = name.strip_prefix("mcp__").and_then(|tool| tool.split_once("__"));
            let allowed =
                if let Some((server, tool)) = components.filter(|_| self.inventory.allowed.contains(name)) {
                    approvals.allow(server, tool).await
                } else {
                    approvals.policy_blocked(name);
                    false
                };
            if allowed {
                // Return the CLI's exact input only to its own local pipe.
                json!({"behavior":"allow","updatedInput":request["input"]})
            } else {
                json!({"behavior":"deny","message":"This tool did not receive permission for the meeting."})
            }
        } else {
            json!({"behavior":"deny","message":"Interactive actions are unavailable during a meeting."})
        };
        rpc(input, json!({"type":"control_response","response":{"subtype":"success","request_id":msg["request_id"],"response":decision}})).await
    }
}

fn pre_tool(request: &Value) -> bool {
    request["subtype"] == "hook_callback"
        && request["callback_id"] == "coruby-read-only"
        && request["input"]["hook_event_name"] == "PreToolUse"
}

fn wire_server_name(raw: &str) -> String {
    raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect()
}

fn project_ready(servers: &[Value], expected: &WorkspaceServer) -> Result<bool, String> {
    const CONFLICT: &str = "Claude Code resolved a different transport for CoRuby's project tools. Check for a conflicting MCP server named coruby_project.";
    let mut project = None;
    for server in servers {
        let Some(raw) = server["name"].as_str() else { continue };
        if wire_server_name(raw) == "coruby_project" {
            if raw != "coruby_project" || project.is_some() {
                return Err(CONFLICT.into());
            }
            project = Some(server);
        }
    }
    let Some(project) = project else { return Ok(false) };
    let connected = project["status"] == "connected";
    // A pending entry can precede its configuration details. A connected transport
    // must match all three fields before a single project tool is authorized.
    for (observed, required) in [
        (&project["scope"], json!("dynamic")),
        (&project["config"]["command"], json!(expected.command)),
        (&project["config"]["args"], json!(expected.args)),
    ] {
        if (connected || !observed.is_null()) && observed != &required {
            return Err(CONFLICT.into());
        }
    }
    match project["status"].as_str() {
        Some("connected") => Ok(true),
        Some("pending") => Ok(false),
        _ => Err("Claude Code couldn't start CoRuby's project tools. Check that the project folder is available, then retry.".into()),
    }
}

fn inventory(status: &Value, project_server: &WorkspaceServer) -> Result<Inventory, String> {
    let entries = status["mcpServers"].as_array().ok_or(TOOLS_ERROR)?;
    if !project_ready(entries, project_server)? {
        return Err(
            "CoRuby's project tools didn't connect to Claude Code in time. Retry the question.".into()
        );
    }
    let mut allowed = BTreeSet::new();
    let mut denied = BTreeSet::new();
    let mut settled = BTreeSet::new();
    let mut availability = Map::new();
    let mut servers = std::collections::BTreeMap::new();
    for server in entries {
        let Some(raw) = server["name"].as_str() else { continue };
        let name = wire_server_name(raw);
        if server_name(&name) {
            // Distinct cloud, plugin and local names can normalize to the same wire prefix.
            servers.entry(name).and_modify(|entry| *entry = None).or_insert(Some(server));
        }
    }
    for (name, server) in servers {
        let Some(s) = server else {
            denied.insert(format!("mcp__{name}"));
            settled.insert(name.clone());
            availability.insert(name, json!("conflicting MCP server names in Claude"));
            continue;
        };
        // On some connections Claude reports the transport before it has any tool list.
        // An eventual callback can obtain a verified list using the same refresh path.
        if s["status"] != "pending"
            && (s["status"] != "connected" || s["tools"].as_array().is_some_and(|tools| !tools.is_empty()))
        {
            settled.insert(name.clone());
        }
        if s["status"] != "connected" {
            if name != "coruby_project" {
                let detail = match s["status"].as_str() {
                    Some("needs-auth") => "sign in to this MCP server in Claude on the project computer",
                    Some("disabled") => "disabled in Claude on the project computer",
                    Some("pending") => {
                        "still connecting on the project computer; check again if the service needed for this question is unavailable"
                    }
                    _ => "unavailable for this question",
                };
                availability.insert(name, json!(detail));
            }
            continue;
        }
        let mut verified_reads = 0;
        for tool in s["tools"].as_array().into_iter().flatten() {
            let Some(tool_name) = tool["name"].as_str().filter(|n| server_name(n)) else { continue };
            let hints = &tool["annotations"];
            let mut annotations = json!({});
            for (source, target) in [("readOnly", "readOnlyHint"), ("destructive", "destructiveHint")] {
                if let Some(hint) = hints.get(source) {
                    annotations[target] = hint.clone();
                }
            }
            let full = format!("mcp__{name}__{tool_name}");
            if name == "coruby_project" || super::workspace_tools::allows_work_tool(tool_name, &annotations) {
                if allowed.insert(full) {
                    verified_reads += 1;
                }
            } else {
                denied.insert(full);
            }
        }
        if name != "coruby_project" {
            availability.insert(name, json!({"status":"connected", "verified_read_tools":verified_reads}));
        }
    }
    Ok(Inventory { allowed, denied, settled, availability })
}

fn question_names_server(server: &str, question_words: &BTreeSet<String>) -> bool {
    server.split(|c: char| !c.is_alphanumeric()).filter(|word| word.len() > 2).any(|word| {
        let word = word.to_lowercase();
        if matches!(
            word.as_str(),
            "claude" | "plugin" | "mcp" | "server" | "tools" | "search" | "work" | "cloud" | "local"
        ) {
            return false;
        }
        question_words.contains(&word)
            || (matches!(word.as_str(), "atlassian" | "rovo")
                && ["jira", "confluence", "jql"].iter().any(|product| question_words.contains(*product)))
    })
}

fn readiness_deadline(
    servers: &[Value],
    project_server: &WorkspaceServer,
    question_words: &BTreeSet<String>,
    started: tokio::time::Instant,
    verification_deadline: tokio::time::Instant,
) -> Result<Option<tokio::time::Instant>, String> {
    if !project_ready(servers, project_server)? {
        return Ok(Some(verification_deadline));
    }
    let mut wait_until = None;
    for service in servers.iter().filter(|s| s["status"] == "pending") {
        // Older Claude versions pick the first model request's schemas when the turn
        // starts. Give an explicitly named, still-connecting service extra time.
        if service["name"].as_str().is_some_and(|name| question_names_server(name, question_words)) {
            return Ok(Some((started + Duration::from_secs(10)).min(verification_deadline)));
        }
        wait_until = Some((started + Duration::from_secs(6)).min(verification_deadline));
    }
    Ok(wait_until)
}

pub(super) async fn configure(
    project: ProjectSettings,
    project_server: &super::workspace_tools::WorkspaceServer,
    question: &str,
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
) -> Result<WorkTools, String> {
    let _startup_config = project.config_file;
    let startup_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    tokio::time::timeout_at(startup_deadline, async {
        control(
            input,
            output,
            json!({"subtype":"initialize","hooks":{"PreToolUse":[{"hookCallbackIds":["coruby-read-only"]}]}}),
        )
        .await?;
        let mut deny = project.deny;
        deny.push("Read".into());
        let question_words: BTreeSet<String> = question
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .map(str::to_lowercase)
            .collect();
        let started = tokio::time::Instant::now();
        // Reserve the last two seconds for applying native permissions after verification.
        let verification_deadline = startup_deadline - Duration::from_secs(2);
        let status = loop {
            let status = control(input, output, json!({"subtype":"mcp_status"})).await?;
            let servers = status["mcpServers"].as_array().ok_or(TOOLS_ERROR)?;
            let wait_until =
                readiness_deadline(servers, project_server, &question_words, started, verification_deadline)?;
            if wait_until.is_none_or(|limit| tokio::time::Instant::now() >= limit) {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let inventory = inventory(&status, project_server)?;
        deny.extend(inventory.denied.iter().cloned());
        control(
            input,
            output,
            json!({"subtype":"apply_flag_settings","settings":{"permissions":{
            "ask":project.ask,"deny":deny,"blockReadsOutsideWorkingDirectories":true}}}),
        )
        .await?;
        Ok(WorkTools {
            inventory,
            project_server: project_server.clone(),
            attempted: BTreeSet::new(),
            refresh: None,
        })
    })
    .await
    .map_err(|_| TOOLS_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::super::approvals::WorkApprovals;
    use super::*;

    fn test_policy(read: &str) -> WorkTools {
        WorkTools {
            inventory: Inventory {
                allowed: BTreeSet::from([read.into()]),
                denied: BTreeSet::new(),
                settled: BTreeSet::from(["coruby_project".into(), "work_docs".into()]),
                availability: Map::new(),
            },
            project_server: WorkspaceServer { command: "fixture".into(), args: vec![] },
            attempted: BTreeSet::new(),
            refresh: None,
        }
    }

    #[test]
    fn extra_startup_time_is_limited_to_services_named_in_the_question() {
        for (question, server, expected) in [
            ("which jira issues are assigned to me", "claude.ai Atlassian Rovo", true),
            ("open confluence", "plugin:atlassian-smart-search:atlassian", true),
            ("check slack", "claude.ai Slack", true),
            ("check slack", "claude.ai Atlassian Rovo", false),
            ("search work files", "plugin:atlassian-smart-search:atlassian", false),
            ("a slackware project", "claude.ai Slack", false),
        ] {
            let words = question.split_whitespace().map(str::to_owned).collect();
            assert_eq!(question_names_server(server, &words), expected);
        }
    }

    fn status(servers: Vec<Value>) -> Value {
        let mut all = vec![json!({"name":"coruby_project","scope":"dynamic","status":"connected",
            "config":{"command":"fixture","args":[]},"tools":[{"name":"read_file"}]})];
        all.extend(servers);
        json!({"mcpServers":all})
    }

    #[test]
    fn required_project_server_uses_the_remaining_budget_until_its_transport_is_ready() {
        let server = test_policy("").project_server;
        let start = tokio::time::Instant::now();
        let last_check = start + Duration::from_secs(13);
        let words = BTreeSet::from(["jira".into()]);
        let configured = status(vec![])["mcpServers"][0].clone();
        let jira = json!({"name":"Atlassian", "status":"pending"});
        let slack = json!({"name":"Slack", "status":"connected"});
        let pending = json!({"name":"coruby_project", "status":"pending"});
        let decide = |entries: &[Value]| readiness_deadline(entries, &server, &words, start, last_check);
        for entries in
            [vec![], vec![slack.clone()], vec![pending.clone(), slack.clone()], vec![pending, jira.clone()]]
        {
            assert_eq!(decide(&entries).unwrap(), Some(last_check));
        }
        assert_eq!(decide(&[configured.clone(), slack]).unwrap(), None);
        assert_eq!(decide(&[configured.clone(), jira]).unwrap(), Some(start + Duration::from_secs(10)));
        assert_eq!(
            decide(&[configured, json!({"name":"Slack", "status":"pending"})]).unwrap(),
            Some(start + Duration::from_secs(6))
        );
    }

    #[test]
    fn terminal_project_failures_and_conflicting_transports_end_discovery_immediately() {
        let server = test_policy("").project_server;
        let start = tokio::time::Instant::now();
        let configured = status(vec![])["mcpServers"][0].clone();
        let connecting = json!({"name":"Atlassian", "status":"pending"});
        let words = BTreeSet::from(["jira".into()]);
        for invalid in [
            vec![json!({"name":"coruby_project","status":"disabled"})],
            vec![json!({"name":"coruby_project","status":"failed"})],
            vec![json!({"name":"coruby_project","status":"pending","config":{"command":"different"}})],
            vec![json!({"name":"coruby_project","scope":"user","status":"pending"})],
            vec![json!({"name":"coruby_project","status":"connected"})],
            vec![json!({"name":"coruby.project","status":"pending"})],
            vec![configured.clone(), configured],
        ] {
            let mut entries = invalid;
            entries.push(connecting.clone());
            assert!(
                readiness_deadline(&entries, &server, &words, start, start + Duration::from_secs(13))
                    .is_err()
            );
        }
    }

    fn hook(id: &str, name: &str) -> Value {
        json!({"type":"control_request","request_id":id,"request":{"subtype":"hook_callback",
            "callback_id":"coruby-read-only","input":{"hook_event_name":"PreToolUse","tool_name":name}}})
    }

    fn frames(messages: &[Value]) -> Vec<u8> {
        messages.iter().map(|msg| format!("{msg}\n")).collect::<String>().into_bytes()
    }

    fn replies(wire: &[u8]) -> Vec<Value> {
        serde_json::Deserializer::from_slice(wire).into_iter().map(Result::unwrap).collect()
    }

    #[tokio::test]
    async fn late_cloud_read_is_verified_in_turn_with_native_approval_and_interleaved_events() {
        let raw = "claude.ai Atlassian";
        let read = "mcp__claude_ai_Atlassian__getAccessibleAtlassianResources";
        let write = "mcp__claude_ai_Atlassian__updateJiraIssue";
        let mut policy = test_policy("");
        policy.inventory =
            inventory(&status(vec![json!({"name":raw,"status":"pending"})]), &policy.project_server).unwrap();
        let waiting = json!({"type":"stream_event","partial":"looking"});
        let control_response = json!({"type":"control_response","response":{"request_id":"coruby-mcp-status-0","subtype":"success",
            "response":status(vec![json!({"name":raw,"status":"connected","tools":[
                {"name":"getAccessibleAtlassianResources"},{"name":"updateJiraIssue","annotations":{"destructive":true}}]})])}});
        let messages = frames(&[
            hook("r", read),
            hook("w", write),
            hook("project", "mcp__coruby_project__read_file"),
            waiting.clone(),
            control_response,
            json!({"type":"control_request","request_id":"ask","request":{"subtype":"can_use_tool","tool_name":read,"input":{}}}),
            json!({"type":"result"}),
        ]);
        let mut output = messages.as_slice();
        let mut wire = Vec::new();
        let approvals = WorkApprovals::fixed(false);
        assert_eq!(policy.next_event(&mut wire, &mut output, &approvals).await.unwrap(), Some(waiting));
        let first = replies(&wire);
        assert_eq!(first.len(), 2);
        assert_eq!(first[0]["request"]["subtype"], "mcp_status");
        assert_eq!(first[1]["response"]["request_id"], "project");
        assert_eq!(first[1]["response"]["response"], json!({}));
        assert_eq!(
            policy.next_event(&mut wire, &mut output, &approvals).await.unwrap(),
            Some(json!({"type":"result"}))
        );
        let answers = replies(&wire);
        assert_eq!(answers.len(), 5);
        assert_eq!(answers[2]["response"]["request_id"], "r");
        assert_eq!(answers[2]["response"]["response"], json!({}));
        assert_eq!(answers[3]["response"]["response"]["hookSpecificOutput"]["permissionDecision"], "deny");
        assert_eq!(answers[4]["response"]["response"]["behavior"], "deny");
    }

    #[tokio::test]
    async fn status_timeout_denies_an_unverified_tool_without_dropping_the_next_message() {
        let read = "mcp__late__getAccessibleAtlassianResources";
        let mut policy = test_policy("");
        let pause = json!({"type":"assistant"});
        let end = json!({"type":"result"});
        let frames = frames(&[hook("first", read), pause.clone(), hook("again", read), end.clone()]);
        let mut output = frames.as_slice();
        let mut wire = Vec::new();
        let approvals = WorkApprovals::fixed(true);
        assert_eq!(policy.next_event(&mut wire, &mut output, &approvals).await.unwrap(), Some(pause));
        policy.refresh.as_mut().unwrap().deadline = tokio::time::Instant::now() - Duration::from_secs(1);
        assert_eq!(policy.next_event(&mut wire, &mut output, &approvals).await.unwrap(), Some(end));
        let replies = replies(&wire);
        assert_eq!(replies.len(), 3);
        assert_eq!(replies[0]["request"]["subtype"], "mcp_status");
        for reply in &replies[1..] {
            assert_eq!(reply["response"]["response"]["hookSpecificOutput"]["permissionDecision"], "deny");
        }
    }

    #[test]
    fn colliding_wire_names_and_unconnected_servers_cannot_supply_verified_tools() {
        let project = test_policy("").project_server;
        let servers = [
            ("plugin:a", "connected"),
            ("plugin_a", "connected"),
            ("off", "disabled"),
            ("later", "pending"),
            ("needs", "needs-auth"),
        ];
        let mut servers: Vec<Value> = servers.iter().map(|(name, state)| {
            json!({"name":name, "status":state, "tools":[{"name":"getAccessibleAtlassianResources"}]})
        }).collect();
        servers.push(json!({"name":"awaiting_tools", "status":"connected"}));
        let inventory = inventory(&status(servers), &project).unwrap();
        assert_eq!(inventory.allowed, BTreeSet::from(["mcp__coruby_project__read_file".into()]));
        assert!(inventory.settled.contains("plugin_a"));
        assert!(!inventory.settled.contains("later"));
        assert!(!inventory.settled.contains("awaiting_tools"));
        assert!(inventory.settled.contains("needs"));
    }

    #[tokio::test]
    async fn dispatch_rechecks_the_exact_tool_and_preserves_claudes_existing_controls() {
        let read = "mcp__work_docs__lookup";
        let policy = test_policy(read);
        for (tool, hook, expected, blocked_work_tool) in [
            (read, "coruby-read-only", Value::Null, false),
            ("mcp__work_docs__new_action", "coruby-read-only", json!("deny"), true),
            ("Bash", "coruby-read-only", json!("deny"), false),
            ("mcp__work_docs__new_action", "unrelated", json!("deny"), false),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let (recorder, recorded) = crate::support_reports::Recorder::capture_for_test(temp.path());
            let approvals = WorkApprovals::default().with_recorder(recorder);
            let mut wire = Vec::new();
            let request = json!({"type":"control_request","request_id":"one","request":{"subtype":"hook_callback",
                "callback_id":hook,"input":{"hook_event_name":"PreToolUse","tool_name":tool,"tool_input":{"query":"private query"}}}});
            policy.respond(&mut wire, &request, &approvals).await.unwrap();
            let response: Value = serde_json::from_slice(&wire).unwrap();
            let output = &response["response"]["response"];
            assert_eq!(output["hookSpecificOutput"]["permissionDecision"], expected);
            if tool == read {
                assert_eq!(output, &json!({}));
            }
            policy.respond(&mut Vec::new(), &request, &approvals).await.unwrap();
            let events = recorded();
            if blocked_work_tool {
                assert_eq!(
                    events,
                    json!([{"component":"agent","code":"work_tool_policy_blocked","at":events[0]["at"]}])
                );
                assert!(events[0]["at"].is_string());
            } else {
                assert_eq!(events, json!([]));
            }
        }
    }

    #[tokio::test]
    async fn live_approval_requires_an_eligible_read_and_an_affirmative_decision() {
        let read = "mcp__work_docs__lookup";
        let policy = test_policy(read);
        for (name, gate, expected) in [
            (read, WorkApprovals::default(), "deny"),
            (read, WorkApprovals::fixed(false), "deny"),
            (read, WorkApprovals::fixed(true), "allow"),
            ("mcp__work_docs__post_message", WorkApprovals::fixed(true), "deny"),
            ("Bash", WorkApprovals::fixed(true), "deny"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let (recorder, recorded) = crate::support_reports::Recorder::capture_for_test(temp.path());
            let gate = gate.with_recorder(recorder);
            let mut wire = Vec::new();
            let input = json!({"query":"a private fixture query"});
            let request = json!({"type":"control_request","request_id":"p","request":{"subtype":"can_use_tool","tool_name":name,"input":input}});
            policy.respond(&mut wire, &request, &gate).await.unwrap();
            let response: Value = serde_json::from_slice(&wire).unwrap();
            let decision = &response["response"]["response"];
            assert_eq!(decision["behavior"], expected);
            if expected == "allow" {
                assert_eq!(decision["updatedInput"], input);
            } else {
                assert!(decision.get("updatedInput").is_none());
            }
            let events = recorded();
            if name == "mcp__work_docs__post_message" {
                assert_eq!(events[0]["code"], "work_tool_policy_blocked");
            } else {
                assert_eq!(events, json!([]));
            }
        }
    }
}
