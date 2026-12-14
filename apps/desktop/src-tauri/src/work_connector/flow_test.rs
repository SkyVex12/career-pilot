use super::{Grant, agent::Provider, context, relay};
use serde_json::{Value, json};
use std::fs;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

#[test]
fn missing_legacy_approval_uses_connected_default_and_explicit_false_survives_restart() {
    let mut previous = json!({
        "id":Uuid::new_v4(),"label":"Work Mac","provider":"claude",
        "project_path":"/projects/pioneer","api_base":"https://example.test",
        "owner_namespace":"owner","device_token":"fixture", "computer_owned":true,
        "agent_access":{"custom":{"work_context":true}}, "source_pins":{"custom":"original"}
    });
    let mut grant: Grant = serde_json::from_value(previous.clone()).unwrap();
    assert!(grant.sources_for("claude").work_context && grant.sources_for("claude").auto_approve);
    assert!(grant.sources_for("custom").auto_approve);
    assert!(grant.set_auto_approve("claude", false, None));
    assert!(grant.set_auto_approve("custom", false, Some("original".into())));
    let encoded = serde_json::to_value(&grant).unwrap();
    assert_eq!(encoded["auto_approve"], false);
    assert_eq!(encoded["agent_access"]["custom"]["auto_approve"], false);
    let restored: Grant = serde_json::from_value(encoded).unwrap();
    assert!(!restored.sources_for("claude").auto_approve);
    assert!(!restored.sources_for("custom").auto_approve);
    assert!(restored.sources_for("codex").auto_approve);
    previous["auto_approve"] = json!(false);
    let explicit_legacy: Grant = serde_json::from_value(previous).unwrap();
    assert!(!explicit_legacy.sources_for("claude").auto_approve);
}

#[test]
fn active_profile_channels_observe_approval_changes_and_project_wide_defaults() {
    let store = copilot_client::auth::MemorySecretStore::default();
    let mut grant = saved_project("owner", "folder", true);
    grant.computer_owned = true;
    grant.project_auto_approve = false;
    grant.access.github_repository = Some("example/pioneer".into());
    let channels = super::AccessChannels::from_grant(&grant);
    let codex = channels.channel("codex").subscribe();
    let claude = channels.channel("claude").subscribe();
    let mut jira = channels.channel("agent-jira:original").subscribe();
    let unverified = channels.channel("agent-jira").subscribe();
    let independent = channels.channel("agent-slack:other-approved-registration").subscribe();
    assert_eq!(*unverified.borrow(), Default::default());
    assert_eq!(*jira.borrow(), grant.connected_access(false));
    assert_eq!(*claude.borrow(), grant.connected_access(false));
    assert!(grant.set_auto_approve("agent-jira", true, Some("original".into())));
    channels.replace(&grant);
    assert!(jira.has_changed().unwrap());
    assert_eq!(*jira.borrow_and_update(), grant.connected_access(true));
    assert!(!codex.has_changed().unwrap());
    assert!(!independent.has_changed().unwrap());
    super::pairing::save(&store, &grant).unwrap();
    let restored = super::pairing::load(&store, "owner", "", "").unwrap().remove(0);
    let restarted = super::AccessChannels::from_grant(&restored);
    assert_eq!(*restarted.channel("agent-jira:original").borrow(), grant.connected_access(true));
    assert_eq!(*restarted.channel("agent-jira:unapproved-change").borrow(), Default::default());
    assert_eq!(
        *restarted.channel("agent-slack:valid-new-registration").borrow(),
        grant.connected_access(false)
    );
    let status =
        serde_json::to_value(super::ConnectorStatus::from_grant(Some(&restored), &Default::default()))
            .unwrap();
    assert_eq!(
        status["agentAccess"]["agent-jira"],
        json!({"autoApprove":true,"githubRepository":"example/pioneer","workContext":true})
    );
    assert_eq!(status["defaultAutoApprove"], false);
    assert_eq!(status["agentAccess"]["claude"]["autoApprove"], false);
    assert!(grant.set_auto_approve("agent-jira", false, Some("original".into())));
    channels.replace(&grant);
    assert!(jira.has_changed().unwrap());
    assert_eq!(*jira.borrow(), grant.connected_access(false));
    assert!(!codex.has_changed().unwrap());
}

