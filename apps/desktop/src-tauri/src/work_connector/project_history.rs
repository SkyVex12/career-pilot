//! Read only user-visible conversation text for the selected folder. The MCP
//! caller provides the owner grant; storage locations never come from tool input.
use super::{agent, context, stream};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncBufRead, AsyncWrite};
use uuid::Uuid;

const MISSING: &str = "This conversation is unavailable in the selected project.";
const CODEX_UNAVAILABLE: &str = "Codex could not list this project's conversations for the current account.";
const MAX_CANDIDATES: usize = 100;
const MAX_LINE: u64 = 1024 * 1024;
const MAX_TAIL: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Source {
    Claude,
    Codex,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

#[derive(Clone)]
struct Session {
    source: Source,
    id: Uuid,
    storage: PathBuf,
    relative: PathBuf,
    updated: u64,
    scoped_user: Option<String>,
}

impl Session {
    fn handle(&self) -> String {
        format!("{}:{}", self.source.name(), self.id)
    }
}

struct Sources {
    claude: Option<PathBuf>,
    codex: Option<PathBuf>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HistoryHomes {
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "absolute_home")]
    claude_config_dir: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "absolute_home")]
    codex_home: Option<PathBuf>,
}

fn absolute_home<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<PathBuf>, D::Error> {
    let path = Option::<PathBuf>::deserialize(d)?;
    if path.as_ref().is_some_and(|p| !p.is_absolute()) {
        return Err(serde::de::Error::custom("An agent history home must be absolute."));
    }
    Ok(path)
}

impl HistoryHomes {
    pub(super) fn from_owner() -> Self {
        Self {
            claude_config_dir: home("CLAUDE_CONFIG_DIR", ".claude"),
            codex_home: home("CODEX_HOME", ".codex"),
        }
    }
}

fn home(setting: &str, fallback: &str) -> Option<PathBuf> {
    let path = std::env::var_os(setting).map(PathBuf::from).or_else(|| {
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|p| PathBuf::from(p).join(fallback))
    })?;
    path.is_absolute().then_some(path)
}

impl Sources {
    fn installed(homes: &HistoryHomes) -> Self {
        Self {
            claude: homes
                .claude_config_dir
                .clone()
                .or_else(|| home("CLAUDE_CONFIG_DIR", ".claude"))
                .map(|p| p.join("projects")),
            codex: homes.codex_home.clone().or_else(|| home("CODEX_HOME", ".codex")),
        }
    }
}

fn same_folder(record: &Value, root: &Path) -> bool {
    record.as_str().is_some_and(|raw| {
        let path = Path::new(raw);
        path.is_absolute() && dunce::simplified(path) == dunce::simplified(root)
    })
}

fn plain(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_file() || meta.is_dir()
}

// All descendants, including the final file, must retain their physical
// location under the provider store. Open relative to its capability handle.
fn open_session(session: &Session) -> Option<std::fs::File> {
    let storage = session.storage.canonicalize().ok()?;
    let mut physical = storage.clone();
    for component in session.relative.components() {
        let Component::Normal(name) = component else { return None };
        physical.push(name);
        if !plain(&std::fs::symlink_metadata(&physical).ok()?) {
            return None;
        }
    }
    let directory = Dir::open_ambient_dir(&storage, cap_std::ambient_authority()).ok()?;
    if directory.canonicalize(&session.relative).ok().as_deref() != Some(&session.relative) {
        return None;
    }
    let file = directory.open(&session.relative).ok()?.into_std();
    file.metadata().ok()?.is_file().then_some(file)
}

fn claude_sessions(projects: &Path, root: &Path, selected: Option<Uuid>) -> (Vec<Session>, bool) {
    let Some(path) = dunce::simplified(root).to_str() else { return (vec![], true) };
    // Claude replaces non-ASCII-alphanumerics with dashes. Its longer names
    // end in a runtime-dependent hash. Verify cwd on each record either way.
    let encoded: String = path
        .encode_utf16()
        .map(|c| if c <= 127 && (c as u8).is_ascii_alphanumeric() { c as u8 as char } else { '-' })
        .collect();
    let mut names = vec![encoded.clone()];
    let mut partial = false;
    if encoded.len() > 200 {
        names.clear();
        let prefix = format!("{}-", &encoded[..200]);
        if let Ok(dirs) = std::fs::read_dir(projects) {
            for (i, entry) in dirs.enumerate() {
                if i >= 2048 {
                    partial = true;
                    break;
                }
                if let Ok(entry) = entry
                    && let Ok(name) = entry.file_name().into_string()
                    && name.starts_with(&prefix)
                {
                    names.push(name);
                }
            }
        }
    }
    let mut sessions = Vec::new();
    for name in names {
        let bucket = projects.join(&name);
        if !std::fs::symlink_metadata(&bucket).is_ok_and(|m| plain(&m) && m.is_dir()) {
            continue;
        }
        let candidates = if let Some(id) = selected {
            vec![bucket.join(format!("{id}.jsonl"))]
        } else {
            let Ok(entries) = std::fs::read_dir(&bucket) else {
                partial = true;
                continue;
            };
            let mut paths = Vec::new();
            for (i, entry) in entries.enumerate() {
                if i >= 4096 {
                    partial = true;
                    break;
                }
                if let Ok(entry) = entry {
                    paths.push(entry.path());
                }
            }
            paths
        };
        for path in candidates {
            if path.extension().is_none_or(|ext| ext != "jsonl") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()).and_then(|s| Uuid::parse_str(s).ok())
            else {
                continue;
            };
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if !meta.is_file() || !plain(&meta) {
                continue;
            }
            let updated = meta
                .modified()
                .ok()
                .and_then(|s| s.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |s| s.as_secs());
            sessions.push(Session {
                source: Source::Claude,
                id,
                storage: projects.to_owned(),
                relative: Path::new(&name).join(path.file_name().unwrap()),
                updated,
                scoped_user: None,
            });
        }
    }
    (sessions, partial)
}

