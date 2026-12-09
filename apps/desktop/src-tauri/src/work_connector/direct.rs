//! Same-device Project AI jobs. No relay or disk I/O is used for delivery.

use super::agent::{self, AgentQuestion, AgentSettings, HistoryEntry};
use super::approvals::{ApprovalRequest, Decision, WorkApprovals};
use super::usage::{Progress, Publisher, Usage};
use super::{profile_reader, revision, validated_local};
use crate::AppState;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::VecDeque;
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

struct Ledger {
    epoch: u64,
    records: VecDeque<Record>,
    gate: Arc<Semaphore>,
}

impl Default for Ledger {
    fn default() -> Self {
        Self { epoch: 0, records: VecDeque::new(), gate: Arc::new(Semaphore::new(1)) }
    }
}

impl Ledger {
    fn find(&self, binding: Binding, id: Uuid) -> Option<&Record> {
        self.records.iter().find(|record| record.binding == binding && record.state.borrow().id == id)
    }

    fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.gate.close();
        self.records.clear();
        self.gate = Arc::new(Semaphore::new(1));
    }

    fn start<F, Fut>(
        &mut self,
        binding: Binding,
        id: Uuid,
        question: String,
        options: LocalOptions,
        settings: AgentSettings,
        answer: F,
    ) -> Result<LocalSnapshot, String>
    where
        F: FnOnce(AgentQuestion, Publisher, WorkApprovals) -> Fut + Send + 'static,
        Fut: Future<Output = Result<String, String>> + Send + 'static,
    {
        if let Some(old) = self.find(binding, id) {
            if old.question != question || old.options != options {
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
            history: history
                .iter()
                .map(|e| HistoryEntry { question: e.question.clone(), answer: e.answer.clone() })
                .collect(),
            context_summary: options.context_summary.clone(),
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
        let gate = self.gate.clone();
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
        self.records.push_back(Record { binding, question, options, history, state, decisions, task });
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
    let epoch = jobs.0.lock().unwrap_or_else(|e| e.into_inner()).epoch;
    let (grant, access) = validated_local(&app, &account, expected).await?;
    if grant.id != connector_id {
        return Err(CHANGED.into());
    }
    let options = options.unwrap_or_default();
    let settings = options.settings(grant.settings);
    settings.validate(grant.provider)?;
    let profile = grant.agent_profile_id.unwrap_or_else(|| grant.provider.name().into());
    let binding = Binding { login_revision: expected, connector: connector_id };
    account.startup_credits.with_login(|active| {
        let mut ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        if ledger.epoch != epoch || active != Some(expected) {
            return Err(CHANGED.into());
        }
        ledger.start(
            binding,
            question_id,
            question,
            options,
            settings,
            move |request, publish, approvals| async move {
                let provider = grant.provider;
                let (launch, behavior) = tokio::task::spawn_blocking(move || {
                    profile_reader(app)(&profile, provider, grant.launch_pin.as_deref())
                })
                .await
                .map_err(|_| "Couldn't read the registered project agent.")??;
                super::workspace_tools::with_access(access, |sources| {
                    agent::answer(
                        provider,
                        grant.project_path,
                        request,
                        publish,
                        launch,
                        behavior,
                        sources,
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
    let (epoch, channel) = {
        let ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        let record =
            ledger.find(binding, question_id).ok_or("This local project question is no longer available.")?;
        (ledger.epoch, record.state.clone())
    };
    let result = get(channel, after).await?;
    account.startup_credits.with_login(|active| {
        let ledger = jobs.0.lock().unwrap_or_else(|e| e.into_inner());
        if ledger.epoch != epoch || active != Some(login_revision) {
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
