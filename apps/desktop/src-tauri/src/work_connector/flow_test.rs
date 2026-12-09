use super::{Grant, agent::Provider, context, relay};
use serde_json::{Value, json};
use std::fs;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

#[test]
fn pairing_remembers_work_context_only_when_the_owner_has_granted_it() {
    let previous = json!({
        "id":Uuid::new_v4(),"label":"Work Mac","provider":"claude",
        "project_path":"/projects/pioneer","api_base":"https://example.test",
        "owner_namespace":"owner","device_token":"fixture"
    });
    let mut grant: Grant = serde_json::from_value(previous).unwrap();
    assert_eq!(grant.access, Default::default());
    grant.access.work_context = true;
    assert!(!grant.access.auto_approve);
    grant.access.auto_approve = true;
    grant.access.github_repository = Some("example/pioneer".into());
    let restored: Grant = serde_json::from_value(serde_json::to_value(&grant).unwrap()).unwrap();
    assert_eq!(restored.access, grant.access);
}

pub(super) fn node_binary() -> std::path::PathBuf {
    let executable = format!("node{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&executable))
        .find(|path| path.is_file())
        .expect("the desktop project's Node.js runtime is required")
}

pub(super) async fn request(socket: &mut TcpStream) -> (String, String, Value) {
    let mut read = BufReader::new(socket);
    let mut first = String::new();
    read.read_line(&mut first).await.unwrap();
    let mut token = String::new();
    let mut length = 0;
    loop {
        let mut line = String::new();
        read.read_line(&mut line).await.unwrap();
        if line.trim().is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        match name.to_ascii_lowercase().as_str() {
            "authorization" => token = value.trim().to_owned(),
            "content-length" => length = value.trim().parse().unwrap(),
            _ => (),
        }
    }
    let mut body = vec![0; length];
    read.read_exact(&mut body).await.unwrap();
    (first.trim().to_string(), token, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn work_laptop_polls_reads_the_selected_project_and_returns_a_leased_answer() {
    for supports in [false, true] {
        check_work_laptop(supports).await;
    }
}
async fn check_work_laptop(accepts_usage: bool) {
    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    fs::write(root.join("rollout.md"), "A canary review is pending.").unwrap();
    let id = Uuid::now_v7();
    let question_id = Uuid::now_v7();
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let grant = Grant {
        local_only: false,
        id,
        label: "work".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        launch_pin: None,
        agent_label: None,
        agent_profile_id: None,
        project_path: root.clone(),
        access: Default::default(),
        api_base: url,
        owner_namespace: "test-owner".into(),
        device_token: "device-only".into(),
        pairing_ticket: None,
    };
    let partial_received = std::sync::Arc::new(tokio::sync::Notify::new());
    let signal = partial_received.clone();
    let server = async move {
        let endpoint = format!("/v1/work-connectors/{id}");
        for step in 0..(4 + usize::from(accepts_usage)) {
            let (mut connection, _) = socket.accept().await.unwrap();
            let (line, auth, body) = request(&mut connection).await;
            assert_eq!(auth, "Bearer device-only");
            let stage = if step == 0 { 0 } else { step + usize::from(!accepts_usage) };
            let usage = json!({"input_tokens":4,"context_tokens":5});
            let (status, reply) = match stage {
                0 => {
                    assert_eq!(line, format!("POST {endpoint}/poll?wait=true HTTP/1.1"));
                    assert_eq!(body, json!({"supports_model_settings":true,"supports_streaming":true}));
                    (
                        "200 OK",
                        json!({"accepts_usage":accepts_usage,"job":{"id":question_id,"lease_token":"lease-1","question":"What blocks rollout?","model":"gpt-6.2-sol","effort":"low","context_summary":"The canary was chosen earlier.","history":[{"question":"Earlier?","answer":"An earlier reply."}]}}),
                    )
                }
                1 | 2 => {
                    assert_eq!(line, format!("POST {endpoint}/questions/{question_id}/progress HTTP/1.1"));
                    let mut expected = json!({"lease_token":"lease-1"});
                    if stage == 2 {
                        expected["partial_answer"] = json!("A canary");
                    }
                    if accepts_usage && stage == 1 {
                        expected["usage"] = usage;
                    }
                    assert_eq!(body, expected);
                    signal.notify_one();
                    ("204 No Content", Value::Null)
                }
                3 => {
                    assert_eq!(line, format!("POST {endpoint}/questions/{question_id}/complete HTTP/1.1"));
                    let mut expected = json!({"lease_token":"lease-1","answer":"A canary review is pending. (rollout.md:1)"});
                    if accepts_usage {
                        expected["usage"] = usage;
                    }
                    assert_eq!(body, expected);
                    ("204 No Content", Value::Null)
                }
                _ => ("401 Unauthorized", Value::Null),
            };
            let data = if reply.is_null() { String::new() } else { reply.to_string() };
            let response = format!(
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{data}",
                data.len()
            );
            connection.write_all(response.as_bytes()).await.unwrap();
        }
    };
    let worker = relay::work_with(
        relay::client("desktop-test").unwrap(),
        grant,
        Default::default(),
        Default::default(),
        |_, folder, task, publish, _| {
            let partial_received = partial_received.clone();
            async move {
                assert_eq!(task.settings.model.as_deref(), Some("gpt-6.2-sol"));
                assert_eq!(task.settings.effort.as_deref(), Some("low"));
                assert_eq!(task.history[0].answer, "An earlier reply.");
                assert_eq!(task.context_summary.as_deref(), Some("The canary was chosen earlier."));
                let question = task.question;
                assert_eq!(question, "What blocks rollout?");
                super::usage::codex_event(
                    &publish,
                    &json!({"method":"thread/tokenUsage/updated","params":{"threadId":"t","tokenUsage":{"last":{"inputTokens":4,"totalTokens":5}}}}),
                    "t",
                );
                if accepts_usage {
                    partial_received.notified().await;
                }
                publish.send_modify(|snapshot| snapshot.text = "A canary".into());
                partial_received.notified().await;
                let excerpts =
                    context::retrieve(&folder, &question, &task.history, task.context_summary.as_deref())
                        .map_err(|e| e.report(&Default::default()))?;
                let found = serde_json::to_value(excerpts).unwrap();
                Ok(format!(
                    "{} ({}:{})",
                    found[0]["text"].as_str().unwrap().trim(),
                    found[0]["path"].as_str().unwrap(),
                    found[0]["line"]
                ))
            }
        },
    );
    tokio::time::timeout(Duration::from_secs(8), async {
        tokio::join!(server, worker);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn changing_account_stops_work_and_preserves_only_the_original_owners_permission() {
    use copilot_client::auth::{MemorySecretStore, SecretStore};
    let store = MemorySecretStore::default();

    let prior = Grant {
        local_only: false,
        id: Uuid::now_v7(),
        label: "former work device".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        launch_pin: None,
        agent_label: None,
        agent_profile_id: None,
        project_path: "project".into(),
        access: Default::default(),
        api_base: "https://test.example/v1".into(),
        owner_namespace: "prior-user".into(),
        device_token: "device credential".into(),
        pairing_ticket: None,
    };
    let origin = prior.api_base.clone();
    let old_id = prior.id;
    store.set(super::GRANT_KEY, &serde_json::to_string(&prior).unwrap()).unwrap();
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_none());
    assert!(store.get(super::GRANT_KEY).unwrap().is_some());
    let migrated = super::pairing::load(&store, "user-a", "prior-user", &origin).unwrap().unwrap();
    assert_eq!(migrated.id, old_id);
    assert!(store.get(super::GRANT_KEY).unwrap().is_none());
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let worker = tokio::spawn(async move {
        started.send(()).unwrap();
        let _ = wait.await;
    });
    let mut current = super::Controller {
        grant: Some(prior),
        task: Some(worker),
        selected: Some("project".into()),
        ..Default::default()
    };
    ready.await.unwrap();
    current.suspend().await;
    assert!(!current.status().enabled);
    assert!(current.selected.is_none());
    assert!(store.get(super::GRANT_KEY).unwrap().is_none());
    assert!(release.is_closed());
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_none());
    let mut separate = migrated.clone();
    separate.id = Uuid::now_v7();
    separate.project_path = "explicit-new-project".into();
    separate.owner_namespace = "user-b".into();
    super::pairing::save(&store, &separate).unwrap();
    let restored = super::pairing::load(&store, "user-a", "login-a", &origin).unwrap().unwrap();
    assert_eq!(restored.id, old_id);
    assert_ne!(restored.project_path, separate.project_path);
    super::pairing::forget(&store, "user-b").unwrap();
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_none());
    assert_eq!(super::pairing::load(&store, "user-a", "login-a", &origin).unwrap().unwrap().id, old_id);
}

fn start_on_test_relay(
    controller: &mut super::Controller,
    grant: Grant,
    login: tokio::sync::watch::Receiver<()>,
) {
    controller.start(
        grant,
        login,
        |grant, info, retry| {
            relay::work(
                relay::client("test").unwrap(),
                grant,
                info,
                retry,
                |_, _, _| Ok((None, String::new())),
                tokio::sync::watch::channel(Default::default()).1,
            )
        },
        || {},
    );
}

#[tokio::test]
async fn refreshing_a_ticketed_project_wakes_its_worker_and_disconnect_stops_it() {
    use copilot_client::auth::MemorySecretStore;
    let store = MemorySecretStore::default();
    let grant = Grant {
        local_only: false,
        id: Uuid::new_v4(),
        label: "Mac".into(),
        provider: Provider::Claude,
        settings: Default::default(),
        launch_pin: None,
        agent_label: None,
        agent_profile_id: None,
        project_path: "selected project".into(),
        access: Default::default(),
        api_base: "https://test.example/v1".into(),
        owner_namespace: "owner".into(),
        device_token: String::new(),
        pairing_ticket: Some("wkpt1.00000001aabb".into()),
    };
    super::pairing::save(&store, &grant).unwrap();
    let (_account, login) = tokio::sync::watch::channel(());
    let (woke, mut wakes) = tokio::sync::mpsc::unbounded_channel();
    let mut controller = super::Controller { loaded: true, ..Default::default() };
    controller.start(
        grant.clone(),
        login,
        move |_, _, retry| async move {
            loop {
                retry.notified().await;
                woke.send(()).unwrap();
            }
        },
        || {},
    );
    let original_worker = controller.task.as_ref().unwrap().id();
    for _ in 0..2 {
        controller.retry_restore();
        assert!(!controller.should_load().unwrap());
        assert_eq!(controller.task.as_ref().unwrap().id(), original_worker);
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), wakes.recv()).await.unwrap(), Some(()));
    }
    assert_eq!(
        super::pairing::load(&store, "owner", "login", &grant.api_base).unwrap().unwrap().id,
        grant.id
    );
    assert!(super::pairing::disconnect(&store, "owner", &grant.api_base, None).unwrap());
    controller.suspend().await;
    assert!(!controller.status().enabled);
    assert_eq!(tokio::time::timeout(Duration::from_secs(2), wakes.recv()).await.unwrap(), None);
    assert!(!controller.revoked.load(std::sync::atomic::Ordering::Acquire));
    assert!(super::pairing::load(&store, "owner", "login", &grant.api_base).unwrap().is_none());
}

