//! The Copilot API (ARCHITECTURE.md, "REST API"), with the same token as the gateway.
//!
//! The UI renders what the API returns, so most calls hand back the JSON as it came; only the
//! uploads have types here, because the client does the work in between: a document goes
//! straight to the object store (S3, or Cloud Storage) with the presigned URL from
//! `POST /documents`, then `POST .../ingest`.
//!
//! A `401` gets one token refresh and one retry, so the browser sign-in ([`crate::oauth`])
//! slots in behind [`TokenProvider`] with no change here.
//!
//! Every request names the app (`x-copilot-client: desktop-<version>`, [`ApiClient::with_client`]);
//! an app older than the server supports gets `426` and [`ApiError::Outdated`].

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::auth::TokenProvider;

const JSON_TIMEOUT: Duration = Duration::from_secs(30);
const CALENDAR_IMPORT_TIMEOUT: Duration = Duration::from_secs(60);
const PRACTICE_AUDIO_TIMEOUT: Duration = Duration::from_secs(120);

fn json_timeout(method: &Method, path: &str) -> Duration {
    if method == Method::GET && crate::screen_return::is_grant_request(path) {
        return Duration::from_secs(5);
    }
    let route = path.split('?').next().unwrap_or(path);
    if method == Method::POST && route == "/support/messages" {
        return Duration::from_secs(60);
    }
    if method == Method::POST
        && matches!(route, "/calendars/google/materials" | "/calendars/outlook/materials")
    {
        return CALENDAR_IMPORT_TIMEOUT;
    }
    if method == Method::POST
        && route
            .strip_prefix("/narration/sessions/")
            .and_then(|p| p.split_once('/'))
            .is_some_and(|(sid, action)| !sid.is_empty() && action == "speech")
    {
        return PRACTICE_AUDIO_TIMEOUT;
    }
    let Some(resource) = route.strip_prefix("/practice/sessions/") else {
        return JSON_TIMEOUT;
    };
    let parts: Vec<_> = resource.split('/').collect();
    match (method.as_str(), parts.as_slice()) {
        ("POST", [session, "transcribe-json"]) if !session.is_empty() => PRACTICE_AUDIO_TIMEOUT,
        ("GET", [session, "questions", question, "speech-json"])
            if !session.is_empty() && !question.is_empty() =>
        {
            PRACTICE_AUDIO_TIMEOUT
        }
        _ => JSON_TIMEOUT,
    }
}

/// The header that names the app and its version to the API (protocol.schema.json,
/// `ClientOutdated`).
pub const CLIENT_HEADER: &str = "x-copilot-client";
/// The profile a request acts for (ARCHITECTURE.md, "Profiles"); absent for the account.
pub const PROFILE_HEADER: &str = "x-copilot-profile";

/// Header metadata is retained for the native repository; webviews still receive JSON.
#[derive(Debug, Clone, Default)]
pub struct ReadResponse {
    pub value: Option<Value>,
    pub etag: Option<String>,
    pub cache_control: String,
    pub account: Option<String>,
    pub workspace: Option<String>,
}

fn transport(follow_redirects: bool) -> Result<reqwest::Client, ApiError> {
    // Credentials and profile headers are applied to requests, never to this shared pool.
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    static NO_REDIRECTS: OnceLock<reqwest::Client> = OnceLock::new();
    let pool = if follow_redirects { &HTTP } else { &NO_REDIRECTS };
    if let Some(http) = pool.get() {
        return Ok(http.clone());
    }
    let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(10));
    if !follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    let http = builder.build().map_err(|e| ApiError::Invalid(e.to_string()))?;
    let _ = pool.set(http);
    Ok(pool.get().expect("transport was initialized").clone())
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum ApiError {
    #[error("not signed in: {0}")]
    Auth(String),
    #[error("the API rejected the token; check it in Settings")]
    Unauthorized,
    #[error("{detail} (HTTP {status})")]
    Status { status: u16, detail: String },
    #[error("could not reach {0}")]
    Network(String),
    #[error("{0}")]
    Invalid(String),
    /// `426`: this app is older than the server supports; it must update first.
    #[error("{message}")]
    Outdated { min_version: String, message: String },
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Status { status, .. } => Some(*status),
            Self::Unauthorized => Some(401),
            Self::Outdated { .. } => Some(426),
            _ => None,
        }
    }

    pub fn detail(&self) -> &str {
        match self {
            Self::Status { detail, .. } => detail,
            _ => "",
        }
    }
}