async fn rpc_reply(
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    stream::rpc(input, json!({"id":id,"method":method,"params":params})).await?;
    for _ in 0..64 {
        let msg = stream::event(output).await?.ok_or(CODEX_UNAVAILABLE)?;
        if msg["id"] == id {
            return Ok(msg);
        }
    }
    Err(CODEX_UNAVAILABLE.into())
}

async fn rpc_result(
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    rpc_reply(input, output, id, method, params)
        .await?
        .get("result")
        .cloned()
        .ok_or_else(|| CODEX_UNAVAILABLE.into())
}

fn indexed_codex(thread: &Value, storage: &Path, root: &Path) -> Option<Session> {
    if !same_folder(&thread["cwd"], root)
        || !thread["parentThreadId"].is_null()
        || thread["ephemeral"] == true
    {
        return None;
    }
    let id = Uuid::parse_str(thread["id"].as_str()?).ok()?;
    let file = dunce::simplified(Path::new(thread["path"].as_str()?));
    let relative = file.strip_prefix(dunce::simplified(storage)).ok()?;
    if !(relative.starts_with("sessions") || relative.starts_with("archived_sessions"))
        || !relative.file_name()?.to_str()?.starts_with("rollout-")
        || relative.extension()? != "jsonl"
    {
        return None;
    }
    Some(Session {
        source: Source::Codex,
        id,
        storage: storage.to_owned(),
        relative: relative.to_owned(),
        updated: thread["updatedAt"].as_u64().unwrap_or_default(),
        scoped_user: None,
    })
}

async fn codex_sessions(
    storage: &Path,
    root: &Path,
    selected: Option<Uuid>,
) -> Result<(Vec<Session>, bool), String> {
    if !storage.join("sessions").is_dir() && !storage.join("archived_sessions").is_dir() {
        return Ok((vec![], false));
    }
    let storage = storage.canonicalize().map_err(|_| CODEX_UNAVAILABLE)?;
    let binary = agent::executable(agent::Provider::Codex).map_err(|_| CODEX_UNAVAILABLE)?;
    if binary.canonicalize().map_err(|_| CODEX_UNAVAILABLE)?.starts_with(root) {
        return Err(CODEX_UNAVAILABLE.into());
    }
    // Only metadata RPCs; never resume a session or start a turn. A neutral
    // launch directory keeps project-local agent settings out of discovery.
    let empty = tempfile::tempdir().map_err(|_| CODEX_UNAVAILABLE)?;
    let mut cmd = agent::command(&binary, empty.path())?;
    cmd.arg("app-server").env("CODEX_HOME", dunce::simplified(&storage)).stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().map_err(|_| CODEX_UNAVAILABLE)?;
    let mut input = child.stdin.take().ok_or(CODEX_UNAVAILABLE)?;
    let mut output = tokio::io::BufReader::new(child.stdout.take().ok_or(CODEX_UNAVAILABLE)?);
    tokio::time::timeout(
        Duration::from_secs(6),
        codex_index(&mut input, &mut output, &storage, root, selected),
    )
    .await
    .map_err(|_| CODEX_UNAVAILABLE.to_owned())?
}

