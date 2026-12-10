//! Connect this turn to the work computer's configured Claude MCP servers over private stdio.
use super::stream::{event, rpc};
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

pub(super) struct WorkTools {
    allowed: BTreeSet<String>,
    pub(super) availability: String,
}

impl WorkTools {
    pub(super) async fn respond(
        &self,
        input: &mut (impl AsyncWrite + Unpin),
        msg: &Value,
        approvals: &super::approvals::WorkApprovals,
    ) -> Result<(), String> {
        let request = &msg["request"];
        let permitted = request["subtype"] == "hook_callback"
            && request["callback_id"] == "coruby-read-only"
            && request["input"]["hook_event_name"] == "PreToolUse"
            && request["input"]["tool_name"].as_str().is_some_and(|name| self.allowed.contains(name));
        // The hook never grants native permission; Claude applies its own policy next.
        let decision = if permitted {
            json!({})
        } else if request["subtype"] == "hook_callback" {
            json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"This tool is unavailable for read-only meeting questions."}})
        } else if request["subtype"] == "elicitation" {
            json!({"action":"decline"})
        } else if request["subtype"] == "can_use_tool" {
            let name = request["tool_name"].as_str().unwrap_or_default();
            let components = name.strip_prefix("mcp__").and_then(|tool| tool.split_once("__"));
            let allowed = if let Some((server, tool)) = components.filter(|_| self.allowed.contains(name)) {
                approvals.allow(server, tool).await
            } else {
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

pub(super) async fn configure(
    project: ProjectSettings,
    project_server: &super::workspace_tools::WorkspaceServer,
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
) -> Result<WorkTools, String> {
    let _startup_config = project.config_file;
    tokio::time::timeout(Duration::from_secs(15), async {
        control(
            input,
            output,
            json!({"subtype":"initialize","hooks":{"PreToolUse":[{"hookCallbackIds":["coruby-read-only"]}]}}),
        )
        .await?;
        let mut allow = BTreeSet::new();
        let mut deny = project.deny;
        deny.push("Read".into());
        let mut availability = Map::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        let status = loop {
            let status = control(input, output, json!({"subtype":"mcp_status"})).await?;
            let servers = status["mcpServers"].as_array().ok_or(TOOLS_ERROR)?;
            if servers.iter().any(|s| s["name"] == "coruby_project")
                && !servers.iter().any(|s| s["status"] == "pending")
                || tokio::time::Instant::now() >= deadline
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let mut project_ready = false;
        for s in status["mcpServers"].as_array().ok_or(TOOLS_ERROR)? {
            let Some(raw) = s["name"].as_str() else { continue };
            let name: String =
                raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
            if !server_name(&name) {
                continue;
            }
            if name == "coruby_project" {
                if raw != name
                    || s["scope"] != "dynamic"
                    || s["config"]["command"] != project_server.command
                    || s["config"]["args"] != json!(project_server.args)
                {
                    return Err("Claude Code resolved a different transport for CoRuby's project tools. Check for a conflicting MCP server named coruby_project.".into());
                }
                project_ready = s["status"] == "connected";
            } else {
                let detail = match s["status"].as_str() {
                    Some("connected") => "connected",
                    Some("needs-auth") => "sign in to this MCP server in Claude on the work computer",
                    Some("disabled") => "disabled in Claude on the work computer",
                    _ => "unavailable for this question",
                };
                availability.insert(name.clone(), json!(detail));
            }
            if s["status"] != "connected" {
                continue;
            }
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
                if name == "coruby_project"
                    || super::workspace_tools::allows_work_tool(tool_name, &annotations)
                {
                    allow.insert(full);
                } else {
                    deny.push(full);
                }
            }
        }
        if !project_ready {
            return Err("CoRuby's project tools didn't connect to Claude Code in time. Retry the question.".into());
        }
        control(
            input,
            output,
            json!({"subtype":"apply_flag_settings","settings":{"permissions":{
            "ask":project.ask,"deny":deny,"blockReadsOutsideWorkingDirectories":true}}}),
        )
        .await?;
        Ok(WorkTools {
            allowed: allow,
            availability: serde_json::to_string(&availability).map_err(|_| TOOLS_ERROR)?,
        })
    })
    .await
    .map_err(|_| TOOLS_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::super::approvals::WorkApprovals;
    use super::*;

    #[tokio::test]
    async fn dispatch_rechecks_the_exact_tool_and_preserves_claudes_existing_controls() {
        let read = "mcp__work_docs__lookup";
        let policy = WorkTools { allowed: BTreeSet::from([read.into()]), availability: "{}".into() };
        for (tool, expected) in
            [(read, Value::Null), ("mcp__work_docs__new_action", json!("deny")), ("Bash", json!("deny"))]
        {
            let mut wire = Vec::new();
            let request = json!({"type":"control_request","request_id":"one","request":{"subtype":"hook_callback",
                "callback_id":"coruby-read-only","input":{"hook_event_name":"PreToolUse","tool_name":tool}}});
            policy.respond(&mut wire, &request, &WorkApprovals::default()).await.unwrap();
            let response: Value = serde_json::from_slice(&wire).unwrap();
            let output = &response["response"]["response"];
            assert_eq!(output["hookSpecificOutput"]["permissionDecision"], expected);
            if tool == read {
                assert_eq!(output, &json!({}));
            }
        }
    }

    #[tokio::test]
    async fn live_approval_requires_an_eligible_read_and_an_affirmative_decision() {
        let read = "mcp__work_docs__lookup";
        let policy = WorkTools { allowed: BTreeSet::from([read.into()]), availability: "{}".into() };
        for (name, gate, expected) in [
            (read, WorkApprovals::default(), "deny"),
            (read, WorkApprovals::fixed(false), "deny"),
            (read, WorkApprovals::fixed(true), "allow"),
            ("mcp__work_docs__post_message", WorkApprovals::fixed(true), "deny"),
            ("Bash", WorkApprovals::fixed(true), "deny"),
        ] {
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
        }
    }
}
