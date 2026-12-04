//! One Windows notification for a finished host session with an answer. Toast actions carry
//! only a random capability. The corresponding owner, profile and session stay inside CoRuby.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use copilot_client::protocol::ServerMessage;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Url};
use uuid::Uuid;

use crate::{ApiClient, AppState, ConnectionState, Res, StopReason, UiEvent, calendar_reminders, namespace};

const PREFIX: &str = "coruby-feedback://vote/";
const FEEDBACK_CHANGED: &str = "copilot://session-feedback-changed";
const BANNER_WINDOW_MS: i64 = 5 * 60 * 1000;
const LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1000;

use super::{Action, Rating};

impl Rating {
    fn slug(self) -> &'static str {
        match self {
            Self::Yes => "yes",
            Self::Partially => "partially",
            Self::No => "no",
        }
    }
}

fn parse_action(uri: &str) -> Option<(Uuid, Rating)> {
    let (nonce, vote) = uri.strip_prefix(PREFIX)?.split_once('/')?;
    let id = Uuid::parse_str(nonce).ok()?;
    if id.hyphenated().to_string() != nonce {
        return None;
    }
    let rating = match vote {
        "yes" => Rating::Yes,
        "partially" => Rating::Partially,
        "no" => Rating::No,
        _ => return None,
    };
    Some((id, rating))
}