/// Where and how to `PUT` an upload, as `POST /documents` returns it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PresignedUpload {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

/// Content types accepted by resume, job description, and company uploads.
pub fn document_content_type(file_name: &str) -> Result<&'static str, ApiError> {
    upload_content_type(file_name, false)
}

fn upload_content_type(file_name: &str, interview_document: bool) -> Result<&'static str, ApiError> {
    let ext = file_name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "pdf" => Ok("application/pdf"),
        "md" | "markdown" => Ok("text/markdown"),
        "txt" => Ok("text/plain"),
        "doc" if interview_document => Ok("application/msword"),
        "docx" if interview_document => {
            Ok("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        }
        _ if interview_document => Err(ApiError::Invalid(format!(
            "{file_name}: upload a Word (.doc or .docx), PDF, Markdown or text file"
        ))),
        _ => Err(ApiError::Invalid(format!("{file_name}: upload a PDF, Markdown or text file"))),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone)]
pub struct ApiClient {
    base: String,
    http: reqwest::Client,
    tokens: Arc<dyn TokenProvider>,
    /// `desktop-<version>`, sent as [`CLIENT_HEADER`].
    client: Option<String>,
    /// The profile's id, sent as [`PROFILE_HEADER`].
    profile: Option<String>,
}

impl ApiClient {
    /// `base_url` is the API's `/v1` root, for example `http://127.0.0.1:8080/v1`.
    pub fn new(base_url: &str, tokens: Arc<dyn TokenProvider>) -> Result<Self, ApiError> {
        let base = base_url.trim().trim_end_matches('/').to_string();
        if !(base.starts_with("http://") || base.starts_with("https://")) {
            return Err(ApiError::Invalid("the API URL needs http:// or https://".into()));
        }
        let http = transport(true)?;
        Ok(Self { base, http, tokens, client: None, profile: None })
    }

    /// Name the app on every request (`desktop-0.1.1`), for the server's version guard.
    pub fn with_client(mut self, client: impl Into<String>) -> Self {
        self.client = Some(client.into());
        self
    }

    /// Bind credential-bearing request bodies to the configured endpoint, including on 307/308.
    pub fn without_redirects(mut self) -> Result<Self, ApiError> {
        self.http = transport(false)?;
        Ok(self)
    }

    /// Act for one of the account's profiles; None (or empty) is the account itself.
    pub fn with_profile(mut self, profile: Option<String>) -> Self {
        self.profile = profile.filter(|p| !p.trim().is_empty());
        self
    }

    fn named(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let req = match &self.client {
            Some(c) => req.header(CLIENT_HEADER, c),
            None => req,
        };
        match &self.profile {
            Some(p) => req.header(PROFILE_HEADER, p),
            None => req,
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base
    }

    async fn token(&self, refresh: bool) -> Result<String, ApiError> {
        let token = if refresh { self.tokens.refresh().await } else { self.tokens.current().await };
        token.map(|t| t.access_token).map_err(|e| ApiError::Auth(e.to_string()))
    }

    /// One JSON request. `204` and empty bodies come back as `Value::Null`.
    pub async fn request(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
        let response = self.response(method, path, body, "*/*").await?;
        let status = response.status();
        // An older relay reflects unknown fields, including the full transcript, in its
        // FastAPI validation errors. Drop that response before it can reach IPC or diagnostics.
        if status == StatusCode::UNPROCESSABLE_ENTITY
            && body.is_some_and(|b| b.get("meeting_context").is_some())
        {
            return Err(ApiError::Status {
                status: status.as_u16(),
                detail: "The project relay could not accept the meeting discussion.".into(),
            });
        }
        let text = response.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
        parse_response(status, &text)
    }

    async fn response(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        accept: &str,
    ) -> Result<reqwest::Response, ApiError> {
        let url = format!("{}{path}", self.base);
        let timeout = json_timeout(&method, path);
        let host_return = path.starts_with("/sessions/") && crate::screen_return::is_grant_request(path);
        let http = if host_return { transport(false)? } else { self.http.clone() };
        for attempt in 0..2 {
            let mut req = self
                .named(http.request(method.clone(), &url))
                .bearer_auth(self.token(attempt > 0).await?)
                .header(reqwest::header::ACCEPT, accept)
                .timeout(timeout);
            if host_return {
                let mut proof = reqwest::header::HeaderValue::from_static(crate::screen_return::host_proof());
                proof.set_sensitive(true);
                req = req.header(crate::screen_return::HOST_PROOF_HEADER, proof);
            }
            if let Some(body) = body {
                req = req.json(body);
            }
            let response = req.send().await.map_err(|e| ApiError::Network(network_detail(&self.base, &e)))?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue; // one refresh, then once more
            }
            return Ok(response);
        }
        Err(ApiError::Unauthorized)
    }