async fn codex_index(
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
    storage: &Path,
    root: &Path,
    selected: Option<Uuid>,
) -> Result<(Vec<Session>, bool), String> {
    rpc_result(input, output, 1, "initialize", json!({"clientInfo":{"name":"coruby_history","title":"CoRuby project history","version":env!("CARGO_PKG_VERSION")}})).await?;
    stream::rpc(input, json!({"method":"initialized","params":{}})).await?;
    let account = rpc_result(input, output, 2, "account/read", json!({"refreshToken":false})).await.ok();
    let mut scoped_user = None;
    if let Some(account) = account
        && account["account"]["type"] == "chatgpt"
        && let Some(user) = account["userId"].as_str().filter(|s| !s.is_empty() && s.len() <= 256)
    {
        // Legacy app-servers silently ignore currentAccountOnly. An invalid
        // boolean on a query matching no thread differentiates a real filter
        // from an ignored key without opening another account's records.
        let probe = rpc_reply(
            input,
            output,
            3,
            "thread/list",
            json!({"cwd":dunce::simplified(root),
            "includedThreadIds":[],"limit":1,"currentAccountOnly":"verify_boolean_support"}),
        )
        .await?;
        let reason = probe["error"]["message"].as_str().unwrap_or_default().to_ascii_lowercase();
        if matches!(probe["error"]["code"].as_i64(), Some(-32600 | -32602))
            && (reason.contains("bool") || reason.contains("currentaccountonly"))
        {
            scoped_user = Some(user.to_owned());
        }
    }
    let mut sessions = Vec::new();
    let mut partial = false;
    let mut request_id = 4;
    for archived in [false, true] {
        let mut cursor = Value::Null;
        for page in 0..2 {
            let mut params = json!({"cwd":dunce::simplified(root),"currentAccountOnly":true,"archived":archived,"limit":50,"sortKey":"updated_at","cursor":cursor});
            if let Some(id) = selected {
                params["includedThreadIds"] = json!([id]);
            }
            let result = rpc_result(input, output, request_id, "thread/list", params).await?;
            request_id += 1;
            for thread in result["data"].as_array().ok_or(CODEX_UNAVAILABLE)? {
                if let Some(mut found) = indexed_codex(thread, storage, root)
                    && selected.is_none_or(|id| found.id == id)
                {
                    found.scoped_user = scoped_user.clone();
                    sessions.push(found);
                }
            }
            if selected.is_some() && !sessions.is_empty() {
                return Ok((sessions, partial));
            }
            cursor = result["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
            if page == 1 {
                partial = true;
            }
        }
    }
    Ok((sessions, partial))
}

#[derive(Serialize, Clone)]
struct Message {
    role: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    at: Option<String>,
}

struct Transcript {
    messages: VecDeque<Message>,
    preview: Option<String>,
    matched: bool,
    truncated: bool,
    partial_scan: bool,
    scanned_bytes: u64,
    window_start: u64,
    window_end: u64,
    older_parent: Option<Uuid>,
    count: usize,
    matched_at: Option<String>,
    matched_role: Option<&'static str>,
}

impl Transcript {
    fn push(&mut self, role: &'static str, text: &str, at: Option<&str>, limit: usize, query: Option<&str>) {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        // Only natural-language exchanges are part of this tool. Common pasted
        // secrets or command/system payloads are excluded as whole messages.
        let lower = text.to_ascii_lowercase();
        if [
            "-----begin ",
            "authorization: bearer ",
            "authorization: basic ",
            "api_key=",
            "api_key:",
            "api-key:",
            "password=",
            "password: ",
            "ghp_",
            "github_pat_",
            "sk-ant-",
            "sk-proj-",
            "xoxb-",
            "akia",
            "access_token=",
            "\"access_token\":",
            "\"private_key\":",
        ]
        .iter()
        .any(|k| lower.contains(k))
            || [
                "<system-reminder>",
                "<local-command-",
                "<command-name>",
                "<environment_context>",
                "<user_instructions>",
                "<ide_opened_file>",
                "<ide_selection>",
                "<task-notification>",
            ]
            .iter()
            .any(|tag| lower.contains(tag))
        {
            return;
        }
        if !self.matched || (query.is_some() && role == "assistant") {
            let start = match query {
                None => Some(0),
                Some(q) => {
                    let folded = text.to_lowercase();
                    folded.find(q).map(|at| folded[..at].chars().count().saturating_sub(70))
                }
            };
            if let Some(start) = start {
                self.preview = Some(text.chars().skip(start).take(260).collect());
                self.matched_at = at.map(str::to_owned);
                self.matched_role = Some(role);
                self.matched = true;
            }
        }
        if limit == 0 {
            return;
        }
        if self.messages.back().is_some_and(|last| last.role == role && last.text == text) {
            return;
        }
        let mut chars = text.chars();
        let mut body: String = chars.by_ref().take(2400).collect();
        if chars.next().is_some() {
            body.push('…');
            self.truncated = true;
        }
        if self.messages.len() >= limit {
            self.messages.pop_front();
            self.truncated = true;
        }
        self.count += 1;
        self.messages.push_back(Message { role, text: body, at: at.map(str::to_owned) });
    }
}

fn text_blocks(value: &Value, kind: &str) -> String {
    if let Some(s) = value.as_str() {
        return s.to_owned();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["type"] == kind)
        .filter_map(|v| v["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn claude_line(row: &Value) -> Option<(&'static str, String)> {
    if ["isMeta", "isCompactSummary", "isApiErrorMessage"].iter().any(|k| row[k] == true)
        || !row["toolUseResult"].is_null()
    {
        return None;
    }
    let role = match row["type"].as_str()? {
        "user" => "user",
        "assistant" => "assistant",
        _ => return None,
    };
    let msg = &row["message"];
    if msg["role"] != role {
        return None;
    }
    // Anthropic can put a tool_result and injected reminders on the same user
    // message. Skip the whole synthetic turn, including neighboring text blocks.
    if role == "user"
        && msg["content"].as_array().is_some_and(|parts| parts.iter().any(|p| p["type"] == "tool_result"))
    {
        return None;
    }
    Some((role, text_blocks(&msg["content"], "text")))
}

struct ClaudeEntry {
    parent: Option<Uuid>,
    message: Option<(&'static str, String)>,
    at: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Page {
    id: Uuid,
    end: u64,
    skip: usize,
    leaf: Option<Uuid>,
}

impl Page {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).expect("page fields are serializable"))
    }
    fn decode(raw: &str, id: Uuid) -> Result<Self, String> {
        let invalid = "This history page is invalid. Search for the conversation again.";
        if raw.len() > 512 {
            return Err(invalid.into());
        }
        let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| invalid)?;
        let page: Self = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
        if page.id != id || page.end == 0 || page.skip > 100_000 {
            return Err(invalid.into());
        }
        Ok(page)
    }
}

fn codex_meta(row: &Value, session: &Session, root: &Path) -> bool {
    let meta = &row["payload"];
    let identified = meta["account_scoped"] == true
        || !meta["creator_user_id"].is_null()
        || !meta["creator_account_id"].is_null();
    row["type"] == "session_meta"
        && same_folder(&meta["cwd"], root)
        && meta["id"].as_str().and_then(|s| Uuid::parse_str(s).ok()) == Some(session.id)
        && meta["parent_thread_id"].is_null()
        && (!identified
            || session
                .scoped_user
                .as_ref()
                .is_some_and(|id| meta["creator_user_id"].as_str() == Some(id.as_str())))
        && meta["source"].get("subagent").is_none()
        && meta["runtime_workspace_roots"]
            .as_array()
            .is_none_or(|roots| roots.iter().all(|r| same_folder(r, root)))
}

// Consume at most one bounded record without treating the rest of a large tool
// output or image line as a separate event. All parsing is of a size-limited snapshot.
fn record(reader: &mut impl BufRead) -> std::io::Result<Option<Value>> {
    let mut line = Vec::new();
    if reader.by_ref().take(MAX_LINE + 1).read_until(b'\n', &mut line)? == 0 {
        return Ok(None);
    }
    if line.len() as u64 > MAX_LINE {
        if !line.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
        }
        return Ok(Some(Value::Null));
    }
    Ok(Some(serde_json::from_slice(&line).unwrap_or(Value::Null)))
}

