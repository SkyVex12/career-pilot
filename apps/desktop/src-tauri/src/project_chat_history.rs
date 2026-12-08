//! Meeting and standalone Project AI history lives alongside this profile's recordings.
//! Each turn is an atomic, independently replaceable file. The work connector never opens this store.
use crate::{
    AppState, Res, WorkspaceRequestScope, check_request_scope,
    local_recording::{self, RecordingStore, is_real_directory},
};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Reverse,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use uuid::Uuid;

const PREFERENCE: &str = "project-ai-history-destination.json";
const CHANGED: &str = "local-project-chat-changed";
const MAX_BYTES: u64 = 160 * 1024;
const MAX_TURNS: usize = 1024;
const MEETING: &str = "project-ai";
const STANDALONE: &str = "project-ai-standalone";
const DELETED: &str = "deleted-through-ms";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    Meeting,
    User,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Queued,
    Running,
    Completed,
    Failed,
    Expired,
}

impl Status {
    fn phase(self) -> u8 {
        match self {
            Self::Queued => 0,
            Self::Running => 1,
            Self::Completed | Self::Failed | Self::Expired => 2,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedTurn {
    connector_id: Uuid,
    turn_id: Uuid,
    job_id: Uuid,
    attempt: u32,
    revision: u64,
    writer: Uuid,
    started_at: u64,
    source: Source,
    agent: String,
    project: String,
    question: String,
    status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}
impl SavedTurn {
    fn valid(&self) -> bool {
        self.started_at > 0 && self.started_at <= 8_640_000_000_000_000 // JavaScript date range
            && !self.question.trim().is_empty() && self.question.chars().count() <= 4000
            && self.agent.len() <= 512 && self.project.len() <= 512
            && self.answer.as_ref().is_none_or(|s| s.chars().count() <= 16000)
            && self.error.as_ref().is_none_or(|s| s.chars().count() <= 4000)
            && self.model.as_ref().is_none_or(|s| s.len() <= 256) && self.effort.as_ref().is_none_or(|s| s.len() <= 64)
    }
    fn accepts(&self, next: &Self) -> bool {
        if self.attempt != next.attempt {
            return next.attempt > self.attempt;
        }
        if self.job_id != next.job_id {
            return false;
        }
        if self.status == Status::Completed && next.status != Status::Completed {
            return false;
        }
        let phase = self.status.phase();
        if phase != next.status.phase() {
            return next.status.phase() > phase;
        }
        if self.status == Status::Running
            && next.answer.as_ref().map_or(0, String::len) < self.answer.as_ref().map_or(0, String::len)
        {
            return false;
        }
        (next.revision, next.writer) > (self.revision, self.writer)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Group {
    session_id: Uuid,
    standalone: bool,
    project: String,
    question: String,
    started_at: u64,
    updated_at: u64,
    count: usize,
}
#[derive(Clone)]
struct ProfileFolder {
    revision: u64,
    profile: Option<String>,
    origin: String,
    dir: PathBuf,
}
#[derive(Default)]
pub(crate) struct ChatStore(Mutex<Option<ProfileFolder>>);

fn io_error(e: io::Error) -> String {
    format!("Could not access local Project AI history: {e}")
}
fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn directory(path: &Path, create: bool) -> Res<bool> {
    if create {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.recursive(false).create(path)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(io_error(e));
        }
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if is_real_directory(&meta) => Ok(true),
        Ok(_) => Err("Invalid local Project AI history directory.".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io_error(e)),
    }
}

fn read_bounded(path: &Path, limit: u64) -> Res<Option<Vec<u8>>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("Invalid local Project AI history file.".into());
        }
    }
    if !meta.is_file() || meta.len() > limit {
        return Err("Invalid local Project AI history file.".into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path).map_err(io_error)?.take(limit + 1).read_to_end(&mut bytes).map_err(io_error)?;
    if bytes.len() as u64 > limit {
        return Err("Local Project AI history file is too large.".into());
    }
    Ok(Some(bytes))
}

fn replace(path: &Path, data: &[u8]) -> Res<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(io_error)?;
    file.write_all(data).and_then(|_| file.as_file().sync_all()).map_err(io_error)?;
    file.persist(path).map_err(|e| io_error(e.error))?;
    Ok(())
}

fn read_turn(path: &Path) -> Res<SavedTurn> {
    let raw = read_bounded(path, MAX_BYTES)?.ok_or("Saved Project AI question no longer exists.")?;
    let turn: SavedTurn =
        serde_json::from_slice(&raw).map_err(|_| "Could not read the saved Project AI question.")?;
    if !turn.valid() {
        return Err("Saved Project AI question is invalid.".into());
    }
    Ok(turn)
}

fn cutoff(dir: &Path) -> Res<u64> {
    let Some(raw) = read_bounded(&dir.join(DELETED), 24)? else {
        return Ok(0);
    };
    std::str::from_utf8(&raw)
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or("Invalid local chat deletion marker.".into())
}

#[derive(Clone)]
struct Entry {
    path: PathBuf,
    started: u64,
    connector: Uuid,
    id: Uuid,
    updated: u64,
}

fn entries(dir: &Path) -> Res<Vec<Entry>> {
    let mut turns = vec![];
    for item in fs::read_dir(dir).map_err(io_error)? {
        let item = item.map_err(io_error)?;
        let name = item.file_name();
        let Some((timestamp, ids)) =
            name.to_str().and_then(|s| s.strip_suffix(".json")).and_then(|s| s.split_once('-'))
        else {
            continue;
        };
        let Some((connector, id)) = ids.split_once('-') else {
            continue;
        };
        let (Ok(started), Ok(connector), Ok(id)) =
            (u64::from_str_radix(timestamp, 16), Uuid::parse_str(connector), Uuid::parse_str(id))
        else {
            continue;
        };
        if timestamp.len() != 16 || !item.file_type().map_err(io_error)?.is_file() {
            continue;
        }
        if turns.len() >= MAX_TURNS {
            return Err("This Project AI chat exceeds its local storage limit.".into());
        }
        let updated = millis(item.metadata().map_err(io_error)?.modified().unwrap_or(UNIX_EPOCH));
        turns.push(Entry { path: item.path(), started, connector, id, updated });
    }
    Ok(turns)
}

fn group_dir(profile: &Path, session: Uuid) -> Res<Option<(PathBuf, bool)>> {
    let base = profile.join(session.to_string());
    if !directory(&base, false)? {
        return Ok(None);
    }
    for (name, standalone) in [(MEETING, false), (STANDALONE, true)] {
        let dir = base.join(name);
        if directory(&dir, false)? {
            return Ok(Some((dir, standalone)));
        }
    }
    Ok(None)
}

fn save(profile: &Path, session: Uuid, standalone: bool, mut turn: SavedTurn) -> Res<bool> {
    if !turn.valid() {
        return Err("Invalid Project AI question.".into());
    }
    let dir = match group_dir(profile, session)? {
        Some((_, kind)) if kind != standalone => {
            return Err("The local conversation has a different type.".into());
        }
        Some((dir, _)) => dir,
        None => {
            let base = profile.join(session.to_string());
            directory(&base, true)?;
            let dir = base.join(if standalone { STANDALONE } else { MEETING });
            directory(&dir, true)?;
            dir
        }
    };
    let through = cutoff(&dir)?;
    if turn.started_at <= through {
        return Ok(false);
    }
    let filename =
        format!("{:016x}-{}-{}.json", turn.started_at, turn.connector_id.simple(), turn.turn_id.simple());
    let mut path = dir.join(filename);
    // Ordinary streamed updates go directly to one file. On a new turn or a
    // reopened window, find the existing logical key even if the local clock differs.
    if !path.try_exists().map_err(io_error)? {
        let all = entries(&dir)?;
        if let Some(old) = all.iter().find(|e| (e.connector, e.id) == (turn.connector_id, turn.turn_id)) {
            if old.started <= through {
                return Ok(false);
            }
            path = old.path.clone();
            turn.started_at = old.started;
        } else if all.len() >= MAX_TURNS {
            return Err("This Project AI chat has reached its local storage limit.".into());
        }
    }
    if path.try_exists().map_err(io_error)? {
        let old = read_turn(&path)?;
        if !old.accepts(&turn) {
            return Ok(false);
        }
        if old.job_id == turn.job_id && turn.status == Status::Failed && turn.answer.is_none() {
            turn.answer = old.answer;
        }
    }
    let bytes = serde_json::to_vec(&turn).map_err(|_| "Could not encode the Project AI question.")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Project AI question is too large to save.".into());
    }
    replace(&path, &bytes)?;
    Ok(true)
}

