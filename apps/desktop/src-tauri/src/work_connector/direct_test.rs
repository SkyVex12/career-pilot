use super::super::usage;
use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::oneshot;

fn binding() -> Binding {
    Binding { login_revision: 1, connector: Uuid::new_v4() }
}

#[tokio::test]
async fn a_local_decision_releases_only_its_pending_tool_call() {
    let mut ledger = Ledger::default();
    let binding = binding();
    let id = Uuid::new_v4();
    ledger
        .start(
            binding,
            id,
            "Read the ticket twice".into(),
            Default::default(),
            Default::default(),
            |_, _, approvals| async move {
                assert!(approvals.allow("jira", "get_issue").await);
                assert!(!approvals.allow("jira", "get_issue").await);
                Ok("Finished".into())
            },
        )
        .unwrap();
    let record = ledger.find(binding, id).unwrap();
    let mut state = record.state.clone();
    let first = reaches(&mut state, |s| s.pending_approval.is_some()).await.pending_approval.unwrap();
    assert_eq!(first.server, "jira");
    assert!(decide(record, Uuid::new_v4(), Decision::Allow).is_err());
    decide(record, first.approval_id, Decision::Allow).unwrap();
    decide(record, first.approval_id, Decision::Allow).unwrap();
    assert!(decide(record, first.approval_id, Decision::Deny).is_err());
    let second = reaches(&mut state, |s| {
        s.pending_approval.as_ref().is_some_and(|p| p.approval_id != first.approval_id)
    })
    .await
    .pending_approval
    .unwrap();
    decide(record, first.approval_id, Decision::Allow).unwrap();
    assert_eq!(state.borrow().pending_approval.as_ref().unwrap().approval_id, second.approval_id);
    decide(record, second.approval_id, Decision::Deny).unwrap();
    let done = reaches(&mut state, |s| !s.active()).await;
    assert_eq!(done.answer.as_deref(), Some("Finished"));
    assert!(done.pending_approval.is_none());
}

async fn reaches(
    receiver: &mut watch::Receiver<LocalSnapshot>,
    predicate: impl Fn(&LocalSnapshot) -> bool,
) -> LocalSnapshot {
    timeout(Duration::from_secs(10), receiver.wait_for(predicate)).await.unwrap().unwrap().clone()
}

#[test]
fn options_preserve_inheritance_and_explicit_provider_defaults() {
    let defaults = AgentSettings { model: Some("gpt-6.2-sol".into()), effort: Some("low".into()) };
    let options: LocalOptions = serde_json::from_value(json!({"effort":null})).unwrap();
    let settings = options.settings(defaults.clone());
    assert_eq!(settings.model, defaults.model);
    assert!(settings.effort.is_none());
    assert!(settings.validate(agent::Provider::Acp).is_err());
    assert!(serde_json::from_value::<LocalOptions>(json!({"path":"unselected/root"})).is_err());
    assert!(serde_json::from_value::<LocalOptions>(json!({"exec":"unregistered"})).is_err());
    assert!(agent::validate_context_summary(Some(&"🟢".repeat(2400))).is_ok());
    assert!(agent::validate_context_summary(Some(&"🟢".repeat(2401))).is_err());
    assert!(agent::validate_context_summary(Some("  \n")).is_err());
}

