//! Native Codex discovers and authenticates MCPs on the project computer. Only
//! approved tool names cross from discovery into the meeting thread configuration.
use super::{response, rpc, valid_server_name};
use crate::work_connector::workspace_tools::allows_work_tool;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use tokio::io::{AsyncBufRead, AsyncWrite};

pub(super) const UNAVAILABLE: &str = "Codex could not verify its work MCP connections for this question.";
pub(super) const NOT_CONFIGURED: &str =
    "Codex has no enabled user-configured work MCP servers on the project computer.";
pub(super) const NO_READ_TOOLS: &str =
    "No configured Codex work MCP returned available read-only tools for this question.";
const DISCOVERY_ERROR: &str = UNAVAILABLE;
type Tools = BTreeMap<String, BTreeSet<String>>;

async fn catalog(
    reader: &mut (impl AsyncBufRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    thread: Option<&str>,
) -> Result<Vec<Value>, String> {
    let mut servers = Vec::new();
    let mut cursor = Value::Null;
    for id in 20..24 {
        rpc(
            writer,
            json!({"id":id,"method":"mcpServerStatus/list","params":{
            "threadId":thread,"detail":"toolsAndAuthOnly","limit":100,"cursor":cursor}}),
        )
        .await?;
        let mut page = response(reader, writer, id).await.map_err(|_| DISCOVERY_ERROR)?;
        servers.append(page["data"].as_array_mut().ok_or(DISCOVERY_ERROR)?);
        cursor = page["nextCursor"].take();
        if cursor.is_null() {
            return Ok(servers);
        }
        if !cursor.is_string() {
            break;
        }
    }
    Err(DISCOVERY_ERROR.into())
}

fn approved(config: &Value, servers: &[Value]) -> Result<Tools, String> {
    let mut tools = Tools::new();
    for server in servers {
        let name = server["name"].as_str().ok_or(DISCOVERY_ERROR)?;
        let settings = &config["config"]["mcp_servers"][name];
        if name == "coruby_project"
            || settings["enabled"] != true
            || !server["pluginId"].is_null()
            || server["environmentId"].as_str().is_some_and(|env| env != "local")
        {
            continue;
        }
        if !valid_server_name(name) || tools.contains_key(name) {
            return Err(DISCOVERY_ERROR.into());
        }
        let mut names = BTreeSet::new();
        for (key, tool) in server["tools"].as_object().ok_or(DISCOVERY_ERROR)? {
            // Respect the owner's own enabled/disabled tool settings as well.
            let listed =
                |field: &str| settings[field].as_array().map(|values| values.iter().any(|v| v == key));
            if tool["name"] == key.as_str()
                && key.len() <= 128
                && valid_server_name(key)
                && listed("enabled_tools") != Some(false)
                && listed("disabled_tools") != Some(true)
                && allows_work_tool(key, &tool["annotations"])
            {
                names.insert(key.clone());
            }
        }
        if !names.is_empty() {
            tools.insert(name.to_owned(), names);
        }
    }
    if tools.is_empty() { Err(NO_READ_TOOLS.into()) } else { Ok(tools) }
}

pub(super) struct WorkMcps(Tools);

struct PendingCall {
    server: String,
    tool: String,
    turn: String,
    arguments: Value,
}

#[derive(Default)]
pub(super) struct PendingCalls(BTreeMap<String, PendingCall>);

impl PendingCalls {
    pub(super) fn observe(&mut self, work: &WorkMcps, msg: &Value) {
        let params = &msg["params"];
        let item = &params["item"];
        let Some(id) = item["id"].as_str() else { return };
        if msg["method"] == "item/completed" {
            self.0.remove(id);
        } else if msg["method"] == "item/started"
            && item["type"] == "mcpToolCall"
            && item["status"] == "inProgress"
        {
            let (Some(server), Some(tool), Some(turn)) =
                (item["server"].as_str(), item["tool"].as_str(), params["turnId"].as_str())
            else {
                return;
            };
            if self.0.len() < 32
                && work.0.get(server).is_some_and(|tools| tools.contains(tool))
                && item["readOnlyHint"] != false
                && item["arguments"].is_object()
            {
                self.0.insert(
                    id.to_owned(),
                    PendingCall {
                        server: server.into(),
                        tool: tool.into(),
                        turn: turn.into(),
                        arguments: item["arguments"].clone(),
                    },
                );
            }
        }
    }

    // MCP servers can also request free-form input, URLs and schema-filled forms.
    // Bind an approval only to Codex's exact operation and the observed model tool call.
    pub(super) fn take_approval(&mut self, params: &Value) -> Option<(String, String)> {
        if params["mode"] != "form"
            || params["_meta"]["codex_approval_kind"] != "mcp_tool_call"
            || params["requestedSchema"] != json!({"type":"object","properties":{}})
        {
            return None;
        }
        let id = self
            .0
            .iter()
            .find(|(_, call)| {
                params["serverName"] == call.server
                    && params["turnId"] == call.turn
                    && params["_meta"]["tool_params"] == call.arguments
                    && params["message"]
                        == format!("Allow the {} MCP server to run tool \"{}\"?", call.server, call.tool)
            })?
            .0
            .clone();
        self.0.remove(&id).map(|call| (call.server, call.tool))
    }
}

impl WorkMcps {
    pub(super) fn configured(config: &Value) -> bool {
        config["config"]["mcp_servers"].as_object().is_some_and(|servers| {
            servers.iter().any(|(name, settings)| name != "coruby_project" && settings["enabled"] == true)
        })
    }

    pub(super) fn partial(&self, config: &Value) -> bool {
        config["config"]["mcp_servers"].as_object().is_some_and(|servers| {
            servers.iter().any(|(name, settings)| {
                name != "coruby_project" && settings["enabled"] == true && !self.0.contains_key(name)
            })
        })
    }

    pub(super) async fn discover(
        reader: &mut (impl AsyncBufRead + Unpin),
        writer: &mut (impl AsyncWrite + Unpin),
        config: &Value,
        overrides: &mut Value,
        neutral: &Path,
        repo: &serde_json::Map<String, Value>,
    ) -> Result<Self, String> {
        // Per-thread registration keeps endpoint paths and native auth out of argv.
        // The discovery thread runs in an empty directory and never receives a model turn.
        let probe = if repo.is_empty() {
            None
        } else {
            let config: serde_json::Map<_, _> =
                repo.iter().map(|(name, spec)| (format!("mcp_servers.{name}"), spec.clone())).collect();
            rpc(writer,json!({"id":15,"method":"thread/start","params":{"cwd":neutral,"ephemeral":true,"approvalPolicy":"never","config":config}})).await?;
            Some(
                response(reader, writer, 15)
                    .await?
                    .pointer("/thread/id")
                    .and_then(Value::as_str)
                    .ok_or(DISCOVERY_ERROR)?
                    .to_owned(),
            )
        };
        let result = catalog(reader, writer, probe.as_deref()).await;
        if let Some(thread) = probe {
            rpc(writer, json!({"id":16,"method":"thread/unsubscribe","params":{"threadId":thread}})).await?;
            response(reader, writer, 16).await?;
        }
        let tools = approved(config, &result?)?;
        for (server, names) in &tools {
            let settings = &config["config"]["mcp_servers"][server];
            if let Some(spec) = repo.get(server) {
                // Codex applies per-thread overrides from an unordered map. Setting this
                // table and its dotted keys separately can erase the tool restrictions.
                let mut restricted = spec.clone();
                restricted["enabled_tools"] = json!(names);
                overrides[format!("mcp_servers.{server}")] = restricted;
                continue;
            }
            overrides[format!("mcp_servers.{server}.enabled")] = json!(true);
            overrides[format!("mcp_servers.{server}.enabled_tools")] = json!(names);
            if settings["default_tools_approval_mode"].is_null() {
                overrides[format!("mcp_servers.{server}.default_tools_approval_mode")] = json!("prompt");
            }
            // A user MCP without a working directory must not resolve commands or
            // packages from a repository that may have been supplied by somebody else.
            if settings["command"].is_string() && settings["cwd"].is_null() {
                overrides[format!("mcp_servers.{server}.cwd")] = json!(neutral);
            } else if settings["cwd"].as_str().is_some_and(|path| !Path::new(path).is_absolute()) {
                return Err(
                    "Set an absolute working directory for your configured Codex work MCP, then retry."
                        .into(),
                );
            }
        }
        Ok(Self(tools))
    }

    pub(super) async fn verify(
        &self,
        reader: &mut (impl AsyncBufRead + Unpin),
        writer: &mut (impl AsyncWrite + Unpin),
        thread: &str,
    ) -> Result<(), String> {
        let mut actual = Tools::new();
        let mut project = false;
        for server in catalog(reader, writer, Some(thread)).await? {
            let name = server["name"].as_str().ok_or(DISCOVERY_ERROR)?;
            let tools = server["tools"].as_object().ok_or(DISCOVERY_ERROR)?;
            if name == "coruby_project" {
                project = server["runtimeStatus"] == "connected" && tools.contains_key("read_file");
                continue;
            }
            if tools.is_empty() {
                continue;
            }
            if server["runtimeStatus"] != "connected"
                || !server["pluginId"].is_null()
                || server["environmentId"].as_str().is_some_and(|e| e != "local")
            {
                return Err(DISCOVERY_ERROR.into());
            }
            let mut names = BTreeSet::new();
            for (key, tool) in tools {
                if tool["name"] != key.as_str() || !allows_work_tool(key, &tool["annotations"]) {
                    return Err(DISCOVERY_ERROR.into());
                }
                names.insert(key.clone());
            }
            if actual.insert(name.to_owned(), names).is_some() {
                return Err(DISCOVERY_ERROR.into());
            }
        }
        if project && self.0 == actual { Ok(()) } else { Err(DISCOVERY_ERROR.into()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::sink;

    fn tool(name: &str, readonly: bool) -> Value {
        json!({"name":name,"annotations":{"readOnlyHint":readonly}})
    }

    fn page(data: Value) -> Vec<u8> {
        let mut bytes =
            serde_json::to_vec(&json!({"id":20,"result":{"data":data,"nextCursor":null}})).unwrap();
        bytes.push(b'\n');
        bytes
    }

    #[test]
    fn native_approval_matches_an_active_verified_call_and_cannot_be_replayed() {
        let work = WorkMcps(BTreeMap::from([("service".into(), BTreeSet::from(["read_issue".into()]))]));
        let mut pending = PendingCalls::default();
        let params = json!({"serverName":"service","turnId":"turn","mode":"form",
            "_meta":{"codex_approval_kind":"mcp_tool_call","tool_params":{"issue":8}},
            "requestedSchema":{"type":"object","properties":{}},"message":"Allow the service MCP server to run tool \"read_issue\"?"});
        assert!(pending.take_approval(&params).is_none());
        pending.observe(&work,&json!({"method":"item/started","params":{"turnId":"turn","item":{
            "id":"item","type":"mcpToolCall","status":"inProgress","server":"service","tool":"read_issue","arguments":{"issue":8}}}}));
        for (key, value) in [
            ("turnId", json!("other")),
            ("serverName", json!("another")),
            ("mode", json!("url")),
            ("message", json!("Authorize this login")),
            ("requestedSchema", json!({"type":"object","properties":{"token":{"type":"string"}}})),
            ("_meta", json!({"codex_approval_kind":"mcp_tool_call","tool_params":{"issue":9}})),
        ] {
            let mut changed = params.clone();
            changed[key] = value;
            assert!(pending.take_approval(&changed).is_none());
        }
        assert_eq!(pending.take_approval(&params), Some(("service".into(), "read_issue".into())));
        assert!(pending.take_approval(&params).is_none());
    }

    #[tokio::test]
    async fn repository_registration_carries_its_verified_allowlist_in_one_override() {
        let registration = json!({"enabled":true,"url":"https://fixture.invalid/mcp","default_tools_approval_mode":"prompt"});
        let repo = serde_json::Map::from_iter([("work".into(), registration.clone())]);
        let config = json!({"config":{"mcp_servers":repo}});
        let mut replies = b"{\"id\":15,\"result\":{\"thread\":{\"id\":\"probe\"}}}\n".to_vec();
        replies.extend(page(json!([{"name":"work","tools":{
            "read_issue":tool("read_issue",true), "send_message":tool("send_message",false)
        }}])));
        replies.extend(b"{\"id\":16,\"result\":{}}\n");
        let mut overrides = json!({});
        let temp = tempfile::tempdir().unwrap();
        WorkMcps::discover(&mut replies.as_slice(), &mut sink(), &config, &mut overrides, temp.path(), &repo)
            .await
            .unwrap();
        let mut expected = registration;
        expected["enabled_tools"] = json!(["read_issue"]);
        assert_eq!(overrides, json!({"mcp_servers.work":expected}));
    }

    #[tokio::test]
    async fn work_catalog_applies_owner_tool_filters_and_rejects_a_changed_or_unfiltered_runtime() {
        let config = json!({"config":{"mcp_servers":{
            "work":{"enabled":true,"command":"work-mcp","disabled_tools":["read_private"]},
            "disabled":{"enabled":false}}}});
        assert!(WorkMcps::configured(&config));
        assert!(!WorkMcps::configured(&json!({"config":{"mcp_servers":{
            "coruby_project":{"enabled":true},"work":{"enabled":false}}}})));
        let read = tool("read_issue", true);
        let post = tool("send_message", false);
        assert_eq!(
            approved(&config, &[json!({"name":"work","tools":{"send_message":post}})]).unwrap_err(),
            NO_READ_TOOLS
        );
        let source = page(json!([
            {"name":"work","tools":{"read_issue":read, "send_message":post, "read_private":tool("read_private", true)}},
            {"name":"disabled","tools":{"read_issue":read}},
            {"name":"project_only","tools":{"read_issue":read}}]));
        let mut overrides = json!({"mcp_servers.work.enabled":false,"mcp_servers.disabled.enabled":false});
        let temp = tempfile::tempdir().unwrap();
        let policy = WorkMcps::discover(
            &mut &source[..],
            &mut sink(),
            &config,
            &mut overrides,
            temp.path(),
            &Default::default(),
        )
        .await
        .unwrap();
        assert_eq!(overrides["mcp_servers.work.enabled_tools"], json!(["read_issue"]));
        assert_eq!(overrides["mcp_servers.work.cwd"], json!(temp.path()));
        assert_eq!(overrides["mcp_servers.disabled.enabled"], false);
        let project = json!({"name":"coruby_project","runtimeStatus":"connected","tools":{"read_file":{}}});
        let runtime =
            |tools: Value| page(json!([project,{"name":"work","runtimeStatus":"connected","tools":tools}]));
        policy.verify(&mut &runtime(json!({"read_issue":read}))[..], &mut sink(), "t").await.unwrap();
        let leaked_write = runtime(json!({"read_issue":read,"send_message":post}));
        assert!(policy.verify(&mut &leaked_write[..], &mut sink(), "t").await.is_err());
        let changed = runtime(json!({"read_issue":tool("read_issue",false)}));
        assert!(policy.verify(&mut &changed[..], &mut sink(), "t").await.is_err());
    }
}
