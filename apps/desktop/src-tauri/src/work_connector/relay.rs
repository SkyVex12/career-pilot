use super::{
    Grant, agent,
    usage::{Progress, Publisher},
};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, sleep, sleep_until, timeout};
use uuid::Uuid;

pub(super) type Notice = Arc<Mutex<Option<String>>>;
const REVOKED: &str = "Access to this project was revoked. Disconnect it to reconnect this folder.";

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
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(flatten)]
    request: agent::AgentQuestion,
}
#[derive(Deserialize)]
struct Poll {
    job: Option<Job>,
    #[serde(default)]
    accepts_usage: bool,
    #[serde(default)]
    wait_supported: bool,
}
#[derive(Deserialize)]
pub(super) struct Enrollment {
    pub(super) id: Uuid,
    pub(super) device_token: String,
    #[serde(default)]
    pub(super) pairing_ticket: Option<String>,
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

pub(super) async fn work(
    http: Client,
    grant: Grant,
    info: Notice,
    retry: Arc<tokio::sync::Notify>,
    computer_owned: Arc<std::sync::atomic::AtomicBool>,
    app: tauri::AppHandle,
) {
    let host = app.clone();
    let mode = computer_owned.clone();
    let roster = move || {
        let enabled = mode.load(std::sync::atomic::Ordering::Acquire);
        let app = host.clone();
        async move {
            if !enabled {
                return None;
            }
            let roster = tokio::task::spawn_blocking(move || crate::agent_hub::project_agents(&app, false))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            Some(roster)
        }
    };
    let policy = grant.clone();
    work_with(http, grant, info, retry, roster, move |agent_id, folder, request, updates| {
        let mut policy = policy.clone();
        policy.computer_owned = computer_owned.load(std::sync::atomic::Ordering::Acquire);
        let app = app.clone();
        async move {
            let (provider, (launch, behavior)) = tokio::task::spawn_blocking(move || {
                super::resolve_project_agent(&app, &policy, agent_id.as_deref())
            })
            .await
            .map_err(|_| "Couldn't read the project computer’s agents.")??;
            agent::answer(provider, folder, request, updates, launch, behavior).await
        }
    })
    .await;
}

pub(super) async fn work_with<F, Fut, R>(
    http: Client,
    grant: Grant,
    info: Notice,
    retry: Arc<tokio::sync::Notify>,
    roster: impl Fn() -> R,
    answer_question: F,
) where
    R: std::future::Future<Output = Option<crate::agent_hub::ProjectAgents>>,
    F: Fn(Option<String>, std::path::PathBuf, agent::AgentQuestion, Publisher) -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
{
    let endpoint = format!("{}/work-connectors/{}", grant.api_base, grant.id);
    let mut delay = 2;
    let mut probe_agent_list = Instant::now();
    loop {
        let base = json!({"supports_model_settings":!matches!(grant.provider, agent::Provider::Acp),"supports_streaming":true});
        let mut capabilities = base.clone();
        if Instant::now() >= probe_agent_list
            && let Some(agents) = roster().await
        {
            agents.advertise(&mut capabilities, true);
        }
        let poll_request = |payload: &serde_json::Value| {
            http.post(format!("{endpoint}/poll?wait=true"))
                .bearer_auth(&grant.device_token)
                .json(payload)
                .send()
        };
        let mut response = poll_request(&capabilities).await;
        if capabilities.get("agents").is_some()
            && response.as_ref().is_ok_and(|r| r.status() == StatusCode::UNPROCESSABLE_ENTITY)
        {
            probe_agent_list = Instant::now() + Duration::from_secs(300);
            response = poll_request(&base).await;
        }
        let poll = match response {
            Ok(r) if r.status().is_success() => r.json::<Poll>().await.ok(),
            Ok(r)
                if matches!(
                    r.status(),
                    StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND
                ) =>
            {
                notice(&info, Some(REVOKED));
                return;
            }
            _ => None,
        };
        let Some(poll) = poll else {
            notice(&info, Some("Waiting to reconnect to the CoRuby server."));
            tokio::select! {
                _ = sleep(Duration::from_secs(delay)) => {},
                _ = retry.notified() => {},
            }
            delay = (delay * 2).min(30);
            continue;
        };
        delay = 2;
        notice(&info, None);
        let Some(job) = poll.job else {
            if !poll.wait_supported {
                // Older relays return immediately. Avoid a hot idle loop while they upgrade.
                sleep(Duration::from_secs(1)).await;
            }
            continue;
        };
        let path = format!("{endpoint}/questions/{}", job.id);
        let (publish, final_state) = watch::channel(Progress::default());
        let result = if job.request.question.trim().is_empty() || job.request.question.chars().count() > 4_000
        {
            Err("The question is empty or too long.".into())
        } else {
            let answer = answer_question(job.agent_id, grant.project_path.clone(), job.request, publish);
            let progress = send_progress(
                &http,
                &path,
                &grant.device_token,
                &job.lease_token,
                final_state.clone(),
                poll.accepts_usage,
            );
            tokio::select! {
                biased;
                response = timeout(Duration::from_secs(110), answer) =>
                    response.unwrap_or_else(|_| Err("The local agent timed out. Try a narrower question.".into())),
                terminal = progress => {
                    if terminal == StatusCode::UNAUTHORIZED || terminal == StatusCode::FORBIDDEN {
                        notice(&info, Some(REVOKED));
                        return;
                    }
                    continue;
                }
            }
        };
        let mut payload = match result {
            Ok(answer) => json!({"lease_token":job.lease_token,"answer":answer}),
            Err(error) => {
                notice(&info, Some(&error));
                json!({"lease_token":job.lease_token,"error":error})
            }
        };
        if poll.accepts_usage {
            let snapshot = final_state.borrow();
            if !snapshot.usage.is_empty() {
                payload["usage"] = json!(snapshot.usage);
            }
        }
        let url = format!("{path}/complete");
        for retry in 0..4 {
            if retry > 0 {
                sleep(Duration::from_secs(retry * 2)).await;
            }
            match deliver(&http, &url, &grant.device_token, &payload).await {
                Ok(r)
                    if r.status().is_success()
                        || matches!(r.status(), StatusCode::CONFLICT | StatusCode::NOT_FOUND) =>
                {
                    break;
                }
                Ok(r) if matches!(r.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
                    notice(&info, Some(REVOKED));
                    return;
                }
                _ => notice(&info, Some("Waiting to deliver the answer to the meeting laptop.")),
            }
        }
    }
}

/// A rolling deployment may route the completion to an older API than the poll.
/// A schema rejection has not consumed the lease. Keep the answer deliverable.
async fn deliver(
    http: &Client,
    url: &str,
    token: &str,
    payload: &serde_json::Value,
) -> reqwest::Result<reqwest::Response> {
    let post = |value: &serde_json::Value| http.post(url).bearer_auth(token).json(value).send();
    let response = post(payload).await?;
    if response.status() == StatusCode::UNPROCESSABLE_ENTITY
        && payload.get("usage").is_some()
        && ["answer", "error", "partial_answer"].iter().any(|field| payload.get(*field).is_some())
    {
        let mut text_only = payload.clone();
        if let Some(fields) = text_only.as_object_mut() {
            fields.remove("usage");
        }
        return post(&text_only).await;
    }
    Ok(response)
}

/// Coalesce deltas while a network request is in flight. The CLI keeps reading independently.
async fn send_progress(
    http: &Client,
    path: &str,
    token: &str,
    lease: &str,
    mut changes: watch::Receiver<Progress>,
    accepts_usage: bool,
) -> StatusCode {
    let url = format!("{path}/progress");
    let mut next = Instant::now();
    let mut delivered = Progress::default();
    while changes.changed().await.is_ok() {
        sleep_until(next).await;
        let snapshot = changes.borrow_and_update().clone();
        let has_text = !snapshot.text.trim().is_empty() && snapshot.text != delivered.text;
        let has_usage = accepts_usage && !snapshot.usage.is_empty() && snapshot.usage != delivered.usage;
        if has_text || has_usage {
            let mut payload = json!({"lease_token":lease});
            if has_text {
                payload["partial_answer"] = json!(snapshot.text);
            }
            if has_usage {
                payload["usage"] = json!(snapshot.usage);
            }
            let response = deliver(http, &url, token, &payload).await;
            if let Ok(response) = response {
                match response.status() {
                    status if status.is_success() => delivered = snapshot,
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