fn transcript(
    session: &Session,
    root: &Path,
    query: Option<&str>,
    limit: usize,
    budget: u64,
) -> Option<Transcript> {
    let mut recent = transcript_window(session, root, query, limit, budget, true, None)?;
    if !recent.matched && recent.partial_scan {
        // A single recent turn may contain megabytes of command output. A
        // verified, small opening window still identifies this conversation.
        let mut earlier =
            transcript_window(session, root, query, limit, budget.min(128 * 1024), false, None)?;
        earlier.scanned_bytes += recent.scanned_bytes;
        if earlier.matched {
            return Some(earlier);
        }
        recent.scanned_bytes = earlier.scanned_bytes;
    }
    Some(recent)
}

fn transcript_window(
    session: &Session,
    root: &Path,
    query: Option<&str>,
    limit: usize,
    budget: u64,
    tail: bool,
    page: Option<&Page>,
) -> Option<Transcript> {
    let file = open_session(session)?;
    let actual = file.metadata().ok()?.len();
    let size = page.map_or(actual, |p| p.end);
    if size > actual {
        return None;
    }
    let mut reader = BufReader::new(file);
    let mut active = false;
    let mut transcript = Transcript {
        messages: VecDeque::new(),
        preview: None,
        matched: false,
        truncated: size > budget,
        partial_scan: size > budget,
        scanned_bytes: size.min(budget),
        window_start: if tail { size.saturating_sub(budget) } else { 0 },
        window_end: size,
        older_parent: None,
        count: 0,
        matched_at: None,
        matched_role: None,
    };
    if session.source == Source::Codex {
        let meta = record(&mut reader.by_ref().take(MAX_LINE + 1)).ok()??;
        if !codex_meta(&meta, session, root) {
            return None;
        }
        active = true;
        transcript.partial_scan |=
            !meta["payload"]["history_base"].is_null() || !meta["payload"]["forked_from_id"].is_null();
        transcript.truncated |= transcript.partial_scan;
    }
    if size > budget && tail {
        reader.seek(SeekFrom::Start(size - budget)).ok()?;
        reader.by_ref().take(budget).skip_until(b'\n').ok()?;
        // Earlier turn_context events may have changed cwd. Re-establish it
        // from the next turn boundary before emitting Codex messages.
        active = false;
    }
    let start = reader.stream_position().ok()?;
    if transcript.window_start > 0 && start < size {
        transcript.window_start = start;
    }
    let end = if tail { size } else { size.min(budget) };
    let mut reader = reader.take(end.saturating_sub(start));
    let mut claude = HashMap::new();
    let anchor = page.and_then(|p| p.leaf);
    let mut leaf = anchor;
    while let Some(row) = record(&mut reader).ok()? {
        let at = row["timestamp"]
            .as_str()
            .filter(|s| s.len() <= 40 && chrono::DateTime::parse_from_rfc3339(s).is_ok());
        if session.source == Source::Claude {
            if !same_folder(&row["cwd"], root)
                || row["sessionId"].as_str().and_then(|s| Uuid::parse_str(s).ok()) != Some(session.id)
                || row["isSidechain"] == true
                || !row["teamName"].is_null()
                || !row["agentId"].is_null()
            {
                continue;
            }
            let Some(id) = row["uuid"].as_str().and_then(|s| Uuid::parse_str(s).ok()) else { continue };
            if !matches!(
                row["type"].as_str(),
                Some("user" | "assistant" | "progress" | "system" | "attachment")
            ) {
                continue;
            }
            let parent = row["parentUuid"].as_str().and_then(|s| Uuid::parse_str(s).ok());
            let message = claude_line(&row);
            if anchor.is_none()
                && matches!(row["type"].as_str(), Some("user" | "assistant"))
                && row["isMeta"] != true
            {
                leaf = Some(id);
            }
            claude.insert(id, ClaudeEntry { parent, message, at: at.map(str::to_owned) });
            continue;
        }
        if row.is_null() {
            // An oversized/malformed item could have held the next turn's cwd.
            active = false;
            transcript.partial_scan = true;
            transcript.truncated = true;
            continue;
        }
        let payload = &row["payload"];
        match row["type"].as_str() {
            Some("session_meta") => {
                if !codex_meta(&row, session, root) {
                    return None;
                }
                active = true;
            }
            Some("turn_context") => {
                // Do not mix workspaces when a provider changes a thread's working
                // directory. Records for a new turn can precede its turn_context.
                if !same_folder(&payload["cwd"], root) {
                    return None;
                }
                active = true;
            }
            Some("compacted") => {} // replacement history is provider input, not a human turn
            Some("event_msg") if active => {
                match payload["type"].as_str() {
                    Some("user_message") => {
                        if let Some(s) = payload["message"].as_str() {
                            transcript.push("user", s, at, limit, query);
                        }
                    }
                    Some("agent_message") => {
                        if let Some(s) = payload["message"].as_str() {
                            transcript.push("assistant", s, at, limit, query);
                        }
                    }
                    Some("thread_rolled_back") => {
                        // A previously chosen preview/match may refer to a removed turn.
                        // With bounded history we cannot reconstruct the earlier branch.
                        transcript.messages.clear();
                        transcript.preview = None;
                        transcript.matched = false;
                        transcript.count = 0;
                        transcript.matched_at = None;
                        transcript.matched_role = None;
                        transcript.truncated = true;
                        transcript.partial_scan = true;
                    }
                    _ => {}
                }
            }
            Some("response_item")
                if active && payload["type"] == "message" && payload["role"] == "assistant" =>
            {
                transcript.push(
                    "assistant",
                    &text_blocks(&payload["content"], "output_text"),
                    at,
                    limit,
                    query,
                );
            }
            _ => {}
        }
    }
    // Claude appends replacement branches when a conversation is rewound. Follow
    // the latest mainline parent chain, never return abandoned answers as current.
    let mut chain = Vec::new();
    while let Some(id) = leaf {
        let Some(entry) = claude.remove(&id) else {
            transcript.older_parent = Some(id);
            transcript.truncated = true;
            transcript.partial_scan = true;
            break;
        };
        if let Some(message) = entry.message {
            chain.push((message, entry.at));
        }
        leaf = entry.parent;
    }
    for ((role, text), at) in chain.into_iter().rev() {
        transcript.push(role, &text, at.as_deref(), limit, query);
    }
    Some(transcript)
}