fn toast_xml(nonce: Uuid, resource_dir: &Path) -> Res<String> {
    let mut xml = String::from(
        r#"<toast activationType="protocol" launch="coruby-feedback://dismiss"><visual><binding template="ToastGeneric"><text>Did CoRuby's AI answers help during your session?</text></binding></visual><actions>"#,
    );
    for (rating, label) in [(Rating::Yes, "Yes"), (Rating::Partially, "Partially"), (Rating::No, "No")] {
        let slug = rating.slug();
        let icon = resource_dir.join("icons").join("feedback").join(format!("{slug}.png"));
        if !icon.is_file() {
            return Err(format!("Missing notification icon: {slug}"));
        }
        let uri = Url::from_file_path(&icon).map_err(|()| "Invalid notification icon path.")?;
        let icon_uri = uri.as_str().replace('&', "&amp;");
        xml.push_str(&format!(
            r#"<action content="{label}" hint-toolTip="{label}" imageUri="{icon_uri}" activationType="protocol" arguments="{PREFIX}{nonce}/{slug}"/>"#
        ));
    }
    xml.push_str("</actions></toast>");
    Ok(xml)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

#[derive(Default)]
pub(crate) struct Session {
    id: Option<Uuid>,
    answered: bool,
}

impl Session {
    pub(crate) fn observe(&mut self, event: &UiEvent) -> Option<Uuid> {
        match event {
            UiEvent::Connection { state: ConnectionState::Live { session_id, .. } }
                if self.id != Some(*session_id) =>
            {
                self.id = Some(*session_id);
                self.answered = false;
            }
            UiEvent::Server { message: ServerMessage::AnswerDelta(delta) }
                if !delta.text.trim().is_empty() =>
            {
                self.answered = self.id.is_some();
            }
            UiEvent::Stopped { reason } => {
                let id = self.id.take();
                let eligible = matches!(reason, StopReason::Ended | StopReason::NoMinutes);
                return id.filter(|_| eligible && self.answered);
            }
            _ => {}
        }
        None
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Prompt {
    nonce: Uuid,
    session: Uuid,
    scope: String,
    local_login: Option<String>,
    expires: i64,
    choice: Option<Rating>,
    closed: bool,
    // Older offers may already be in Notification Center. Never replay them during an upgrade.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    banner_until: Option<i64>,
}

impl Prompt {
    fn unanswered(&self) -> bool {
        !self.closed && self.choice.is_none()
    }
    fn tag(&self) -> String {
        self.nonce.simple().to_string()[..16].to_owned()
    }
}

#[derive(Clone, Copy)]
pub(super) enum Target {
    Session(Uuid),
    Nonce(Uuid),
}

struct Inbox {
    path: PathBuf,
    files: Mutex<()>,
    sending: tokio::sync::Mutex<()>,
    banner_wake: tokio::sync::Notify,
}

impl Inbox {
    fn change<T>(&self, update: impl FnOnce(&mut Vec<Prompt>) -> T) -> Res<T> {
        let _lock = self.files.lock().map_err(|_| "Feedback storage unavailable.")?;
        let previous = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => b"[]".to_vec(),
            Err(error) => return Err(error.to_string()),
        };
        let mut prompts: Vec<Prompt> = serde_json::from_slice(&previous).map_err(|e| e.to_string())?;
        prompts.retain(|p| p.expires > now_ms());
        let result = update(&mut prompts);
        let next = serde_json::to_vec(&prompts).map_err(|e| e.to_string())?;
        if next != previous {
            let mut temp =
                tempfile::NamedTempFile::new_in(self.path.parent().ok_or("Missing feedback folder.")?)
                    .map_err(|e| e.to_string())?;
            temp.write_all(&next).and_then(|_| temp.as_file().sync_all()).map_err(|e| e.to_string())?;
            temp.persist(&self.path).map_err(|e| e.to_string())?;
        }
        Ok(result)
    }

    fn offer(&self, session: Uuid, scope: String, local_login: Option<String>) -> Res<Option<Prompt>> {
        self.change(|prompts| {
            if prompts.iter().any(|p| p.session == session && p.scope == scope) {
                return None;
            }
            // A fresh session supersedes any earlier undelivered banner, even across profiles.
            // Previously delivered actions remain usable from their original account.
            for old in prompts.iter_mut() {
                old.banner_until = None;
            }
            let now = now_ms();
            let prompt = Prompt {
                nonce: Uuid::new_v4(),
                session,
                scope,
                local_login,
                expires: now + LIFETIME_MS,
                choice: None,
                closed: false,
                banner_until: Some(now + BANNER_WINDOW_MS),
            };
            prompts.push(prompt.clone());
            Some(prompt)
        })
    }

    fn find(&self, target: Target) -> Res<Option<Prompt>> {
        self.change(|items| {
            let candidate = match target {
                // The workspace offers feedback only on its just-ended session.
                Target::Session(id) => items.last().filter(|p| p.session == id),
                Target::Nonce(id) => items.iter().find(|p| p.nonce == id),
            };
            candidate.filter(|p| p.unanswered()).cloned()
        })
    }

    fn next_banner(&self) -> Res<Option<Prompt>> {
        self.change(|items| {
            items
                .last()
                .filter(|p| p.unanswered() && p.banner_until.is_some_and(|end| end > now_ms()))
                .cloned()
        })
    }

    fn finish_show(&self, nonce: Uuid, shown: Res<bool>) -> Res<()> {
        if !shown? {
            return Ok(());
        }
        self.change(|items| {
            if let Some(p) = items.iter_mut().find(|p| p.nonce == nonce) {
                p.banner_until = None;
            }
        })
    }

    fn dismiss(&self, nonce: Uuid, scope: &str) -> Res<bool> {
        self.change(|items| {
            let Some(p) = items.iter_mut().find(|p| p.nonce == nonce && p.scope == scope && p.unanswered())
            else {
                return false;
            };
            p.closed = true;
            p.banner_until = None;
            true
        })
    }

    fn choose(&self, nonce: Uuid, rating: Rating, scope: &str) -> Res<bool> {
        self.change(|items| {
            let Some(prompt) = items.iter_mut().find(|p| p.nonce == nonce && p.scope == scope && !p.closed)
            else {
                return false;
            };
            prompt.choice.get_or_insert(rating);
            prompt.banner_until = None;
            true
        })
    }

    fn acknowledge(&self, nonce: Uuid, response: Result<serde_json::Value, crate::ApiError>) -> Res<()> {
        match response {
            Ok(_) => self.close(nonce),
            Err(e) if matches!(e.status(), Some(400 | 403 | 410 | 422)) => self.close(nonce),
            // Finalization can lag behind the gateway close: 404/409 retain the original choice.
            Err(e) => Err(e.to_string()),
        }
    }

    fn close(&self, nonce: Uuid) -> Res<()> {
        self.change(|items| {
            if let Some(prompt) = items.iter_mut().find(|p| p.nonce == nonce) {
                prompt.choice = None;
                prompt.closed = true;
            }
        })
    }
}

pub(crate) fn offer(app: &AppHandle, session: Uuid, scope: String, context: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Some(inbox) = app.try_state::<Inbox>() else { return };
        let current =
            || state.startup_credits.active_revision().is_some() && state.data_cache.context() == context;
        if !current() {
            return;
        }
        let local_login = state.api_tokens().ok().and_then(|tokens| tokens.stored_login_id()).map(|login| {
            let settings = state.settings.lock().unwrap();
            namespace(settings.active_urls().1, &login, settings.profile.as_deref())
        });
        match inbox.offer(session, scope, local_login) {
            Ok(Some(_)) => {
                let _ = app.emit_to("main", FEEDBACK_CHANGED, session);
                notifications_resumed(&app);
            }
            Ok(None) => {}
            Err(error) => tracing::warn!("Saving session feedback prompt: {error}"),
        }
    });
}