#[tokio::test]
async fn legacy_projects_bind_the_local_github_origin_once_and_keep_answering_without_one() {
    let checkout = tempfile::tempdir().unwrap();
    let path = checkout.path().canonicalize().unwrap();
    let mut grant = saved_project("owner", "folder", true);
    grant.project_path = path.clone();
    grant.repository_bound = false;
    assert!(!grant.bind_existing_repository().await);
    assert!(grant.sources_for("codex").work_context);
    let git = |args: &[&str]| {
        assert!(
            std::process::Command::new("git")
                .current_dir(&path)
                .args(args)
                .output()
                .unwrap()
                .status
                .success()
        );
    };
    git(&["init", "-q"]);
    git(&["remote", "add", "origin", "https://github.com/example/pioneer.git"]);
    assert!(grant.bind_existing_repository().await);
    assert_eq!(grant.sources_for("codex").github_repository.as_deref(), Some("example/pioneer"));
    git(&["remote", "set-url", "origin", "https://github.com/another/new-repo.git"]);
    let mut restored: Grant = serde_json::from_value(serde_json::to_value(&grant).unwrap()).unwrap();
    assert!(!restored.bind_existing_repository().await);
    assert_eq!(restored.sources_for("codex").github_repository.as_deref(), Some("example/pioneer"));
    let refused = super::repository::pull_requests(&path, "example/pioneer", None, None, None, 5, true)
        .await
        .unwrap_err();
    assert!(refused.contains("origin changed"));
    assert!(restored.sources_for("codex").work_context);
}

#[test]
fn replacing_an_approved_custom_command_does_not_inherit_its_source_grants() {
    let dir = tempfile::tempdir().unwrap();
    let binary = dir.path().join("registered-agent");
    fs::write(&binary, "fixture").unwrap();
    let mut command = crate::agent_hub::AgentLaunch { program: binary, args: vec!["original".into()] };
    let original = super::acp::fingerprint(&mut command).unwrap();
    command.args = vec!["replacement".into()];
    let replacement = super::acp::fingerprint(&mut command).unwrap();
    let mut grant = saved_project("owner", "folder", true);
    // A fixed ACP grant issued by an older app uses its original protected pin.
    grant.provider = Provider::Acp;
    grant.agent_profile_id = Some("custom".into());
    grant.launch_pin = Some(original.clone());
    grant.access = super::ProjectAccess {
        github_repository: Some("example/project".into()),
        work_context: true,
        auto_approve: true,
    };
    grant.computer_owned = true;
    let runtime = super::AccessChannels::from_grant(&grant);
    let old = runtime.channel(&super::source_key("custom", Some(&original))).subscribe();
    let new = runtime.channel(&super::source_key("custom", Some(&replacement))).subscribe();
    assert_eq!(*old.borrow(), grant.access);
    assert_eq!(*new.borrow(), Default::default());
    let status = super::ConnectorStatus::from_grant(Some(&grant), &Default::default())
        .check_custom_sources(|_| Some(replacement.clone()));
    assert!(!status.work_context && !status.auto_approve && status.github_repository.is_none());
    assert_eq!(
        status.agent_access["custom"],
        json!({"githubRepository":null,"workContext":false,"autoApprove":false})
    );
    let fresh = grant.connected_access(false);
    assert!(grant.set_auto_approve("custom", false, Some(replacement)));
    runtime.replace(&grant);
    assert!(old.has_changed().unwrap());
    assert_eq!(*old.borrow(), Default::default());
    assert_eq!(*new.borrow(), fresh);
}

