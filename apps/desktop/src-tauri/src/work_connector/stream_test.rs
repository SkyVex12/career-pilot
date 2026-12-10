use super::agent::{AgentSettings, Provider};
use super::stream::{isolated_thread_config, read_claude, read_codex};
use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, BufReader, duplex, sink};
use tokio::sync::watch;

fn lines(values: &[Value]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in values {
        serde_json::to_writer(&mut bytes, value).unwrap();
        bytes.push(b'\n');
    }
    bytes
}

/// The producer waits for the native observer before sending the terminal event. A final-only
/// parser (or a leaked thinking delta) cannot satisfy this handshake.
#[tokio::test]
async fn claude_publishes_answer_text_while_the_session_is_open() {
    let delta = |kind: &str, text: &str| json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":kind,"text":text}}});
    let (mut provider, socket) = duplex(2048);
    let (updates, mut meeting) = watch::channel(super::usage::Progress::default());
    let producer = async {
        provider
            .write_all(&lines(&[delta("thinking_delta", "private reasoning"), delta("text_delta", "Early")]))
            .await
            .unwrap();
        meeting.changed().await.unwrap();
        assert_eq!(meeting.borrow_and_update().text, "Early");
        provider
            .write_all(&lines(&[
                delta("text_delta", " text."),
                json!({"type":"result","is_error":false,"subtype":"success","result":"Early text."}),
            ]))
            .await
            .unwrap();
    };
    let mut reader = BufReader::new(socket);
    let (_, answer) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(producer, read_claude(&mut reader, &updates))
    })
    .await
    .unwrap();
    assert_eq!(answer.unwrap(), "Early text.");
}

fn codex_event(method: &str, params: Value) -> Value {
    let mut event = json!({"method":method, "params":params});
    event["params"]["threadId"] = json!("thread-1");
    event
}

#[tokio::test]
#[ignore = "run via scripts/codex-work-mcp-smoke.py with a real Codex CLI and a loopback provider"]
async fn codex_cli_combines_project_and_read_only_work_tools() {
    use std::path::PathBuf;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let cli = PathBuf::from(std::env::var_os("CORUBY_TEST_CODEX_BINARY").unwrap());
    let root =
        PathBuf::from(std::env::var_os("CORUBY_TEST_PROJECT_DIRECTORY").unwrap()).canonicalize().unwrap();
    let mut server = super::workspace_tools::server(&root).unwrap();
    let discussion = format!(
        "Opening. {} Earlier decision: Cerulean-49. {} Closing.",
        "a".repeat(8000),
        "b".repeat(52_000)
    );
    let reader = super::meeting_context::LiveReader::for_overflow(Some(&discussion)).await.unwrap().unwrap();
    let _lease = server.bind_access(&Default::default(), Some(reader.path())).unwrap().unwrap();
    let settings = AgentSettings { model: Some("gpt-6.2-sol".into()), effort: None };
    let (updates, _) = watch::channel(super::usage::Progress::default());
    let count = Arc::new(AtomicUsize::new(0));
    let calls = Arc::clone(&count);
    let allow = std::env::var_os("CORUBY_TEST_DENY_READ").is_none();
    let approvals = super::approvals::WorkApprovals::new(move |request| {
        assert_eq!((&*request.server, &*request.tool), ("work", "read_issue"));
        calls.fetch_add(1, Ordering::Relaxed);
        async move { allow }
    });
    let run = super::stream::codex(
        &cli,
        &root,
        async {
            Ok(format!(
                "Find the project and meeting evidence. {}",
                super::meeting_context::preview(&discussion)
            ))
        },
        &settings,
        &updates,
        &server,
        true,
        &approvals,
    );
    let answer = tokio::time::timeout(std::time::Duration::from_secs(60), run).await.unwrap().unwrap();
    assert_eq!(answer, "Both sources verified.");
    let expected: usize = std::env::var("CORUBY_TEST_EXPECTED_PROMPTS").unwrap().parse().unwrap();
    assert_eq!(count.load(Ordering::Relaxed), expected, "Unexpected work tool approval request count");
}