async fn send(app: &AppHandle, inbox: &Inbox, prompt: &Prompt) -> Res<()> {
    let state = app.state::<AppState>();
    let context = state.data_cache.context();
    let (origin, profile) = {
        let s = state.settings.lock().unwrap();
        (s.active_urls().1.to_string(), s.profile.clone())
    };
    let tokens = state.api_tokens()?;
    let token = tokens.current().await.map_err(|e| e.to_string())?;
    if namespace(&origin, &token.access_token, profile.as_deref()) != prompt.scope
        || state.data_cache.context() != context
    {
        return Ok(());
    }
    let url = state.fill_url(app, &origin, true).await?;
    if state.data_cache.context() != context {
        return Ok(());
    }
    let client = ApiClient::new(&url, tokens)
        .map_err(|e| e.to_string())?
        .with_profile(profile)
        .with_client(&state.client);
    let path = format!("/sessions/{}/answer-helpfulness", prompt.session);
    let body = serde_json::json!({"rating": prompt.choice});
    inbox.acknowledge(prompt.nonce, client.call("PUT", &path, Some(&body)).await)
}

fn deliver(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let inbox = app.state::<Inbox>();
        let _sending = inbox.sending.lock().await;
        for delay in [0, 2, 10, 60] {
            if delay > 0 {
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
            let Ok(pending) = inbox.change(|items| {
                items.iter().filter(|p| p.choice.is_some() && !p.closed).cloned().collect::<Vec<_>>()
            }) else {
                return;
            };
            let mut retry = false;
            for prompt in pending {
                if send(&app, &inbox, &prompt).await.is_err() {
                    retry = true;
                }
            }
            if !retry {
                return;
            }
        }
        tracing::info!("Pending session feedback will retry on next launch.");
    });
}

async fn owner_context(app: &AppHandle, prompt: &Prompt) -> Res<Option<u64>> {
    let state = app.state::<AppState>();
    let context = state.data_cache.context();
    let (origin, profile) = {
        let settings = state.settings.lock().unwrap();
        (settings.active_urls().1.to_string(), settings.profile.clone())
    };
    let Ok(tokens) = state.api_tokens() else { return Ok(None) };
    // A known local credential can queue feedback while offline. Submission always checks the
    // actual access token. Rotated credentials use the subject of the current token here too.
    let login = tokens.stored_login_id().map(|login| namespace(&origin, &login, profile.as_deref()));
    let same = if login.is_some() && login == prompt.local_login {
        true
    } else {
        let token = tokens.current().await.map_err(|e| e.to_string())?;
        namespace(&origin, &token.access_token, profile.as_deref()) == prompt.scope
    };
    Ok((same && state.data_cache.context() == context).then_some(context))
}

