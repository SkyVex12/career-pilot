use super::{Grant, agent::Provider, context, relay};
use serde_json::{Value, json};
use std::fs;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

async fn request(socket: &mut TcpStream) -> (String, String, Value) {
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
    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    fs::write(root.join("rollout.md"), "A canary review is pending.").unwrap();
    let id = Uuid::now_v7();
    let question_id = Uuid::now_v7();
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let grant = Grant {
        id,
        label: "work".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        project_path: root.clone(),
        api_base: url,
        owner_namespace: "test-owner".into(),
        device_token: "device-only".into(),
    };
    let partial_received = std::sync::Arc::new(tokio::sync::Notify::new());
    let signal = partial_received.clone();
    let server = async move {
        let endpoint = format!("/v1/work-connectors/{id}");
        for step in 0..4 {
            let (mut connection, _) = socket.accept().await.unwrap();
            let (line, auth, body) = request(&mut connection).await;
            assert_eq!(auth, "Bearer device-only");
            let (status, reply) = match step {
                0 => {
                    assert_eq!(line, format!("POST {endpoint}/poll HTTP/1.1"));
                    assert_eq!(body, json!({"supports_model_settings":true,"supports_streaming":true}));
                    (
                        "200 OK",
                        json!({"job":{"id":question_id,"lease_token":"lease-1","question":"What blocks rollout?","model":"gpt-6.2-sol","effort":"low","history":[{"question":"Earlier?","answer":"An earlier reply."}]}}),
                    )
                }
                1 => {
                    assert_eq!(line, format!("POST {endpoint}/questions/{question_id}/progress HTTP/1.1"));
                    assert_eq!(body, json!({"lease_token":"lease-1","partial_answer":"A canary"}));
                    signal.notify_one();
                    ("204 No Content", Value::Null)
                }
                2 => {
                    assert_eq!(line, format!("POST {endpoint}/questions/{question_id}/complete HTTP/1.1"));
                    assert_eq!(
                        body,
                        json!({"lease_token":"lease-1","answer":"A canary review is pending. (rollout.md:1)"})
                    );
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
        |_, folder, task, publish| {
            let partial_received = partial_received.clone();
            async move {
                assert_eq!(task.settings.model.as_deref(), Some("gpt-6.2-sol"));
                assert_eq!(task.settings.effort.as_deref(), Some("low"));
                assert_eq!(task.history[0].answer, "An earlier reply.");
                let question = task.question;
                assert_eq!(question, "What blocks rollout?");
                publish.send_replace("A canary".into());
                partial_received.notified().await;
                let found = serde_json::to_value(context::retrieve(&folder, &question)?).unwrap();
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
async fn changing_account_stops_work_and_erases_the_saved_grant() {
    use copilot_client::auth::{MemorySecretStore, SecretStore};
    let store = MemorySecretStore::default();
    store.set(super::GRANT_KEY, "device credential").unwrap();
    let prior = Grant {
        id: Uuid::now_v7(),
        label: "former work device".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        project_path: "project".into(),
        api_base: "https://test.example/v1".into(),
        owner_namespace: "prior-user".into(),
        device_token: "device credential".into(),
    };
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
    assert!(current.stop(&store).await.unwrap().is_some());
    assert!(!current.status().enabled);
    assert!(current.selected.is_none());
    assert!(store.get(super::GRANT_KEY).unwrap().is_none());
    assert!(release.is_closed());
}

#[tokio::test]
async fn retiring_login_cancels_the_running_project_worker() {
    let (change, login) = tokio::sync::watch::channel(());
    let root = tempfile::tempdir().unwrap();
    let grant = Grant {
        id: Uuid::now_v7(),
        label: "Example".into(),
        provider: Provider::Codex,
        settings: Default::default(),
        project_path: root.path().into(),
        api_base: "http://127.0.0.1:9/v1".into(),
        owner_namespace: "owner".into(),
        device_token: "fixture-token".into(),
    };
    let mut controller = super::Controller::default();
    controller.start(grant, relay::client("test").unwrap(), login);
    change.send_replace(());
    tokio::time::timeout(Duration::from_secs(2), controller.task.take().unwrap())
        .await
        .expect("retiring the login should release the worker immediately")
        .unwrap();
}
