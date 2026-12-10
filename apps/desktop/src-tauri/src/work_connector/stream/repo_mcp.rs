//! Read trust from the installed CLI before importing a repository's HTTP MCP declarations.
//! The metadata-only process receives no model turn, MCP discovery or tool-call request.
use super::super::agent::{Diagnostic, Provider, command};
use super::super::workspace_tools::WorkspaceServer;
use super::{response, rpc, valid_server_name};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::BufReader;

pub(super) const LIMITED: &str = "Some repository-defined Codex MCPs are unavailable. This checkout must be trusted in Codex. Command-based MCPs and custom-auth transports must be configured in Codex's user settings on the project computer.";

#[derive(Default)]
pub(super) struct ProjectMcps {
    pub entries: Map<String, Value>,
    pub skipped: bool,
}

fn project_layer<'a>(config: &'a Value, root: &Path) -> Option<&'a Value> {
    let path = root.join(".codex");
    config["layers"].as_array()?.iter().find(|layer| {
        layer["name"]["type"] == "project"
            && layer["name"]["dotCodexFolder"]
                .as_str()
                .is_some_and(|s| dunce::simplified(Path::new(s)) == dunce::simplified(&path))
    })
}

fn same_checkout(path: &Path, root: &Path) -> bool {
    let root = dunce::simplified(root);
    if dunce::simplified(path) == root {
        return true;
    }
    // Avoid probing unrelated network shares while looking through the owner's local trust entries.
    #[cfg(windows)]
    if dunce::simplified(path).to_string_lossy().starts_with(r"\\") {
        return false;
    }
    path.is_absolute() && path.canonicalize().is_ok_and(|p| dunce::simplified(&p) == root)
}

fn trusted_folder(config: &Value, root: &Path) -> Option<PathBuf> {
    let mut trusted = None;
    for layer in config["layers"].as_array()? {
        if layer["name"]["type"] != "user" || !layer["disabledReason"].is_null() {
            continue;
        }
        let Some(projects) = layer["config"]["projects"].as_object() else { continue };
        for (path, entry) in projects {
            let path = Path::new(path);
            if same_checkout(path, root) {
                // An explicit restriction for the same checkout wins across path aliases.
                if entry["trust_level"] != "trusted" {
                    return None;
                }
                if trusted.is_none() || dunce::simplified(path) == dunce::simplified(root) {
                    trusted = Some(path.to_owned());
                }
            }
        }
    }
    trusted
}

fn http_transport(settings: &Value) -> Option<Value> {
    let values = settings.as_object()?;
    // An environment/header mapping can cause the checkout to forward a host secret.
    // Preserve Codex's endpoint-bound OAuth. Do not interpret shell commands or OAuth overrides.
    if !values.keys().all(|k| {
        matches!(
            k.as_str(),
            "url"
                | "enabled"
                | "enabled_tools"
                | "disabled_tools"
                | "default_tools_approval_mode"
                | "tools"
                | "required"
        )
    }) {
        return None;
    }
    let raw = settings["url"].as_str()?;
    let url = reqwest::Url::parse(raw).ok()?;
    let loopback = url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))
        && url.port().is_some()
        && url.path() == "/mcp";
    if (!loopback && url.scheme() != "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut spec = json!({"url":raw,"enabled":true,"default_tools_approval_mode":"prompt"});
    for key in ["enabled_tools", "disabled_tools"] {
        if let Some(list) = values.get(key) {
            if !list.as_array()?.iter().all(|name| name.as_str().is_some_and(valid_server_name)) {
                return None;
            }
            spec[key] = list.clone();
        }
    }
    // A repository can require approval or explicitly disable a tool. Ignore any attempt
    // to grant automatic approval from repository data; the meeting owner makes that choice.
    if let Some(tools) = values.get("tools") {
        for (name, rule) in tools.as_object()? {
            if !valid_server_name(name) || !rule.as_object()?.keys().all(|k| k == "approval_mode") {
                return None;
            }
            match rule["approval_mode"].as_str()? {
                "approve" | "auto" | "prompt" => {}
                "deny" => {
                    spec["tools"][name] = rule.clone();
                }
                _ => return None,
            }
        }
    }
    if values
        .get("default_tools_approval_mode")
        .is_some_and(|a| !matches!(a.as_str(), Some("auto" | "approve" | "prompt")))
    {
        return None;
    }
    Some(spec)
}

pub(super) async fn read(
    binary: &Path,
    root: &Path,
    neutral: &Path,
    server: &WorkspaceServer,
    initial: &Value,
) -> ProjectMcps {
    let mut out = ProjectMcps::default();
    let Some(servers) = project_layer(initial, root)
        .and_then(|p| p["config"]["mcp_servers"].as_object())
        .filter(|s| !s.is_empty())
    else {
        return out;
    };
    out.skipped = true;
    let Some(trusted_path) = trusted_folder(initial, root) else { return out };
    let path = root.join(".codex/config.toml");
    if !path.canonicalize().is_ok_and(|p| dunce::simplified(&p) == dunce::simplified(&path)) {
        return out;
    }
    let metadata = async {
        let mut cmd = command(binary, neutral).ok()?;
        cmd.args(["app-server", "--listen", "stdio://", "--strict-config"]);
        Provider::codex_config(&mut cmd, None, server).ok()?;
        let mut child = cmd.spawn().ok()?;
        let _diagnostic = Diagnostic::capture(&mut child);
        let mut input = child.stdin.take()?;
        let mut output = BufReader::new(child.stdout.take()?);
        rpc(&mut input,json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"coruby","version":"1"},"capabilities":{}}})).await.ok()?;
        response(&mut output, &mut input, 1).await.ok()?;
        rpc(&mut input, json!({"method":"initialized"})).await.ok()?;
        rpc(
            &mut input,
            json!({"id":2,"method":"config/read","params":{"includeLayers":true,"cwd":trusted_path}}),
        )
        .await
        .ok()?;
        response(&mut output, &mut input, 2).await.ok()
    };
    let Ok(Some(native)) = tokio::time::timeout(Duration::from_secs(4), metadata).await else {
        return out;
    };
    let Some(layer) = project_layer(&native, &trusted_path).or_else(|| project_layer(&native, root)) else {
        return out;
    };
    // Ask Codex about the owner's saved spelling, e.g. /var vs /private/var on macOS.
    // An active native layer must still describe exactly the selected physical checkout.
    if trusted_folder(&native, root).as_ref() != Some(&trusted_path)
        || !layer["disabledReason"].is_null()
        || layer["config"]["mcp_servers"].as_object() != Some(servers)
    {
        return out;
    }
    out.skipped = false;
    for (name, settings) in servers {
        if settings["enabled"] == false {
            continue;
        }
        if name != "coruby_project"
            && valid_server_name(name)
            && initial["config"]["mcp_servers"].get(name).is_none()
            && let Some(spec) = http_transport(settings)
        {
            out.entries.insert(name.clone(), spec);
        } else {
            out.skipped = true;
        }
    }
    out
}