fn list(profile: &Path, session: Uuid) -> Res<Vec<SavedTurn>> {
    let Some((dir, _)) = group_dir(profile, session)? else {
        return Ok(vec![]);
    };
    let through = cutoff(&dir)?;
    let mut items = entries(&dir)?;
    items.retain(|i| i.started > through);
    items.sort_by_key(|i| (i.started, i.connector, i.id));
    items.into_iter().map(|e| read_turn(&e.path)).collect()
}

fn groups(profile: &Path) -> Res<Vec<Group>> {
    let mut groups = vec![];
    for dir in fs::read_dir(profile).map_err(io_error)? {
        let dir = dir.map_err(io_error)?;
        let Some(id) = dir.file_name().to_str().and_then(|s| Uuid::parse_str(s).ok()) else {
            continue;
        };
        let Some((path, standalone)) = group_dir(profile, id)? else {
            continue;
        };
        let through = cutoff(&path)?;
        let mut items = entries(&path)?;
        items.retain(|i| i.started > through);
        let Some(first) = items.iter().min_by_key(|i| (i.started, i.connector, i.id)) else {
            continue;
        };
        let turn = read_turn(&first.path)?;
        groups.push(Group {
            session_id: id,
            standalone,
            project: turn.project,
            question: turn.question,
            started_at: turn.started_at,
            updated_at: items.iter().map(|e| e.updated).max().unwrap_or(turn.started_at),
            count: items.len(),
        });
    }
    groups.sort_by_key(|g| (Reverse(g.updated_at), g.session_id));
    Ok(groups)
}

