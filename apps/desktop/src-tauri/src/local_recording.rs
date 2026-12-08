//! Device-only recordings partitioned by account, profile and session. A webview supplies
//! identifiers, never filesystem paths. Interrupted writes retain complete media chunks.
use super::{AppState, Res};
use copilot_client::{api::sha256_hex, data_cache::namespace};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::UNIX_EPOCH,
};
use tauri::{
    Emitter, Manager, State, WebviewWindow,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

const CHANGED: &str = "local-recordings-changed";
const MAX_CHUNK: usize = 1024 * 1024;
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RecordingMode {
    Audio,
    Screen,
}
#[derive(Debug, Serialize)]
pub(crate) struct LocalRecording {
    id: Uuid,
    session_id: Uuid,
    mode: RecordingMode,
    started_at_ms: u64,
    duration_ms: u64,
    size_bytes: u64,
    interrupted: bool,
}
struct Writer {
    id: Uuid,
    session: Uuid,
    revision: u64,
    profile: Option<String>,
    dir: PathBuf,
    media: File,
    next_sequence: u64,
    accepted_bytes: u64,
}
#[derive(Default)]
pub(crate) struct RecordingStore(Mutex<Option<Writer>>, Mutex<HashSet<PathBuf>>);

/// Keep new recordings out of this account until its deletion request completes. Other accounts
/// can still record if the person signs in to another workspace while the request runs.
pub(crate) struct DeletingRecordings<'a> {
    store: &'a RecordingStore,
    account: PathBuf,
}
impl Drop for DeletingRecordings<'_> {
    fn drop(&mut self) {
        self.store.1.lock().unwrap().remove(&self.account);
    }
}
fn io_error(e: io::Error) -> String {
    format!("Could not access the local recording: {e}")
}
const FORMATS: [(RecordingMode, &str, &str); 4] = [
    (RecordingMode::Audio, "audio/webm", "audio.webm"),
    (RecordingMode::Audio, "audio/mp4", "audio.m4a"),
    (RecordingMode::Screen, "video/webm", "screen.webm"),
    (RecordingMode::Screen, "video/mp4", "screen.mp4"),
];
fn media_filename(mode: RecordingMode, mime: &str) -> Res<&'static str> {
    let base = mime.split(';').next().unwrap_or("").trim();
    FORMATS
        .iter()
        .find(|(m, t, _)| *m == mode && *t == base)
        .map(|(_, _, name)| *name)
        .ok_or_else(|| "Unsupported recording format.".into())
}

fn media_entry(dir: &Path) -> Option<(RecordingMode, PathBuf, fs::Metadata)> {
    FORMATS.iter().find_map(|(mode, _, name)| {
        let path = dir.join(name);
        let metadata = fs::symlink_metadata(&path).ok()?;
        metadata.is_file().then_some((*mode, path, metadata))
    })
}

fn description(dir: &Path, session: Uuid, id: Uuid) -> Option<LocalRecording> {
    let (mode, _, file) = media_entry(dir)?;
    if file.len() == 0 {
        return None;
    }
    let (secs, nanos) = id.get_timestamp()?.to_unix();
    let started_at_ms = secs * 1000 + u64::from(nanos / 1_000_000);
    let finished = fs::read_to_string(dir.join("duration-ms")).ok().and_then(|s| s.parse::<u64>().ok());
    let last_write =
        file.modified().unwrap_or(UNIX_EPOCH).duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
            as u64;
    Some(LocalRecording {
        id,
        session_id: session,
        mode,
        started_at_ms,
        duration_ms: finished.unwrap_or_else(|| last_write.saturating_sub(started_at_ms)),
        size_bytes: file.len(),
        interrupted: finished.is_none(),
    })
}

fn remove_clip(dir: &Path) -> Res<()> {
    for name in FORMATS.iter().map(|(_, _, name)| *name).chain(["duration-ms"]) {
        if let Err(e) = fs::remove_file(dir.join(name))
            && e.kind() != io::ErrorKind::NotFound
        {
            return Err(io_error(e));
        }
    }
    match fs::remove_dir(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(e)),
    }
}
impl Writer {
    fn leave_partial(self) {
        let _ = self.media.set_len(self.accepted_bytes);
        let empty = self.accepted_bytes == 0;
        drop(self.media);
        if empty {
            let _ = remove_clip(&self.dir);
        }
    }
}

