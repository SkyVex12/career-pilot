//! A live snapshot belongs to one question. Long snapshots stay available to the MCP
//! helper over loopback until the turn ends, including cancellation or a provider crash.
use super::agent::AnswerMode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;
use uuid::Uuid;

const MAX_CHARS: usize = 512_000;
const INLINE_CHARS: usize = 48_000;
const OPENING_CHARS: usize = 3_000;
const PAGE_CHARS: usize = 6_000;
// A JSON string may use six bytes per scalar for escaped control characters.
const MAX_QUERY_FRAME: usize = 256 * 6 + 128;
const MAX_PAGE_FRAME: usize = PAGE_CHARS * 6 + 128;
const UNAVAILABLE: &str = "The meeting discussion is no longer available for this question.";

pub(super) fn validate(text: Option<&str>, mode: AnswerMode) -> Result<(), String> {
    if let Some(text) = text {
        if mode == AnswerMode::Standalone {
            return Err("Meeting context can only be used for a live question.".into());
        }
        if text.trim().is_empty() || text.chars().nth(MAX_CHARS).is_some() {
            return Err("Meeting context must contain 1 to 512,000 characters.".into());
        }
    }
    Ok(())
}

fn long(text: &str) -> bool {
    text.chars().nth(INLINE_CHARS).is_some()
}

/// Older cards have a position marker in the frozen discussion, even when two cards have the same text.
pub(super) fn before_selected_question(text: &str) -> Option<&str> {
    if text.starts_with("[Selected meeting question]\n") {
        Some("")
    } else {
        text.split_once("\n[Selected meeting question]\n").map(|(before, _)| before)
    }
}

pub(super) fn tail(text: &str, chars: usize) -> &str {
    text.char_indices().nth_back(chars).map_or(text, |(byte, ch)| &text[byte + ch.len_utf8()..])
}

pub(super) fn preview(text: &str) -> Cow<'_, str> {
    if !long(text) {
        return Cow::Borrowed(text);
    }
    let first = text.char_indices().nth(OPENING_CHARS).unwrap().0;
    let last = text.char_indices().nth_back(INLINE_CHARS - OPENING_CHARS - 1).unwrap().0;
    Cow::Owned(format!(
        "{}\n[… earlier discussion available via read_meeting_context …]\n{}",
        &text[..first],
        &text[last..]
    ))
}

// Both sides authenticate before the helper accepts text. If the process exits and the
// OS recycles its port, another listener can't supply unrelated content to a stale helper.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Endpoint {
    port: u16,
    request_key: Uuid,
    response_key: Uuid,
}

pub(super) struct LiveReader {
    descriptor: tempfile::NamedTempFile,
    task: JoinHandle<()>,
}

#[cfg(unix)]
fn descriptor_file() -> std::io::Result<tempfile::NamedTempFile> {
    // NamedTempFile creates a new file with mode 0600.
    tempfile::NamedTempFile::new()
}

#[cfg(windows)]
fn descriptor_file() -> std::io::Result<tempfile::NamedTempFile> {
    use std::mem::{size_of, size_of_val};
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SECURITY_MAX_SID_SIZE, TOKEN_QUERY,
        TOKEN_USER, TokenUser,
    };
    use windows::Win32::Storage::FileSystem::{
        CREATE_NEW, CreateFileW, DELETE, FILE_ATTRIBUTE_TEMPORARY, FILE_FLAG_DELETE_ON_CLOSE,
        FILE_SHARE_DELETE, FILE_SHARE_READ,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::core::{HSTRING, Owned, PWSTR};

    // A custom TMP directory may have a shared ACL. Supply the user SID as owner and
    // sole grantee at file creation, with inheritance blocked before any bytes are written.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let token = Owned::new(token);
        let mut user =
            [0usize; (size_of::<TOKEN_USER>() + SECURITY_MAX_SID_SIZE as usize).div_ceil(size_of::<usize>())];
        let mut used = 0;
        GetTokenInformation(
            *token,
            TokenUser,
            Some(user.as_mut_ptr().cast()),
            size_of_val(&user) as u32,
            &mut used,
        )?;
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut sid)?;
        let _sid_buffer = Owned::new(HLOCAL(sid.0.cast()));
        let sid = sid.to_string().map_err(std::io::Error::other)?;
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(format!("O:{sid}D:P(A;;FA;;;{sid})")),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )?;
        let _descriptor_buffer = Owned::new(HLOCAL(descriptor.0));
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            ..Default::default()
        };
        tempfile::Builder::new().make(|path| {
            let file = CreateFileW(
                &HSTRING::from(path.as_os_str()),
                GENERIC_READ.0 | GENERIC_WRITE.0 | DELETE.0,
                FILE_SHARE_READ | FILE_SHARE_DELETE,
                Some(&attributes),
                CREATE_NEW,
                FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE,
                None,
            )?;
            Ok(std::fs::File::from_raw_handle(file.0))
        })
    }
}