fn delete(profile: &Path, session: Uuid) -> Res<bool> {
    let Some((dir, _)) = group_dir(profile, session)? else {
        return Ok(false);
    };
    let items = entries(&dir)?;
    // Queued IPC callbacks and an overlay finishing a stream may arrive after deletion.
    let through =
        cutoff(&dir)?.max(millis(SystemTime::now())).max(items.iter().map(|i| i.started).max().unwrap_or(0));
    replace(&dir.join(DELETED), through.to_string().as_bytes())?;
    for item in items {
        fs::remove_file(item.path).map_err(io_error)?;
    }
    Ok(true)
}

impl WorkspaceRequestScope {
    fn chat_origin(&self, state: &AppState, revision: u64) -> Res<String> {
        state.startup_credits.with_login(|current| {
            let settings = state.settings.lock().unwrap();
            check_request_scope(
                current,
                revision,
                settings.profile.as_deref(),
                Some(self.profile.as_deref()),
            )?;
            Ok(settings.active_urls().1.to_owned())
        })
    }
}

async fn access<T: Default + Send + 'static>(
    state: &AppState,
    scope: WorkspaceRequestScope,
    create: bool,
    run: impl FnOnce(&Path) -> Res<T> + Send + 'static,
) -> Res<T> {
    let revision = scope.account_scope.parse::<u64>().map_err(|_| "Invalid account scope.")?;
    let origin = scope.chat_origin(state, revision)?;
    let root = local_recording::recording_root(state)?;
    if !create && !directory(&root, false)? {
        return Ok(T::default());
    }
    let store = state.handle.state::<ChatStore>();
    let cached = store
        .0
        .lock()
        .unwrap()
        .clone()
        .filter(|c| c.revision == revision && c.profile == scope.profile && c.origin == origin);
    let dir = if let Some(cached) = cached {
        cached.dir
    } else {
        let (dir, resolved_revision, profile) = local_recording::profile_scope(state).await?;
        if (resolved_revision, &profile) != (revision, &scope.profile)
            || scope.chat_origin(state, revision)? != origin
        {
            return Err("Project AI history workspace changed.".into());
        }
        *store.0.lock().unwrap() =
            Some(ProfileFolder { dir: dir.clone(), revision, profile, origin: origin.clone() });
        dir
    };
    let app = state.handle.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if scope.chat_origin(&state, revision)? != origin {
            return Err("Project AI history workspace changed.".into());
        }
        let result = app.state::<RecordingStore>().with_history_folder(&dir, || {
            let account = dir.parent().ok_or("Missing Project AI history account.")?;
            if !directory(&root, false)? || !directory(account, false)? || !directory(&dir, create)? {
                return if create {
                    Err("Project AI history account is unavailable.".into())
                } else {
                    Ok(T::default())
                };
            }
            run(&dir)
        })?;
        if scope.chat_origin(&state, revision)? != origin {
            return Err("Project AI history workspace changed.".into());
        }
        Ok(result)
    })
    .await
    .map_err(|_| "Could not finish accessing local Project AI history.")?
}