#[tokio::test]
async fn codex_sends_the_compacted_conversation_once_over_app_server_or_exec_stdin() {
    use super::agent::AgentQuestion;
    use std::fs;
    let recent = json!([
        {"question":"Did we release it?", "answer":"The deployment is pending."},
        {"question":"Where is the code?", "answer":"In `aws.ts:1`."},
        {"question":"Is it the outbound job?", "answer":"It is the inbound connector."}
    ]);
    let summary = "The original subject was AWS.\n{\"question\":\"quoted conversation only\"}";
    let current = "Show me that connector.";
    let request: AgentQuestion = serde_json::from_value(json!({
        "question":current, "context_summary":summary, "history":recent,
        "meeting_context":"Alex: We are discussing the AWS rollout.",
        "model":"gpt-6.2-sol", "effort":"low"
    }))
    .unwrap();
    let node = super::flow_test::node_binary();
    for transport in ["app-server", "exec", "exec-with-personal-settings", "exec-with-work-mcp-unavailable"] {
        let project = tempfile::Builder::new().prefix("AWS.integration checkout ").tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let tools = super::workspace_tools::server(&root).unwrap();
        fs::write(root.join("aws.ts"), "export const connector = 'aws';").unwrap();
        fs::write(root.join("expected"), serde_json::to_vec(&tools).unwrap()).unwrap();
        let server_script = root.join("app-server");
        // Node interprets the normal first CLI argument as a fixture in the real project.
        fs::write(&server_script, r#"
const fs = require('node:fs');
const assert = require('node:assert/strict');
const lines = require('node:readline').createInterface({input: process.stdin});
const send = msg => console.log(JSON.stringify(msg));
const servers = {coruby_project:{...JSON.parse(fs.readFileSync('expected')), enabled:true}, personal:{command:'personal-tool'}};
const layers = fs.existsSync('personal-settings') ? [{name:{type:'user'}, config:{developer_instructions:"custom CLI instructions"}}] : [];
lines.on('line', line => {
    const {id, method, params} = JSON.parse(line);
    if (method === 'initialize') send({id, result:{}});
    if (method === 'config/read') send({id, result:{config:{mcp_servers:servers}, layers}});
    if (method === 'thread/start') {
        assert.ok(fs.existsSync(require('node:path').join(params.cwd, 'aws.ts')));
        assert.deepEqual(params.config, {'mcp_servers.personal.enabled':false});
        send({id, result:{thread:{id:'fixture'}}});
    }
    if (method === 'turn/start') {
        fs.writeFileSync('flags', JSON.stringify(process.argv.slice(2)));
        fs.writeFileSync('received', params.input[0].text, {flag:'wx'});
        send({method:'item/completed', params:{threadId:'fixture', item:{type:'agentMessage', text:'app-server'}}});
        send({method:'turn/completed', params:{threadId:'fixture', turn:{status:'completed'}}});
    }
});
"#).unwrap();
        let work_context = transport == "exec-with-work-mcp-unavailable";
        if transport == "exec" || work_context {
            // An older CLI exits before the initial handshake. The fallback receives the same question.
            fs::write(&server_script, "process.exit(1)").unwrap();
            fs::write(
                root.join("mcp"),
                r#"
const {command,args} = JSON.parse(require('node:fs').readFileSync('expected'));
console.log(JSON.stringify([
  {name:'coruby_project',enabled:true,transport:{type:'stdio',command,args}},
  {name:'personal',enabled:true,transport:{type:'stdio',command:'personal-tool'}},
]));
"#,
            )
            .unwrap();
        } else if transport == "exec-with-personal-settings" {
            // The inventory returned by config/read is sufficient; this fixture has no mcp list command.
            fs::write(root.join("personal-settings"), "").unwrap();
        }
        if transport != "app-server" {
            fs::write(
                root.join("exec"),
                r#"
const fs = require('node:fs');
fs.writeFileSync('flags', JSON.stringify(process.argv.slice(2)));
fs.writeFileSync('received', fs.readFileSync(0), {flag:'wx'});
console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message',text:'exec'}}));
console.log(JSON.stringify({type:'turn.completed'}));
"#,
            )
            .unwrap();
        }
        let (updates, _) = watch::channel(super::usage::Progress::default());
        let prompt = async { request.prompt(&root, "", &Default::default(), &Default::default()) };
        let approvals = super::approvals::WorkApprovals::fixed(false);
        let dispatch = super::stream::codex(
            &node,
            &root,
            prompt,
            &request.settings,
            &updates,
            &tools,
            work_context,
            &approvals,
        );
        let result = tokio::time::timeout(std::time::Duration::from_secs(15), dispatch).await.unwrap();
        assert_eq!(result.unwrap(), if transport == "app-server" { "app-server" } else { "exec" });
        let flags: Vec<String> = serde_json::from_slice(&fs::read(root.join("flags")).unwrap()).unwrap();
        assert!(flags.iter().any(|flag| flag.starts_with("mcp_servers={coruby_project=")
            && flag.contains(&json!(tools.command).to_string())
            && flag.contains(&json!(tools.args).to_string())));
        assert!(
            flags
                .iter()
                .any(|flag| flag.starts_with("projects=") && flag.contains("trust_level=\"untrusted\""))
        );
        assert!(flags.iter().any(|flag| flag == "features.shell_tool=false"));
        if transport != "app-server" {
            assert!(
                flags
                    .iter()
                    .any(|flag| flag.starts_with("mcp_servers.personal=") && flag.contains("enabled=false"))
            );
        }
        let received = fs::read_to_string(root.join("received")).unwrap();
        if work_context {
            assert!(received.contains("Codex could not verify its work MCP connections for this question."));
        }
        let (_, input) = received.split_once('\n').unwrap();
        let input: Value = serde_json::from_str(input).unwrap();
        assert_eq!(input["context_summary"], summary);
        assert_eq!(input["meeting_context"], "Alex: We are discussing the AWS rollout.");
        assert_eq!(input["conversation"], recent);
        assert_eq!(input["question"], current);
        assert_eq!(input["project_excerpts"][0]["path"], "aws.ts");
        assert_eq!(input["project_excerpts"][0]["text"], "export const connector = 'aws';\n");
    }
}

#[tokio::test]
async fn codex_publishes_answer_deltas_before_completion_and_skips_commentary() {
    let item = |method: &str, id: &str, phase: &str| {
        codex_event(method, json!({"item":{"type":"agentMessage","phase":phase,"id":id}}))
    };
    let delta =
        |id: &str, text: &str| codex_event("item/agentMessage/delta", json!({"itemId":id,"delta":text}));
    let (mut provider, socket) = duplex(4096);
    let (updates, mut meeting) = watch::channel(super::usage::Progress::default());
    let producer = async {
        provider
            .write_all(&lines(&[
                item("item/started", "c", "commentary"),
                delta("c", "Private commentary."),
                item("item/started", "a", "final_answer"),
                delta("a", "Early"),
            ]))
            .await
            .unwrap();
        meeting.changed().await.unwrap();
        assert_eq!(meeting.borrow_and_update().text, "Early");
        provider.write_all(&lines(&[delta("a", " text."), codex_event("item/completed", json!({"item":{"type":"agentMessage","phase":"final_answer","id":"a","text":"Authoritative final."}})), codex_event("turn/completed",json!({"turn":{"status":"completed"}}))])).await.unwrap();
    };
    let mut reader = BufReader::new(socket);
    let mut replies = sink();
    let (_, answer) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(producer, read_codex(&mut reader, &mut replies, "thread-1", &updates))
    })
    .await
    .unwrap();
    assert_eq!(answer.unwrap(), "Authoritative final.");
}