impl RecordingStore {
    pub(crate) fn purge_account(&self, root: &Path, key: &str) -> Res<DeletingRecordings<'_>> {
        if !is_account_key(key) {
            return Err("Invalid recording account.".into());
        }
        match fs::symlink_metadata(root) {
            Ok(metadata) if is_real_directory(&metadata) => {}
            Ok(_) => return Err("Invalid local recording directory.".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error(e)),
        }
        let account = root.join(key);
        let mut deleting = self.1.lock().unwrap();
        if deleting.contains(&account) {
            return Err("Account deletion is already in progress.".into());
        }
        let mut active = self.0.lock().unwrap();
        if active.as_ref().is_some_and(|w| w.dir.starts_with(&account)) {
            drop(active.take());
        }
        match fs::symlink_metadata(&account) {
            Ok(metadata) if is_real_directory(&metadata) => fs::remove_dir_all(&account).map_err(io_error)?,
            Ok(_) => return Err("Invalid local recording account directory.".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error(e)),
        }
        deleting.insert(account.clone());
        Ok(DeletingRecordings { store: self, account })
    }
    /// Keep account deletion and local history IO mutually exclusive.
    pub(crate) fn with_history_folder<T>(&self, dir: &Path, action: impl FnOnce() -> Res<T>) -> Res<T> {
        let deleting = self.1.lock().unwrap();
        if deleting.iter().any(|account| dir.starts_with(account)) {
            return Err("Local history is being deleted for this account.".into());
        }
        action()
    }
    fn ensure_profile_folder(&self, dir: &Path) -> Res<()> {
        let deleting = self.1.lock().unwrap();
        if deleting.iter().any(|account| dir.starts_with(account)) {
            return Err("Recordings are being deleted for this account.".into());
        }
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.recursive(false).create(dir) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(io_error(e)),
        }
        if !fs::symlink_metadata(dir).is_ok_and(|meta| is_real_directory(&meta)) {
            return Err("Invalid local recording directory.".into());
        }
        Ok(())
    }
    pub(crate) fn owns(&self, session: Uuid, id: Uuid) -> bool {
        self.0.lock().unwrap().as_ref().is_some_and(|writer| writer.id == id && writer.session == session)
    }
    pub(crate) fn interrupt(&self) {
        if let Some(writer) = self.0.lock().unwrap().take() {
            writer.leave_partial();
        }
    }
    fn begin(
        &self,
        session_dir: &Path,
        session: Uuid,
        revision: u64,
        profile: Option<String>,
        name: &str,
    ) -> Res<Uuid> {
        let deleting = self.1.lock().unwrap();
        if deleting.iter().any(|dir| session_dir.starts_with(dir)) {
            return Err("Recordings are being deleted for this account.".into());
        }
        let mut active = self.0.lock().unwrap();
        if active.is_some() {
            return Err("A local recording is already running.".into());
        }
        let id = Uuid::now_v7();
        let dir = session_dir.join(id.to_string());
        let mut dirs = fs::DirBuilder::new();
        dirs.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.create(&dir).map_err(io_error)?;
        let media =
            File::options().read(true).write(true).create_new(true).open(dir.join(name)).map_err(io_error)?;
        *active =
            Some(Writer { id, session, dir, media, revision, profile, next_sequence: 0, accepted_bytes: 0 });
        Ok(id)
    }
    fn append(
        &self,
        id: Uuid,
        seq: u64,
        bytes: &[u8],
        revision: Option<u64>,
        profile: Option<&str>,
    ) -> Res<()> {
        if bytes.is_empty() || bytes.len() > MAX_CHUNK {
            return Err("Invalid recording chunk size.".into());
        }
        let mut active = self.0.lock().unwrap();
        let writer = active.as_mut().filter(|w| w.id == id).ok_or("This recording is no longer active.")?;
        if revision != Some(writer.revision) || writer.profile.as_deref() != profile {
            return Err("The recording workspace changed.".into());
        }
        if seq != writer.next_sequence {
            return Err("Recording chunks arrived out of order.".into());
        }
        if let Err(e) = writer.media.write_all(bytes) {
            // write_all can write a prefix before an I/O error. Keep only complete chunks.
            let _ = writer.media.set_len(writer.accepted_bytes);
            let _ = writer.media.seek(SeekFrom::Start(writer.accepted_bytes));
            return Err(io_error(e));
        }
        writer.accepted_bytes += bytes.len() as u64;
        writer.next_sequence += 1;
        Ok(())
    }
    fn finish(&self, id: Uuid, duration: u64) -> Res<LocalRecording> {
        let mut active = self.0.lock().unwrap();
        if active.as_ref().is_none_or(|w| w.id != id) {
            return Err("This recording is no longer active.".into());
        }
        let mut writer = active.take().unwrap();
        crate::recording_webm::finish(&mut writer.media, duration).map_err(io_error)?;
        writer.media.sync_data().map_err(io_error)?;
        drop(writer.media);
        let mut details = description(&writer.dir, writer.session, id).ok_or_else(|| {
            let _ = remove_clip(&writer.dir);
            "No media was captured.".to_owned()
        })?;
        fs::write(writer.dir.join("duration-ms"), duration.to_string()).map_err(io_error)?;
        details.duration_ms = duration;
        details.interrupted = false;
        Ok(details)
    }
    fn list(&self, session_dir: &Path, session: Uuid) -> Res<Vec<LocalRecording>> {
        let active = self.0.lock().unwrap();
        let entries = match fs::read_dir(session_dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(io_error(e)),
        };
        let mut result = Vec::new();
        for entry in entries {
            let entry = entry.map_err(io_error)?;
            if !entry.file_type().map_err(io_error)?.is_dir() {
                continue;
            }
            let Ok(id) = Uuid::parse_str(&entry.file_name().to_string_lossy()) else { continue };
            if active.as_ref().is_some_and(|w| w.id == id) {
                continue;
            }
            if let Some(clip) = description(&entry.path(), session, id) {
                result.push(clip);
            }
        }
        result.sort_by_key(|clip| std::cmp::Reverse(clip.id));
        Ok(result)
    }
}

