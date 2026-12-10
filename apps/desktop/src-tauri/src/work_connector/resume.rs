use super::{Grant, relay};
use copilot_client::api::{ApiClient, ApiError};
use serde_json::json;

const MISSING_PAIRING: &str = "This project connection is no longer available. Connect this project again.";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RecoveryError {
    Unavailable,
    Access,
    Revoked,
}

fn classify(error: ApiError) -> RecoveryError {
    match error {
        // An older server can return its generic route-not-found response during rollout.
        ApiError::Status { status: 404 | 408 | 425 | 429 | 500..=599, .. } | ApiError::Network(_) => {
            RecoveryError::Unavailable
        }
        _ => RecoveryError::Access,
    }
}

pub(super) fn valid_device_token(token: &str, origin: &str, expected_owner: &str) -> bool {
    let Some((account, secret)) = token.strip_prefix("wkc1.").and_then(|value| value.split_once('.')) else {
        return false;
    };
    secret.len() == 43
        && secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && crate::local_recording::account_key(origin, &json!({"id": account}))
            .is_ok_and(|owner| owner == expected_owner)
}

pub(super) fn valid_ticket(ticket: &str) -> bool {
    let Some(envelope) = ticket.strip_prefix("wkpt1.") else { return false };
    // Four version bytes followed by the service's encrypted payload, encoded in lowercase hex.
    ticket.len() <= 512
        && envelope.len() > 8
        && envelope.len().is_multiple_of(2)
        && envelope.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        && u32::from_str_radix(&envelope[..8], 16).is_ok_and(|v| (1..=i32::MAX as u32).contains(&v))
}