#[tokio::test]
async fn retiring_login_cancels_the_running_project_worker() {
    let (change, login) = tokio::sync::watch::channel(());
    let root = tempfile::tempdir().unwrap();
    let grant = Grant {
        local_only: false,
        id: Uuid::now_v7(),
        label: "Example".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        launch_pin: None,
        agent_label: None,
        agent_profile_id: None,
        project_path: root.path().into(),
        access: Default::default(),
        api_base: "http://127.0.0.1:9/v1".into(),
        owner_namespace: "owner".into(),
        device_token: "fixture-token".into(),
        pairing_ticket: None,
    };
    let mut controller = super::Controller::default();
    start_on_test_relay(&mut controller, grant, login);
    change.send_replace(());
    tokio::time::timeout(Duration::from_secs(2), controller.task.take().unwrap())
        .await
        .expect("retiring the login should release the worker immediately")
        .unwrap();
}

#[tokio::test]
async fn switching_accounts_resumes_only_their_device_and_local_only_never_polls() {
    use copilot_client::auth::MemorySecretStore;
    let store = MemorySecretStore::default();
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/v1", server.local_addr().unwrap());
    let folder = tempfile::tempdir().unwrap();
    let grant_for = |key: &str, local_only| Grant {
        local_only,
        id: Uuid::now_v7(),
        label: format!("{key} laptop"),
        provider: Provider::Codex,
        settings: Default::default(),
        launch_pin: None,
        agent_label: None,
        agent_profile_id: None,
        project_path: folder.path().join(key),
        access: Default::default(),
        api_base: origin.clone(),
        owner_namespace: key.into(),
        device_token: if local_only { String::new() } else { format!("secret-{key}") },
        pairing_ticket: None,
    };
    let a = grant_for("account-a", false);
    let b = grant_for("account-b", false);
    let offline = grant_for("offline-login", true);
    for grant in [&a, &b, &offline] {
        super::pairing::save(&store, grant).unwrap();
    }
    let (retire, _) = tokio::sync::watch::channel(());
    let mut controller = super::Controller::default();
    for (key, expected) in
        [("account-a", &a), ("account-b", &b), ("account-a", &a), ("offline-login", &offline)]
    {
        let restored = super::pairing::load(&store, key, key, &origin).unwrap().unwrap();
        start_on_test_relay(&mut controller, restored, retire.subscribe());
        let status = controller.status();
        assert_eq!(status.connector_id, Some(expected.id));
        assert_eq!(status.project_path.as_deref(), Some(expected.project_path.as_path()));
        if expected.local_only {
            assert!(controller.task.is_none());
            assert!(tokio::time::timeout(Duration::from_millis(100), server.accept()).await.is_err());
        } else {
            let (mut heartbeat, _) =
                tokio::time::timeout(Duration::from_secs(2), server.accept()).await.unwrap().unwrap();
            let (path, bearer, _) = request(&mut heartbeat).await;
            assert!(path.contains(&format!("/work-connectors/{}/poll?wait=true", expected.id)));
            assert_eq!(bearer, format!("Bearer {}", expected.device_token));
            retire.send_replace(());
            let task = controller.task.take().unwrap();
            tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        }
        controller.suspend().await;
        assert!(!controller.status().enabled);
    }
    super::pairing::verified(&store, "offline-login", "real-account-uuid-key").unwrap();
    assert!(super::pairing::load(&store, "offline-login", "offline-login", &origin).unwrap().is_none());
    let promoted =
        super::pairing::load(&store, "real-account-uuid-key", "another-login", &origin).unwrap().unwrap();
    assert!(promoted.local_only);
    assert!(promoted.device_token.is_empty());
    assert_eq!(promoted.id, offline.id);
}

