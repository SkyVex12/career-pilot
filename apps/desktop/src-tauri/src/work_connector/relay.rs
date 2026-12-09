use super::{
    Grant, agent,
    approvals::{ApprovalRequest, WorkApprovals},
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
    accepts_approvals: bool,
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
    read_profile: impl Fn(&str, agent::Provider, Option<&str>) -> Result<super::LocalProfile, String>
    + Send
    + Sync,
    project_access: watch::Receiver<super::ProjectAccess>,
) {
    let profile = grant.agent_profile_id.clone().unwrap_or_else(|| grant.provider.name().to_string());
    let pin = grant.launch_pin.clone();
    work_with(http, grant, info, retry, |provider, folder, request, updates, approvals| {
        let profile = read_profile(&profile, provider, pin.as_deref());
        let access = project_access.clone();
        async move {
            let (launch, behavior) = profile?;
            super::workspace_tools::with_access(access, |sources| {
                agent::answer(provider, folder, request, updates, launch, behavior, sources, approvals)
            })
            .await
        }
    })
    .await;
}

pub(super) async fn work_with<F, Fut>(
    http: Client,
    grant: Grant,
    info: Notice,
    retry: Arc<tokio::sync::Notify>,
    answer_question: F,
) where
    F: Fn(agent::Provider, std::path::PathBuf, agent::AgentQuestion, Publisher, WorkApprovals) -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
{
    let endpoint = format!("{}/work-connectors/{}", grant.api_base, grant.id);
    let mut delay = 2;
    loop {
        let response = http
            .post(format!("{endpoint}/poll?wait=true"))
            .bearer_auth(&grant.device_token)
            .json(&json!({"supports_model_settings":!matches!(grant.provider, agent::Provider::Acp),"supports_streaming":true}))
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
            let approvals = if job.accepts_approvals {
                remote_approvals(&http, &path, &grant.device_token, &job.lease_token)
            } else {
                WorkApprovals::default()
            };
            let answer =
                answer_question(grant.provider, grant.project_path.clone(), job.request, publish, approvals);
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
                        notice(&info,Some("Access was revoked. Disconnect this laptop to pair again."));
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
                    notice(&info, Some("Access was revoked. Disconnect this laptop to pair again."));
                    return;
                }
                _ => notice(&info, Some("Waiting to deliver the answer to the meeting laptop.")),
            }
        }
    }
}

fn remote_approvals(client: &Client, path: &str, token: &str, lease: &str) -> WorkApprovals {
    let endpoint = format!("{path}/approval");
    let (client, token, lease) = (client.clone(), token.to_owned(), lease.to_owned());
    WorkApprovals::new(move |request: ApprovalRequest| {
        let (client, endpoint, token, lease) =
            (client.clone(), endpoint.clone(), token.clone(), lease.clone());
        async move {
            #[derive(Deserialize)]
            struct Receipt {
                approval_id: Uuid,
                decision: String,
            }
            let data = json!({"approval_id":request.approval_id, "server":request.server, "tool":request.tool, "lease_token":lease});
            let mut wait = false;
            loop {
                let result = client
                    .post(&endpoint)
                    .bearer_auth(&token)
                    .query(&[("wait", wait)])
                    .json(&data)
                    .send()
                    .await;
                match result {
                    Ok(response) if response.status().is_success() => {
                        let Ok(receipt) = response.json::<Receipt>().await else { return false };
                        if receipt.approval_id != request.approval_id {
                            return false;
                        }
                        match receipt.decision.as_str() {
                            "allow" => return true,
                            "pending" => {}
                            _ => return false,
                        }
                        if wait {
                            sleep(Duration::from_millis(200)).await;
                        }
                    }
                    Ok(response) if response.status().is_client_error() => return false,
                    _ => sleep(Duration::from_secs(1)).await,
                }
                wait = true;
            }
        }
    })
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
#[path = "relay_approval_test.rs"]
mod approval_tests;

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
