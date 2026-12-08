use super::{Grant, agent};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, sleep, sleep_until, timeout};
use uuid::Uuid;

pub(super) type Notice = Arc<Mutex<Option<String>>>;

pub(super) fn notice(slot: &Notice, value: Option<&str>) {
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = value.map(str::to_owned);
}

pub(super) fn client(version: &str) -> Result<Client, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("x-copilot-client", version.parse().map_err(|_| "Invalid client version.")?);
    Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .default_headers(headers)
        .build()
        .map_err(|_| "Couldn't initialize the work-laptop connection.".into())
}

#[derive(Deserialize)]
struct Job {
    id: Uuid,
    lease_token: String,
    #[serde(flatten)]
    request: agent::AgentQuestion,
}
#[derive(Deserialize)]
struct Poll {
    job: Option<Job>,
}
#[derive(Deserialize)]
pub(super) struct Enrollment {
    pub(super) id: Uuid,
    pub(super) device_token: String,
}

pub(super) fn api_base(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "Invalid CoRuby server address.")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !url.has_host()
        || (url.scheme() != "https" && !(url.scheme() == "http" && local))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Use an HTTPS CoRuby server or a local loopback server.".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

pub(super) async fn work(http: Client, grant: Grant, info: Notice) {
    work_with(http, grant, info, agent::answer).await;
}

pub(super) async fn work_with<F, Fut>(http: Client, grant: Grant, info: Notice, answer_question: F)
where
    F: Fn(agent::Provider, std::path::PathBuf, agent::AgentQuestion, watch::Sender<String>) -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
{
    let endpoint = format!("{}/work-connectors/{}", grant.api_base, grant.id);
    let mut delay = 2;
    loop {
        let response = http
            .post(format!("{endpoint}/poll"))
            .bearer_auth(&grant.device_token)
            .json(&json!({"supports_model_settings":true,"supports_streaming":true}))
            .send()
            .await;
        let poll = match response {
            Ok(r) if r.status().is_success() => r.json::<Poll>().await.ok(),
            Ok(r)
                if matches!(
                    r.status(),
                    StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND
                ) =>
            {
                notice(&info, Some("Access was revoked. Disconnect this laptop to pair again."));
                return;
            }
            _ => None,
        };
        let Some(poll) = poll else {
            notice(&info, Some("Waiting to reconnect to the CoRuby server."));
            sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(30);
            continue;
        };
        delay = 2;
        notice(&info, None);
        let Some(job) = poll.job else {
            sleep(Duration::from_secs(1)).await;
            continue;
        };
        let path = format!("{endpoint}/questions/{}", job.id);
        let result = if job.request.question.trim().is_empty() || job.request.question.chars().count() > 4_000
        {
            Err("The question is empty or too long.".into())
        } else {
            let (publish, changes) = watch::channel(String::new());
            let answer = answer_question(grant.provider, grant.project_path.clone(), job.request, publish);
            let progress = send_progress(&http, &path, &grant.device_token, &job.lease_token, changes);
            tokio::select! {
                biased;
                response = timeout(Duration::from_secs(110), answer) =>
                    response.unwrap_or_else(|_| Err("The local agent timed out. Try a narrower question.".into())),
                terminal = progress => {
                    if terminal == StatusCode::UNAUTHORIZED || terminal == StatusCode::FORBIDDEN {
                        notice(&info,Some("Access was revoked. Disconnect this laptop to pair again."));
                        return;
                    }
                    continue;
                }
            }
        };
        let payload = match result {
            Ok(answer) => json!({"lease_token":job.lease_token,"answer":answer}),
            Err(error) => {
                notice(&info, Some(&error));
                json!({"lease_token":job.lease_token,"error":error})
            }
        };
        let url = format!("{path}/complete");
        for retry in 0..4 {
            if retry > 0 {
                sleep(Duration::from_secs(retry * 2)).await;
            }
            match http.post(&url).bearer_auth(&grant.device_token).json(&payload).send().await {
                Ok(r)
                    if r.status().is_success()
                        || matches!(r.status(), StatusCode::CONFLICT | StatusCode::NOT_FOUND) =>
                {
                    break;
                }
                Ok(r) if matches!(r.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
                    notice(&info, Some("Access was revoked. Disconnect this laptop to pair again."));
                    return;
                }
                _ => notice(&info, Some("Waiting to deliver the answer to the meeting laptop.")),
            }
        }
    }
}

/// Coalesce deltas while a network request is in flight. The CLI keeps reading independently.
async fn send_progress(
    http: &Client,
    path: &str,
    token: &str,
    lease: &str,
    mut changes: watch::Receiver<String>,
) -> StatusCode {
    let url = format!("{path}/progress");
    let mut next = Instant::now();
    while changes.changed().await.is_ok() {
        sleep_until(next).await;
        let snapshot = changes.borrow_and_update().clone();
        if !snapshot.trim().is_empty() {
            let response = http
                .post(&url)
                .bearer_auth(token)
                .json(&json!({"lease_token":lease,"partial_answer":snapshot}))
                .send()
                .await;
            if let Ok(response) = response {
                match response.status() {
                    StatusCode::CONFLICT | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                        return response.status();
                    }
                    // A legacy relay lacks this endpoint but still accepts the final answer.
                    StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => break,
                    _ => {}
                }
            }
        }
        next = Instant::now() + Duration::from_millis(200);
    }
    std::future::pending().await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tokens_only_go_to_tls_or_local_loopback() {
        assert_eq!(api_base("https://api.example.test/v1/").unwrap(), "https://api.example.test/v1");
        assert!(api_base("http://127.0.0.1:8000/v1").is_ok());
        assert!(api_base("http://[::1]/v1").is_ok());
        for bad in [
            "http://192.168.1.10",
            "http://localhost.example.test",
            "https://u:p@example.test",
            "https://example.test/?secret=1",
        ] {
            assert!(api_base(bad).is_err(), "{bad}");
        }
    }
}