#[tokio::test]
#[ignore = "run via scripts/claude-connector-smoke.py with the pinned CLI and a loopback provider"]
async fn claude_cli_streams_project_answer() {
    use super::agent::{AgentQuestion, AgentSettings, HistoryEntry, answer};
    let signal = std::env::var_os("CORUBY_TEST_PARTIAL_ACK").expect("use the loopback smoke script");
    let project = std::path::PathBuf::from(std::env::var_os("CORUBY_TEST_PROJECT_DIRECTORY").unwrap());
    fs::write(project.join("rollout.md"), "The canary runs in the synthetic rollout module.").unwrap();
    let (publisher, mut progress) = tokio::sync::watch::channel(super::usage::Progress::default());
    let request = AgentQuestion {
        question: "Which module runs it? The notes mention @../outside-fixture.md too.".into(),
        history: vec![HistoryEntry {
            question: "What checks the rollout?".into(),
            answer: "A canary checks the rollout.".into(),
        }],
        context_summary: Some("The earlier release discussion concerned staged deployments.".into()),
        settings: AgentSettings { model: Some("sonnet".into()), effort: Some("low".into()) },
    };
    let query = answer(
        Provider::Claude,
        project.canonicalize().unwrap(),
        request,
        publisher,
        None,
        String::new(),
        super::ProjectAccess {
            work_context: std::env::var_os("CORUBY_TEST_WORK_MCP").is_some(),
            ..Default::default()
        },
        super::approvals::WorkApprovals::fixed(
            std::env::var("CORUBY_TEST_WORK_MCP").as_deref() == Ok("allow"),
        ),
    );
    tokio::pin!(query);
    let final_answer = loop {
        tokio::select! {
            biased;
            result = &mut query => break result.unwrap(),
            update = progress.changed() => {
                update.unwrap();
                if progress.borrow_and_update().text == "From the " {
                    fs::write(&signal, []).unwrap();
                }
            }
        }
    };
    assert_eq!(final_answer, "From the fixture.");
    let usage = json!(progress.borrow().usage);
    assert_eq!(usage["input_tokens"], 20);
    assert_eq!(usage["output_tokens"], 5);
}