#[tauri::command]
pub(crate) async fn project_chat_save(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
    session_id: Uuid,
    standalone: bool,
    turn: SavedTurn,
) -> Res<()> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Save Project AI chat from the meeting window.".into());
    }
    if access(&state, workspace_scope, true, move |dir| save(dir, session_id, standalone, turn)).await? {
        let _ = window.emit_to("main", CHANGED, session_id);
    }
    Ok(())
}

fn history_window(window: &WebviewWindow) -> Res<()> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Open local Project AI history in the main window.".into())
    }
}
#[tauri::command]
pub(crate) async fn project_chat_list(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
    session_id: Uuid,
) -> Res<Vec<SavedTurn>> {
    history_window(&window)?;
    access(&state, workspace_scope, false, move |dir| list(dir, session_id)).await
}
#[tauri::command]
pub(crate) async fn project_chat_groups(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
) -> Res<Vec<Group>> {
    history_window(&window)?;
    access(&state, workspace_scope, false, groups).await
}
#[tauri::command]
pub(crate) async fn project_chat_delete(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
    session_id: Uuid,
) -> Res<()> {
    history_window(&window)?;
    if access(&state, workspace_scope, false, move |dir| delete(dir, session_id)).await? {
        let _ = window.emit_to("main", CHANGED, session_id);
    }
    Ok(())
}

#[derive(Default, Copy, Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Destination {
    #[default]
    Local,
    Server,
}

fn preference(profile: &Path) -> Res<Destination> {
    match read_bounded(&profile.join(PREFERENCE), 32)? {
        Some(data) => {
            serde_json::from_slice(&data).map_err(|_| "Could not read the Project AI history setting.".into())
        }
        None => Ok(Destination::Local),
    }
}
fn set_preference(profile: &Path, destination: Destination) -> Res<bool> {
    let path = profile.join(PREFERENCE);
    let data: &[u8] = match destination {
        Destination::Local => b"\"local\"",
        Destination::Server => b"\"server\"",
    };
    let old = read_bounded(&path, 32)?;
    if old.as_deref() == Some(data) || old.is_none() && destination == Destination::Local {
        return Ok(false);
    }
    replace(&path, data)?;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn project_chat_preference(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
) -> Res<Destination> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Open Project AI in the meeting window.".into());
    }
    access(&state, workspace_scope, false, preference).await
}
#[tauri::command]
pub(crate) async fn project_chat_set_preference(
    window: WebviewWindow,
    state: State<'_, AppState>,
    workspace_scope: WorkspaceRequestScope,
    destination: Destination,
) -> Res<()> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Open Project AI in the meeting window.".into());
    }
    if access(&state, workspace_scope, true, move |dir| set_preference(dir, destination)).await? {
        let _ = window.emit("project-chat-preference-changed", ());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
