//! Same-device Project AI jobs. No relay or disk I/O is used for delivery.

use super::agent::{self, AgentQuestion, AgentSettings, AnswerMode, HistoryEntry};
use super::approvals::{ApprovalRequest, Decision, WorkApprovals};
use super::usage::{Progress, Publisher, Usage};
use super::{resolve_project_agent, revision, validated_local};
use crate::AppState;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout, timeout_at};
use uuid::Uuid;

const MAX_JOBS: usize = 64;
const MAX_PENDING: usize = 8;
const QUEUE_LIFETIME: Duration = Duration::from_secs(300);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(110);
const WATCH_TIMEOUT: Duration = Duration::from_secs(12);
const CHANGED: &str = "This project connection changed. Open the current project and try again.";
const PARENT_UNAVAILABLE: &str = "The previous answer is no longer available on this computer.";

#[derive(Clone, Default, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct LocalOptions {
    #[serde(default)]
    answer_mode: AnswerMode,
    #[serde(default)]
    agent_id: Option<String>,
    // Omitted inherits the pairing default. Explicit null selects the provider default.
    #[serde(default, deserialize_with = "explicit_choice")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "explicit_choice")]
    effort: Option<Option<String>>,
    #[serde(default)]
    parent_id: Option<Uuid>,
    #[serde(default)]
    history: Vec<Exchange>,
    #[serde(default)]
    context_summary: Option<String>,
    #[serde(default)]
    meeting_context: Option<String>,
}

impl LocalOptions {
    fn settings(&self, defaults: AgentSettings) -> AgentSettings {
        AgentSettings {
            model: self.model.clone().unwrap_or(defaults.model),
            effort: self.effort.clone().unwrap_or(defaults.effort),
        }
    }
}

fn explicit_choice<'de, D: Deserializer<'de>>(input: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(input).map(Some)
}

#[derive(Clone, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct Exchange {
    question: String,
    answer: String,
}

#[derive(Clone, Copy, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Queued,
    Running,
    Completed,
    Failed,
    Expired,
}

#[derive(Clone, Serialize)]
pub(crate) struct LocalSnapshot {
    id: Uuid,
    status: Status,
    partial_answer: Option<String>,
    answer: Option<String>,
    error: Option<String>,
    usage: Option<Usage>,
    pending_approval: Option<ApprovalRequest>,
    #[serde(skip)]
    decision: Option<(Uuid, Decision)>,
    #[serde(flatten)]
    settings: AgentSettings,
    revision: String,
}

impl LocalSnapshot {
    fn active(&self) -> bool {
        matches!(self.status, Status::Queued | Status::Running)
    }

    fn update_progress(&mut self, progress: &Progress) -> bool {
        let mut changed = false;
        if !progress.text.is_empty() && self.partial_answer.as_deref() != Some(&progress.text) {
            self.partial_answer = Some(progress.text.chars().take(16_000).collect());
            changed = true;
        }
        if !progress.usage.is_empty() && self.usage.as_ref() != Some(&progress.usage) {
            self.usage = Some(progress.usage.clone());
            changed = true;
        }
        if changed {
            self.revision = Uuid::new_v4().to_string();
        }
        changed
    }
}

// A task panic must not leave a live meeting queued behind a permanently running job.
struct ActiveRun(watch::Sender<LocalSnapshot>);