fn parse_handle(handle: &str) -> Result<(Source, Uuid), String> {
    let (provider, id) = handle.split_once(':').ok_or(MISSING)?;
    let source = match provider {
        "claude" => Source::Claude,
        "codex" => Source::Codex,
        _ => return Err(MISSING.into()),
    };
    let uuid = Uuid::parse_str(id).map_err(|_| MISSING)?;
    if id != uuid.hyphenated().to_string() {
        return Err(MISSING.into());
    }
    Ok((source, uuid))
}

async fn discover(
    root: &Path,
    selected: Option<(Source, Uuid)>,
    homes: &HistoryHomes,
) -> Result<(Vec<Session>, bool, Vec<&'static str>), String> {
    context::check_granted_folder(root).map_err(|_| "The connected project folder is unavailable.")?;
    let sources = Sources::installed(homes);
    let include = |s| selected.is_none_or(|(source, _)| source == s);
    let choice = selected.map(|(_, id)| id);
    let mut unavailable = Vec::new();
    let project = root.to_owned();
    let claude = async {
        if include(Source::Claude)
            && let Some(store) = sources.claude
        {
            tokio::task::spawn_blocking(move || claude_sessions(&store, &project, choice))
                .await
                .unwrap_or((vec![], true))
        } else {
            (vec![], false)
        }
    };
    let codex = async {
        if include(Source::Codex)
            && let Some(store) = sources.codex
        {
            codex_sessions(&store, root, choice).await
        } else {
            Ok((vec![], false))
        }
    };
    let ((mut sessions, mut partial), codex) = tokio::join!(claude, codex);
    match codex {
        Ok((records, more)) => {
            sessions.extend(records);
            partial |= more;
        }
        Err(_) if selected.is_some() => return Err(CODEX_UNAVAILABLE.into()),
        Err(_) => {
            unavailable.push("codex");
            partial = true;
        }
    }
    sessions.sort_unstable_by_key(|s| std::cmp::Reverse(s.updated));
    if sessions.len() > MAX_CANDIDATES {
        partial = true;
        sessions.truncate(MAX_CANDIDATES);
    }
    Ok((sessions, partial, unavailable))
}