fn require(window: &WebviewWindow, label: &str) -> Res<()> {
    if window.label() == label { Ok(()) } else { Err("Recording is unavailable in this window.".into()) }
}

pub(crate) fn recording_root(state: &AppState) -> Res<PathBuf> {
    state.handle.path().app_local_data_dir().map(|dir| dir.join("recordings")).map_err(|e| e.to_string())
}

pub(crate) fn is_real_directory(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        metadata.is_dir() && metadata.file_attributes() & REPARSE_POINT == 0
    }
    #[cfg(not(windows))]
    metadata.is_dir()
}

fn is_account_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn account_key(origin: &str, me: &serde_json::Value) -> Res<String> {
    let id = me
        .get("id")
        .and_then(|v| v.as_str().and_then(|s| Uuid::parse_str(s).ok()))
        .ok_or("Could not identify the recording account.")?;
    Ok(sha256_hex(format!("{}\n{id}", origin.trim().trim_end_matches('/')).as_bytes()))
}

/// A marker lets previously used sign-ins reopen local recordings while offline. Every sign-in
/// verified by /me for the same account maps to the same directory; removing it removes its markers.
fn account_for_login(root: &Path, marker: &str) -> Res<Option<PathBuf>> {
    match fs::symlink_metadata(root) {
        Ok(meta) if is_real_directory(&meta) => {}
        Ok(_) => return Err("Invalid local recording directory.".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    }
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_error(e)),
    };
    for entry in entries {
        let entry = entry.map_err(io_error)?;
        if is_account_key(&entry.file_name().to_string_lossy())
            && fs::symlink_metadata(entry.path()).is_ok_and(|meta| is_real_directory(&meta))
            && fs::symlink_metadata(entry.path().join(marker)).is_ok_and(|m| m.is_file())
        {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}

pub(crate) async fn profile_scope(state: &AppState) -> Res<(PathBuf, u64, Option<String>)> {
    let revision = state.startup_credits.active_revision().ok_or("Sign in to access recordings.")?;
    let (origin, profile) = {
        let settings = state.settings.lock().unwrap();
        (settings.active_urls().1.to_string(), settings.profile.clone())
    };
    let token = state.api_tokens()?.current().await.map_err(|e| e.to_string())?;
    let root = recording_root(state)?;
    let marker = format!("login-{}", namespace(&origin, &token.access_token, None));
    let account = match account_for_login(&root, &marker)? {
        Some(dir) => dir,
        None => {
            let me = state
                .api(&state.handle, false)
                .await?
                .get("/me")
                .await
                .map_err(|e| super::api_error(&state.handle, e))?;
            let dir = root.join(account_key(&origin, &me)?);
            state.startup_credits.with_login(|current| -> Res<()> {
                if current != Some(revision) || state.settings.lock().unwrap().active_urls().1 != origin {
                    return Err("Sign-in changed.".into());
                }
                let store = state.handle.state::<RecordingStore>();
                let deleting = store.1.lock().unwrap();
                if deleting.contains(&dir) {
                    return Err("Recordings are being deleted for this account.".into());
                }
                let mut dirs = fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    dirs.mode(0o700);
                }
                dirs.recursive(true).create(&root).map_err(io_error)?;
                if !fs::symlink_metadata(&root).is_ok_and(|meta| is_real_directory(&meta)) {
                    return Err("Invalid local recording directory.".into());
                }
                match dirs.recursive(false).create(&dir) {
                    Ok(()) => (),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(e) => return Err(io_error(e)),
                }
                if !fs::symlink_metadata(&dir).is_ok_and(|meta| is_real_directory(&meta)) {
                    return Err("Invalid local recording account directory.".into());
                }
                match File::create_new(dir.join(marker)) {
                    Ok(_) => Ok(()),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
                    Err(e) => Err(io_error(e)),
                }
            })?;
            dir
        }
    };
    {
        let settings = state.settings.lock().unwrap();
        if settings.profile != profile || settings.active_urls().1 != origin {
            return Err("Workspace changed.".into());
        }
    }
    if state.startup_credits.active_revision() != Some(revision) {
        return Err("Sign-in changed.".into());
    }
    let profile_key = profile.as_deref().map_or_else(|| "me".into(), |id| sha256_hex(id.as_bytes()));
    Ok((account.join(profile_key), revision, profile))
}