pub(super) async fn act(app: &AppHandle, target: Target, action: Action) -> Res<bool> {
    let Some(inbox) = app.try_state::<Inbox>() else { return Ok(false) };
    let Some(prompt) = inbox.find(target)? else { return Ok(false) };
    let Some(context) = owner_context(app, &prompt).await? else { return Ok(false) };
    if app.state::<AppState>().data_cache.context() != context {
        return Ok(false);
    }
    let changed = match action {
        Action::Pending => return Ok(inbox.find(target)?.is_some_and(|p| p.nonce == prompt.nonce)),
        Action::Choose(rating) => inbox.choose(prompt.nonce, rating, &prompt.scope)?,
        Action::Dismiss => inbox.dismiss(prompt.nonce, &prompt.scope)?,
    };
    if changed {
        let _ = app.emit_to("main", FEEDBACK_CHANGED, prompt.session);
        if matches!(action, Action::Choose(_)) {
            deliver(app.clone());
        }
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = calendar_reminders::remove_feedback(&app, &prompt.tag()) {
                tracing::warn!("Removing session feedback notification: {error}");
            }
        });
    }
    Ok(changed)
}

async fn record_action(app: AppHandle, nonce: Uuid, rating: Rating) {
    if let Err(error) = act(&app, Target::Nonce(nonce), Action::Choose(rating)).await {
        tracing::warn!("Recording session feedback: {error}");
    }
}

pub(crate) fn silence_banner(app: &AppHandle) {
    if let Err(error) = calendar_reminders::hide_feedback(app) {
        tracing::warn!("Hiding session feedback banner: {error}");
    }
}

pub(crate) fn notifications_resumed(app: &AppHandle) {
    if let Some(inbox) = app.try_state::<Inbox>() {
        inbox.banner_wake.notify_one();
    }
}