#[tokio::test]
async fn successive_codex_answer_items_extend_the_same_server_snapshot() {
    let (updates, meeting) = watch::channel(super::usage::Progress::default());
    let mut events = Vec::new();
    for (id, text) in [("one", "First."), ("two", "Second.")] {
        let item = json!({"item":{"type":"agentMessage","id":id,"text":text}});
        events.push(codex_event("item/started", item.clone()));
        events.push(codex_event("item/agentMessage/delta", json!({"itemId":id,"delta":text})));
        events.push(codex_event("item/completed", item));
    }
    events.push(codex_event("turn/completed", json!({"turn":{"status":"completed"}})));
    let bytes = lines(&events);
    let answer = read_codex(&mut &bytes[..], &mut sink(), "thread-1", &updates).await.unwrap();
    assert_eq!(answer, "First.\n\nSecond.");
    assert_eq!(meeting.borrow().text, answer);
}

#[tokio::test]
async fn terminal_only_and_failed_claude_results_do_not_fabricate_progress() {
    let (updates, meeting) = watch::channel(super::usage::Progress::default());
    let completed = lines(&[json!({"type":"result", "subtype":"success", "result":"Completed text."})]);
    assert_eq!(read_claude(&mut &completed[..], &updates).await.unwrap(), "Completed text.");
    assert!(!meeting.has_changed().unwrap());
    let failed = lines(&[
        json!({"type":"result","is_error":true,"subtype":"error_during_execution","result":"diagnostic"}),
    ]);
    assert!(read_claude(&mut &failed[..], &updates).await.is_err());
    assert!(!meeting.has_changed().unwrap());
}