async fn session_dir(state: &AppState, session: Uuid) -> Res<(PathBuf, u64, Option<String>)> {
    let (profile_dir, revision, profile) = profile_scope(state).await?;
    Ok((profile_dir.join(session.to_string()), revision, profile))
}

#[tauri::command]
pub(crate) async fn recording_begin(
    window: WebviewWindow,
    state: State<'_, AppState>,
    store: State<'_, RecordingStore>,
    session_id: Uuid,
    mode: RecordingMode,
    mime: String,
) -> Res<Uuid> {
    require(&window, "overlay")?;
    if mode != RecordingMode::Screen {
        return Err("A new recording requires screen and audio.".into());
    }
    let name = media_filename(mode, &mime)?;
    let (dir, revision, profile) = session_dir(&state, session_id).await?;
    let engine = state.engine()?;
    if !engine.captures_audio() || engine.session_id() != Some(session_id) {
        return Err("Start a host call with audio to record.".into());
    }
    state.startup_credits.with_login(|current| {
        if current != Some(revision) || state.settings.lock().unwrap().profile != profile {
            return Err("Recording workspace changed.".into());
        }
        store.begin(&dir, session_id, revision, profile, name)
    })
}

#[tauri::command]
pub(crate) async fn recording_append(
    window: WebviewWindow,
    state: State<'_, AppState>,
    store: State<'_, RecordingStore>,
    request: Request<'_>,
) -> Res<()> {
    require(&window, "overlay")?;
    let header = |name: &str| {
        request.headers().get(name).and_then(|v| v.to_str().ok()).ok_or("Missing recording chunk header.")
    };
    let id = Uuid::parse_str(header("x-recording-id")?).map_err(|_| "Invalid recording ID.")?;
    let seq = header("x-recording-sequence")?.parse().map_err(|_| "Invalid recording sequence.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected recording bytes.".into());
    };
    let revision = state.startup_credits.active_revision();
    let profile = state.settings.lock().unwrap().profile.clone();
    store.append(id, seq, bytes, revision, profile.as_deref())
}

#[tauri::command]
pub(crate) async fn recording_finish(
    window: WebviewWindow,
    store: State<'_, RecordingStore>,
    id: Uuid,
    duration_ms: u64,
) -> Res<LocalRecording> {
    require(&window, "overlay")?;
    let clip = store.finish(id, duration_ms)?;
    let _ = window.emit_to("main", CHANGED, clip.session_id);
    Ok(clip)
}