pub(super) async fn recover(
    api: &ApiClient,
    grant: &Grant,
    account_origin: &str,
) -> Result<String, RecoveryError> {
    if grant.local_only
        || relay::api_base(api.base_url()).map_err(|_| RecoveryError::Access)? != grant.api_base
    {
        return Err(RecoveryError::Access);
    }
    let ticket =
        grant.pairing_ticket.as_deref().filter(|value| valid_ticket(value)).ok_or(RecoveryError::Access)?;
    let api = api.clone().with_profile(None).without_redirects().map_err(classify)?;
    let response = match api
        .post(&format!("/work-connectors/{}/resume", grant.id), &json!({"pairing_ticket": ticket}))
        .await
    {
        Ok(response) => response,
        // A foreign account receives the same 404 as a removed pairing. Only a confirmed
        // same-account response authorizes retiring the local grant.
        Err(ApiError::Status { status: 404, detail }) if detail == MISSING_PAIRING => {
            let me = api.get("/me").await.map_err(classify)?;
            let owner = crate::local_recording::account_key(account_origin, &me)
                .map_err(|_| RecoveryError::Access)?;
            return Err(if owner == grant.owner_namespace {
                RecoveryError::Revoked
            } else {
                RecoveryError::Access
            });
        }
        Err(error) => return Err(classify(error)),
    };
    let token = response["device_token"].as_str().ok_or(RecoveryError::Access)?;
    if !valid_device_token(token, account_origin, &grant.owner_namespace) {
        return Err(RecoveryError::Access);
    }
    Ok(token.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::work_connector::{agent::Provider, flow_test};
    use copilot_client::auth::StaticTokens;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };
    use uuid::Uuid;

    fn grant(base: &str, account_origin: &str, account: Uuid) -> Grant {
        Grant {
            computer_owned: false,
            local_only: false,
            id: Uuid::new_v4(),
            label: "Mac".into(),
            provider: Provider::Claude,
            agent_profile_id: None,
            agent_label: None,
            launch_pin: None,
            settings: Default::default(),
            project_path: "/project".into(),
            access: Default::default(),
            agent_access: Default::default(),
            repository_bound: true,
            project_auto_approve: true,
            source_pins: Default::default(),
            api_base: base.into(),
            owner_namespace: crate::local_recording::account_key(account_origin, &json!({"id": account}))
                .unwrap(),
            device_token: String::new(),
            pairing_ticket: Some("wkpt1.00000001aabb".into()),
        }
    }

    #[tokio::test]
    async fn recovery_uses_the_account_and_ticket_and_checks_the_returned_device_bearer() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", server.local_addr().unwrap());
        let origin = "https://{host}/v1";
        let account = Uuid::new_v4();
        let grant = grant(&base, origin, account);
        let api = ApiClient::new(&base, Arc::new(StaticTokens::one("signed-in"))).unwrap();
        let secret = "a".repeat(43);
        let expected = format!("wkc1.{account}.{secret}");
        for (returned, valid) in [
            (expected.clone(), true),
            (format!("wkc1.{}.{secret}", Uuid::new_v4()), false),
            (format!("wkc1.{account}.short"), false),
            (String::new(), false),
        ] {
            let serve = async {
                let (mut client, _) = server.accept().await.unwrap();
                let (path, auth, body) = flow_test::request(&mut client).await;
                assert_eq!(path, format!("POST /v1/work-connectors/{}/resume HTTP/1.1", grant.id));
                assert_eq!(auth, "Bearer signed-in");
                assert_eq!(body, json!({"pairing_ticket":"wkpt1.00000001aabb"}));
                let body = json!({"device_token": returned}).to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                client.write_all(response.as_bytes()).await.unwrap();
            };
            let (_, result) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(serve, recover(&api, &grant, origin))
            })
            .await
            .expect("expected a loopback pairing request");
            assert_eq!(result, if valid { Ok(expected.clone()) } else { Err(RecoveryError::Access) });
        }
        let foreign =
            ApiClient::new("https://foreign.invalid/v1", Arc::new(StaticTokens::one("signed-in"))).unwrap();
        assert_eq!(recover(&foreign, &grant, origin).await, Err(RecoveryError::Access));
    }

    #[tokio::test]
    async fn recovery_never_follows_a_redirect_with_the_pairing_ticket() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", server.local_addr().unwrap());
        let grant = grant(&base, &base, Uuid::new_v4());
        let api = ApiClient::new(&base, Arc::new(StaticTokens::one("signed-in"))).unwrap();
        let serve = async {
            let (mut client, _) = server.accept().await.unwrap();
            let _ = flow_test::request(&mut client).await;
            let response = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/redirect\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                target.local_addr().unwrap()
            );
            client.write_all(response.as_bytes()).await.unwrap();
        };
        let (_, result) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(serve, async {
                tokio::select! {
                    _ = target.accept() => panic!("pairing ticket was redirected"),
                    result = recover(&api, &grant, &base) => result,
                }
            })
        })
        .await
        .expect("expected a loopback pairing request");
        assert_eq!(result, Err(RecoveryError::Access));
    }

    #[tokio::test]
    async fn a_missing_pairing_retires_only_after_verifying_its_signed_in_owner() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", server.local_addr().unwrap());
        let origin = "https://{host}/v1";
        let account = Uuid::new_v4();
        let grant = grant(&base, origin, account);
        let api = ApiClient::new(&base, Arc::new(StaticTokens::one("signed-in")))
            .unwrap()
            .with_profile(Some("workspace-profile".into()));
        for (status, me, expected) in [
            ("200 OK", json!({"id": account}), RecoveryError::Revoked),
            ("200 OK", json!({"id": Uuid::new_v4()}), RecoveryError::Access),
            ("200 OK", json!({}), RecoveryError::Access),
            ("403 Forbidden", json!({"detail":"Access denied"}), RecoveryError::Access),
            ("503 Service Unavailable", json!({}), RecoveryError::Unavailable),
        ] {
            let serve = async {
                let (mut client, _) = server.accept().await.unwrap();
                let _ = flow_test::request(&mut client).await;
                let body = json!({"detail": MISSING_PAIRING}).to_string();
                let response = format!(
                    "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                client.write_all(response.as_bytes()).await.unwrap();

                let (mut verify, _) = server.accept().await.unwrap();
                let mut request = String::new();
                let mut reader = BufReader::new(&mut verify);
                while reader.read_line(&mut request).await.unwrap() > 2 {}
                assert!(request.starts_with("GET /v1/me HTTP/1.1\r\n"));
                assert!(request.to_ascii_lowercase().contains("\r\nauthorization: bearer signed-in\r\n"));
                assert!(!request.contains("workspace-profile"));
                let body = me.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                verify.write_all(response.as_bytes()).await.unwrap();
            };
            let (_, result) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(serve, recover(&api, &grant, origin))
            })
            .await
            .expect("expected recovery and account verification requests");
            assert_eq!(result, Err(expected));
        }
    }

    #[test]
    fn accepts_only_the_encrypted_versioned_ticket_format() {
        assert!(valid_ticket("wkpt1.00000001aabb"));
        for ticket in [
            "",
            "wkc1.user.secret",
            "wkpt1.00000001",
            "wkpt1.00000000aa",
            "wkpt1.ffffffff01",
            "wkpt1.00000001a",
            "wkpt1.00000001é",
        ] {
            assert!(!valid_ticket(ticket));
        }
        assert!(!valid_ticket(&format!("wkpt1.00000001{}", "aa".repeat(250))));
    }

    #[test]
    fn status_failures_alone_cannot_revoke_a_grant() {
        let status = |status, detail: &str| classify(ApiError::Status { status, detail: detail.into() });
        assert_eq!(status(404, MISSING_PAIRING), RecoveryError::Unavailable);
        assert_eq!(status(404, "Not Found"), RecoveryError::Unavailable);
        assert_eq!(status(503, "Unavailable"), RecoveryError::Unavailable);
        assert_eq!(status(429, "Rate limited"), RecoveryError::Unavailable);
        assert_eq!(classify(ApiError::Unauthorized), RecoveryError::Access);
        assert_eq!(status(403, "Forbidden"), RecoveryError::Access);
    }
}