    /// Relay visitor-safe streamed progress; the authoritative result always comes from
    /// the saved turn. Servers negotiating ordinary JSON also use this request ID.
    pub async fn support_message(
        &self,
        body: &Value,
        mut progress: impl FnMut(Value) -> Result<(), ApiError>,
    ) -> Result<Value, ApiError> {
        let mut response =
            self.response(Method::POST, "/support/messages", Some(body), "application/x-ndjson").await?;
        let status = response.status();
        let stream = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.split(';').next() == Some("application/x-ndjson"));
        if !status.is_success() || !stream {
            let text = response.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
            return parse_response(status, &text);
        }
        let mut pending = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| ApiError::Network(e.to_string()))? {
            pending.extend_from_slice(&chunk);
            if pending.len() > 1024 * 1024 {
                return Err(ApiError::Invalid("The support reply exceeded its size limit.".into()));
            }
            let mut consumed = 0;
            while let Some(line_end) = pending[consumed..].iter().position(|byte| *byte == b'\n') {
                let line = &pending[consumed..consumed + line_end];
                consumed += line_end + 1;
                if line.is_empty() {
                    continue;
                }
                let mut event: Value = serde_json::from_slice(line)
                    .map_err(|_| ApiError::Invalid("Invalid support reply.".into()))?;
                match event["type"].as_str() {
                    Some("done") if event["conversationId"].is_string() && event["messages"].is_array() => {
                        if let Some(fields) = event.as_object_mut() {
                            fields.remove("type");
                        }
                        return Ok(event);
                    }
                    Some("status" | "delta") if event["text"].is_string() => progress(event)?,
                    Some("error") => {
                        return Err(ApiError::Invalid(
                            event["error"].as_str().unwrap_or("Support is unavailable.").to_owned(),
                        ));
                    }
                    _ => return Err(ApiError::Invalid("Invalid support reply.".into())),
                }
            }
            pending.drain(..consumed);
        }
        Err(ApiError::Network("The reply was interrupted. Retry to recover your message.".into()))
    }

    /// A call the UI names: `GET`, `POST`, `PATCH` or `DELETE` on a path under the base URL.
    pub async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
        let method = match method.to_ascii_uppercase().as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            "PUT" => Method::PUT,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            other => return Err(ApiError::Invalid(format!("method {other} is not allowed"))),
        };
        check_path(path)?;
        self.request(method, path, body).await
    }

    /// A company document or a work log attachment: the file's bytes as the raw body of a
    /// `POST` to `path` (the API seals it before it is stored), its name in `x-file-name`.
    pub async fn upload_raw(&self, path: &str, file_name: &str, bytes: Vec<u8>) -> Result<Value, ApiError> {
        check_path(path)?;
        let content_type = document_content_type(file_name)?;
        if bytes.is_empty() {
            return Err(ApiError::Invalid(format!("{file_name} is empty")));
        }
        let url = format!("{}{path}", self.base);
        let name = percent_encode(file_name);
        for attempt in 0..2 {
            let response = self
                .named(self.http.post(&url))
                .bearer_auth(self.token(attempt > 0).await?)
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .header("x-file-name", &name)
                .timeout(UPLOAD_TIMEOUT)
                .body(bytes.clone())
                .send()
                .await
                .map_err(|e| ApiError::Network(network_detail(&self.base, &e)))?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            let text = response.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
            return parse_response(status, &text);
        }
        Err(ApiError::Unauthorized)
    }

    pub async fn get(&self, path: &str) -> Result<Value, ApiError> {
        self.request(Method::GET, path, None).await
    }

    /// A conditional read. `value: None` means a 304, never an empty JSON response.
    pub async fn get_conditional(&self, path: &str, etag: Option<&str>) -> Result<ReadResponse, ApiError> {
        check_path(path)?;
        let url = format!("{}{path}", self.base);
        let timeout = json_timeout(&Method::GET, path);
        for attempt in 0..2 {
            let mut req =
                self.named(self.http.get(&url)).bearer_auth(self.token(attempt > 0).await?).timeout(timeout);
            if let Some(tag) = etag {
                req = req.header(reqwest::header::IF_NONE_MATCH, tag);
            }
            let response = req.send().await.map_err(|e| ApiError::Network(network_detail(&self.base, &e)))?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            let header =
                |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
            let mut read = ReadResponse {
                value: None,
                etag: header("etag"),
                cache_control: header("cache-control").unwrap_or_default(),
                account: header("x-copilot-account"),
                workspace: header("x-copilot-workspace"),
            };
            if status != StatusCode::NOT_MODIFIED {
                let text = response.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
                read.value = Some(parse_response(status, &text)?);
            }
            return Ok(read);
        }
        Err(ApiError::Unauthorized)
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.request(Method::POST, path, Some(body)).await
    }

    pub async fn delete(&self, path: &str) -> Result<Value, ApiError> {
        self.request(Method::DELETE, path, None).await
    }

    /// `PUT` to a presigned S3 URL (no bearer token: the URL is the credential).
    pub async fn put_presigned(
        &self,
        upload: &PresignedUpload,
        body: reqwest::Body,
        len: u64,
    ) -> Result<(), ApiError> {
        if !upload.method.eq_ignore_ascii_case("PUT") {
            return Err(ApiError::Invalid(format!("unsupported upload method {}", upload.method)));
        }
        let mut req = self.http.put(&upload.url).header(reqwest::header::CONTENT_LENGTH, len).body(body);
        for (k, v) in &upload.headers {
            req = req.header(k, v);
        }
        let response = req.send().await.map_err(|e| ApiError::Network(network_detail(&upload.url, &e)))?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let text = response.text().await.unwrap_or_default();
        Err(ApiError::Status { status: status.as_u16(), detail: format!("upload refused: {}", text.trim()) })
    }

    /// A resume or job description: `POST /documents`, the upload, then ingest. Returns the
    /// document as `POST .../ingest` reports it (`status: ingesting`).
    pub async fn upload_document(
        &self,
        kind: &str,
        file_name: &str,
        bytes: Vec<u8>,
    ) -> Result<Value, ApiError> {
        self.upload_document_for(kind, file_name, bytes, &serde_json::Map::new()).await
    }

    /// An upload scoped to its intended target: `application_id` (a tailored resume, or an application's JD),
    /// `resume_version_id` (new content for that version), `label`, and `replace_document_id` for interview files.
    pub async fn upload_document_for(
        &self,
        kind: &str,
        file_name: &str,
        bytes: Vec<u8>,
        target: &serde_json::Map<String, Value>,
    ) -> Result<Value, ApiError> {
        let content_type = upload_content_type(file_name, kind == "interview_document")?;
        if bytes.is_empty() {
            return Err(ApiError::Invalid(format!("{file_name} is empty")));
        }
        let mut body = serde_json::json!({
            "kind": kind,
            "content_type": content_type,
            "size_bytes": bytes.len(),
            "sha256": sha256_hex(&bytes),
        });
        for (key, value) in target {
            let replaces_interview_document = key == "replace_document_id" && kind == "interview_document";
            if !matches!(key.as_str(), "application_id" | "resume_version_id" | "label")
                && !replaces_interview_document
            {
                return Err(ApiError::Invalid(format!("cannot upload with {key}")));
            }
            if !value.is_null() {
                body[key.as_str()] = value.clone();
            }
        }
        let created = self.post("/documents", &body).await?;
        let id = created["document_id"]
            .as_str()
            .ok_or_else(|| ApiError::Invalid("no document_id".into()))?
            .to_string();
        let upload: PresignedUpload = serde_json::from_value(created["upload"].clone())
            .map_err(|e| ApiError::Invalid(format!("upload: {e}")))?;
        let len = bytes.len() as u64;
        self.put_presigned(&upload, reqwest::Body::from(bytes), len).await?;
        self.post(&format!("/documents/{id}/ingest"), &Value::Null).await
    }
}

const UPLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

pub(crate) fn check_path(path: &str) -> Result<(), ApiError> {
    if !path.starts_with('/') || path.contains("://") || path.contains("..") {
        return Err(ApiError::Invalid(format!("bad API path {path:?}")));
    }
    Ok(())
}

/// A header value for any file name: every byte outside unreserved ASCII as %XX.
pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn network_detail(target: &str, e: &reqwest::Error) -> String {
    let host = target.split('/').take(3).collect::<Vec<_>>().join("/");
    if e.is_timeout() { format!("{host} (timed out)") } else { format!("{host} ({e})") }
}

fn parse_response(status: StatusCode, text: &str) -> Result<Value, ApiError> {
    let value =
        if text.trim().is_empty() { Value::Null } else { serde_json::from_str(text).unwrap_or(Value::Null) };
    if status.is_success() {
        return Ok(value);
    }
    if status == StatusCode::UNAUTHORIZED {
        return Err(ApiError::Unauthorized);
    }
    if status == StatusCode::UPGRADE_REQUIRED
        && let Ok(body) = serde_json::from_value::<copilot_protocol::ClientOutdated>(value.clone())
    {
        return Err(ApiError::Outdated { min_version: body.min_version, message: body.message });
    }
    // FastAPI: {"detail": "..."}, or a list of validation errors for 422.
    let detail = match &value["detail"] {
        Value::String(s) => s.clone(),
        Value::Null => text.trim().chars().take(300).collect(),
        other => other.to_string(),
    };
    Err(ApiError::Status { status: status.as_u16(), detail })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn practice_audio_and_calendar_import_have_route_specific_timeouts() {
        let transcription = "/practice/sessions/sid/transcribe-json";
        let speech = "/practice/sessions/sid/questions/qid/speech-json";
        assert_eq!(json_timeout(&Method::POST, "/narration/sessions/sid/speech"), PRACTICE_AUDIO_TIMEOUT);
        assert_eq!(json_timeout(&Method::POST, transcription), PRACTICE_AUDIO_TIMEOUT);
        assert_eq!(json_timeout(&Method::GET, speech), PRACTICE_AUDIO_TIMEOUT);
        assert_eq!(json_timeout(&Method::GET, transcription), JSON_TIMEOUT);
        assert_eq!(json_timeout(&Method::POST, speech), JSON_TIMEOUT);
        assert_eq!(json_timeout(&Method::POST, "/practice/sessions/sid/actions"), JSON_TIMEOUT);
        assert_eq!(json_timeout(&Method::GET, "/me?next=/questions/qid/speech-json"), JSON_TIMEOUT);
        for import in ["/calendars/google/materials", "/calendars/outlook/materials"] {
            assert_eq!(json_timeout(&Method::POST, import), CALENDAR_IMPORT_TIMEOUT);
            assert_eq!(json_timeout(&Method::GET, import), JSON_TIMEOUT);
        }
    }

    #[test]
    fn content_type_follows_the_extension() {
        assert_eq!(document_content_type("Resume.PDF").unwrap(), "application/pdf");
        assert_eq!(document_content_type("job.md").unwrap(), "text/markdown");
        assert_eq!(document_content_type("notes.txt").unwrap(), "text/plain");
        assert!(document_content_type("resume.doc").is_err());
        assert!(document_content_type("resume.docx").is_err());
        assert!(document_content_type("README").is_err());
        assert_eq!(upload_content_type("Team brief.DOC", true).unwrap(), "application/msword");
        assert_eq!(
            upload_content_type("Portfolio.DocX", true).unwrap(),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert!(upload_content_type("notes.docm", true).is_err());
    }

    #[test]
    fn errors_carry_fastapi_details() {
        let e = parse_response(StatusCode::CONFLICT, r#"{"detail": "live: not yet"}"#).unwrap_err();
        assert_eq!(e.status(), Some(409));
        assert_eq!(e.detail(), "live: not yet");
        assert_eq!(parse_response(StatusCode::NO_CONTENT, "").unwrap(), Value::Null);
        assert_eq!(parse_response(StatusCode::UNAUTHORIZED, "{}").unwrap_err(), ApiError::Unauthorized);
        let e = parse_response(StatusCode::BAD_GATEWAY, "upstream down").unwrap_err();
        assert_eq!(e.detail(), "upstream down");
    }

    #[tokio::test]
    async fn an_older_relay_cannot_echo_a_live_transcript_into_diagnostics() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let api = ApiClient::new(&url, Arc::new(crate::auth::StaticTokens::one("fixture"))).unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 2048];
            assert!(stream.read(&mut buffer).await.unwrap() > 0);
            let validation =
                r#"{"detail":[{"loc":["body","meeting_context"],"input":"Private meeting fixture"}]}"#;
            let response = format!(
                "HTTP/1.1 422 Unprocessable Entity\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{validation}",
                validation.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        let error = api
            .request(
                Method::POST,
                "/work-connectors/id/questions",
                Some(&serde_json::json!({"meeting_context":"Private meeting fixture"})),
            )
            .await
            .unwrap_err();
        assert_eq!(error.status(), Some(422));
        assert!(!error.to_string().contains("Private meeting fixture"));
        server.await.unwrap();
    }

    #[test]
    fn an_outdated_app_gets_its_own_error() {
        let body = r#"{"code":"client_outdated","message":"CoRuby 0.1.4 is older than this server supports (0.2.0 or newer).","min_version":"0.2.0","client_version":"0.1.4"}"#;
        let e = parse_response(StatusCode::UPGRADE_REQUIRED, body).unwrap_err();
        assert_eq!(
            e,
            ApiError::Outdated {
                min_version: "0.2.0".into(),
                message: "CoRuby 0.1.4 is older than this server supports (0.2.0 or newer).".into()
            }
        );
        assert_eq!(e.status(), Some(426));
        // A 426 from something else (a proxy) stays a plain status error.
        assert_eq!(parse_response(StatusCode::UPGRADE_REQUIRED, "nope").unwrap_err().status(), Some(426));
        assert!(matches!(
            parse_response(StatusCode::UPGRADE_REQUIRED, "nope").unwrap_err(),
            ApiError::Status { .. }
        ));
    }

    #[test]
    fn file_names_are_percent_encoded() {
        assert_eq!(percent_encode("Résumé notes.md"), "R%C3%A9sum%C3%A9%20notes.md");
        assert_eq!(percent_encode("arch-v2_final.pdf"), "arch-v2_final.pdf");
    }

    #[test]
    fn sha256_is_lowercase_hex() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[tokio::test]
    async fn calls_stay_under_the_base_url() {
        let api =
            ApiClient::new("http://127.0.0.1:9/v1", Arc::new(crate::auth::StaticTokens::one("t"))).unwrap();
        for (method, path) in
            [("TRACE", "/me"), ("GET", "me"), ("GET", "http://evil/x"), ("GET", "/../admin")]
        {
            assert!(
                matches!(api.call(method, path, None).await, Err(ApiError::Invalid(_))),
                "{method} {path}"
            );
        }
    }

    #[test]
    fn base_url_needs_http() {
        let tokens = Arc::new(crate::auth::StaticTokens::one("t"));
        assert!(ApiClient::new("ws://x/v1", tokens.clone()).is_err());
        assert_eq!(ApiClient::new("http://x/v1/ ", tokens).unwrap().base_url(), "http://x/v1");
    }

    #[tokio::test]
    async fn support_stream_preserves_split_unicode_and_json_fallback_after_token_refresh() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let body = serde_json::json!({"requestId":"stable", "text":"hello"});
        let saved = serde_json::json!({"conversationId":"thread","messages":[],"handoff":"active"});
        let reply = saved.clone();
        let server = tokio::spawn(async move {
            for attempt in 0..3 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut first = String::new();
                socket.read_line(&mut first).await.unwrap();
                assert_eq!(first, "POST /v1/support/messages HTTP/1.1\r\n");
                let mut headers = String::new();
                let mut size = 0;
                loop {
                    let mut header = String::new();
                    assert!(socket.read_line(&mut header).await.unwrap() > 0);
                    if header == "\r\n" {
                        break;
                    }
                    let header = header.to_ascii_lowercase();
                    if let Some(n) = header.strip_prefix("content-length:") {
                        size = n.trim().parse().unwrap();
                    }
                    headers.push_str(&header);
                }
                assert!(headers.contains("x-copilot-profile: profile\r\n"));
                assert!(headers.contains("accept: application/x-ndjson\r\n"));
                assert!(headers.contains("authorization: bearer signed-in\r\n"));
                let mut bytes = vec![0; size];
                socket.read_exact(&mut bytes).await.unwrap();
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["requestId"], "stable");
                let stream = socket.get_mut();
                if attempt == 0 {
                    stream
                        .write_all(
                            b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await
                        .unwrap();
                } else if attempt == 1 {
                    let mut done = reply.clone();
                    done["type"] = Value::from("done");
                    let text = format!("{{\"type\":\"delta\",\"text\":\"🎉\"}}\n{done}\n");
                    let split = text.find('🎉').unwrap() + 1;
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        text.len()
                    );
                    stream.write_all(header.as_bytes()).await.unwrap();
                    stream.write_all(&text.as_bytes()[..split]).await.unwrap();
                    tokio::task::yield_now().await;
                    stream.write_all(&text.as_bytes()[split..]).await.unwrap();
                } else {
                    let json = reply.to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    );
                    stream.write_all(response.as_bytes()).await.unwrap();
                }
            }
        });
        let api = ApiClient::new(&url, Arc::new(crate::auth::StaticTokens::one("signed-in")))
            .unwrap()
            .with_profile(Some("profile".into()));
        let mut events = vec![];
        let result = api
            .support_message(&body, |frame| {
                events.push(frame);
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(result, saved);
        assert_eq!(events, [serde_json::json!({"type":"delta","text":"🎉"})]);
        assert_eq!(api.support_message(&body, |_| panic!("No partial frames in JSON")).await.unwrap(), saved);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn appointment_actions_use_the_signed_in_client_and_selected_profile() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let path = "/calendars/appointments/00000000-0000-0000-0000-000000000001";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for method in ["GET", "PUT", "DELETE"] {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let query = if method == "DELETE" { "?expected_setup_version=r1" } else { "" };
                assert_eq!(line.trim_end(), format!("{method} /v1{path}{query} HTTP/1.1"));
                let mut headers = String::new();
                loop {
                    line.clear();
                    assert!(socket.read_line(&mut line).await.unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    headers.push_str(&line.to_ascii_lowercase());
                }
                assert!(headers.contains("x-copilot-profile: selected\r\n"));
                assert!(headers.contains("authorization: bearer test-token\r\n"));
                socket
                    .get_mut()
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
            }
        });
        let api = ApiClient::new(&url, Arc::new(crate::auth::StaticTokens::one("test-token")))
            .unwrap()
            .with_profile(Some("selected".into()));
        api.call("GET", path, None).await.unwrap();
        api.call("PUT", path, Some(&serde_json::json!({"title":"Planning"}))).await.unwrap();
        api.call("DELETE", &format!("{path}?expected_setup_version=r1"), None).await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn conditional_reads_keep_auth_scope_and_accept_bodyless_304() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for status in [401, 304] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![0; 8192];
                let mut used = 0;
                loop {
                    let n = socket.read(&mut bytes[used..]).await.unwrap();
                    assert!(n > 0);
                    used += n;
                    if bytes[..used].windows(4).any(|b| b == b"\r\n\r\n") {
                        break;
                    }
                }
                let request = String::from_utf8_lossy(&bytes[..used]).to_ascii_lowercase();
                assert!(request.starts_with("get /v1/sessions/id/transcript "));
                assert!(request.contains("authorization: bearer test-token"));
                assert!(request.contains("x-copilot-profile: selected"));
                assert!(request.contains("x-copilot-client: desktop-test"));
                assert!(request.contains("if-none-match: \"v1\""));
                let response = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: 0\r\nConnection: close\r\nETag: \"v1\"\r\nCache-Control: private, max-age=30\r\nX-Copilot-Account: account\r\nX-Copilot-Workspace: canonical\r\n\r\n"
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let api = ApiClient::new(&url, Arc::new(crate::auth::StaticTokens::one("test-token")))
            .unwrap()
            .with_profile(Some("selected".into()))
            .with_client("desktop-test");
        let read = api.get_conditional("/sessions/id/transcript", Some("\"v1\"")).await.unwrap();
        assert!(read.value.is_none());
        assert_eq!(read.etag.as_deref(), Some("\"v1\""));
        assert_eq!(read.workspace.as_deref(), Some("canonical"));
        assert_eq!(read.account.as_deref(), Some("account"));
        server.await.unwrap();
    }
}