async fn read_frame(socket: &mut TcpStream, max: usize) -> std::io::Result<Vec<u8>> {
    let size = socket.read_u32().await? as usize;
    if !(1..=max).contains(&size) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; size];
    socket.read_exact(&mut bytes).await?;
    Ok(bytes)
}

async fn write_frame(socket: &mut TcpStream, bytes: &[u8]) -> std::io::Result<()> {
    socket.write_u32(bytes.len() as u32).await?;
    socket.write_all(bytes).await
}

impl LiveReader {
    pub(super) fn path(&self) -> &Path {
        self.descriptor.path()
    }

    pub(super) async fn for_overflow(text: Option<&str>) -> Result<Option<Self>, String> {
        let Some(text) = text.filter(|text| long(text)) else { return Ok(None) };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "Could not open the live meeting context reader on this computer.")?;
        let port = listener.local_addr().map_err(|_| "Could not locate the meeting context reader.")?.port();
        let keys = Endpoint { port, request_key: Uuid::new_v4(), response_key: Uuid::new_v4() };
        // This descriptor is separate from the locked liveness lease. Windows denies
        // reads in its locked range, including reads from another process of the same user.
        let mut descriptor =
            descriptor_file().map_err(|_| "Could not create a private meeting context reader.")?;
        serde_json::to_writer(descriptor.as_file_mut(), &keys)
            .map_err(|_| "Could not prepare the private meeting context reader.")?;
        let text: Arc<str> = Arc::from(text);
        let task = tokio::spawn(async move {
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    _ = clients.join_next(), if !clients.is_empty() => {}
                    next = listener.accept(), if clients.len() < 4 => {
                        let Ok((mut socket, _)) = next else { break };
                        let text = text.clone();
                        let keys = keys.clone();
                        clients.spawn(async move {
                            let _ = timeout(Duration::from_secs(3), async {
                                let mut provided = [0; 16];
                                socket.read_exact(&mut provided).await?;
                                if &provided != keys.request_key.as_bytes() {
                                    return Ok(());
                                }
                                socket.write_all(keys.response_key.as_bytes()).await?;
                                let request = read_frame(&mut socket, MAX_QUERY_FRAME).await?;
                                let (start, query, limit): (usize, Option<String>, usize) =
                                    serde_json::from_slice(&request)?;
                                let page = page(&text, start, query.as_deref(), limit.clamp(1, PAGE_CHARS));
                                write_frame(&mut socket, &serde_json::to_vec(&page)?).await?;
                                socket.shutdown().await?;
                                std::io::Result::Ok(())
                            }).await;
                        });
                    }
                }
            }
        });
        Ok(Some(Self { descriptor, task }))
    }
}