async fn show_newest(app: &AppHandle) -> Res<()> {
    if crate::session_notifications_blocked(app) {
        return Ok(());
    }
    let inbox = app.state::<Inbox>();
    let Some(prompt) = inbox.next_banner()? else { return Ok(()) };
    let Some(context) = owner_context(app, &prompt).await? else { return Ok(()) };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let inbox = app.state::<Inbox>();
        let state = app.state::<AppState>();
        let xml = toast_xml(prompt.nonce, &app.path().resource_dir().map_err(|e| e.to_string())?)?;
        let current = || {
            state.data_cache.context() == context
                && state.startup_credits.active_revision().is_some()
                && inbox.next_banner().is_ok_and(|p| p.is_some_and(|p| p.nonce == prompt.nonce))
        };
        let shown = calendar_reminders::show_feedback(&app, &xml, &prompt.tag(), prompt.expires, current);
        inbox.finish_show(prompt.nonce, shown)
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn banner_worker(app: AppHandle) {
    let inbox = app.state::<Inbox>();
    let delays = [2, 10, 60];
    let mut attempt = 0;
    loop {
        if attempt == 0 {
            inbox.banner_wake.notified().await;
        } else {
            let _ =
                tokio::time::timeout(Duration::from_secs(delays[attempt - 1]), inbox.banner_wake.notified())
                    .await;
        }
        match show_newest(&app).await {
            Ok(()) => attempt = 0,
            Err(error) => {
                tracing::warn!("Windows session feedback: {error}");
                attempt = if attempt < delays.len() { attempt + 1 } else { 0 };
            }
        }
    }
}

// A second instance can forward an action while the primary instance is still setting up.
static STARTING_ACTIONS: Mutex<Vec<(Uuid, Rating)>> = Mutex::new(Vec::new());

pub(crate) fn activation(app: &AppHandle, args: &[String]) -> bool {
    let [_, flag, uri] = args else { return false };
    if flag != "--background" || !uri.starts_with("coruby-feedback://") {
        return false;
    }
    if let Some((nonce, rating)) = parse_action(uri) {
        let mut waiting = STARTING_ACTIONS.lock().unwrap();
        if app.try_state::<Inbox>().is_some() {
            tauri::async_runtime::spawn(record_action(app.clone(), nonce, rating));
        } else if waiting.len() < 32 {
            waiting.push((nonce, rating));
        }
    }
    true
}

pub(crate) fn clear(app: &AppHandle) {
    if let Some(inbox) = app.try_state::<Inbox>() {
        let _ = inbox.change(|prompts| prompts.clear());
        if let Err(error) = calendar_reminders::clear_feedback(app) {
            tracing::warn!("Clear session feedback notifications: {error}");
        }
    }
}

pub(crate) fn setup(app: &AppHandle) -> Res<()> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.manage(Inbox {
        path: dir.join("feedback-prompts.json"),
        files: Default::default(),
        sending: Default::default(),
        banner_wake: Default::default(),
    });
    for (nonce, rating) in STARTING_ACTIONS.lock().unwrap().drain(..) {
        tauri::async_runtime::spawn(record_action(app.clone(), nonce, rating));
    }
    activation(app, &std::env::args().collect::<Vec<_>>());
    deliver(app.clone());
    tauri::async_runtime::spawn(banner_worker(app.clone()));
    notifications_resumed(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use copilot_client::protocol::{AnswerDelta, Pass};

    fn live(id: Uuid, resumed: bool) -> UiEvent {
        UiEvent::Connection { state: ConnectionState::Live { session_id: id, resumed } }
    }

    fn answer(text: &str) -> UiEvent {
        UiEvent::Server {
            message: ServerMessage::AnswerDelta(AnswerDelta {
                sequence: None,
                sequence_end: None,
                seq: 1,
                question_id: Uuid::new_v4(),
                pass: Pass::Fast,
                text: text.into(),
            }),
        }
    }

    #[test]
    fn prompts_once_for_an_answered_session_after_a_confirmed_end() {
        let session = Uuid::new_v4();
        let mut feedback = Session::default();
        feedback.observe(&live(session, false));
        feedback.observe(&answer("Example answer."));
        feedback.observe(&live(session, true));
        let ended = UiEvent::Stopped { reason: StopReason::Ended };
        assert_eq!(feedback.observe(&ended), Some(session));
        assert_eq!(feedback.observe(&ended), None);
        feedback.observe(&live(session, false));
        feedback.observe(&answer("  "));
        assert_eq!(feedback.observe(&ended), None);
        feedback.observe(&live(session, false));
        feedback.observe(&answer("Text"));
        feedback.observe(&live(Uuid::new_v4(), false));
        assert_eq!(feedback.observe(&ended), None);
        for reason in [StopReason::Replaced, StopReason::EndUnconfirmed, StopReason::RetentionFailed] {
            feedback.observe(&live(session, false));
            feedback.observe(&answer("Text"));
            assert_eq!(feedback.observe(&UiEvent::Stopped { reason }), None);
        }
    }

    #[test]
    fn choice_survives_restart_is_scope_bound_and_disappears_after_delivery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prompts.json");
        let open = || Inbox {
            path: path.clone(),
            files: Default::default(),
            sending: Default::default(),
            banner_wake: Default::default(),
        };
        let session = Uuid::new_v4();
        let prompt =
            open().offer(session, "origin-account-profile".into(), Some("login".into())).unwrap().unwrap();
        assert!(open().offer(session, prompt.scope.clone(), None).unwrap().is_none());
        assert!(!open().choose(prompt.nonce, Rating::Yes, "different-profile").unwrap());
        assert!(!open().choose(Uuid::new_v4(), Rating::No, &prompt.scope).unwrap());
        assert!(open().choose(prompt.nonce, Rating::Partially, &prompt.scope).unwrap());
        open().choose(prompt.nonce, Rating::No, &prompt.scope).unwrap();
        let pending = open().change(|items| items[0].clone()).unwrap();
        assert_eq!((pending.session, pending.choice), (session, Some(Rating::Partially)));
        open().close(prompt.nonce).unwrap();
        assert!(!open().choose(prompt.nonce, Rating::No, &prompt.scope).unwrap());
        assert!(!std::fs::read_to_string(&path).unwrap().contains("partially"));
        open()
            .change(|items| {
                items[0].expires = now_ms() - 1;
            })
            .unwrap();
        assert!(open().change(|items| items.is_empty()).unwrap());
    }

    #[test]
    fn a_vote_arriving_during_finalization_keeps_its_choice_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prompts.json");
        let inbox = Inbox {
            path: path.clone(),
            files: Default::default(),
            sending: Default::default(),
            banner_wake: Default::default(),
        };
        let prompt = inbox.offer(Uuid::new_v4(), "owner".into(), None).unwrap().unwrap();
        inbox.choose(prompt.nonce, Rating::Yes, &prompt.scope).unwrap();
        for status in [404, 409, 503] {
            let response = Err(crate::ApiError::Status { status, detail: "not ready".into() });
            assert!(inbox.acknowledge(prompt.nonce, response).is_err());
            assert_eq!(inbox.change(|items| items[0].choice).unwrap(), Some(Rating::Yes));
        }
        inbox.acknowledge(prompt.nonce, Ok(serde_json::Value::Null)).unwrap();
        assert!(inbox.change(|items| items[0].closed && items[0].choice.is_none()).unwrap());
    }

    #[test]
    fn workspace_and_windows_share_one_choice_and_scope_bound_dismissal() {
        let dir = tempfile::tempdir().unwrap();
        let inbox = Inbox {
            path: dir.path().join("feedback.json"),
            files: Default::default(),
            sending: Default::default(),
            banner_wake: Default::default(),
        };
        let first = inbox.offer(Uuid::new_v4(), "scope".into(), None).unwrap().unwrap();
        let next = inbox.offer(Uuid::new_v4(), "scope".into(), None).unwrap().unwrap();
        assert!(inbox.find(Target::Session(first.session)).unwrap().is_none());
        assert!(inbox.find(Target::Nonce(first.nonce)).unwrap().is_some());
        assert!(!inbox.dismiss(next.nonce, "wrong profile").unwrap());
        assert!(inbox.find(Target::Session(next.session)).unwrap().is_some());
        inbox.choose(next.nonce, Rating::Yes, &next.scope).unwrap();
        assert!(!inbox.dismiss(next.nonce, &next.scope).unwrap());
        assert!(inbox.find(Target::Session(next.session)).unwrap().is_none());
        assert!(inbox.find(Target::Nonce(next.nonce)).unwrap().is_none());
        assert!(inbox.dismiss(first.nonce, &first.scope).unwrap());
        assert!(!inbox.choose(first.nonce, Rating::No, &first.scope).unwrap());
        assert!(inbox.next_banner().unwrap().is_none());
        assert_eq!(inbox.change(|items| items.last().unwrap().choice).unwrap(), Some(Rating::Yes));
    }

    #[test]
    fn only_freshest_undelivered_banner_retries_after_errors_quiet_or_restart() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Inbox {
            path: dir.path().join("feedback.json"),
            files: Default::default(),
            sending: Default::default(),
            banner_wake: Default::default(),
        };
        let first = open().offer(Uuid::new_v4(), "owner".into(), None).unwrap().unwrap();
        assert!(open().finish_show(first.nonce, Err("native Show failed".into())).is_err());
        assert_eq!(open().next_banner().unwrap().unwrap().nonce, first.nonce);
        open().finish_show(first.nonce, Ok(false)).unwrap();
        assert_eq!(open().next_banner().unwrap().unwrap().nonce, first.nonce);
        let second = open().offer(Uuid::new_v4(), "owner".into(), None).unwrap().unwrap();
        assert_eq!(open().next_banner().unwrap().unwrap().nonce, second.nonce);
        open().finish_show(first.nonce, Ok(true)).unwrap();
        assert_eq!(open().next_banner().unwrap().unwrap().nonce, second.nonce);
        open().finish_show(second.nonce, Ok(true)).unwrap();
        assert!(open().next_banner().unwrap().is_none());
        assert!(open().find(Target::Session(second.session)).unwrap().is_some());
        // A receipt created by the previous release already describes a delivered banner.
        let bytes = std::fs::read(open().path).unwrap();
        assert!(!std::str::from_utf8(&bytes).unwrap().contains("banner_until"));
        assert!(open().next_banner().unwrap().is_none());
        let third = open().offer(Uuid::new_v4(), "owner".into(), None).unwrap().unwrap();
        open().change(|items| items.last_mut().unwrap().banner_until = Some(now_ms() - 1)).unwrap();
        assert!(open().next_banner().unwrap().is_none());
        assert!(open().find(Target::Session(third.session)).unwrap().is_some());
    }

    #[test]
    fn windows_accepts_the_three_session_bound_protocol_actions() {
        use windows::Win32::System::Com::{CoDecrementMTAUsage, CoIncrementMTAUsage};
        use windows::{
            Data::Xml::Dom::{XmlDocument, XmlElement},
            UI::Notifications::ToastNotification,
            core::{HSTRING, Interface},
        };
        let lease = unsafe { CoIncrementMTAUsage() }.unwrap();
        let nonce = Uuid::new_v4();
        let dir = tempfile::tempdir().unwrap();
        let fixture = dir.path().join("CoRuby & feedback");
        let icons = Path::new("icons").join("feedback");
        std::fs::create_dir_all(fixture.join(&icons)).unwrap();
        for name in ["yes.png", "partially.png", "no.png"] {
            let path = icons.join(name);
            std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join(&path), fixture.join(path)).unwrap();
        }
        let doc = XmlDocument::new().unwrap();
        doc.LoadXml(&HSTRING::from(toast_xml(nonce, &fixture).unwrap())).unwrap();
        let toast = ToastNotification::CreateToastNotification(&doc).unwrap();
        let actions = toast.Content().unwrap().GetElementsByTagName(&HSTRING::from("action")).unwrap();
        assert_eq!(actions.Length().unwrap(), 3);
        for (i, (rating, label)) in
            [(Rating::Yes, "Yes"), (Rating::Partially, "Partially"), (Rating::No, "No")]
                .into_iter()
                .enumerate()
        {
            let button: XmlElement = actions.Item(i as u32).unwrap().cast().unwrap();
            let attribute = |name| button.GetAttribute(&HSTRING::from(name)).unwrap().to_string();
            assert_eq!(attribute("content"), label);
            assert_eq!(attribute("hint-toolTip"), label);
            let icon = Url::parse(&attribute("imageUri")).unwrap().to_file_path().unwrap();
            assert_eq!(icon, fixture.join(&icons).join(format!("{}.png", rating.slug())));
            let image = image::open(icon).unwrap().to_rgba8();
            assert_eq!(image.dimensions(), (32, 32));
            assert!(image.pixels().any(|x| x[3] == 0));
            assert!(image.pixels().any(|x| x.0 == [255, 255, 255, 255]));
            assert_eq!(attribute("activationType"), "protocol");
            assert_eq!(parse_action(&attribute("arguments")), Some((nonce, rating)));
        }
        for value in ["invalid", "yes?user=other", "yes/no", "../yes"] {
            assert!(parse_action(&format!("{PREFIX}{nonce}/{value}")).is_none());
        }
        assert!(parse_action(&format!("{PREFIX}invalid/yes")).is_none());
        assert!(parse_action(&format!("https://invalid/{nonce}/yes")).is_none());
        unsafe { CoDecrementMTAUsage(lease) }.unwrap();
    }
}