#[tauri::command]
pub(crate) fn recording_abort(window: WebviewWindow, store: State<'_, RecordingStore>, id: Uuid) -> Res<()> {
    require(&window, "overlay")?;
    let mut active = store.0.lock().unwrap();
    if active.as_ref().is_some_and(|w| w.id == id) {
        let writer = active.take().unwrap();
        let session = writer.session;
        writer.leave_partial();
        let _ = window.emit_to("main", CHANGED, session);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn recording_list(
    window: WebviewWindow,
    state: State<'_, AppState>,
    store: State<'_, RecordingStore>,
    session_id: Uuid,
) -> Res<Vec<LocalRecording>> {
    require(&window, "main")?;
    if !recording_root(&state)?.try_exists().map_err(io_error)? {
        return Ok(Vec::new());
    }
    let (dir, _, _) = session_dir(&state, session_id).await?;
    store.list(&dir, session_id)
}

pub(crate) struct SavedClip {
    pub(crate) path: PathBuf,
    pub(crate) mime: &'static str,
    pub(crate) duration_ms: u64,
    pub(crate) revision: u64,
    pub(crate) profile: Option<String>,
}

pub(crate) async fn saved_clip(
    window: &WebviewWindow,
    state: &AppState,
    session: Uuid,
    id: Uuid,
) -> Res<SavedClip> {
    require(window, "main")?;
    let (parent, revision, profile) = session_dir(state, session).await?;
    let dir = parent.join(id.to_string());
    let root = recording_root(state)?;
    if dir.starts_with(&root)
        && dir
            .ancestors()
            .take_while(|p| p.starts_with(&root))
            .all(|p| fs::symlink_metadata(p).is_ok_and(|meta| is_real_directory(&meta)))
        && let Some((_, path, meta)) = media_entry(&dir)
        && meta.len() > 0
        && let Some((_, mime, _)) =
            FORMATS.iter().find(|(_, _, name)| path.file_name().is_some_and(|f| f == *name))
    {
        let duration_ms =
            fs::read_to_string(dir.join("duration-ms")).ok().and_then(|d| d.parse().ok()).unwrap_or(0);
        return Ok(SavedClip { path, mime, duration_ms, revision, profile });
    }
    Err("This recording is unavailable on this device.".into())
}

#[tauri::command]
pub(crate) async fn recording_open(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: Uuid,
    id: Uuid,
) -> Res<()> {
    let path = saved_clip(&window, &state, session_id, id).await?.path;
    window.opener().open_path(path.to_string_lossy().into_owned(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn recording_reveal(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: Uuid,
    id: Uuid,
) -> Res<()> {
    let path = saved_clip(&window, &state, session_id, id).await?.path;
    window.opener().reveal_item_in_dir(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn recording_open_folder(window: WebviewWindow, state: State<'_, AppState>) -> Res<()> {
    if !matches!(window.label(), "main" | "overlay") {
        return Err("Recording is unavailable in this window.".into());
    }
    let (dir, revision, profile) = profile_scope(&state).await?;
    state.startup_credits.with_login(|current| -> Res<()> {
        if current != Some(revision) || state.settings.lock().unwrap().profile != profile {
            return Err("Recording workspace changed.".into());
        }
        state.handle.state::<RecordingStore>().ensure_profile_folder(&dir)
    })?;
    window.opener().open_path(dir.to_string_lossy().into_owned(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn recording_delete(
    window: WebviewWindow,
    state: State<'_, AppState>,
    store: State<'_, RecordingStore>,
    session_id: Uuid,
    id: Uuid,
) -> Res<()> {
    require(&window, "main")?;
    let (dir, _, _) = session_dir(&state, session_id).await?;
    let active = store.0.lock().unwrap();
    if active.as_ref().is_some_and(|w| w.id == id) {
        return Err("Stop recording before deleting it.".into());
    }
    let clip = dir.join(id.to_string());
    if fs::symlink_metadata(&clip).is_ok_and(|m| !m.is_dir()) {
        return Err("Invalid recording directory.".into());
    }
    remove_clip(&clip)?;
    let _ = window.emit_to("main", CHANGED, session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordered_chunks_are_saved_and_reopened_only_for_their_session() {
        let session = Uuid::now_v7();
        let root = std::env::temp_dir().join(format!("coruby-test-{session}"));
        let store = RecordingStore::default();
        let folder = root.join(session.to_string());
        let name = media_filename(RecordingMode::Screen, "video/webm;codecs=vp8,opus").unwrap();
        assert!(media_filename(RecordingMode::Audio, "video/webm").is_err());
        let id = store.begin(&folder, session, 7, Some("profile".into()), name).unwrap();
        assert!(store.begin(&folder, session, 7, None, name).is_err());
        assert!(store.list(&folder, session).unwrap().is_empty());
        assert!(store.append(id, 0, b"bad", Some(8), Some("profile")).is_err());
        assert!(store.append(id, 0, b"bad", Some(7), None).is_err());
        assert!(store.append(id, 1, b"bad", Some(7), Some("profile")).is_err());
        store.append(id, 0, b"first", Some(7), Some("profile")).unwrap();
        store.append(id, 1, b"second", Some(7), Some("profile")).unwrap();
        assert!(store.finish(Uuid::now_v7(), 15).is_err());
        let saved = store.finish(id, 1250).unwrap();
        assert_eq!(saved.duration_ms, 1250);
        assert_eq!(saved.size_bytes, 11);
        assert!(!saved.interrupted);
        let after_restart = RecordingStore::default();
        let clip = &after_restart.list(&folder, session).unwrap()[0];
        assert_eq!(clip.id, id);
        let other = Uuid::now_v7();
        assert!(after_restart.list(&root.join(other.to_string()), other).unwrap().is_empty());
        let dir = folder.join(id.to_string());
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"firstsecond");
        remove_clip(&dir).unwrap();
        assert!(store.list(&folder, session).unwrap().is_empty());
        fs::remove_dir(folder).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn deleting_account_removes_all_its_profiles_and_leaves_other_accounts_recording() {
        let session = Uuid::now_v7();
        let root = std::env::temp_dir().join(format!("coruby-test-{session}"));
        let identity = serde_json::json!({"id": Uuid::now_v7()});
        let key = account_key("https://api.example/", &identity).unwrap();
        assert_eq!(key, account_key("https://api.example", &identity).unwrap());
        let other = account_key("https://other.example", &identity).unwrap();
        let account = root.join(&key);
        let store = RecordingStore::default();
        fs::create_dir_all(&account).unwrap();
        let profile_folder = account.join("me");
        // Opening the folder before any recordings is idempotent.
        store.ensure_profile_folder(&profile_folder).unwrap();
        store.ensure_profile_folder(&profile_folder).unwrap();
        assert!(profile_folder.is_dir());
        let first = profile_folder.join(session.to_string());
        let second = account.join("coached-profile").join(session.to_string());
        for dir in [&first, &second] {
            let id = store.begin(dir, session, 1, None, "audio.m4a").unwrap();
            store.append(id, 0, b"audio", Some(1), None).unwrap();
            store.finish(id, 15).unwrap();
        }
        for marker in ["login-email", "login-browser"] {
            fs::write(account.join(marker), []).unwrap();
            assert_eq!(account_for_login(&root, marker).unwrap(), Some(account.clone()));
        }
        let draft = store.begin(&first, session, 1, None, "audio.m4a").unwrap();
        store.append(draft, 0, b"partial", Some(1), None).unwrap();
        let deletion = store.purge_account(&root, &key).unwrap();
        assert!(!store.owns(session, draft));
        assert!(!account.exists());
        assert!(store.ensure_profile_folder(&profile_folder).is_err());
        assert!(account_for_login(&root, "login-email").unwrap().is_none());
        assert!(store.begin(&second, session, 1, None, "audio.m4a").is_err());
        let other_dir = root.join(&other).join("me").join(session.to_string());
        let live = store.begin(&other_dir, session, 2, None, "audio.m4a").unwrap();
        drop(deletion);
        let _retry = store.purge_account(&root, &key).unwrap();
        store.append(live, 0, b"other", Some(2), None).unwrap();
        assert_eq!(store.finish(live, 10).unwrap().size_bytes, 5);
        assert_eq!(store.list(&other_dir, session).unwrap().len(), 1);
        assert!(store.purge_account(&root, "../").is_err());
        let invalid = "b".repeat(64);
        fs::write(root.join(&invalid), b"unrelated file").unwrap();
        assert!(store.purge_account(&root, &invalid).is_err());
        assert!(root.join(&invalid).is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn interrupted_capture_preserves_written_chunks_only() {
        let session = Uuid::now_v7();
        let folder = std::env::temp_dir().join(format!("coruby-test-{session}"));
        let store = RecordingStore::default();
        let empty = store.begin(&folder, session, 1, None, "audio.m4a").unwrap();
        store.interrupt();
        assert!(!folder.join(empty.to_string()).exists());
        let id = store.begin(&folder, session, 1, None, "audio.m4a").unwrap();
        store.append(id, 0, b"bytes", Some(1), None).unwrap();
        // Simulate a partial write after the last accepted chunk.
        store.0.lock().unwrap().as_mut().unwrap().media.write_all(b"partial").unwrap();
        store.interrupt();
        let clips = store.list(&folder, session).unwrap();
        assert_eq!(clips.len(), 1);
        assert!(clips[0].interrupted);
        assert_eq!(clips[0].size_bytes, 5);
        remove_clip(&folder.join(id.to_string())).unwrap();
        fs::remove_dir(folder).unwrap();
    }
}