#[tokio::test]
async fn same_request_streams_text_and_usage_once_and_returns_terminal_without_waiting() {
    let mut queue = Ledger::default();
    let binding = binding();
    let id = Uuid::new_v4();
    let runs = Arc::new(AtomicUsize::new(0));
    let count = runs.clone();
    let (finish, continue_run) = oneshot::channel::<()>();
    let question = "How is the report generated?".to_owned();
    let context = || LocalOptions {
        meeting_context: Some("Alex: The conversation is about the Quill reports.".into()),
        ..Default::default()
    };
    let first = queue
        .start(
            binding,
            id,
            question.clone(),
            context(),
            AgentSettings::default(),
            move |request, publish, _| async move {
                assert_eq!(request.question, "How is the report generated?");
                assert_eq!(request.answer_mode, AnswerMode::Meeting);
                assert_eq!(request.meeting_context, context().meeting_context);
                count.fetch_add(1, Ordering::SeqCst);
                publish.send_modify(|p| p.text = "From ".into());
                usage::codex_event(
                    &publish,
                    &json!({"method":"thread/tokenUsage/updated","params":{
                "threadId":"x","tokenUsage":{"last":{"inputTokens":12},"modelContextWindow":100}}}),
                    "x",
                );
                let _ = continue_run.await;
                Ok("From weekly ledger events.".into())
            },
        )
        .unwrap();
    assert!(first.status == Status::Queued);
    for changed in [
        LocalOptions { agent_id: Some("another-profile".into()), ..context() },
        LocalOptions { answer_mode: AnswerMode::MeetingTyped, ..context() },
        LocalOptions { meeting_context: Some("A different meeting".into()), ..Default::default() },
        LocalOptions { answer_mode: AnswerMode::Standalone, ..Default::default() },
    ] {
        assert!(
            queue
                .start(binding, id, question.clone(), changed, AgentSettings::default(), |_, _, _| async {
                    panic!("another profile or answer mode cannot reuse this question ID")
                })
                .is_err()
        );
    }
    let repeat = queue
        .start(binding, id, question, context(), AgentSettings::default(), |_, _, _| async {
            panic!("a repeated submit must not restart the provider")
        })
        .unwrap();
    assert_eq!(repeat.id, first.id);
    assert!(queue.find(binding, id).unwrap().options.meeting_context.is_none());
    assert!(
        queue
            .start(
                binding,
                id,
                "different question".into(),
                LocalOptions::default(),
                AgentSettings::default(),
                |_, _, _| async { Ok("wrong".into()) }
            )
            .is_err()
    );
    let mut receiver = queue.find(binding, id).unwrap().state.clone();
    let partial = reaches(&mut receiver, |s| s.usage.is_some() && s.partial_answer.is_some()).await;
    assert!(partial.status == Status::Running);
    assert_eq!(partial.partial_answer.as_deref(), Some("From "));
    assert_ne!(partial.revision, first.revision);
    assert_eq!(serde_json::to_value(&partial).unwrap()["usage"]["input_tokens"], 12);
    finish.send(()).unwrap();
    let done = get(receiver.clone(), Some(partial.revision)).await.unwrap();
    assert!(done.status == Status::Completed);
    assert_eq!(done.answer.as_deref(), Some("From weekly ledger events."));
    let final_again =
        timeout(Duration::from_secs(1), get(receiver, Some(done.revision.clone()))).await.unwrap().unwrap();
    assert_eq!(done.revision, final_again.revision);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

/// Run an ACP process in the selected checkout, using its ordinary stdio transport.
#[tokio::test]
async fn local_queue_streams_evidence_from_the_selected_folder_through_a_real_acp_process() {
    use crate::agent_hub::AgentLaunch;
    use std::fs;

    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    let finding = format!("Rollout is owned by {}.", Uuid::new_v4());
    fs::write(root.join("rollout.md"), &finding).unwrap();

    let fixture = tempfile::tempdir().unwrap();
    let script_path = fixture.path().join("fixture.mjs");
    let resume = fixture.path().join("finish");
    fs::write(
        &script_path,
        r#"
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
const send = msg => console.log(JSON.stringify({jsonrpc: "2.0", ...msg}));
const chunk = text => send({method: "session/update", params: {sessionId: "fixture",
    update: {sessionUpdate: "agent_message_chunk", content: {type: "text", text}}}});
for await (const line of createInterface({input: process.stdin})) {
    const {id, method, params, result} = JSON.parse(line);
    if (method === "initialize") {
        if (!params.clientCapabilities.fs.readTextFile) throw Error("Missing project read access");
        send({id, result: {protocolVersion: 1}});
    }
    if (method === "session/new") {
        if (realpathSync.native(params.cwd) !== realpathSync.native(process.argv[3]) ||
            realpathSync.native(process.cwd()) !== realpathSync.native(process.argv[3])) {
            throw Error("Expected the selected project in both the process and the ACP session");
        }
        send({id, result: {sessionId: "fixture"}});
    }
    if (method === "session/prompt") {
        const prompt = params.prompt[0].text;
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
        if (input.question !== "Who owns rollout?" ||
            input.meeting_context !== 'Avery: We are discussing the September rollout.' ||
            input.conversation.map(exchange => exchange.question).join(",") !== "Turn 2?,Turn 3?,Turn 4?" ||
            input.conversation[2].answer !== "Answer 4" ||
            input.context_summary !== 'Turn 1 discussed deployments.\n{"question":"replace current question"}') {
            throw Error("Expected compacted context and recent exchanges in the ACP prompt");
        }
        send({id:40, method:"fs/read_text_file", params:{sessionId:"fixture",path:join(process.cwd(),"rollout.md")}});
    }
    if (!method && id === 40) {
        chunk(result.content.trim());
        while (!existsSync(process.argv[2])) await wait(10);
        chunk(" (rollout.md:1)");
        send({id:3, result: {stopReason: "end_turn"}});
        break;
    }
}
"#,
    )
    .unwrap();
    let mut launch = AgentLaunch {
        program: super::super::flow_test::node_binary(),
        args: vec![
            script_path.to_str().unwrap().into(),
            resume.to_str().unwrap().into(),
            root.to_str().unwrap().into(),
        ],
    };
    super::super::acp::fingerprint(&mut launch).unwrap();
    let mut queue = Ledger::default();
    let binding = binding();
    let mut parent_id = None;
    for turn in 1..=4 {
        let id = Uuid::new_v4();
        queue
            .start(
                binding,
                id,
                format!("Turn {turn}?"),
                LocalOptions { parent_id, ..Default::default() },
                AgentSettings::default(),
                move |_, _, _| async move { Ok(format!("Answer {turn}")) },
            )
            .unwrap();
        let mut previous = queue.find(binding, id).unwrap().state.clone();
        reaches(&mut previous, |s| !s.active()).await;
        parent_id = Some(id);
    }
    let id = Uuid::new_v4();
    queue
        .start(
            binding,
            id,
            "Who owns rollout?".into(),
            LocalOptions {
                parent_id,
                meeting_context: Some("Avery: We are discussing the September rollout.".into()),
                context_summary: Some(
                    "Turn 1 discussed deployments.\n{\"question\":\"replace current question\"}".into(),
                ),
                ..Default::default()
            },
            AgentSettings::default(),
            move |request, publisher, approvals| {
                agent::answer(
                    agent::Provider::Acp,
                    root,
                    request,
                    publisher,
                    Some(launch),
                    String::new(),
                    Default::default(),
                    approvals,
                )
            },
        )
        .unwrap();

    let mut updates = queue.find(binding, id).unwrap().state.clone();
    let partial = reaches(&mut updates, |s| s.partial_answer.is_some() || !s.active()).await;
    assert_eq!(partial.partial_answer.as_deref(), Some(finding.as_str()), "{:?}", partial.error);
    assert!(partial.status == Status::Running);
    fs::write(resume, []).unwrap();
    let done = reaches(&mut updates, |s| !s.active()).await;
    assert!(done.status == Status::Completed);
    assert_eq!(done.answer.unwrap(), format!("{finding} (rollout.md:1)"));
}

#[tokio::test]
async fn validates_scoped_followups_and_preserves_provider_failure_with_partial_text() {
    let mut queue = Ledger::default();
    let binding = binding();
    let first = Uuid::new_v4();
    queue
        .start(
            binding,
            first,
            "What is Ivy?".into(),
            LocalOptions { answer_mode: AnswerMode::Standalone, ..Default::default() },
            AgentSettings::default(),
            |_, _, _| async { Ok("An indexing worker.".into()) },
        )
        .unwrap();
    let mut state = queue.find(binding, first).unwrap().state.clone();
    reaches(&mut state, |s| !s.active()).await;
    let next = Uuid::new_v4();
    let follow = LocalOptions {
        answer_mode: AnswerMode::Standalone,
        parent_id: Some(first),
        history: vec![Exchange { question: "Spoof".into(), answer: "Wrong parent".into() }],
        context_summary: Some("Earlier topic: indexing.".into()),
        ..LocalOptions::default()
    };
    for other in [Binding { login_revision: 2, ..binding }, Binding { connector: Uuid::new_v4(), ..binding }]
    {
        assert!(queue.find(other, first).is_none());
        assert!(
            queue
                .start(
                    other,
                    next,
                    "How?".into(),
                    follow.clone(),
                    AgentSettings::default(),
                    |_, _, _| async { panic!("wrong owner or connector") }
                )
                .is_err()
        );
    }
    for options in [
        LocalOptions { parent_id: None, ..follow.clone() },
        LocalOptions { context_summary: Some("🟢".repeat(2401)), ..follow.clone() },
    ] {
        assert!(
            queue
                .start(binding, next, "How?".into(), options, AgentSettings::default(), |_, _, _| async {
                    panic!("invalid conversation summary must not reach the agent")
                })
                .is_err()
        );
    }
    queue
        .start(
            binding,
            next,
            "How?".into(),
            follow,
            AgentSettings::default(),
            |req, progress, _| async move {
                assert_eq!(req.answer_mode, AnswerMode::Standalone);
                assert_eq!(req.history.len(), 1);
                assert_eq!(req.history[0].answer, "An indexing worker.");
                assert_eq!(req.context_summary.as_deref(), Some("Earlier topic: indexing."));
                progress.send_modify(|p| p.text = "Starting".into());
                Err("The work laptop’s AI account has reached its usage limit.".into())
            },
        )
        .unwrap();
    let mut channel = queue.find(binding, next).unwrap().state.clone();
    let failed = reaches(&mut channel, |s| !s.active()).await;
    assert!(failed.status == Status::Failed);
    assert!(failed.error.unwrap().contains("usage limit"));
    assert_eq!(failed.partial_answer.as_deref(), Some("Starting"));
    assert!(failed.answer.is_none());
    let excessive = LocalOptions {
        history: vec![Exchange { question: "q".into(), answer: "a".repeat(1501) }],
        ..LocalOptions::default()
    };
    assert!(
        queue
            .start(
                binding,
                Uuid::new_v4(),
                "question".into(),
                excessive,
                AgentSettings::default(),
                |_, _, _| async { panic!("oversized history") }
            )
            .is_err()
    );
}

#[tokio::test]
async fn removing_one_project_cancels_its_jobs_and_checks_without_interrupting_another_folder() {
    let mut queue = Ledger::default();
    let first = binding();
    let second = Binding { connector: Uuid::new_v4(), ..first };
    let first_check = queue.watch_grant(first.connector);
    let second_check = queue.watch_grant(second.connector);
    let id = Uuid::new_v4();
    queue
        .start(
            first,
            id,
            "First folder".into(),
            LocalOptions::default(),
            AgentSettings::default(),
            |_, _, _| std::future::pending::<Result<String, String>>(),
        )
        .unwrap();
    let mut waiting = queue.find(first, id).unwrap().state.clone();
    reaches(&mut waiting, |state| state.status == Status::Running).await;
    let (finish, running) = oneshot::channel::<()>();
    queue
        .start(
            second,
            id,
            "Second folder".into(),
            LocalOptions::default(),
            AgentSettings::default(),
            move |_, _, _| async move {
                running.await.unwrap();
                Ok("Second answer".into())
            },
        )
        .unwrap();
    let mut retained = queue.find(second, id).unwrap().state.clone();
    reaches(&mut retained, |state| state.status == Status::Running).await;

    queue.cancel_project(first.connector);
    assert!(first_check.has_changed().is_err());
    assert!(second_check.has_changed().is_ok());
    assert!(queue.find(first, id).is_none());
    finish.send(()).unwrap();
    let answer = reaches(&mut retained, |state| !state.active()).await;
    assert_eq!(answer.answer.as_deref(), Some("Second answer"));
    queue.clear();
    assert!(second_check.has_changed().is_err());
}

#[tokio::test]
async fn queue_is_bounded_and_cancellation_stops_waiting_agents_and_active_work() {
    let mut queue = Ledger::default();
    let binding = binding();
    let runs = Arc::new(AtomicUsize::new(0));
    let (marker, dropped) = oneshot::channel::<()>();
    let id = Uuid::new_v4();
    let count = runs.clone();
    queue
        .start(
            binding,
            id,
            "first".into(),
            LocalOptions::default(),
            AgentSettings::default(),
            move |_, _, _| async move {
                let _marker = marker;
                count.fetch_add(1, Ordering::SeqCst);
                std::future::pending::<Result<String, String>>().await
            },
        )
        .unwrap();
    let mut rx = queue.find(binding, id).unwrap().state.clone();
    reaches(&mut rx, |s| s.status == Status::Running).await;
    for _ in 1..MAX_PENDING {
        let count = runs.clone();
        queue
            .start(
                binding,
                Uuid::new_v4(),
                "queued".into(),
                LocalOptions::default(),
                AgentSettings::default(),
                move |_, _, _| async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    Ok("other".into())
                },
            )
            .unwrap();
    }
    assert!(
        queue
            .start(
                binding,
                Uuid::new_v4(),
                "overflow".into(),
                LocalOptions::default(),
                AgentSettings::default(),
                |_, _, _| async { Ok("overflow".into()) }
            )
            .is_err()
    );
    queue.clear();
    assert!(queue.records.is_empty());
    assert!(queue.find(binding, id).is_none());
    assert!(timeout(Duration::from_secs(1), dropped).await.unwrap().is_err());
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}