pub(super) async fn list(
    root: &Path,
    query: Option<&str>,
    limit: usize,
    homes: &HistoryHomes,
) -> Result<Value, String> {
    if query.is_some_and(|s| s.len() > 512) {
        return Err("Use a search term under 512 bytes.".into());
    }
    let query = query.map(str::trim).filter(|s| !s.is_empty()).map(str::to_lowercase);
    let (sessions, mut truncated, unavailable) = discover(root, None, homes).await?;
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut rows = Vec::new();
        let started = Instant::now();
        let mut bytes_left = 32 * 1024 * 1024;
        for session in sessions {
            if rows.len() >= limit.clamp(1, 30) || bytes_left == 0 || started.elapsed() >= Duration::from_secs(3) { truncated = true; break; }
            let budget = if query.is_some() { 2 * 1024 * 1024 } else { 512 * 1024 };
            let budget = budget.min(bytes_left);
            let Some(result) = transcript(&session, &root, query.as_deref(), 0, budget) else { continue };
            bytes_left = bytes_left.saturating_sub(result.scanned_bytes);
            if query.is_some() && result.partial_scan { truncated = true; }
            if let Some(preview) = result.preview {
                rows.push(json!({"handle":session.handle(),"agent":session.source.name(),"updated_at":session.updated,
                    "matched_at":result.matched_at,"role":result.matched_role,"preview":preview}));
            }
        }
        json!({"sessions":rows,"truncated":truncated,"unavailable":unavailable})
    }).await.map_err(|_| "Project chat history lookup stopped.".into())
}