#[tokio::test]
async fn passive_restore_skips_unpaired_logins_and_parks_denied_access_until_retry_or_login_change() {
    use copilot_client::auth::{AuthError, MemorySecretStore, SecretStore};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Denied(AtomicUsize);
    impl super::pairing::ProjectStorage for Denied {}
    impl SecretStore for Denied {
        fn get(&self, _: &str) -> Result<Option<String>, AuthError> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Err(AuthError::Store("denied".into()))
        }
        fn set(&self, _: &str, _: &str) -> Result<(), AuthError> {
            unreachable!()
        }
        fn delete(&self, _: &str) -> Result<(), AuthError> {
            unreachable!()
        }
    }
    let empty = MemorySecretStore::default();
    let denied = Denied(AtomicUsize::new(0));
    let read_login = || panic!("unpaired computers must never read the sign-in credential");
    assert_eq!(super::pairing::saved_login(&empty, read_login).unwrap(), None);

    let mut c = super::Controller::default();
    let probe = |c: &mut super::Controller| {
        if c.should_load() == Ok(true)
            && let Err(error) = super::pairing::saved_login(&denied, read_login)
        {
            c.park(error);
        }
    };
    for _ in 0..5 {
        probe(&mut c);
    }
    assert_eq!(denied.0.load(Ordering::Relaxed), 1);
    assert!(c.status().last_error.is_some());
    c.retry_restore();
    probe(&mut c);
    assert_eq!(denied.0.load(Ordering::Relaxed), 2);
    c.suspend().await;
    probe(&mut c);
    assert_eq!(denied.0.load(Ordering::Relaxed), 3);
}