#[tokio::test]
async fn claude_preserves_a_reported_failure_when_it_exits_without_a_result() {
    let (updates, meeting) = watch::channel(super::usage::Progress::default());
    let failures = [
        (
            json!({"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"private detail"}]}}),
            "sign-in",
        ),
        (
            json!({"type":"stream_event","event":{"type":"error","error":{"type":"permission_error","message":"region is restricted"}}}),
            "region",
        ),
        (
            json!({"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"five_hour"}}),
            "usage limit",
        ),
    ];
    for (failure, cause) in failures {
        let bytes = lines(&[failure]);
        let error = read_claude(&mut &bytes[..], &updates).await.unwrap_err();
        assert!(error.contains(cause), "{error}");
        assert!(!error.contains("private detail"));
        assert!(meeting.borrow().text.is_empty());
    }
    let empty = read_claude(&mut &b""[..], &updates).await.unwrap_err();
    assert_eq!(empty, "Claude Code exited before starting its response.");
    let partial = json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Unfinished"}}});
    assert!(
        read_claude(&mut &lines(&[partial])[..], &updates).await.unwrap_err().contains("before finishing")
    );
    assert_eq!(meeting.borrow().text, "Unfinished");
}

#[tokio::test]
async fn allowed_quota_warnings_and_transient_errors_do_not_override_a_completed_answer() {
    let (updates, _) = watch::channel(super::usage::Progress::default());
    let transcript = lines(&[
        json!({"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning"}}),
        json!({"type":"assistant","error":"rate_limit","message":{"content":[]}}),
        json!({"type":"result","subtype":"success","is_error":false,"result":"Recovered."}),
    ]);
    assert_eq!(read_claude(&mut &transcript[..], &updates).await.unwrap(), "Recovered.");
}

#[test]
fn filters_configured_mcp_servers_and_requires_isolation_of_user_execution_settings() {
    let layers = |config: Value| json!({"config": {"mcp_servers":{"fixture":{"command":"example"}}}, "layers":[{"name":{"type":"user"}, "config":config}]});
    assert_eq!(
        isolated_thread_config(&layers(json!({"mcp_servers":{"fixture":{}}}))).unwrap(),
        json!({"mcp_servers.fixture.enabled":false})
    );
    assert!(isolated_thread_config(&layers(json!({"notify":["example"]}))).is_none());
    assert!(isolated_thread_config(&layers(json!({"features":{"experimental_unknown":true}}))).is_none());
    assert!(
        isolated_thread_config(&layers(json!({"mcp_servers":{"coruby_project":{"env":{"EXTRA":"value"}}}})))
            .is_none()
    );
}

#[test]
fn ordinary_desktop_preferences_stream_when_plugins_and_external_commands_are_disabled() {
    let local = json!({"model":"example","model_reasoning_effort":"medium","service_tier":"default",
        "desktop":{"theme":"light"},"windows":{"sandbox":"unelevated"},
        "notify":["external-command"],"apps":{},"plugins":{"sample@fixture":{"enabled":true}},
        "marketplaces":{"fixture":{"source_type":"git"}},"features":{"hooks":true}});
    let mut result = json!({"config":{"notify":[],"features":{"plugins":false,"remote_plugin":false,"apps":false,"hooks":false}},
        "layers":[{"name":{"type":"user"},"config":local}]});
    assert_eq!(isolated_thread_config(&result), Some(json!({})));
    result["config"]["notify"] = json!(["external-command"]);
    assert!(isolated_thread_config(&result).is_none());
}

#[test]
fn claude_meeting_launch_limits_retries_and_passes_selected_model_and_effort() {
    let project = tempfile::tempdir().unwrap();
    let server = super::workspace_tools::server(project.path()).unwrap();
    let settings = AgentSettings { model: Some("sonnet".into()), effort: Some("low".into()) };
    let cmd = super::stream::claude_command(
        &project.path().join("claude"),
        project.path(),
        &settings,
        &server,
        None,
    )
    .unwrap();
    let command = cmd.as_std();
    assert_eq!(command.get_current_dir(), Some(project.path()));
    let env: std::collections::HashMap<_, _> = command.get_envs().collect();
    use std::ffi::OsStr;
    assert_eq!(env.get(OsStr::new("CLAUDE_CODE_MAX_RETRIES")), Some(&Some(OsStr::new("0"))));
    assert_eq!(env.get(OsStr::new("CLAUDE_CODE_RETRY_WATCHDOG")), Some(&None));
    let args: Vec<_> = command.get_args().map(|s| s.to_string_lossy()).collect();
    assert!(args.windows(2).any(|pair| pair == ["--model", "sonnet"]));
    assert!(args.windows(2).any(|pair| pair == ["--effort", "low"]));
    assert!(args.windows(2).any(|pair| pair == ["--tools", ""]));
    assert!(args.windows(2).any(|pair| pair == ["--setting-sources", ""]));
    assert!(args.windows(2).any(|pair| pair == ["--allowedTools", "mcp__coruby_project"]));
    let config = args.windows(2).find(|pair| pair[0] == "--mcp-config").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&config[1]).unwrap(),
        json!({"mcpServers":{"coruby_project":server}})
    );
}

#[tokio::test]
async fn claude_requires_the_project_tools_to_be_connected() {
    let (updates, _) = watch::channel(super::usage::Progress::default());
    let failed = lines(&[json!({"type":"system", "subtype":"init", "mcp_servers":[]})]);
    let error = read_claude(&mut &failed[..], &updates).await.unwrap_err();
    assert!(error.contains("couldn't connect to this folder's CoRuby project tools"));
}

#[test]
fn shared_model_catalog_checks_the_requested_provider_and_effort() {
    let settings = AgentSettings { model: Some("sonnet".into()), effort: Some("low".into()) };
    assert!(settings.validate(Provider::Claude).is_ok());
    assert!(settings.validate(Provider::Codex).is_err());
    assert!(AgentSettings { model: None, effort: Some("other".into()) }.validate(Provider::Claude).is_err());
    assert!(AgentSettings::default().validate(Provider::Codex).is_ok());
}

#[tokio::test]
async fn codex_delivers_a_terminal_quota_error_before_the_turn_closes() {
    let (updates, _) = watch::channel(super::usage::Progress::default());
    let (mut provider, socket) = duplex(2048);
    let quota =
        codex_event("error", json!({"error":{"codexErrorInfo":"usageLimitExceeded"},"willRetry":false}));
    provider.write_all(&lines(&[quota])).await.unwrap();
    let mut reader = BufReader::new(socket);
    let error = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        read_codex(&mut reader, &mut sink(), "thread-1", &updates),
    )
    .await
    .expect("the terminal error must arrive before stdout closes")
    .unwrap_err();
    assert!(error.contains("usage limit"));

    // A retryable notification alone is not terminal. A successful retry is authoritative.
    let retry_success = lines(&[
        codex_event("error", json!({"error":{"codexErrorInfo":"rateLimitExceeded"},"willRetry":true})),
        codex_event("item/completed", json!({"item":{"type":"agentMessage","id":"a","text":"Recovered."}})),
        codex_event("turn/completed", json!({"turn":{"status":"completed"}})),
    ]);
    assert_eq!(
        read_codex(&mut &retry_success[..], &mut sink(), "thread-1", &updates).await.unwrap(),
        "Recovered."
    );
}

#[tokio::test]
async fn explicit_region_error_needs_no_cli_reconnects() {
    let (updates, _) = watch::channel(super::usage::Progress::default());
    let event = codex_event(
        "error",
        json!({"willRetry":true, "error":{
            "message":"Reconnecting... 1/5", "codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":403}},
            "additionalDetails":"unexpected status 403 Forbidden: Country, region, or territory not supported."
        }}),
    );
    let error = read_codex(&mut &lines(&[event])[..], &mut sink(), "thread-1", &updates).await.unwrap_err();
    assert!(error.contains("region"));
}