pub(super) fn node_binary() -> std::path::PathBuf {
    let executable = format!("node{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&executable))
        .find(|path| path.is_file())
        .expect("the desktop project's Node.js runtime is required")
}

fn saved_project(owner: &str, folder: &str, local_only: bool) -> Grant {
    Grant {
        computer_owned: false,
        id: Uuid::new_v4(),
        owner_namespace: owner.into(),
        project_path: folder.into(),
        access: Default::default(),
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
        provider: Provider::Codex,
        agent_profile_id: Some("codex".into()),
        label: "This computer".into(),
        agent_label: Some("Codex".into()),
        settings: Default::default(),
        launch_pin: None,
        api_base: "https://test.example/v1".into(),
        device_token: if local_only { String::new() } else { "test-token".into() },
        pairing_ticket: None,
        local_only,
    }
}

#[test]
fn legacy_and_offline_projects_merge_into_a_paged_owner_inventory() {
    use super::pairing;
    use copilot_client::auth::{MemorySecretStore, SecretStore};
    let store = MemorySecretStore::default();
    let legacy = saved_project("account", "old", false);
    let mut offline = saved_project("login", "offline", true);
    offline.agent_profile_id = None;
    let mut legacy_record = json!(legacy);
    legacy_record.as_object_mut().unwrap().remove("computer_owned");
    store.set("work-project-connector-v2-account", &legacy_record.to_string()).unwrap();
    store.set("work-project-connector-v2-login", &serde_json::to_string(&offline).unwrap()).unwrap();
    store.set("work-project-connectors-v2", "1").unwrap();
    let projects: Vec<_> =
        (0..37).map(|i| saved_project("account", &format!("project-{i}"), i % 2 == 0)).collect();
    for project in &projects {
        pairing::save(&store, project).unwrap();
    }
    let different_account = saved_project("separate", "private", true);
    pairing::save(&store, &different_account).unwrap();
    pairing::verified(&store, "login", "account").unwrap();
    pairing::verified(&store, "login", "account").unwrap();
    assert!(pairing::load(&store, "login", "login", "").unwrap().is_empty());
    let restored = pairing::load(&store, "account", "identity", "").unwrap();
    assert_eq!(restored.len(), 39);
    let promoted = restored.iter().find(|p| p.id == offline.id).unwrap();
    assert_eq!(promoted.owner_namespace, "account");
    assert!(promoted.local_only && promoted.agent_profile_id.is_none());
    assert!(restored.iter().any(|p| p.id == legacy.id && p.device_token == legacy.device_token));
    assert!(!restored.iter().find(|p| p.id == legacy.id).unwrap().computer_owned);
    let mut edited = projects[30].clone();
    edited.settings.effort = Some("medium".into());
    pairing::save(&store, &edited).unwrap();
    pairing::remove(&store, "account", projects[0].id).unwrap();
    let reloaded = pairing::load(&store, "account", "identity", "").unwrap();
    assert_eq!(reloaded.len(), 38);
    assert!(!reloaded.iter().any(|p| p.id == projects[0].id));
    assert_eq!(reloaded.iter().find(|p| p.id == edited.id).unwrap().settings, edited.settings);
    pairing::forget(&store, "account").unwrap();
    assert!(pairing::load(&store, "account", "identity", "").unwrap().is_empty());
    assert_eq!(pairing::load(&store, "separate", "identity", "").unwrap()[0].id, different_account.id);
}

#[test]
fn explicit_switching_upgrade_preserves_the_folder_id_and_leaves_other_legacy_permissions_intact() {
    let store = copilot_client::auth::MemorySecretStore::default();
    let mut c = super::Controller { owner: Some("owner".into()), ..Default::default() };
    let original = saved_project("owner", "project", true);
    let other = saved_project("owner", "other", true);
    for grant in [&original, &other] {
        super::pairing::save(&store, grant).unwrap();
        c.start(grant.clone(), tokio::sync::watch::channel(()).1, |_, _, _, _| async {}, || {});
    }
    assert_eq!(c.projects[0].grant.fixed_profile(None).unwrap(), "codex");
    assert!(c.projects[0].grant.fixed_profile(Some("other-agent")).is_err());
    assert!(super::local_descriptors(&c).iter().all(|d| d.get("agents").is_none()));
    c.projects[0].allow_agent_switching(&store).unwrap();
    let rows = super::local_descriptors(&c);
    assert_eq!(rows[0]["id"], json!(original.id));
    assert_eq!(rows[0]["agents"], json!([]));
    assert!(rows[1].get("agents").is_none());
    let restored = super::pairing::load(&store, "owner", "", "").unwrap();
    assert_eq!(restored.len(), 2);
    assert!(
        restored
            .iter()
            .any(|g| g.id == original.id && g.project_path == original.project_path && g.computer_owned)
    );
    assert!(restored.iter().any(|g| g.id == other.id && !g.computer_owned));
}

#[tokio::test]
async fn project_workers_route_and_stop_independently_and_ambiguous_writes_fail_closed() {
    let mut c = super::Controller { login_revision: 11, owner: Some("owner".into()), ..Default::default() };
    let local = saved_project("owner", "local", true);
    let first = saved_project("owner", "one", false);
    let second = saved_project("owner", "two", false);
    let (retire, _) = tokio::sync::watch::channel(());
    let (release_one, wait_one) = tokio::sync::oneshot::channel::<()>();
    let (release_two, wait_two) = tokio::sync::oneshot::channel::<()>();
    c.start(
        first.clone(),
        retire.subscribe(),
        move |_, _, _, _| async {
            let _ = wait_one.await;
        },
        || {},
    );
    c.start(
        second.clone(),
        retire.subscribe(),
        move |_, _, _, _| async {
            let _ = wait_two.await;
        },
        || {},
    );
    c.start(
        local.clone(),
        retire.subscribe(),
        |_, _, _, _| async {
            panic!("local-only project must not poll");
        },
        || {},
    );
    assert!(c.projects[0].task.is_some() && c.projects[1].task.is_some() && c.projects[2].task.is_none());
    assert_eq!(super::local_descriptors(&c).len(), 3);
    assert!(c.project_index(None).is_err());
    assert!(c.project_index(Some(Uuid::new_v4())).is_err());
    assert_eq!(c.active_grant(11, second.id).unwrap().project_path, second.project_path);
    assert!(c.has_folder(&second.project_path));
    assert!(!c.has_folder(std::path::Path::new("unpaired")));
    c.projects.remove(c.project_index(Some(first.id)).unwrap().unwrap()).stop().await;
    assert!(release_one.is_closed());
    assert!(!release_two.is_closed());
    assert!(c.active_grant(11, first.id).is_err());
    assert!(c.active_grant(11, second.id).is_ok());
    release_two.send(()).unwrap(); // A relay revocation retires only the responding project.
    c.projects[0].task.take().unwrap().await.unwrap();
    assert!(c.active_grant(11, second.id).is_err());
    assert!(c.active_grant(11, local.id).is_ok());
    assert_eq!(super::local_descriptors(&c).len(), 1);
    assert_eq!(super::local_descriptors(&c)[0]["id"], json!(local.id));
    c.suspend().await;
    assert!(c.projects.is_empty());
}

#[tokio::test]
async fn opening_the_project_folder_requires_the_current_owners_grant_and_its_original_directory() {
    let temp = tempfile::tempdir().unwrap();
    let folder = temp.path().join("project");
    fs::create_dir(&folder).unwrap();
    let root = folder.canonicalize().unwrap();
    let id = Uuid::new_v4();
    let grant = Grant {
        computer_owned: false,
        local_only: true,
        id,
        label: "This computer".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        agent_profile_id: Some("codex".into()),
        agent_label: None,
        launch_pin: None,
        project_path: root.clone(),
        access: Default::default(),
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
        api_base: String::new(),
        owner_namespace: "owner".into(),
        device_token: String::new(),
        pairing_ticket: None,
    };
    let mut controller = super::Controller {
        login_revision: 5,
        owner: Some(grant.owner_namespace.clone()),
        ..Default::default()
    };
    start_on_test_relay(&mut controller, grant, tokio::sync::watch::channel(()).1);
    let active = controller.active_grant(5, id).unwrap();
    assert_eq!(active.project_path, root);
    assert!(active.check_folder(&crate::support_reports::recorder()).await.is_ok());
    fs::remove_dir(&folder).unwrap();
    assert!(active.check_folder(&crate::support_reports::recorder()).await.is_err());
    fs::write(&folder, "a file in place of the project").unwrap();
    assert!(active.check_folder(&crate::support_reports::recorder()).await.is_err());
    #[cfg(unix)]
    {
        fs::remove_file(&folder).unwrap();
        std::os::unix::fs::symlink(temp.path(), &folder).unwrap();
        assert!(active.check_folder(&crate::support_reports::recorder()).await.is_err());
    }
    assert!(controller.active_grant(5, Uuid::new_v4()).is_err());
    assert!(controller.active_grant(6, id).is_err());
    controller.owner = Some("another-owner".into());
    assert!(controller.active_grant(5, id).is_err());
    controller.owner = Some("owner".into());
    controller.projects[0].revoked.store(true, std::sync::atomic::Ordering::Release);
    assert!(controller.active_grant(5, id).is_err());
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
    for (supports, switching) in [(false, false), (true, false), (true, true)] {
        check_work_laptop(supports, switching).await;
    }
}
async fn check_work_laptop(accepts_usage: bool, switching: bool) {
    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    fs::write(root.join("rollout.md"), "A canary review is pending.").unwrap();
    let id = Uuid::now_v7();
    let question_id = Uuid::now_v7();
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let grant = Grant {
        computer_owned: false,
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
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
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
                    assert_eq!(
                        line,
                        format!(
                            "POST {endpoint}/poll?wait=true&accepts_meeting_context=true&extended_wait=true HTTP/1.1"
                        )
                    );
                    let mut expected = json!({"supports_model_settings":true,"supports_streaming":true});
                    let mut job = json!({"id":question_id,"lease_token":"lease-1","question":"What blocks rollout?","model":"gpt-6.2-sol","effort":"low","context_summary":"The canary was chosen earlier.","history":[{"question":"Earlier?","answer":"An earlier reply."}]});
                    job["meeting_context"] = json!("Alex: Let's discuss the canary rollout.");
                    if switching {
                        expected["agents"] = json!([{"id":"claude","name":"Claude Code","provider":"claude"},{"id":"codex","name":"Codex","provider":"codex"}]);
                        expected["default_agent_id"] = json!("claude");
                        job["agent_id"] = json!("codex");
                    }
                    assert_eq!(body, expected);
                    ("200 OK", json!({"accepts_usage":accepts_usage,"job":job}))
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
        || async move {
            switching.then(|| crate::agent_hub::ProjectAgents {
                default_agent_id: Some("claude".into()),
                behavior: String::new(),
                agents: vec![
                    crate::agent_hub::ProjectAgent {
                        id: "claude".into(),
                        name: "Claude Code".into(),
                        provider: Provider::Claude,
                        launch: None,
                    },
                    crate::agent_hub::ProjectAgent {
                        id: "codex".into(),
                        name: "Codex".into(),
                        provider: Provider::Codex,
                        launch: None,
                    },
                ],
            })
        },
        |agent_id, folder, task, publish, _| {
            assert_eq!(agent_id.as_deref(), switching.then_some("codex"));
            let partial_received = partial_received.clone();
            async move {
                assert_eq!(task.settings.model.as_deref(), Some("gpt-6.2-sol"));
                assert_eq!(task.settings.effort.as_deref(), Some("low"));
                assert_eq!(task.history[0].answer, "An earlier reply.");
                assert_eq!(task.context_summary.as_deref(), Some("The canary was chosen earlier."));
                assert_eq!(task.meeting_context.as_deref(), Some("Alex: Let's discuss the canary rollout."));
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
                let excerpts = context::retrieve(
                    &folder,
                    &question,
                    &task.history,
                    task.context_summary.as_deref(),
                    task.meeting_context.as_deref(),
                )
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
        computer_owned: false,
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
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
        api_base: "https://test.example/v1".into(),
        owner_namespace: "prior-user".into(),
        device_token: "device credential".into(),
        pairing_ticket: None,
    };
    let origin = prior.api_base.clone();
    let old_id = prior.id;
    store.set(super::GRANT_KEY, &serde_json::to_string(&prior).unwrap()).unwrap();
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_empty());
    assert!(store.get(super::GRANT_KEY).unwrap().is_some());
    let migrated = super::pairing::load(&store, "user-a", "prior-user", &origin).unwrap().remove(0);
    assert_eq!(migrated.id, old_id);
    assert!(store.get(super::GRANT_KEY).unwrap().is_none());
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let (_keep_running, login) = tokio::sync::watch::channel(());
    let mut current = super::Controller { selected: Some("project".into()), ..Default::default() };
    current.start(
        prior,
        login,
        move |_, _, _, _| async move {
            started.send(()).unwrap();
            let _ = wait.await;
        },
        || {},
    );
    ready.await.unwrap();
    current.suspend().await;
    assert!(!current.status().enabled);
    assert!(current.selected.is_none());
    assert!(store.get(super::GRANT_KEY).unwrap().is_none());
    assert!(release.is_closed());
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_empty());
    let mut separate = migrated.clone();
    separate.id = Uuid::now_v7();
    separate.project_path = "explicit-new-project".into();
    separate.owner_namespace = "user-b".into();
    super::pairing::save(&store, &separate).unwrap();
    let restored = super::pairing::load(&store, "user-a", "login-a", &origin).unwrap().remove(0);
    assert_eq!(restored.id, old_id);
    assert_ne!(restored.project_path, separate.project_path);
    super::pairing::forget(&store, "user-b").unwrap();
    assert!(super::pairing::load(&store, "user-b", "login-b", &origin).unwrap().is_empty());
    assert_eq!(super::pairing::load(&store, "user-a", "login-a", &origin).unwrap().remove(0).id, old_id);
}

fn start_on_test_relay(
    controller: &mut super::Controller,
    grant: Grant,
    login: tokio::sync::watch::Receiver<()>,
) {
    controller.start(
        grant,
        login,
        |grant, info, retry, _| {
            relay::work_with(
                relay::client("test").unwrap(),
                grant,
                info,
                retry,
                || async { None },
                |_, _, _, _, _| async { Err("Unexpected question from the test relay.".into()) },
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
        computer_owned: false,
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
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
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
        move |_, _, retry, _| async move {
            loop {
                retry.notified().await;
                woke.send(()).unwrap();
            }
        },
        || {},
    );
    let revoked = controller.projects[0].revoked.clone();
    let original_worker = controller.projects[0].task.as_ref().unwrap().id();
    for _ in 0..2 {
        controller.retry_restore();
        assert!(!controller.should_load().unwrap());
        assert_eq!(controller.projects[0].task.as_ref().unwrap().id(), original_worker);
        assert_eq!(tokio::time::timeout(Duration::from_secs(2), wakes.recv()).await.unwrap(), Some(()));
    }
    assert_eq!(
        super::pairing::load(&store, "owner", "login", &grant.api_base).unwrap().remove(0).id,
        grant.id
    );
    assert!(super::pairing::disconnect(&store, "owner", &grant.api_base, None).unwrap());
    controller.suspend().await;
    assert!(!controller.status().enabled);
    assert_eq!(tokio::time::timeout(Duration::from_secs(2), wakes.recv()).await.unwrap(), None);
    assert!(!revoked.load(std::sync::atomic::Ordering::Acquire));
    assert!(super::pairing::load(&store, "owner", "login", &grant.api_base).unwrap().is_empty());
}

#[tokio::test]
async fn retiring_login_cancels_the_running_project_worker() {
    let (change, login) = tokio::sync::watch::channel(());
    let root = tempfile::tempdir().unwrap();
    let grant = Grant {
        computer_owned: false,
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
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
        api_base: "http://127.0.0.1:9/v1".into(),
        owner_namespace: "owner".into(),
        device_token: "fixture-token".into(),
        pairing_ticket: None,
    };
    let mut controller = super::Controller::default();
    start_on_test_relay(&mut controller, grant, login);
    change.send_replace(());
    tokio::time::timeout(Duration::from_secs(2), controller.projects[0].task.take().unwrap())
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
        computer_owned: false,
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
        agent_access: Default::default(),
        repository_bound: true,
        project_auto_approve: true,
        source_pins: Default::default(),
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
        let restored = super::pairing::load(&store, key, key, &origin).unwrap().remove(0);
        start_on_test_relay(&mut controller, restored, retire.subscribe());
        let status = controller.status();
        assert_eq!(status.connector_id, Some(expected.id));
        assert_eq!(status.project_path.as_deref(), Some(expected.project_path.as_path()));
        if expected.local_only {
            assert!(controller.projects[0].task.is_none());
            assert!(tokio::time::timeout(Duration::from_millis(100), server.accept()).await.is_err());
        } else {
            let (mut heartbeat, _) =
                tokio::time::timeout(Duration::from_secs(2), server.accept()).await.unwrap().unwrap();
            let (path, bearer, _) = request(&mut heartbeat).await;
            assert!(path.contains(&format!("/work-connectors/{}/poll?wait=true", expected.id)));
            assert_eq!(bearer, format!("Bearer {}", expected.device_token));
            retire.send_replace(());
            let task = controller.projects[0].task.take().unwrap();
            tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        }
        controller.suspend().await;
        assert!(!controller.status().enabled);
    }
    super::pairing::verified(&store, "offline-login", "real-account-uuid-key").unwrap();
    assert!(super::pairing::load(&store, "offline-login", "offline-login", &origin).unwrap().is_empty());
    let promoted =
        super::pairing::load(&store, "real-account-uuid-key", "another-login", &origin).unwrap().remove(0);
    assert!(promoted.local_only);
    assert!(promoted.device_token.is_empty());
    assert_eq!(promoted.id, offline.id);
}

#[tokio::test]
#[ignore = "requires signed-in Codex and CORUBY_TEST_PROJECT_TOOLS_BINARY pointing to the built CoRuby executable"]
async fn live_codex_answers_the_selected_occurrence_of_a_repeated_meeting_question() {
    use super::agent::{AgentQuestion, AgentSettings, AnswerMode, Provider};
    assert!(std::env::var_os("CORUBY_TEST_PROJECT_TOOLS_BINARY").is_some(), "set the native MCP helper path");
    let workspace = tempfile::tempdir().unwrap();
    fs::write(
        workspace.path().join("release.md"),
        "Billing Finch: deployed to production on Tuesday.\nReporting Marmot: blocked on staging validation; not deployed.",
    ).unwrap();
    let billing = "Speaker 1: Let's review the Billing Finch migration.\nParticipant: I own the billing deployment.\nSpeaker 1: Did it ship?";
    let reporting = "Participant: I'll check.\nSpeaker 2: Moving to the Reporting Marmot rollout.\nParticipant: I can check its status too.\nSpeaker 2: Did it ship?";
    for (marker, expected, other) in
        [("\n[Selected meeting question]", "tuesday", "marmot"), ("", "staging", "finch")]
    {
        let request = AgentQuestion {
            question: "Did it ship?".into(),
            answer_mode: AnswerMode::Meeting,
            settings: AgentSettings { model: Some("gpt-6.2-sol".into()), effort: Some("low".into()) },
            history: vec![],
            context_summary: None,
            meeting_context: Some(format!("{billing}{marker}\n{reporting}")),
        };
        let (publisher, _updates) = tokio::sync::watch::channel(super::usage::Progress::default());
        let reply = super::agent::answer(
            Provider::Codex,
            workspace.path().canonicalize().unwrap(),
            request,
            publisher,
            None,
            String::new(),
            super::ProjectAccess::default(),
            super::approvals::WorkApprovals::fixed(false),
        )
        .await
        .unwrap();
        let spoken = reply.split("### Evidence").next().unwrap().trim().to_lowercase();
        println!("Spoken reply (expected {expected}): {spoken}");
        assert!(spoken.contains(expected) && !spoken.contains(other), "wrong selected topic");
        assert!(!spoken.starts_with("short answer") && !spoken.contains("you should say"));
    }
}

#[tokio::test]
#[ignore = "run via scripts/claude-connector-smoke.py with the pinned CLI and a loopback provider"]
async fn claude_cli_streams_project_answer() {
    use super::agent::{AgentQuestion, AgentSettings, HistoryEntry, answer};
    let signal = std::env::var_os("CORUBY_TEST_PARTIAL_ACK").expect("use the loopback smoke script");
    let project = std::path::PathBuf::from(std::env::var_os("CORUBY_TEST_PROJECT_DIRECTORY").unwrap());
    let work = std::env::var("CORUBY_TEST_WORK_MCP").ok();
    let allowed = work.as_deref() == Some("allow");
    let mut question = String::from("Which module runs it? The notes mention @../outside-fixture.md too.");
    if work.is_some() {
        question.push_str(" Which unfinished issues are assigned to me?");
    }
    fs::write(project.join("rollout.md"), "The canary runs in the synthetic rollout module.").unwrap();
    let (publisher, mut progress) = tokio::sync::watch::channel(super::usage::Progress::default());
    let opening = "Participant: We reviewed the proposed sequence.\n".repeat(150);
    let middle = format!(
        "Jo: The earlier milestone was agreed for Juniper-83.\n{}",
        "Participant: We continued with other topics.\n".repeat(1150)
    );
    let jira_topic = "Alex: We're using Jira to track everyone's issues.";
    let discussion = if allowed {
        // Jira is only named at the selected card in the middle of a long meeting.
        format!(
            "Alex: Synthetic meeting opening.\n{opening}{jira_topic}\n[Selected meeting question]\n{middle}Alex: Back to rollout."
        )
    } else {
        format!("Alex: Synthetic meeting opening.\n{opening}{middle}{jira_topic} Back to rollout.")
    };
    let request = AgentQuestion {
        question,
        answer_mode: super::agent::AnswerMode::Meeting,
        history: vec![HistoryEntry {
            question: "What checks the rollout?".into(),
            answer: "A canary checks the rollout.".into(),
        }],
        context_summary: Some("The earlier release discussion concerned staged deployments.".into()),
        meeting_context: Some(discussion),
        settings: AgentSettings { model: Some("sonnet".into()), effort: Some("low".into()) },
    };
    let query = answer(
        Provider::Claude,
        project.canonicalize().unwrap(),
        request,
        publisher,
        None,
        String::new(),
        super::ProjectAccess { work_context: work.is_some(), ..Default::default() },
        super::approvals::WorkApprovals::fixed(allowed),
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
    // Approved Jira search receives its cloud ID from a preceding discovery round.
    assert_eq!(usage["input_tokens"], if allowed { 30 } else { 20 });
    assert_eq!(usage["output_tokens"], if allowed { 7 } else { 5 });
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
