use super::{client, remote_approvals};
use crate::work_connector::flow_test::request;
use serde_json::json;
use std::time::Duration;
use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};
use uuid::Uuid;

enum Reply {
    Decision(&'static str),
    AnotherRequest,
    HttpError(&'static str),
    Malformed,
    Disconnect,
}

async fn approval_exchange(replies: &[Reply]) -> bool {
    exchange_for_registration(replies, None).await
}

async fn exchange_for_registration(replies: &[Reply], pin: Option<&str>) -> bool {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let path = format!("/v1/work-connectors/{}/questions/{}", Uuid::new_v4(), Uuid::new_v4());
    let url = format!("http://{}{path}", listener.local_addr().unwrap());
    let lease = Uuid::new_v4().to_string();
    let approvals = remote_approvals(&client("desktop-test").unwrap(), &url, "fixture-device", &lease)
        .for_registration(pin);

    let server = async {
        let mut current_request = None;
        for (index, reply) in replies.iter().enumerate() {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (line, token, body) = request(&mut socket).await;
            let wait = index > 0;
            assert_eq!(line, format!("POST {path}/approval?wait={wait} HTTP/1.1"));
            assert_eq!(token, "Bearer fixture-device");
            let id: Uuid = serde_json::from_value(body["approval_id"].clone()).unwrap();
            assert!(!id.is_nil());
            assert_eq!(*current_request.get_or_insert(id), id);
            let mut expected = json!({
                "approval_id": id, "lease_token": lease, "server": "fixture-work", "tool": "read_record"
            });
            if pin.is_some() {
                expected["grant_scope"] =
                    json!("f0ebe64179e7ee50f4336b8b8da1e4696d8e1b01a104569aa6ae20471dec0716");
            }
            assert_eq!(body, expected);
            let receipt = |approval_id: Uuid, decision: &str| {
                json!({"approval_id": approval_id, "decision": decision}).to_string()
            };
            let (status, body) = match reply {
                Reply::Decision(value) => ("200 OK", receipt(id, value)),
                Reply::AnotherRequest => ("200 OK", receipt(Uuid::nil(), "allow")),
                Reply::HttpError(status) => (*status, receipt(id, "allow")),
                Reply::Malformed => ("200 OK", "{".to_owned()),
                Reply::Disconnect => continue,
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    };
    let ask = approvals.allow("fixture-work", "read_record");
    timeout(Duration::from_secs(8), async { tokio::join!(server, ask).1 }).await.unwrap()
}

#[tokio::test]
async fn only_a_matching_positive_receipt_after_publish_and_long_poll_grants_access() {
    use Reply::Decision;
    assert!(approval_exchange(&[Decision("pending"), Decision("pending"), Decision("allow")]).await);
    assert!(
        exchange_for_registration(&[Decision("pending"), Decision("allow")], Some("approved-custom-fixture"))
            .await
    );
    assert!(!approval_exchange(&[Decision("pending"), Decision("deny")]).await);
    assert!(!approval_exchange(&[Decision("pending"), Reply::AnotherRequest]).await);
}

#[tokio::test]
async fn expired_lease_revoked_device_and_unreadable_decisions_fail_closed() {
    use Reply::{Decision, HttpError};
    assert!(!approval_exchange(&[Decision("pending"), HttpError("409 Conflict")]).await);
    assert!(!approval_exchange(&[HttpError("401 Unauthorized")]).await);
    assert!(!approval_exchange(&[Reply::Malformed]).await);
    assert!(!approval_exchange(&[Decision("unknown")]).await);
}

#[tokio::test]
async fn lost_requests_and_server_failures_recheck_the_same_challenge() {
    use Reply::{Decision, Disconnect, HttpError};
    assert!(!approval_exchange(&[Disconnect, HttpError("503 Service Unavailable"), Decision("deny")]).await);
}