impl Drop for ActiveRun {
    fn drop(&mut self) {
        self.0.send_if_modified(|s| {
            if !s.active() {
                return false;
            }
            s.status = Status::Failed;
            s.pending_approval = None;
            s.error = Some("The local project agent stopped before returning an answer.".into());
            s.revision = Uuid::new_v4().to_string();
            true
        });
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct Binding {
    login_revision: u64,
    connector: Uuid,
}

struct Record {
    binding: Binding,
    question: String,
    options: LocalOptions,
    meeting_digest: Option<[u8; 32]>,
    history: Vec<Exchange>,
    state: watch::Receiver<LocalSnapshot>,
    decisions: watch::Sender<LocalSnapshot>,
    task: JoinHandle<()>,
}

impl Drop for Record {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct ProjectQueue {
    checks: watch::Sender<()>,
    gate: Arc<Semaphore>,
}

impl Default for ProjectQueue {
    fn default() -> Self {
        Self { checks: watch::channel(()).0, gate: Arc::new(Semaphore::new(1)) }
    }
}

#[derive(Default)]
struct Ledger {
    projects: HashMap<Uuid, ProjectQueue>,
    records: VecDeque<Record>,
}

impl Ledger {
    fn find(&self, binding: Binding, id: Uuid) -> Option<&Record> {
        self.records.iter().find(|record| record.binding == binding && record.state.borrow().id == id)
    }

    fn project(&mut self, connector: Uuid) -> &ProjectQueue {
        self.projects
            .retain(|_, queue| queue.checks.receiver_count() > 0 || Arc::strong_count(&queue.gate) > 1);
        self.projects.entry(connector).or_default()
    }

    // A disconnect closes only the permission checks in flight for the same grant.
    fn watch_grant(&mut self, connector: Uuid) -> watch::Receiver<()> {
        self.project(connector).checks.subscribe()
    }

    fn cancel_project(&mut self, connector: Uuid) {
        if let Some(project) = self.projects.remove(&connector) {
            project.gate.close();
        }
        self.records.retain(|record| record.binding.connector != connector);
    }

    fn clear(&mut self) {
        for (_, project) in self.projects.drain() {
            project.gate.close();
        }
        self.records.clear();
    }

    fn start<F, Fut>(
        &mut self,
        binding: Binding,
        id: Uuid,
        question: String,
        mut options: LocalOptions,
        settings: AgentSettings,
        answer: F,
    ) -> Result<LocalSnapshot, String>
    where
        F: FnOnce(AgentQuestion, Publisher, WorkApprovals) -> Fut + Send + 'static,
        Fut: Future<Output = Result<String, String>> + Send + 'static,
    {
        let meeting_context = options.meeting_context.take();
        super::meeting_context::validate(meeting_context.as_deref(), options.answer_mode)?;
        // Keep only an idempotency digest after dispatch; this record outlives the turn for follow-ups.
        let meeting_digest = meeting_context.as_ref().map(|s| Sha256::digest(s.as_bytes()).into());
        if let Some(old) = self.find(binding, id) {
            if old.question != question || old.options != options || old.meeting_digest != meeting_digest {
                return Err("This question ID is already in use on this computer.".into());
            }
            return Ok(old.state.borrow().clone());
        }
        if question.trim().is_empty() || question.chars().count() > 4000 {
            return Err("The question is empty or too long.".into());
        }
        agent::validate_context_summary(options.context_summary.as_deref())?;
        if options.context_summary.is_some() && options.parent_id.is_none() {
            return Err("A conversation summary needs a previous answer.".into());
        }
        if options.history.len() > 3
            || options.history.iter().any(|e| {
                e.question.trim().is_empty()
                    || e.question.chars().count() > 500
                    || e.answer.trim().is_empty()
                    || e.answer.chars().count() > 1500
            })
        {
            return Err("The follow-up context is empty or too long.".into());
        }
        let history = if let Some(parent) = options.parent_id {
            let prior = self.find(binding, parent).ok_or(PARENT_UNAVAILABLE)?;
            let state = prior.state.borrow();
            let previous = state
                .answer
                .as_deref()
                .filter(|_| state.status == Status::Completed)
                .ok_or(PARENT_UNAVAILABLE)?;
            let mut entries = prior.history.clone();
            if entries.len() == 3 {
                entries.remove(0);
            }
            entries.push(Exchange {
                question: prior.question.chars().take(500).collect(),
                answer: previous.chars().take(1500).collect(),
            });
            entries
        } else {
            options.history.clone()
        };
        if self.records.iter().filter(|r| r.state.borrow().active()).count() >= MAX_PENDING {
            return Err("This computer already has eight questions waiting.".into());
        }
        if self.records.len() >= MAX_JOBS {
            let i = self
                .records
                .iter()
                .position(|r| !r.state.borrow().active())
                .ok_or("The local project queue is full.")?;
            self.records.remove(i);
        }
        let request = AgentQuestion {
            question: question.clone(),
            answer_mode: options.answer_mode,
            history: history
                .iter()
                .map(|e| HistoryEntry { question: e.question.clone(), answer: e.answer.clone() })
                .collect(),
            context_summary: options.context_summary.clone(),
            meeting_context,
            settings: settings.clone(),
        };
        let snapshot = LocalSnapshot {
            id,
            status: Status::Queued,
            answer: None,
            error: None,
            partial_answer: None,
            usage: None,
            pending_approval: None,
            decision: None,
            settings,
            revision: Uuid::new_v4().to_string(),
        };
        let (send, state) = watch::channel(snapshot.clone());
        let decisions = send.clone();
        let gate = self.project(binding.connector).gate.clone();
        let deadline = Instant::now() + QUEUE_LIFETIME;
        let task = tokio::spawn(async move {
            let _interrupted = ActiveRun(send.clone());
            let Ok(Ok(_permit)) = timeout_at(deadline, gate.acquire()).await else {
                send.send_modify(|s| {
                    s.status = Status::Expired;
                    s.revision = Uuid::new_v4().to_string();
                });
                return;
            };
            send.send_modify(|s| {
                s.status = Status::Running;
                s.revision = Uuid::new_v4().to_string();
            });
            let (publish, mut progress) = watch::channel(Progress::default());
            let approvals = local_approvals(send.clone());
            let result = timeout_at(
                deadline.min(Instant::now() + ANSWER_TIMEOUT),
                answer(request, publish, approvals),
            );
            tokio::pin!(result);
            let mut listening = true;
            let outcome = loop {
                tokio::select! {
                    biased;
                    outcome = &mut result => break outcome.unwrap_or_else(|_|
                        Err("The local agent timed out. Try a narrower question.".into())),
                    change = progress.changed(), if listening => {
                        listening = change.is_ok();
                        if listening {
                            send.send_if_modified(|state| state.update_progress(&progress.borrow_and_update()));
                        }
                    }
                }
            };
            send.send_modify(|state| {
                state.pending_approval = None;
                state.update_progress(&progress.borrow());
                match outcome {
                    Ok(answer) => {
                        state.status = Status::Completed;
                        state.answer = Some(answer.chars().take(16_000).collect());
                        state.partial_answer = None;
                    }
                    Err(error) => {
                        state.status = Status::Failed;
                        state.error = Some(error.chars().take(1000).collect());
                    }
                }
                state.revision = Uuid::new_v4().to_string();
            });
        });
        self.records.push_back(Record {
            binding,
            question,
            options,
            meeting_digest,
            history,
            state,
            decisions,
            task,
        });
        Ok(snapshot)
    }
}

struct PendingRead(watch::Sender<LocalSnapshot>, Uuid);
impl Drop for PendingRead {
    fn drop(&mut self) {
        self.0.send_if_modified(|s| {
            if s.pending_approval.as_ref().map(|p| p.approval_id) != Some(self.1) {
                return false;
            }
            s.pending_approval = None;
            s.revision = Uuid::new_v4().to_string();
            true
        });
    }
}

fn local_approvals(send: watch::Sender<LocalSnapshot>) -> WorkApprovals {
    WorkApprovals::new(move |request| {
        let send = send.clone();
        async move {
            let id = request.approval_id;
            let mut state = send.subscribe();
            if !send.send_if_modified(|s| {
                if s.status != Status::Running || s.pending_approval.is_some() {
                    return false;
                }
                s.pending_approval = Some(request);
                s.revision = Uuid::new_v4().to_string();
                true
            }) {
                return false;
            }
            let _cleanup = PendingRead(send, id);
            state
                .wait_for(|s| !s.active() || s.decision.is_some_and(|(request, _)| request == id))
                .await
                .is_ok_and(|s| s.status == Status::Running && s.decision == Some((id, Decision::Allow)))
        }
    })
}

fn decide(record: &Record, id: Uuid, decision: Decision) -> Result<(), String> {
    let mut accepted = false;
    record.decisions.send_if_modified(|s| {
        if s.decision == Some((id, decision)) {
            accepted = true;
            return false;
        }
        if s.status != Status::Running || s.pending_approval.as_ref().map(|p| p.approval_id) != Some(id) {
            return false;
        }
        s.pending_approval = None;
        s.decision = Some((id, decision));
        s.revision = Uuid::new_v4().to_string();
        accepted = true;
        true
    });
    if accepted { Ok(()) } else { Err("This access request is no longer pending.".into()) }
}

#[derive(Default)]
pub(crate) struct LocalJobs(Mutex<Ledger>);

pub(super) fn cancel(app: &AppHandle) {
    if let Some(jobs) = app.try_state::<LocalJobs>() {
        jobs.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

pub(super) fn cancel_project(app: &AppHandle, connector: Uuid) {
    if let Some(jobs) = app.try_state::<LocalJobs>() {
        jobs.0.lock().unwrap_or_else(|e| e.into_inner()).cancel_project(connector);
    }
}

fn check_window(window: &WebviewWindow) -> Result<(), String> {
    if matches!(window.label(), "main" | "overlay") {
        Ok(())
    } else {
        Err("Project AI is available in the meeting and main windows.".into())
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn work_connector_local_ask(
    window: WebviewWindow,
    app: AppHandle,
    account: State<'_, AppState>,
    jobs: State<'_, LocalJobs>,
    account_scope: String,
    connector_id: Uuid,
    question_id: Uuid,
    question: String,
    options: Option<LocalOptions>,
) -> Result<LocalSnapshot, String> {
    check_window(&window)?;
    let expected = revision(&account, Some(&account_scope))?;
    let permission = jobs.0.lock().unwrap_or_else(|e| e.into_inner()).watch_grant(connector_id);
    let (grant, sources) = validated_local(&app, &account, expected, connector_id).await?;
    let options = options.unwrap_or_default();
    let fallback = grant.agent_profile_id.as_deref().unwrap_or_else(|| grant.provider.name());
    let settings = if grant.computer_owned && options.agent_id.as_deref().is_some_and(|id| id != fallback) {
        options.settings(AgentSettings::default())
    } else {
        let settings = options.settings(grant.settings.clone());
        settings.validate(grant.provider)?;
        settings
    };
    let requested_agent = options.agent_id.clone();
    let binding = Binding { login_revision: expected, connector: connector_id };
    account.startup_credits.with_login(|active| {
        let mut ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        if permission.has_changed().is_err() || active != Some(expected) {
            return Err(CHANGED.into());
        }
        ledger.start(
            binding,
            question_id,
            question,
            options,
            settings,
            move |request, publish, approvals| async move {
                let (folder, profile) = tokio::task::spawn_blocking(move || {
                    let profile = resolve_project_agent(&app, &grant, requested_agent.as_deref())?;
                    Ok::<_, String>((grant.project_path, profile))
                })
                .await
                .map_err(|_| "Couldn't read the registered project agent.")??;
                let approvals = approvals.for_registration(profile.launch_pin.as_deref());
                super::workspace_tools::with_access(sources.for_profile(&profile), |access| {
                    agent::answer(
                        profile.provider,
                        folder,
                        request,
                        publish,
                        profile.launch,
                        profile.behavior,
                        access,
                        approvals,
                    )
                })
                .await
            },
        )
    })
}

async fn get(
    mut state: watch::Receiver<LocalSnapshot>,
    after: Option<String>,
) -> Result<LocalSnapshot, String> {
    let should_wait = {
        let current = state.borrow_and_update();
        current.active() && after.as_deref() == Some(current.revision.as_str())
    };
    if should_wait && let Ok(Err(_)) = timeout(WATCH_TIMEOUT, state.changed()).await {
        return Err(CHANGED.into());
    }
    Ok(state.borrow().clone())
}

#[tauri::command]
pub(crate) async fn work_connector_local_get(
    window: WebviewWindow,
    account: State<'_, AppState>,
    jobs: State<'_, LocalJobs>,
    account_scope: String,
    connector_id: Uuid,
    question_id: Uuid,
    after: Option<String>,
) -> Result<LocalSnapshot, String> {
    check_window(&window)?;
    let login_revision = revision(&account, Some(&account_scope))?;
    let binding = Binding { login_revision, connector: connector_id };
    let (permission, channel) = {
        let mut ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        let channel = ledger
            .find(binding, question_id)
            .ok_or("This local project question is no longer available.")?
            .state
            .clone();
        (ledger.watch_grant(connector_id), channel)
    };
    let result = get(channel, after).await?;
    account.startup_credits.with_login(|active| {
        if permission.has_changed().is_err() || active != Some(login_revision) {
            return Err(CHANGED.into());
        }
        Ok(result)
    })
}

#[cfg(test)]
#[path = "direct_test.rs"]
mod tests;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) fn work_connector_local_decide(
    window: WebviewWindow,
    account: State<'_, AppState>,
    jobs: State<'_, LocalJobs>,
    account_scope: String,
    connector_id: Uuid,
    question_id: Uuid,
    approval_id: Uuid,
    decision: Decision,
) -> Result<(), String> {
    check_window(&window)?;
    let login_revision = revision(&account, Some(&account_scope))?;
    account.startup_credits.with_login(|active| {
        if active != Some(login_revision) {
            return Err(CHANGED.into());
        }
        let ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        let record =
            ledger.find(Binding { login_revision, connector: connector_id }, question_id).ok_or(CHANGED)?;
        decide(record, approval_id, decision)
    })
}