pub(super) async fn read(
    root: &Path,
    handle: &str,
    limit: usize,
    before: Option<&str>,
    homes: &HistoryHomes,
) -> Result<Value, String> {
    let selected = parse_handle(handle)?;
    let page = before.map(|s| Page::decode(s, selected.1)).transpose()?;
    let (sessions, _, _) = discover(root, Some(selected), homes).await?;
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || {
        let limit = limit.clamp(1, 50);
        let skip = page.as_ref().map_or(0, |p| p.skip);
        for session in sessions {
            if let Some(mut result) = transcript_window(&session, &root, None, skip + limit, MAX_TAIL, true, page.as_ref()) {
                if skip > result.messages.len() { return Err("This conversation changed. Read it again from the latest page.".into()); }
                if !result.matched && (result.window_start == 0 || (session.source == Source::Claude
                    && !transcript_window(&session,&root,None,0,128*1024,false,None).is_some_and(|head| head.matched))) { continue; }
                result.messages.truncate(result.messages.len() - skip);
                let mut bytes = 0;
                let count = result.messages.iter().rev().take_while(|msg| {
                    bytes += serde_json::to_vec(msg).map_or(48 * 1024, |encoded| encoded.len() + 1);
                    bytes <= 40 * 1024
                }).count();
                result.messages.drain(..result.messages.len() - count);
                let next = if result.count > skip + count {
                    Some(Page { id: session.id, end: result.window_end, skip: skip + count, leaf:page.as_ref().and_then(|p|p.leaf) })
                } else if result.window_start != 0 && (session.source == Source::Codex || result.older_parent.is_some() || result.count == 0) {
                    Some(Page { id: session.id, end: result.window_start, skip: 0, leaf:result.older_parent })
                } else { None };
                return Ok(json!({"handle":session.handle(),"agent":session.source.name(),"messages":result.messages,
                    "window":if page.is_some() {"earlier"} else {"latest"},"next_before":next.as_ref().map(Page::encode),
                    "truncated":result.partial_scan || next.is_some() || result.truncated}));
            }
        }
        Err(MISSING.into())
    }).await.map_err(|_| "Project chat history lookup stopped.")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write_rows(file: &Path, rows: &[Value]) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let text = rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n");
        fs::write(file, text + "\n").unwrap();
    }

    fn fixture(root: &Path, provider: Source, id: Uuid) -> Session {
        let relative = match provider {
            Source::Claude => {
                let bucket: String = dunce::simplified(root)
                    .to_str()
                    .unwrap()
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
                    .collect();
                Path::new(&bucket).join(format!("{id}.jsonl"))
            }
            Source::Codex => {
                PathBuf::from(format!("sessions/2026/12/09/rollout-2026-12-09T11-30-45-{id}.jsonl"))
            }
        };
        Session {
            source: provider,
            id,
            storage: root.parent().unwrap().join(provider.name()),
            relative,
            updated: 1,
            scoped_user: None,
        }
    }

    #[test]
    fn claude_scopes_a_colliding_bucket_and_reconstructs_the_visible_message_chain() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("work-repo");
        let sibling = root.with_file_name("work_repo");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&sibling).unwrap();
        let session = fixture(&root, Source::Claude, Uuid::new_v4());
        let wrong = fixture(&sibling, Source::Claude, Uuid::new_v4());
        assert_eq!(session.relative.parent(), wrong.relative.parent());
        let message = |s: &Session, cwd: &Path, parent: Option<Uuid>, role: &str, content: Value| {
            json!({
                "uuid":Uuid::new_v4(),"parentUuid":parent, "type":role,"sessionId":s.id,"cwd":dunce::simplified(cwd),
                "isSidechain":false,"message":{"role":role,"content":content}
            })
        };
        let uid = |v: &Value| Uuid::parse_str(v["uuid"].as_str().unwrap()).ok();
        let first = message(&session, &root, None, "user", json!("What was shipped?"));
        let abandoned = message(
            &session,
            &root,
            uid(&first),
            "assistant",
            json!([{"type":"text","text":"abandoned branch"}]),
        );
        let authorized = message(
            &session,
            &root,
            uid(&first),
            "assistant",
            json!([
                {"type":"thinking","thinking":"never display this"},
                {"type":"tool_use","input":{"secret":"hidden tool parameter"}},
                {"type":"text","text":"The integration was shipped."}
            ]),
        );
        let tool = message(
            &session,
            &root,
            uid(&authorized),
            "user",
            json!([
                {"type":"tool_result","content":"private command output"},{"type":"text","text":"injected tool reminder"}
            ]),
        );
        let redacted =
            message(&session, &root, uid(&tool), "user", json!("Authorization: Bearer synthetic_fixture"));
        let mut compacted =
            message(&session, &root, uid(&redacted), "user", json!("private compact summary"));
        compacted["isCompactSummary"] = json!(true);
        let other_project = message(&session, &sibling, uid(&compacted), "assistant", json!("another repo"));
        write_rows(
            &session.storage.join(&session.relative),
            &[first, abandoned, authorized, tool, redacted, compacted, other_project],
        );
        write_rows(
            &wrong.storage.join(&wrong.relative),
            &[message(&wrong, &sibling, None, "user", json!("never cross folders"))],
        );
        let (candidates, truncated) = claude_sessions(&session.storage, &root, None);
        assert!(!truncated);
        assert_eq!(candidates.len(), 2);
        let allowed: Vec<_> = candidates
            .iter()
            .filter_map(|s| transcript(s, &root, None, 10, MAX_TAIL))
            .filter(|t| t.matched)
            .collect();
        assert_eq!(allowed.len(), 1);
        assert_eq!(
            serde_json::to_value(&allowed[0].messages).unwrap(),
            json!([
                {"role":"user","text":"What was shipped?"},{"role":"assistant","text":"The integration was shipped."}
            ])
        );
        assert!(!transcript(&session, &root, Some("abandoned"), 10, MAX_TAIL).unwrap().matched);
        assert!(transcript(&session, &root, Some("integration was"), 10, MAX_TAIL).unwrap().matched);
        assert!(
            transcript(&session, &sibling, None, 10, MAX_TAIL)
                .unwrap()
                .messages
                .iter()
                .all(|m| m.text == "another repo")
        );
    }

    #[test]
    fn codex_returns_verified_visible_events_and_ignores_compaction_and_tool_payloads() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("worktree");
        let other = root.with_file_name("other-worktree");
        fs::create_dir(&root).unwrap();
        let s = fixture(&root, Source::Codex, Uuid::new_v4());
        let path = s.storage.join(&s.relative);
        let meta = json!({"type":"session_meta","payload":{"id":s.id,"cwd":dunce::simplified(&root),"base_instructions":{"text":"private instructions"}}});
        let mut private = meta.clone();
        private["payload"]["account_scoped"] = json!(true);
        private["payload"]["creator_user_id"] = json!("fixture-owner");
        assert!(!codex_meta(&private, &s, &root));
        let mut verified = s.clone();
        verified.scoped_user = Some("fixture-wrong".into());
        assert!(!codex_meta(&private, &verified, &root));
        verified.scoped_user = Some("fixture-owner".into());
        assert!(codex_meta(&private, &verified, &root));
        let context = json!({"type":"turn_context","payload":{"cwd":dunce::simplified(&root)}});
        let q = json!({"type":"event_msg","payload":{"type":"user_message","message":"Who built the connector?"}});
        let a = json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"The integrations team."}]}});
        let mut rows = vec![
            meta.clone(),
            context.clone(),
            q.clone(),
            json!({"type":"response_item","payload":{"type":"function_call_output","output":"secret command body"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"injected environment"}]}}),
            json!({"type":"compacted","payload":{"message":"private model summary","replacement_history":[{"text":"hidden"}]}}),
            a,
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"The integrations team."}}),
        ];
        write_rows(&path, &rows);
        let answer = transcript(&s, &root, None, 10, MAX_TAIL).unwrap();
        assert_eq!(
            serde_json::to_value(answer.messages).unwrap(),
            json!([
                {"role":"user","text":"Who built the connector?"},{"role":"assistant","text":"The integrations team."}
            ])
        );
        assert!(transcript(&s, &other, None, 10, MAX_TAIL).is_none());
        rows.push(json!({"type":"turn_context","payload":{"cwd":other}}));
        rows.push(q.clone());
        write_rows(&path, &rows);
        assert!(transcript(&s, &root, None, 10, MAX_TAIL).is_none());
        write_rows(
            &path,
            &[meta.clone(), context.clone(), json!({"type":"large","padding":".".repeat(1000)}), q.clone()],
        );
        assert!(transcript(&s, &root, None, 10, 200).unwrap().messages.is_empty());
        write_rows(&path, &[meta, json!({"type":"large","padding":".".repeat(1000)}), context, q]);
        assert!(transcript(&s, &root, Some("connector"), 10, 400).unwrap().matched);
    }

    #[tokio::test]
    async fn custom_owner_homes_supply_a_readable_handle_and_never_follow_a_callers_path() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let root = parent.join("worktree");
        fs::create_dir(&root).unwrap();
        let config = parent.join("custom-claude");
        let homes: HistoryHomes = serde_json::from_value(json!({
            "claudeConfigDir": config, "codexHome":parent.join("empty-codex")
        }))
        .unwrap();
        assert!(serde_json::from_value::<HistoryHomes>(json!({"codexHome":"relative-directory"})).is_err());
        assert!(serde_json::from_value::<HistoryHomes>(json!({"credential":"unused"})).is_err());
        let mut s = fixture(&root, Source::Claude, Uuid::new_v4());
        s.storage = config.join("projects");
        let first = Uuid::new_v4();
        let decision =
            format!("{} Billing integration belongs to the platform team.", "Earlier context. ".repeat(30));
        write_rows(
            &s.storage.join(&s.relative),
            &[
                json!({"uuid":first,"parentUuid":null,"sessionId":s.id,
            "cwd":root,"type":"user","message":{"role":"user","content":"Which team owns accounting?"}}),
                json!({"uuid":Uuid::new_v4(),"parentUuid":first,"sessionId":s.id,"timestamp":"2026-11-21T14:30:00Z",
            "cwd":root,"type":"assistant","message":{"role":"assistant","content":decision}}),
            ],
        );
        let listed = list(&root, Some("billing integration"), 3, &homes).await.unwrap();
        assert_eq!(listed["sessions"][0]["handle"], s.handle());
        assert!(
            listed["sessions"][0]["preview"]
                .as_str()
                .unwrap()
                .contains("Billing integration belongs to the platform team")
        );
        assert_eq!(listed["sessions"][0]["matched_at"], "2026-11-21T14:30:00Z");
        assert_eq!(listed["unavailable"], json!([]));
        assert_eq!(listed["truncated"], false);
        let chat = read(&root, &s.handle(), 1, None, &homes).await.unwrap();
        assert_eq!(chat["messages"][0]["text"], decision);
        let cursor = chat["next_before"].as_str().unwrap();
        assert!(Page::decode(cursor, Uuid::new_v4()).is_err());
        let older = read(&root, &s.handle(), 1, Some(cursor), &homes).await.unwrap();
        assert_eq!(older["messages"][0]["text"], "Which team owns accounting?");
        assert!(older["next_before"].is_null());
        assert!(read(&root, "claude:../other", 2, None, &homes).await.is_err());
        assert!(read(&root, &format!("claude:{}", Uuid::new_v4()), 2, None, &homes).await.is_err());
    }

    #[tokio::test]
    async fn codex_queries_only_account_visible_threads_and_rechecks_paths_and_cwd_for_a_handle() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("checkout");
        let s = fixture(&root, Source::Codex, Uuid::new_v4());
        let other = root.with_file_name("sibling");
        let (client, server) = tokio::io::duplex(16_384);
        let (mut server_read, mut server_write) = tokio::io::split(server);
        let (client_read, mut input) = tokio::io::split(client);
        let mut output = tokio::io::BufReader::new(client_read);
        let backend = async {
            let mut incoming = tokio::io::BufReader::new(&mut server_read);
            let _ = stream::event(&mut incoming).await.unwrap();
            stream::rpc(&mut server_write, json!({"id":1,"result":{"userAgent":"codex fixture"}}))
                .await
                .unwrap();
            assert_eq!(stream::event(&mut incoming).await.unwrap().unwrap()["method"], "initialized");
            let account = stream::event(&mut incoming).await.unwrap().unwrap();
            assert_eq!(account["method"], "account/read");
            assert_eq!(account["params"]["refreshToken"], false);
            stream::rpc(
                &mut server_write,
                json!({"id":2,"result":{"account":{"type":"chatgpt"},"userId":"fixture-owner"}}),
            )
            .await
            .unwrap();
            let probe = stream::event(&mut incoming).await.unwrap().unwrap();
            assert_eq!(probe["params"]["includedThreadIds"], json!([]));
            stream::rpc(
                &mut server_write,
                json!({"id":3,"error":{"code":-32602,"message":"Expected boolean"}}),
            )
            .await
            .unwrap();
            let request = stream::event(&mut incoming).await.unwrap().unwrap();
            assert_eq!(request["method"], "thread/list");
            assert_eq!(request["params"]["currentAccountOnly"], true);
            assert_eq!(request["params"]["cwd"], json!(dunce::simplified(&root)));
            assert_eq!(request["params"]["includedThreadIds"], json!([s.id]));
            let item = json!({"id":s.id,"cwd":dunce::simplified(&root),"path":s.storage.join(&s.relative),"updatedAt":42});
            let mut bad_folder = item.clone();
            bad_folder["cwd"] = json!(other);
            let mut bad_path = item.clone();
            bad_path["path"] = json!(other.join("auth.json"));
            let mut subagent = item.clone();
            subagent["parentThreadId"] = json!(Uuid::new_v4());
            stream::rpc(
                &mut server_write,
                json!({"id":4,"result":{"data":[bad_folder,bad_path,subagent,item],"nextCursor":null}}),
            )
            .await
            .unwrap();
        };
        let (_, result) =
            tokio::join!(backend, codex_index(&mut input, &mut output, &s.storage, &root, Some(s.id)));
        let (records, partial) = result.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].handle(), s.handle());
        assert_eq!(records[0].scoped_user.as_deref(), Some("fixture-owner"));
        assert!(!partial);
        assert!(parse_handle("codex:../../private.jsonl").is_err());
        assert!(parse_handle("acp:00000000-0000-0000-0000-000000000000").is_err());
    }
}