impl Drop for LiveReader {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Endpoint {
    pub(super) fn load(path: &Path) -> Option<Self> {
        use std::io::Read;
        let file = std::fs::File::open(path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > 512 {
            return None;
        }
        serde_json::from_reader(file.take(513)).ok()
    }

    pub(super) async fn read(
        &self,
        start: usize,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Value, String> {
        if query.is_some_and(|q| q.trim().is_empty() || q.chars().nth(256).is_some()) {
            return Err("Supply a search phrase of 1 to 256 characters.".into());
        }
        timeout(Duration::from_secs(4), async {
            let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port)).await.ok()?;
            socket.write_all(self.request_key.as_bytes()).await.ok()?;
            let mut reply = [0; 16];
            socket.read_exact(&mut reply).await.ok()?;
            if &reply != self.response_key.as_bytes() {
                return None;
            }
            let request = serde_json::to_vec(&(start, query, limit)).ok()?;
            write_frame(&mut socket, &request).await.ok()?;
            let bytes = read_frame(&mut socket, MAX_PAGE_FRAME).await.ok()?;
            serde_json::from_slice(&bytes).ok()
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| UNAVAILABLE.to_owned())
    }
}

fn page(text: &str, start: usize, query: Option<&str>, limit: usize) -> Value {
    let total = text.chars().count();
    let start = start.min(total);
    let byte = text.char_indices().nth(start).map_or(text.len(), |(byte, _)| byte);
    let mut tail = &text[byte..];
    let mut position = start;
    if let Some(query) = query {
        let Some(hit) = tail.find(query) else {
            return json!({"total_characters":total,"found":false});
        };
        let before = &tail[..hit];
        let preceding = match (limit / 4).min(300) {
            0 => hit,
            context => before.char_indices().nth_back(context - 1).map_or(0, |(i, _)| i),
        };
        position += tail[..preceding].chars().count();
        tail = &tail[preceding..];
    }
    let page_end = tail.char_indices().nth(limit).map_or(tail.len(), |(byte, _)| byte);
    let mut row = json!({"start":position, "text":&tail[..page_end], "total_characters":total});
    if page_end < tail.len() {
        row["next_start"] = json!(position + limit);
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn descriptor_is_private_to_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let descriptor = descriptor_file().unwrap();
        assert_eq!(descriptor.as_file().metadata().unwrap().permissions().mode() & 0o077, 0);
    }

    #[cfg(windows)]
    #[test]
    fn descriptor_has_a_protected_dacl_with_one_grant_to_its_owner() {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{HANDLE, HLOCAL};
        use windows::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
        use windows::Win32::Security::{
            ACCESS_ALLOWED_ACE, DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl,
            OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SE_DACL_PROTECTED,
        };
        use windows::core::Owned;

        let file = descriptor_file().unwrap();
        unsafe {
            let mut owner = PSID::default();
            let mut acl = std::ptr::null_mut();
            let mut sd = PSECURITY_DESCRIPTOR::default();
            GetSecurityInfo(
                HANDLE(file.as_raw_handle()),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                Some(&mut owner),
                None,
                Some(&mut acl),
                None,
                Some(&mut sd),
            )
            .ok()
            .unwrap();
            let _allocation = Owned::new(HLOCAL(sd.0));
            let (mut control, mut revision) = (0, 0);
            GetSecurityDescriptorControl(sd, &mut control, &mut revision).unwrap();
            assert_ne!(control & SE_DACL_PROTECTED.0, 0);
            assert!(!acl.is_null());
            assert_eq!((*acl).AceCount, 1);
            let mut entry = std::ptr::null_mut();
            GetAce(acl, 0, &mut entry).unwrap();
            let ace = &*entry.cast::<ACCESS_ALLOWED_ACE>();
            assert_eq!(ace.Header.AceType, 0); // ACCESS_ALLOWED_ACE_TYPE
            EqualSid(owner, PSID(std::ptr::addr_of!(ace.SidStart).cast_mut().cast())).unwrap();
        }
    }

    #[tokio::test]
    async fn a_short_discussion_stays_inline_and_ephemeral_access_rejects_other_turns() {
        let marker = "🟢".repeat(INLINE_CHARS);
        assert!(matches!(preview(&marker), Cow::Borrowed(_)));
        assert!(LiveReader::for_overflow(Some(&marker)).await.unwrap().is_none());
        let text = marker + "Q\n\"Shipped\"";
        let reader = LiveReader::for_overflow(Some(&text)).await.unwrap().unwrap();
        let endpoint = Endpoint::load(reader.path()).unwrap();
        let mut other_turn = endpoint.clone();
        other_turn.request_key = Uuid::new_v4();
        assert!(other_turn.read(0, None, 5).await.is_err());
        assert_eq!(endpoint.read(INLINE_CHARS, None, 1).await.unwrap()["text"], "Q");
        assert_eq!(endpoint.read(0, Some("Q"), 1).await.unwrap()["text"], "Q");
        assert_eq!(endpoint.read(0, Some("Q\n\"Shipped\""), 1).await.unwrap()["text"], "Q");
        assert_eq!(endpoint.read(0, Some("missing"), 100).await.unwrap()["found"], false);
        assert!(endpoint.read(0, Some("  "), 100).await.is_err());
        let limit = "🗣".repeat(MAX_CHARS);
        assert!(validate(Some(&limit), AnswerMode::MeetingTyped).is_ok());
        assert!(validate(Some(&(limit + "a")), AnswerMode::Meeting).is_err());
        assert!(validate(Some("   "), AnswerMode::Meeting).is_err());
        assert!(validate(Some("Project note"), AnswerMode::Standalone).is_err());
    }
}
