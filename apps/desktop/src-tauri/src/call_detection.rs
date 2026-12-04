//! Local call evidence and lifecycle. No audio capture, source content retention or networking.
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[cfg(windows)]
#[path = "call_window_lookup.rs"]
mod window_lookup;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CallPhase {
    Incoming,
    Active,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Suggestion {
    pub id: String,
    pub platform: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<CallPhase>,
}
#[derive(Clone, Debug)]
pub(super) struct Evidence {
    pub key: String,
    pub app: String,
    pub audio: bool,
    /// Authoritative call-state metadata, independent of microphone/audio routing.
    pub call_phase: Option<CallPhase>,
    pub(super) chrome: Option<ChromePage>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChromeStage {
    Setup,
    Joined,
}

#[derive(Clone, Debug)]
pub(super) struct ChromePage {
    window_key: String,
    tab_id: Option<String>,
    document_id: Option<String>,
    stage: ChromeStage,
}

impl ChromePage {
    fn key(&self) -> String {
        self.tab_id
            .as_ref()
            .map_or_else(|| self.window_key.clone(), |tab| format!("{}/{}", self.window_key, tab))
    }

    fn starts_new_visit(&self, previous: &Self) -> bool {
        match (previous.stage, self.stage) {
            (ChromeStage::Joined, ChromeStage::Setup) => true,
            (ChromeStage::Setup, ChromeStage::Joined) => false,
            _ => previous.document_id.as_ref().zip(self.document_id.as_ref()).is_some_and(|(a, b)| a != b),
        }
    }
}
#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct DetectionDiagnostics {
    pub microphone_active: Option<bool>,
    pub microphone_apps: Vec<String>,
    pub inspected_windows: u32,
    pub matched_calls: Vec<String>,
    pub inspection_limited: bool,
    pub notifications_allowed: bool,
}
#[derive(Default)]
pub(super) struct DetectionSample {
    pub evidence: Vec<Evidence>,
    pub notifications: bool,
    pub diagnostics: DetectionDiagnostics,
    #[cfg(windows)]
    pub finished_calls: Vec<String>,
}
#[derive(Default)]
struct Tracked {
    id: String,
    app: String,
    phase: Option<CallPhase>,
    first: u64,
    last: u64,
    offered: bool,
    accepted: bool,
    end_offered: bool,
    retired: bool,
    suppressed: bool,
    chrome: Option<ChromePage>,
}
impl Tracked {
    fn owns(&self, suggestion: &Suggestion) -> bool {
        match suggestion.kind {
            "start" => suggestion.id == self.id,
            "end" => suggestion.id.strip_prefix("end:") == Some(self.id.as_str()),
            _ => false,
        }
    }
}
#[derive(Default)]
pub(super) struct Detector {
    calls: BTreeMap<String, Tracked>,
    sequence: u64,
    pub pending: Option<Suggestion>,
}
impl Detector {
    pub fn suppress_adapter(&mut self, adapter: &str) {
        if self
            .pending
            .as_ref()
            .is_some_and(|s| self.calls.values().any(|call| call.owns(s) && call.app == adapter))
        {
            self.pending = None;
        }
        for call in self.calls.values_mut() {
            call.suppressed = call.app == adapter;
            if call.suppressed {
                call.offered = true;
                call.end_offered = true;
            }
        }
    }
    #[cfg(any(not(windows), test))]
    pub fn tracking(&self) -> bool {
        !self.calls.is_empty()
    }

    #[cfg(windows)]
    pub fn tracked_native_apps(&self) -> BTreeSet<String> {
        self.calls
            .values()
            .filter(|call| call.phase.is_none() && !call.retired && !call.suppressed)
            .map(|call| call.app.clone())
            .collect()
    }
    /// Delivery may hide an unanswered prompt during a failed or empty adapter
    /// sample without changing its occurrence or the user's dismissal state.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn pending_has_evidence(&self, evidence: &[Evidence]) -> bool {
        self.pending.as_ref().is_some_and(|pending| {
            pending.kind == "end"
                || self
                    .calls
                    .iter()
                    .any(|(key, call)| call.id == pending.id && evidence.iter().any(|item| item.key == *key))
        })
    }
    /// Only healthy idle metadata may retire a call; errors/unknown state must
    /// not call this method. Pass active=false to forget a removed configuration
    /// without an end review. A retired identity is immediately reusable, while
    /// an accepted running session keeps its conservative end review.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn retire(&mut self, keys: &[String], now: u64, active: bool) {
        let mut authoritative_ended = false;
        for key in keys {
            let Some(mut call) = self.calls.remove(key) else { continue };
            authoritative_ended |= active && call.phase.is_some();
            if self.pending.as_ref().is_some_and(|s| s.id == call.id && s.kind == "start") {
                self.pending = None;
            }
            if call.accepted && active {
                self.sequence = self.sequence.wrapping_add(1);
                let retired_key = format!("retired:{}:{key}", self.sequence);
                // Wait a full quiet interval after confirmed retirement. Never end
                // assistance automatically, including for a rejected/missed call.
                call.last = now;
                call.retired = true;
                self.calls.insert(retired_key, call);
            } else if self.pending.as_ref().is_some_and(|s| call.owns(s)) {
                self.pending = None;
            }
        }
        if authoritative_ended {
            // A subsequent call may have reused the existing Copilot session
            // without accepting another start prompt. Review its end only after
            // the last confirmed retirement has also had a full quiet interval.
            for call in self.calls.values_mut().filter(|call| call.retired && call.accepted) {
                call.last = now;
            }
        }
    }
    pub fn defer_pending(&mut self) {
        if let Some(pending) = self.pending.take()
            && let Some(call) = self.calls.values_mut().find(|call| call.owns(&pending))
        {
            // OS suppression or a temporary pause is not a dismissal. Only retry
            // unanswered suggestions; a user-dismissed call stays suppressed.
            if pending.kind == "start" {
                call.offered = false;
            } else {
                call.end_offered = false;
            }
        }
    }
    /// A known connecting call must not trigger assistance yet, but it makes
    /// ending an older accepted session premature, including across an ADB outage.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn defer_end_review(&mut self, now: u64) {
        if self.pending.as_ref().is_some_and(|suggestion| suggestion.kind == "end") {
            self.defer_pending();
        }
        for call in self.calls.values_mut().filter(|call| call.accepted) {
            call.last = now;
        }
    }
    fn chrome_key(&mut self, page: &ChromePage) -> String {
        let key = page.key();
        if page.tab_id.is_some() {
            // A window with temporarily unavailable tab metadata may already own
            // the offer. Promote that occurrence once the real tab is available.
            if !self.calls.contains_key(&key)
                && let Some(previous) = self.calls.remove(&page.window_key)
            {
                self.calls.insert(key.clone(), previous);
            }
            return key;
        }
        // Full-screen and app-mode windows can hide the tab strip. Retain the
        // last matched tab's dismissal across that temporary loss of identity.
        self.calls
            .iter()
            .filter(|(_, call)| {
                !call.retired && call.chrome.as_ref().is_some_and(|old| old.window_key == page.window_key)
            })
            .max_by_key(|(_, call)| call.last)
            .map_or(key, |(known, _)| known.clone())
    }

    pub fn tick(&mut self, now: u64, evidence: &[Evidence], allowed: bool, active: bool) {
        if !allowed {
            self.defer_pending();
        }
        for e in evidence {
            let key = e.chrome.as_ref().map_or_else(|| e.key.clone(), |page| self.chrome_key(page));
            if let Some(page) = &e.chrome {
                if self
                    .calls
                    .get(&key)
                    .and_then(|call| call.chrome.as_ref())
                    .is_some_and(|previous| page.starts_new_visit(previous))
                {
                    self.retire(std::slice::from_ref(&key), now, active);
                }
                // A tab can close and reopen between scans while its old banner
                // is still visible. Only replace it for a genuinely new offer.
                if allowed
                    && !active
                    && e.audio
                    && !self.calls.contains_key(&key)
                    && let Some(pending) = &self.pending
                    && pending.kind == "start"
                    && self.calls.iter().any(|(other_key, call)| {
                        call.owns(pending)
                            && call.chrome.as_ref().is_some_and(|old| old.window_key == page.window_key)
                            && !evidence.iter().any(|item| &item.key == other_key)
                    })
                {
                    self.pending = None;
                }
            }
            if !self.calls.contains_key(&key) && !e.audio && e.call_phase.is_none() {
                continue;
            }
            if !self.calls.contains_key(&key) {
                self.sequence = self.sequence.wrapping_add(1);
            }
            let c = self.calls.entry(key).or_insert(Tracked {
                // Notification IDs can be reused by the next call. Never let an
                // old popup response target that new occurrence after retirement.
                id: if matches!(e.app.as_str(), "Browser" | "Zoom") {
                    format!("call:{}:{}", self.sequence, e.app)
                } else if e.call_phase.is_some() {
                    format!("call:{}:{}", self.sequence, e.key)
                } else {
                    e.key.clone()
                },
                app: e.app.clone(),
                phase: e.call_phase,
                first: now,
                last: now,
                ..Default::default()
            });
            c.last = now;
            if let Some(page) = &e.chrome {
                let mut page = page.clone();
                if let Some(previous) = &c.chrome {
                    if page.tab_id.is_none() {
                        page.tab_id = previous.tab_id.clone();
                    }
                    // A missing document ID can result from an ambiguous frame tree.
                    if page.document_id.is_none() && page.stage == previous.stage {
                        page.document_id = previous.document_id.clone();
                    }
                }
                c.chrome = Some(page);
            }
            // CallStyle can change from ringing to ongoing using the same key.
            // Do not regress a confirmed active call on a delayed ringing sample.
            if c.phase != Some(CallPhase::Active) && e.call_phase.is_some() {
                c.phase = e.call_phase;
            }
            if let Some(pending) = self.pending.as_mut().filter(|s| s.id == c.id && s.kind == "start") {
                pending.phase = c.phase;
            }
            if active && !c.accepted {
                c.offered = true;
            }
            let ready_on_first_sample =
                cfg!(windows) && matches!(e.app.as_str(), "Browser" | "Zoom") && e.audio;
            if allowed
                && !active
                && !c.offered
                && (ready_on_first_sample
                    || c.phase == Some(CallPhase::Incoming)
                    || now.saturating_sub(c.first) >= 5)
                && self.pending.is_none()
            {
                c.offered = true;
                self.pending = Some(Suggestion {
                    id: c.id.clone(),
                    platform: e.app.clone(),
                    kind: "start",
                    phase: c.phase,
                });
            }
        }
        // A subsequent Chrome meeting can use the same assistance session after
        // its tab or visit changes. Review the end only after call controls go quiet.
        if active && evidence.iter().any(|item| item.chrome.is_some()) {
            self.defer_end_review(now);
        }
        // An ongoing/unknown authoritative occurrence can still be using the
        // current Copilot session. It must not receive an old call's end prompt.
        let authoritative_present =
            self.calls.values().any(|c| c.phase.is_some() && !c.retired && !c.suppressed);
        if authoritative_present {
            if self.pending.as_ref().is_some_and(|s| s.kind == "end") {
                self.defer_pending();
            }
            for call in self.calls.values_mut().filter(|call| call.accepted && call.retired) {
                call.last = now;
            }
        }
        for c in self.calls.values_mut() {
            if now.saturating_sub(c.last) >= 120
                && !authoritative_present
                && (c.phase.is_none() || c.retired)
                && c.accepted
                && active
                && !c.suppressed
                && !c.end_offered
                && allowed
                && self.pending.is_none()
            {
                c.end_offered = true;
                self.pending = Some(Suggestion {
                    id: format!("end:{}", c.id),
                    platform: c.app.clone(),
                    kind: "end",
                    phase: None,
                });
            }
        }
        if self.pending.as_ref().is_some_and(|s| {
            (s.kind == "end" && !active)
                || (s.kind == "start"
                    && (active
                        || self
                            .calls
                            .values()
                            .find(|call| call.id == s.id)
                            .is_none_or(|c| c.phase.is_none() && now.saturating_sub(c.last) >= 120)))
        }) {
            self.pending = None;
        }
        // An unavailable Android bridge is not evidence that a call finished.
        // Its bounded adapter explicitly retires occurrences after healthy idle
        // observations, preserving dismissals even across a prolonged outage.
        self.calls.retain(|_, c| {
            (!c.retired || active)
                && ((c.phase.is_some() && !c.retired)
                    || now.saturating_sub(c.last) < 300
                    || (c.accepted && active))
        });
    }
    pub fn respond(&mut self, id: &str, accept: bool) -> Option<Suggestion> {
        let s = self.pending.as_ref()?;
        if s.id != id {
            return None;
        }
        let s = self.pending.take()?;
        if let Some(c) = self.calls.values_mut().find(|call| call.owns(&s))
            && s.kind == "start"
        {
            c.accepted = accept;
        }
        Some(s)
    }
}

fn app_name(exe: &str) -> Option<&'static str> {
    match exe.to_ascii_lowercase().as_str() {
        "zoom.exe" => Some("Zoom"),
        "ms-teams.exe" | "teams.exe" => Some("Teams"),
        "slack.exe" => Some("Slack"),
        "discord.exe" => Some("Discord"),
        "whatsapp.exe" => Some("WhatsApp"),
        "chrome.exe" | "msedge.exe" | "firefox.exe" | "brave.exe" => Some("Browser"),
        "hd-player.exe" => Some("BlueStacks"),
        "dnplayer.exe" | "ldplayer.exe" => Some("LDPlayer"),
        "phoneexperiencehost.exe" => Some("Phone Link"),
        _ => None,
    }
}
fn has_microphone_button(names: &BTreeSet<String>) -> bool {
    ["mute microphone", "unmute microphone", "turn off microphone", "turn on microphone"]
        .iter()
        .any(|name| names.contains(*name))
}

/// Conservative English accessibility-label adapters. Titles are never evidence.
pub(super) fn call_controls(app: &str, names: &BTreeSet<String>) -> bool {
    let has = |choices: &[&str]| choices.iter().any(|v| names.contains(*v));
    let mic = has_microphone_button(names) || has(&["mute", "unmute", "mute my audio", "unmute my audio"]);
    let end = match app {
        "Zoom" => has(&["leave", "leave meeting", "end meeting"]),
        "Teams" => has(&["leave", "hang up"]),
        "Slack" => has(&["leave huddle", "leave call"]),
        "Discord" => has(&["disconnect"]),
        "WhatsApp" | "FaceTime" | "Phone Link" | "BlueStacks" | "LDPlayer" => has(&["end call", "hang up"]),
        "Browser" => has(&["leave call", "leave meeting", "hang up"]),
        _ => false,
    };
    mic && end
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct ZoomMeetingView {
    visible_video: bool,
    owns_toolbar: bool,
}

#[cfg(any(windows, test))]
impl ZoomMeetingView {
    fn confirms_call(&self, buttons: &BTreeSet<String>) -> bool {
        // Modern Zoom can auto-hide its controls. The native meeting window
        // still owns its conferencing toolbar and displays its video container.
        if self.visible_video && self.owns_toolbar {
            return true;
        }
        let has = |choices: &[&str]| choices.iter().any(|label| buttons.contains(*label));
        let audio = has_microphone_button(buttons)
            || has(&["audio", "mute", "unmute", "mute my audio", "unmute my audio"]);
        audio
            && has(&["end", "leave", "end meeting", "leave meeting"])
            && has(&["participants", "manage participants", "share screen", "host tools"])
    }
}

#[cfg(windows)]
fn zoom_meeting_view(hwnd: windows::Win32::Foundation::HWND) -> Option<ZoomMeetingView> {
    use windows::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::{
            EnumChildWindows, FindWindowExW, GW_OWNER, GetClassNameW, GetWindow, IsWindowVisible,
        },
    };
    use windows_core::{BOOL, PCWSTR, w};

    fn class_is(hwnd: HWND, expected: &str) -> bool {
        let mut name = [0u16; 96];
        let length = unsafe { GetClassNameW(hwnd, &mut name) } as usize;
        name[..length].iter().copied().eq(expected.encode_utf16())
    }

    unsafe extern "system" fn check_video(child: HWND, context: LPARAM) -> BOOL {
        if unsafe { IsWindowVisible(child).as_bool() } && class_is(child, "VideoContainerWndClass") {
            // EnumChildWindows invokes this callback synchronously.
            unsafe { *(context.0 as *mut bool) = true };
            return false.into();
        }
        true.into()
    }

    if !class_is(hwnd, "ConfMultiTabContentWndClass") {
        return None;
    }
    let mut visible_video = false;
    let _ =
        unsafe { EnumChildWindows(Some(hwnd), Some(check_video), LPARAM((&raw mut visible_video) as isize)) };
    let mut cursor = None;
    let mut owns_toolbar = false;
    // Zoom keeps the auto-hidden toolbar visible to Windows at zero size.
    // A fully hidden, pre-created toolbar does not confirm an active meeting.
    while let Ok(toolbar) =
        unsafe { FindWindowExW(None, cursor, w!("ZPToolBarParentWndClass"), PCWSTR::null()) }
    {
        if unsafe { IsWindowVisible(toolbar).as_bool() }
            && unsafe { GetWindow(toolbar, GW_OWNER) }.is_ok_and(|owner| owner == hwnd)
        {
            owns_toolbar = true;
            break;
        }
        cursor = Some(toolbar);
    }
    Some(ZoomMeetingView { visible_video, owns_toolbar })
}

#[cfg(any(windows, test))]
fn windows_call_evidence(
    pid: u32,
    exe: &str,
    app: &str,
    names: &BTreeSet<String>,
    microphone_active: bool,
    zoom_view: Option<&ZoomMeetingView>,
) -> Option<Evidence> {
    // Chrome can use the microphone in Meet's preview before a Leave button exists.
    // A media player's Mute button or a site's generic Join button is insufficient.
    let meet_setup = exe == "chrome.exe"
        && microphone_active
        && (names.contains("join now") || names.contains("ask to join"))
        && has_microphone_button(names);
    let zoom_meeting = exe == "zoom.exe" && zoom_view.is_some_and(|view| view.confirms_call(names));
    (meet_setup || zoom_meeting || call_controls(app, names)).then(|| Evidence {
        key: format!("{pid}:{app}"),
        app: app.into(),
        audio: microphone_active,
        call_phase: None,
        chrome: None,
    })
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) fn sample_with_tracking(_tracking: bool) -> Result<DetectionSample, String> {
    Ok(DetectionSample::default())
}

#[cfg(windows)]
fn chrome_window_key(pid: u32, window: &windows::Win32::UI::Accessibility::IUIAutomationElement) -> String {
    let hwnd = unsafe { window.CachedNativeWindowHandle() }.unwrap_or_default();
    format!("{pid}:Browser:{}", hwnd.0 as usize)
}

#[cfg(windows)]
fn accessibility_id(element: &windows::Win32::UI::Accessibility::IUIAutomationElement) -> Option<String> {
    use windows::Win32::System::Ole::{
        SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
    };
    unsafe {
        // UI Automation owns the integer format. Only compare opaque runtime IDs.
        let raw = element.GetRuntimeId().ok()?;
        if raw.is_null() {
            return None;
        }
        let id = (|| {
            let first = SafeArrayGetLBound(raw, 1).ok()?;
            let last = SafeArrayGetUBound(raw, 1).ok()?;
            if !(0..32).contains(&last.checked_sub(first)?) {
                return None;
            }
            let mut parts = Vec::new();
            for index in first..=last {
                let mut part: i32 = 0;
                SafeArrayGetElement(raw, &index, (&raw mut part).cast()).ok()?;
                parts.push(format!("{part:x}"));
            }
            Some(parts.join("."))
        })();
        let _ = SafeArrayDestroy(raw);
        id
    }
}

#[cfg(windows)]
fn chrome_selected_tab(
    automation: &windows::Win32::UI::Accessibility::IUIAutomation2,
    window: &windows::Win32::UI::Accessibility::IUIAutomationElement,
) -> Option<String> {
    use windows::Win32::{System::Variant::VARIANT, UI::Accessibility::*};
    unsafe {
        let kind = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_TabItemControlTypeId.0))
            .ok()?;
        let selected = automation
            .CreatePropertyCondition(UIA_SelectionItemIsSelectedPropertyId, &VARIANT::from(true))
            .ok()?;
        let filter = automation.CreateAndCondition(&kind, &selected).ok()?;
        let tabs = window.FindAll(TreeScope_Descendants, &filter).ok()?;
        // A selected ARIA tab inside a web document is unrelated to Chrome's
        // tab strip. Its nearest document/window ancestor distinguishes them.
        let document = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_DocumentControlTypeId.0))
            .ok()?;
        let native_window = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_WindowControlTypeId.0))
            .ok()?;
        let boundary = automation.CreateOrCondition(&document, &native_window).ok()?;
        let walker = automation.CreateTreeWalker(&boundary).ok()?;
        for index in 0..tabs.Length().ok()?.min(32) {
            let Ok(tab) = tabs.GetElement(index) else { continue };
            let Ok(parent) = walker.NormalizeElement(&tab) else { continue };
            if automation.CompareElements(&parent, window).is_ok_and(|same| same.as_bool()) {
                return accessibility_id(&tab);
            }
        }
        None
    }
}

#[cfg(windows)]
fn chrome_document(
    automation: &windows::Win32::UI::Accessibility::IUIAutomation2,
    window: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    visible: &windows::Win32::UI::Accessibility::IUIAutomationCondition,
) -> Option<String> {
    use windows::Win32::{System::Variant::VARIANT, UI::Accessibility::*};
    unsafe {
        let document = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(UIA_DocumentControlTypeId.0))
            .ok()?;
        let filter = automation.CreateAndCondition(&document, visible).ok()?;
        let documents = window.FindAll(TreeScope_Descendants, &filter).ok()?;
        if documents.Length().ok()? != 1 {
            return None;
        }
        accessibility_id(&documents.GetElement(0).ok()?)
    }
}

#[cfg(any(windows, test))]
fn window_has_microphone(
    pid: u32,
    app: &str,
    exe: &str,
    input_pids: &BTreeSet<u32>,
    audio_apps: &BTreeSet<String>,
) -> bool {
    // These clients can assign capture to a helper running the same executable.
    // Emulators and Phone Link need an exact process match to keep instances separate.
    input_pids.contains(&pid)
        || (matches!(app, "Browser" | "Zoom" | "Teams" | "Slack" | "Discord") && audio_apps.contains(exe))
}

#[cfg(windows)]
fn single_meeting_executable<'a>(
    audio_apps: &'a BTreeSet<String>,
    tracked_apps: &BTreeSet<String>,
) -> Option<&'a str> {
    let mut supported = audio_apps.iter().filter_map(|exe| app_name(exe).map(|app| (exe, app)));
    let (exe, app) = supported.next()?;
    if supported.next().is_some() || !matches!(exe.as_str(), "chrome.exe" | "zoom.exe") {
        return None;
    }
    if tracked_apps.iter().any(|tracked| tracked != app) {
        return None;
    }
    Some(exe)
}

/// Positive Windows meeting-window identities let Zoom reuse the same process
/// for a new call without rearming on mute or hidden controls.
#[cfg(windows)]
#[derive(Default)]
pub(super) struct ZoomMeetingWindows(BTreeMap<u32, BTreeSet<usize>>);

#[cfg(windows)]
impl ZoomMeetingWindows {
    fn update(
        &mut self,
        observed: BTreeMap<u32, BTreeSet<usize>>,
        inspection_limited: bool,
        still_exists: impl Fn(u32, usize) -> bool,
    ) -> Vec<String> {
        if inspection_limited {
            return Vec::new();
        }
        let mut finished = Vec::new();
        self.0.retain(|pid, handles| {
            handles.retain(|handle| still_exists(*pid, *handle));
            if handles.is_empty() {
                finished.push(format!("{pid}:Zoom"));
            }
            !handles.is_empty()
        });
        for (pid, handles) in observed {
            self.0.entry(pid).or_default().extend(handles);
        }
        finished
    }
}

#[cfg(windows)]
fn zoom_window_still_exists(pid: u32, handle: usize) -> bool {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow},
    };
    let hwnd = HWND(handle as *mut _);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return false;
    }
    let mut owner = 0;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner)) };
    // A failed owner query is inconclusive. A recycled handle owned by
    // another process cannot be the original Zoom meeting.
    owner == 0 || owner == pid
}

#[cfg(windows)]
pub(super) fn sample_for_apps(
    tracked_apps: &BTreeSet<String>,
    zoom_windows: &mut ZoomMeetingWindows,
) -> Result<DetectionSample, String> {
    use windows::Win32::{
        System::{Com::*, Variant::VARIANT},
        UI::{Accessibility::*, Shell::*},
    };
    let tracking = !tracked_apps.is_empty();
    let audio = super::native_session_snapshot(false)?;
    let input_pids: BTreeSet<u32> =
        audio.sessions.iter().filter(|s| s.input_active).map(|s| s.process_id).collect();
    let notifications =
        unsafe { SHQueryUserNotificationState().map(|s| s == QUNS_ACCEPTS_NOTIFICATIONS).unwrap_or(false) };
    if input_pids.is_empty() && !tracking {
        return Ok(DetectionSample {
            notifications,
            diagnostics: DetectionDiagnostics {
                microphone_active: Some(false),
                notifications_allowed: notifications,
                ..Default::default()
            },
            ..Default::default()
        });
    }
    let audio_apps: BTreeSet<String> = audio
        .sessions
        .iter()
        .filter(|s| s.input_active)
        .filter_map(|s| window_lookup::executable(s.process_id))
        .collect();
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(|e| e.to_string())?;
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }
    let _guard = Guard;
    let result = (|| -> windows_core::Result<DetectionSample> {
        unsafe {
            // The default provider timeout is 20 seconds. A stale background window
            // must not delay a meeting prompt by an entire call-control scan.
            let automation: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            automation.SetConnectionTimeout(500)?;
            automation.SetTransactionTimeout(1000)?;
            let started = std::time::Instant::now();
            let window_cache = automation.CreateCacheRequest()?;
            window_cache.SetTreeScope(TreeScope_Element)?;
            window_cache.AddProperty(UIA_ProcessIdPropertyId)?;
            window_cache.AddProperty(UIA_NativeWindowHandlePropertyId)?;
            window_cache.AddProperty(UIA_IsOffscreenPropertyId)?;
            // A Chrome or Zoom call usually has only one mic-using app. Go directly
            // to its HWNDs before any unrelated accessibility provider can delay it.
            let priority = single_meeting_executable(&audio_apps, tracked_apps)
                .and_then(|exe| window_lookup::microphone_windows(exe, &input_pids).ok())
                .filter(|windows| !windows.is_empty());
            let windows: Box<dyn Iterator<Item = windows_core::Result<IUIAutomationElement>> + '_> =
                if let Some(handles) = priority {
                    Box::new(
                        handles
                            .into_iter()
                            .take(128)
                            .map(|handle| automation.ElementFromHandleBuildCache(handle, &window_cache)),
                    )
                } else {
                    let root = automation.GetRootElement()?;
                    let desktop = root.FindAllBuildCache(
                        TreeScope_Children,
                        &automation.CreateTrueCondition()?,
                        &window_cache,
                    )?;
                    let count = desktop.Length()?.min(128);
                    Box::new((0..count).map(move |index| desktop.GetElement(index)))
                };
            let button_condition = automation.CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &VARIANT::from(UIA_ButtonControlTypeId.0),
            )?;
            let visible_condition =
                automation.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?;
            let controls = automation.CreateAndCondition(&button_condition, &visible_condition)?;
            let button_cache = automation.CreateCacheRequest()?;
            button_cache.SetTreeScope(TreeScope_Element)?;
            button_cache.SetAutomationElementMode(AutomationElementMode_None)?;
            button_cache.AddProperty(UIA_NamePropertyId)?;
            let mut evidence = Vec::new();
            let mut finished_calls = Vec::new();
            let mut observed_zoom = BTreeMap::<u32, BTreeSet<usize>>::new();
            let mut diagnostics = DetectionDiagnostics {
                microphone_active: Some(!input_pids.is_empty()),
                microphone_apps: audio_apps
                    .iter()
                    .filter_map(|exe| app_name(exe).map(str::to_owned))
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect(),
                notifications_allowed: notifications,
                ..Default::default()
            };
            for candidate in windows {
                if started.elapsed() >= std::time::Duration::from_secs(3) {
                    diagnostics.inspection_limited = true;
                    break;
                }
                // A closing or inaccessible window must not discard evidence from
                // other applications in this sample.
                let Ok(window) = candidate else { continue };
                if window.CachedIsOffscreen().map(|v| v.as_bool()).unwrap_or(true) {
                    continue;
                }
                let Ok(pid) = window.CachedProcessId() else { continue };
                let pid = pid as u32;
                if pid == std::process::id() || pid == 0 {
                    continue;
                }
                let Some(exe) = window_lookup::executable(pid) else {
                    continue;
                };
                let Some(app) = app_name(&exe) else {
                    continue;
                };
                // Idle, unrelated applications cannot establish a new call. A tracked call
                // remains inspectable after muting so that silence never ends assistance.
                let microphone_active = window_has_microphone(pid, app, &exe, &input_pids, &audio_apps);
                if !microphone_active && !tracked_apps.contains(app) {
                    continue;
                }
                diagnostics.inspected_windows += 1;
                // Batch only visible button names, once per known app window. No document
                // text, URL, title, chat, screenshot or accessibility action is read/invoked.
                // Cached reads avoid hundreds of cross-process round trips and find deep
                // browser controls without the old arbitrary 12-level cutoff.
                let zoom_surface = if exe == "zoom.exe" {
                    window
                        .CachedNativeWindowHandle()
                        .ok()
                        .and_then(|hwnd| zoom_meeting_view(hwnd).map(|view| (hwnd, view)))
                } else {
                    None
                };
                let zoom_view = zoom_surface.as_ref().map(|(_, view)| view);
                let mut names = BTreeSet::new();
                if !zoom_view.is_some_and(|view| view.visible_video && view.owns_toolbar) {
                    let buttons =
                        match window.FindAllBuildCache(TreeScope_Descendants, &controls, &button_cache) {
                            Ok(buttons) => buttons,
                            Err(_) => {
                                diagnostics.inspection_limited = true;
                                continue;
                            }
                        };
                    let count = buttons.Length()?;
                    diagnostics.inspection_limited |= count > 512;
                    for index in 0..count.min(512) {
                        if let Ok(button) = buttons.GetElement(index)
                            && let Ok(name) = button.CachedName()
                        {
                            names.insert(
                                name.to_string().split(" (").next().unwrap_or("").trim().to_lowercase(),
                            );
                        }
                    }
                }
                let matched = windows_call_evidence(pid, &exe, app, &names, microphone_active, zoom_view);
                #[cfg(test)]
                println!(
                    "Candidate app={app}, controls={}, microphone={microphone_active}, call_controls={}",
                    names.len(),
                    matched.is_some()
                );
                // Only the native tab control and opaque accessibility identities
                // are inspected here. Tab titles, page text and URLs are never read.
                let left_meet = exe == "chrome.exe"
                    && tracking
                    && names.contains("rejoin")
                    && (names.contains("return to home screen") || names.contains("return to home page"));
                if left_meet && matched.is_none() {
                    let window_key = chrome_window_key(pid, &window);
                    let tab = chrome_selected_tab(&automation, &window);
                    finished_calls
                        .push(tab.map_or_else(|| window_key.clone(), |id| format!("{window_key}/{id}")));
                }
                if let Some(mut call) = matched {
                    if let Some((hwnd, _)) = zoom_surface {
                        observed_zoom.entry(pid).or_default().insert(hwnd.0 as usize);
                    }
                    if exe == "chrome.exe" {
                        let page = ChromePage {
                            window_key: chrome_window_key(pid, &window),
                            tab_id: chrome_selected_tab(&automation, &window),
                            document_id: chrome_document(&automation, &window, &visible_condition),
                            stage: if call_controls("Browser", &names) {
                                ChromeStage::Joined
                            } else {
                                ChromeStage::Setup
                            },
                        };
                        call.key = page.key();
                        call.chrome = Some(page);
                    }
                    diagnostics.matched_calls.push(app.into());
                    evidence.push(call);
                    // Deliver the first confirmed call from a sole meeting app immediately.
                    if !tracking
                        && matches!(app, "Browser" | "Zoom")
                        && microphone_active
                        && audio_apps.len() == 1
                    {
                        break;
                    }
                }
            }
            finished_calls.extend(zoom_windows.update(
                observed_zoom,
                diagnostics.inspection_limited,
                zoom_window_still_exists,
            ));
            Ok(DetectionSample { evidence, notifications, diagnostics, finished_calls })
        }
    })();
    result.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn e() -> Evidence {
        Evidence { key: "42:Zoom".into(), app: "Zoom".into(), audio: true, call_phase: None, chrome: None }
    }
    #[cfg(windows)]
    #[test]
    fn zoom_reopens_in_the_same_process_after_the_previous_meeting_window_is_destroyed() {
        for dismiss in [true, false] {
            let mut d = Detector::default();
            let mut windows = ZoomMeetingWindows::default();
            let first = BTreeMap::from([(42, BTreeSet::from([11, 12]))]);
            assert!(windows.update(first, false, |_, _| true).is_empty());
            d.tick(0, &[e()], true, false);
            let old = d.pending.as_ref().unwrap().id.clone();
            if dismiss {
                d.respond(&old, false).unwrap();
            }

            // Partial accessibility, hiding/muting, and closing one of several
            // surfaces are insufficient to retire the occurrence.
            let second = BTreeMap::from([(42, BTreeSet::from([13]))]);
            assert!(windows.update(second.clone(), true, |_, _| false).is_empty());
            assert!(windows.update(BTreeMap::new(), false, |_, h| h == 12).is_empty());
            d.tick(1, &[Evidence { audio: false, ..e() }], true, false);
            assert_eq!(d.pending.as_ref().map(|s| &s.id), (!dismiss).then_some(&old));

            let finished = windows.update(second, false, |_, _| false);
            assert_eq!(finished, ["42:Zoom"]);
            d.retire(&finished, 2, false);
            d.tick(2, &[e()], true, false);
            let new = d.pending.as_ref().unwrap().id.clone();
            assert_ne!(new, old);
            assert!(d.respond(&old, false).is_none());
            d.respond(&new, false).unwrap();
            assert!(windows.update(BTreeMap::new(), false, |_, h| h == 13).is_empty());
            d.tick(3, &[e()], true, false);
            assert!(d.pending.is_none());
        }
    }

    #[test]
    fn requires_specific_controls_not_identity_or_media() {
        assert_eq!(app_name("zoom.exe"), Some("Zoom"));
        assert!(!call_controls("Zoom", &BTreeSet::from(["play".into(), "mute".into()])));
        assert!(call_controls("Zoom", &BTreeSet::from(["leave meeting".into(), "mute".into()])));
        assert!(!call_controls("Browser", &BTreeSet::from(["end".into(), "mute".into()])));
    }

    #[test]
    fn supported_windows_call_apps_produce_start_suggestions() {
        let media_controls = BTreeSet::from(["mute".into(), "play".into()]);
        for (exe, expected, leave_button) in [
            ("zoom.exe", "Zoom", "leave meeting"),
            ("teams.exe", "Teams", "leave"),
            ("ms-teams.exe", "Teams", "hang up"),
            ("slack.exe", "Slack", "leave huddle"),
            ("discord.exe", "Discord", "disconnect"),
            ("whatsapp.exe", "WhatsApp", "end call"),
            ("chrome.exe", "Browser", "leave call"),
            ("msedge.exe", "Browser", "leave meeting"),
            ("firefox.exe", "Browser", "hang up"),
            ("brave.exe", "Browser", "leave call"),
            ("hd-player.exe", "BlueStacks", "end call"),
            ("dnplayer.exe", "LDPlayer", "end call"),
            ("ldplayer.exe", "LDPlayer", "hang up"),
            ("PhoneExperienceHost.exe", "Phone Link", "end call"),
        ] {
            let app = app_name(exe).unwrap_or_else(|| panic!("missing adapter for {exe}"));
            assert!(windows_call_evidence(42, exe, app, &media_controls, true, None).is_none(), "{exe}");
            let controls = BTreeSet::from(["mute".into(), leave_button.into()]);
            let call = windows_call_evidence(42, exe, app, &controls, true, None)
                .unwrap_or_else(|| panic!("expected call evidence for {exe}"));
            let mut detector = Detector::default();
            detector.tick(0, std::slice::from_ref(&call), true, false);
            detector.tick(5, &[call], true, false);
            let offer = detector.pending.expect("expected a start suggestion");
            assert_eq!((offer.platform.as_str(), offer.kind), (expected, "start"), "{exe}");
        }
        assert!(app_name("unknown.exe").is_none());
    }

    #[test]
    fn capture_in_a_matching_meeting_helper_can_confirm_a_call() {
        let input_pids = BTreeSet::from([40]);
        let window_pid = 75;
        let media = BTreeSet::from(["mute".into(), "play".into()]);
        for (exe, leave) in [
            ("teams.exe", "leave"),
            ("ms-teams.exe", "hang up"),
            ("slack.exe", "leave huddle"),
            ("discord.exe", "disconnect"),
        ] {
            let app = app_name(exe).unwrap();
            let audio_apps = BTreeSet::from([exe.to_owned()]);
            let mic = window_has_microphone(window_pid, app, exe, &input_pids, &audio_apps);
            let controls = BTreeSet::from(["mute".into(), leave.into()]);
            let call = windows_call_evidence(window_pid, exe, app, &controls, mic, None).unwrap();
            let mut detector = Detector::default();
            detector.tick(0, std::slice::from_ref(&call), true, false);
            detector.tick(5, &[call], true, false);
            assert_eq!(detector.pending.unwrap().platform, app);
            assert!(windows_call_evidence(window_pid, exe, app, &media, mic, None).is_none());
        }
        let classic_teams = BTreeSet::from(["teams.exe".into()]);
        for exe in ["slack.exe", "ms-teams.exe"] {
            let app = app_name(exe).unwrap();
            assert!(!window_has_microphone(window_pid, app, exe, &input_pids, &classic_teams));
        }
        for exe in ["dnplayer.exe", "hd-player.exe", "phoneexperiencehost.exe", "whatsapp.exe"] {
            let app = app_name(exe).unwrap();
            let audio_apps = BTreeSet::from([exe.to_owned()]);
            assert!(!window_has_microphone(window_pid, app, exe, &input_pids, &audio_apps), "{exe}");
            assert!(window_has_microphone(40, app, exe, &input_pids, &audio_apps), "{exe}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn prioritizes_a_sole_meeting_app_without_skipping_other_tracked_calls() {
        let chrome = BTreeSet::from(["chrome.exe".to_owned()]);
        let zoom = BTreeSet::from(["zoom.exe".to_owned()]);
        assert_eq!(single_meeting_executable(&chrome, &BTreeSet::new()), Some("chrome.exe"));
        assert_eq!(single_meeting_executable(&zoom, &BTreeSet::from(["Zoom".into()])), Some("zoom.exe"));
        assert_eq!(single_meeting_executable(&chrome, &BTreeSet::from(["Zoom".into()])), None);
        let both = BTreeSet::from(["chrome.exe".into(), "zoom.exe".into()]);
        assert_eq!(single_meeting_executable(&both, &BTreeSet::new()), None);
    }

    #[test]
    fn meet_setup_requires_chrome_microphone_activity_and_both_buttons() {
        for join in ["join now", "ask to join"] {
            let names = BTreeSet::from([join.into(), "turn off microphone".into()]);
            assert!(windows_call_evidence(42, "chrome.exe", "Browser", &names, true, None).is_some());
            assert!(windows_call_evidence(42, "chrome.exe", "Browser", &names, false, None).is_none());
            assert!(windows_call_evidence(42, "msedge.exe", "Browser", &names, true, None).is_none());
        }
        for labels in [
            ["join", "turn off microphone"],
            ["join now", "mute"],
            ["join now", "turn off camera"],
            ["settings", "turn off microphone"],
        ] {
            let names = BTreeSet::from(labels.map(String::from));
            assert!(windows_call_evidence(42, "chrome.exe", "Browser", &names, true, None).is_none());
        }
    }

    #[test]
    #[cfg(windows)]
    fn meet_prompts_on_first_match_and_joining_preserves_the_offer_and_its_dismissal() {
        let setup_buttons = BTreeSet::from(["join now".into(), "turn off microphone".into()]);
        let call_buttons = BTreeSet::from(["leave call".into(), "turn off microphone".into()]);
        let setup = [windows_call_evidence(42, "chrome.exe", "Browser", &setup_buttons, true, None).unwrap()];
        let joined = [windows_call_evidence(42, "chrome.exe", "Browser", &call_buttons, true, None).unwrap()];
        let mut detector = Detector::default();
        detector.tick(0, &setup, true, false);
        // The first matched sample is sufficient.
        let offer = detector.pending.clone().unwrap();
        assert_eq!(offer.kind, "start");
        assert_eq!(offer.platform, "Browser");
        detector.tick(10, &joined, true, false);
        assert_eq!(detector.pending.as_ref(), Some(&offer));
        detector.respond(&offer.id, false).unwrap();
        detector.tick(15, &joined, true, false);
        assert!(detector.pending.is_none());
        detector.tick(316, &[], true, false);
        detector.tick(317, &setup, true, false);
        assert_ne!(detector.pending.as_ref().unwrap().id, offer.id);
        assert!(detector.respond(&offer.id, false).is_none());
    }

    #[cfg(windows)]
    fn chrome_call(tab: Option<&str>, doc: Option<&str>, stage: ChromeStage, audio: bool) -> Evidence {
        let page = ChromePage {
            window_key: "42:Browser:window".into(),
            tab_id: tab.map(str::to_owned),
            document_id: doc.map(str::to_owned),
            stage,
        };
        Evidence { key: page.key(), app: "Browser".into(), audio, call_phase: None, chrome: Some(page) }
    }

    #[test]
    #[cfg(windows)]
    fn reopened_chrome_tab_gets_a_new_offer_even_if_the_old_one_is_still_open() {
        for dismissed in [false, true] {
            let mut d = Detector::default();
            let first = chrome_call(Some("tab-1"), None, ChromeStage::Setup, true);
            let second = chrome_call(Some("tab-2"), None, ChromeStage::Setup, true);
            d.tick(0, std::slice::from_ref(&first), true, false);
            let old = d.pending.clone().unwrap();
            if dismissed {
                d.respond(&old.id, false).unwrap();
            }
            // Reopening can happen between two WASAPI/UIA samples.
            d.tick(1, std::slice::from_ref(&second), true, false);
            let new = d.pending.clone().unwrap();
            assert_ne!(old.id, new.id);
            assert!(d.respond(&old.id, false).is_none());
            assert_eq!(d.pending.as_ref(), Some(&new));
            d.respond(&new.id, false).unwrap();
            d.tick(2, &[first], true, false);
            d.tick(3, &[second], true, false);
            assert!(d.pending.is_none());
        }
    }

    #[test]
    #[cfg(windows)]
    fn tab_switch_mute_and_join_do_not_repeat_the_same_chrome_offer() {
        let mut d = Detector::default();
        let setup = chrome_call(Some("tab"), Some("prejoin"), ChromeStage::Setup, true);
        d.tick(0, &[setup], true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&id, false).unwrap();
        d.tick(1, &[chrome_call(Some("tab"), Some("joined"), ChromeStage::Joined, true)], true, false);
        d.tick(2, &[], true, false);
        d.tick(3, &[chrome_call(None, None, ChromeStage::Joined, false)], true, false);
        d.tick(4, &[chrome_call(Some("tab"), Some("joined"), ChromeStage::Joined, true)], true, false);
        assert!(d.pending.is_none());
    }

    #[test]
    #[cfg(windows)]
    fn another_meeting_in_the_same_tab_rearms_only_on_a_confirmed_new_visit() {
        let mut d = Detector::default();
        let joined = chrome_call(Some("tab"), Some("doc"), ChromeStage::Joined, true);
        d.tick(0, &[joined], true, false);
        let old = d.pending.as_ref().unwrap().id.clone();
        // Returning from an in-call screen to setup is a new visit, even on an SPA.
        let setup = chrome_call(Some("tab"), Some("doc"), ChromeStage::Setup, true);
        d.tick(1, std::slice::from_ref(&setup), true, false);
        let new_id = d.pending.as_ref().unwrap().id.clone();
        assert_ne!(old, new_id);
        assert!(d.respond(&old, false).is_none());
        d.respond(&new_id, false).unwrap();
        d.tick(2, std::slice::from_ref(&setup), true, false);
        assert!(d.pending.is_none());
        // A new navigation can reopen a pre-join page without an observed empty sample.
        d.tick(3, &[chrome_call(Some("tab"), Some("new-doc"), ChromeStage::Setup, true)], true, false);
        assert!(d.pending.is_some());
    }

    #[test]
    #[cfg(windows)]
    fn post_call_retirement_clears_open_prompt_and_missing_tab_identity_stays_deduplicated() {
        let mut d = Detector::default();
        let unknown = chrome_call(None, Some("doc"), ChromeStage::Joined, true);
        let known = chrome_call(Some("tab"), Some("doc"), ChromeStage::Joined, true);
        d.tick(0, &[unknown], true, false);
        let first = d.pending.clone().unwrap();
        d.tick(1, std::slice::from_ref(&known), true, false);
        assert_eq!(d.pending.as_ref(), Some(&first));
        d.tick(2, &[chrome_call(None, None, ChromeStage::Joined, true)], true, false);
        assert_eq!(d.pending.as_ref(), Some(&first));
        d.retire(std::slice::from_ref(&known.key), 3, false);
        assert!(d.pending.is_none());
        d.tick(4, &[known], true, false);
        assert_ne!(d.pending.as_ref().unwrap().id, first.id);
        assert!(d.respond(&first.id, true).is_none());
    }

    #[test]
    #[cfg(windows)]
    fn a_new_chrome_visit_does_not_offer_to_end_assistance_while_still_in_a_call() {
        let mut d = Detector::default();
        let first = chrome_call(Some("old"), Some("first"), ChromeStage::Joined, true);
        d.tick(0, &[first], true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&id, true).unwrap();
        let next = chrome_call(Some("new"), Some("next"), ChromeStage::Joined, true);
        d.tick(5, std::slice::from_ref(&next), true, true);
        d.tick(126, &[next], true, true);
        assert!(d.pending.is_none());
        d.tick(245, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(246, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
    }

    #[cfg(windows)]
    #[test]
    fn zoom_workplace_recognizes_visible_and_auto_hidden_meeting_controls() {
        let buttons = |labels: &[&str]| labels.iter().map(|label| label.to_string()).collect::<BTreeSet<_>>();
        let closed_toolbar = ZoomMeetingView { visible_video: true, owns_toolbar: true };
        let visible_toolbar = ZoomMeetingView::default();
        for end in ["end", "leave"] {
            let names = buttons(&["audio", "participants", end]);
            assert!(
                windows_call_evidence(7, "zoom.exe", "Zoom", &names, true, Some(&visible_toolbar)).is_some()
            );
            assert!(windows_call_evidence(7, "zoom.exe", "Zoom", &names, true, None).is_none());
            assert!(
                windows_call_evidence(7, "chrome.exe", "Browser", &names, true, Some(&visible_toolbar))
                    .is_none()
            );
        }
        let empty = BTreeSet::new();
        for view in [
            ZoomMeetingView { visible_video: true, owns_toolbar: false },
            ZoomMeetingView { visible_video: false, owns_toolbar: true },
        ] {
            assert!(windows_call_evidence(7, "zoom.exe", "Zoom", &empty, true, Some(&view)).is_none());
        }
        let lobby = buttons(&["join audio", "video", "participants"]);
        assert!(windows_call_evidence(7, "zoom.exe", "Zoom", &lobby, true, Some(&visible_toolbar)).is_none());
        let muted =
            windows_call_evidence(7, "zoom.exe", "Zoom", &empty, false, Some(&closed_toolbar)).unwrap();
        let active =
            windows_call_evidence(7, "zoom.exe", "Zoom", &empty, true, Some(&closed_toolbar)).unwrap();
        let mut detector = Detector::default();
        detector.tick(0, &[muted], true, false);
        assert!(detector.pending.is_none());
        detector.tick(1, std::slice::from_ref(&active), true, false);
        let offer = detector.pending.clone().unwrap();
        assert_eq!(offer.platform, "Zoom");
        detector.respond(&offer.id, false).unwrap();
        detector.tick(2, &[active], true, false);
        assert!(detector.pending.is_none());
    }

    #[test]
    fn debounce_dismiss_reconnect_and_end_are_separate() {
        let mut d = Detector::default();
        let teams = Evidence { key: "42:Teams".into(), app: "Teams".into(), ..e() };
        d.tick(0, std::slice::from_ref(&teams), true, false);
        assert!(d.pending.is_none());
        d.tick(5, std::slice::from_ref(&teams), true, false);
        assert_eq!(d.pending.as_ref().unwrap().kind, "start");
        d.respond("42:Teams", false);
        d.tick(50, &[], true, false);
        d.tick(80, std::slice::from_ref(&teams), true, false);
        assert!(d.pending.is_none());
        d.tick(400, &[], true, false);
        d.tick(401, std::slice::from_ref(&teams), true, false);
        d.tick(406, std::slice::from_ref(&teams), true, false);
        d.respond("42:Teams", true);
        d.tick(500, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(527, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
    }
    #[test]
    fn switching_to_the_android_bridge_retires_pending_ldplayer_offers() {
        let mut d = Detector::default();
        let ldplayer = Evidence { key: "42:LDPlayer".into(), app: "LDPlayer".into(), ..e() };
        d.tick(0, std::slice::from_ref(&ldplayer), true, false);
        d.tick(5, &[ldplayer], true, false);
        assert!(d.pending.is_some());
        d.suppress_adapter("LDPlayer");
        assert!(d.pending.is_none());
        d.tick(150, &[], true, true);
        assert!(d.pending.is_none());
    }
    #[test]
    fn muted_microphone_with_call_controls_preserves_call() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        d.respond(&d.pending.as_ref().unwrap().id.clone(), true);
        let mut muted = e();
        muted.audio = false;
        d.tick(200, &[muted], true, true);
        assert!(d.pending.is_none());
        d.tick(250, &[], true, true);
        assert!(d.pending.is_none());
    }
    #[test]
    fn transient_notification_suppression_defers_unanswered_suggestions() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        assert!(d.pending.is_some());
        d.tick(6, &[e()], false, false);
        assert!(d.pending.is_none());
        d.tick(10, &[e()], true, false);
        assert_eq!(d.pending.as_ref().unwrap().kind, "start");
        d.respond(&d.pending.as_ref().unwrap().id.clone(), true);
        d.tick(131, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
        d.tick(132, &[], false, true);
        assert!(d.pending.is_none());
        d.tick(133, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
    }
    #[test]
    fn pause_defers_only_unanswered_suggestions() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        d.defer_pending();
        d.tick(10, &[e()], true, false);
        assert!(d.pending.is_some());
        d.respond(&d.pending.as_ref().unwrap().id.clone(), false);
        d.defer_pending();
        d.tick(15, &[e()], true, false);
        assert!(d.pending.is_none());
    }
    #[test]
    fn notification_suppression_does_not_reset_user_dismissal() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        d.respond(&d.pending.as_ref().unwrap().id.clone(), false);
        d.tick(10, &[e()], false, false);
        d.tick(15, &[e()], true, false);
        assert!(d.pending.is_none());
    }
    #[test]
    fn dnd_active_session_and_no_audio_suppress_start() {
        let mut d = Detector::default();
        let mut silent = e();
        silent.audio = false;
        d.tick(0, &[silent], true, false);
        assert!(d.calls.is_empty());
        d.tick(1, &[e()], false, false);
        d.tick(10, &[e()], false, false);
        assert!(d.pending.is_none());
        d.tick(15, &[e()], true, true);
        d.tick(20, &[e()], true, false);
        assert!(d.pending.is_none());
    }

    fn hushed(phase: CallPhase) -> Evidence {
        Evidence {
            key: "emulator-5554:notification-42:Hushed".into(),
            app: "Hushed".into(),
            audio: false,
            call_phase: Some(phase),
            chrome: None,
        }
    }

    #[test]
    fn incoming_metadata_prompts_immediately_without_claiming_audio() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        assert!(!incoming.audio);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let first = d.pending.clone().unwrap();
        assert_eq!(first.platform, "Hushed");
        assert_eq!(first.phase, Some(CallPhase::Incoming));
        assert_eq!(first.kind, "start");
        assert_ne!(first.id, incoming.key);
        d.tick(1, std::slice::from_ref(&incoming), true, false);
        assert_eq!(d.pending.as_ref(), Some(&first));
        assert_eq!(d.calls.len(), 1);
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json["phase"], "incoming");
    }

    #[test]
    fn active_metadata_without_microphone_retains_debounce() {
        let mut d = Detector::default();
        d.tick(0, &[hushed(CallPhase::Active)], true, false);
        assert!(d.pending.is_none());
        d.tick(4, &[hushed(CallPhase::Active)], true, false);
        assert!(d.pending.is_none());
        d.tick(5, &[hushed(CallPhase::Active)], true, false);
        assert_eq!(d.pending.as_ref().unwrap().phase, Some(CallPhase::Active));
    }

    #[test]
    fn ringing_to_active_updates_one_prompt_and_never_regresses() {
        let mut d = Detector::default();
        d.tick(0, &[hushed(CallPhase::Incoming)], true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.tick(1, &[hushed(CallPhase::Active)], true, false);
        assert_eq!(d.pending.as_ref().unwrap().id, id);
        assert_eq!(d.pending.as_ref().unwrap().phase, Some(CallPhase::Active));
        d.tick(2, &[hushed(CallPhase::Incoming)], true, false);
        assert_eq!(d.pending.as_ref().unwrap().phase, Some(CallPhase::Active));
        d.respond(&id, false).unwrap();
        d.tick(10, &[hushed(CallPhase::Active)], true, false);
        d.tick(20, &[hushed(CallPhase::Active)], false, false);
        d.tick(25, &[hushed(CallPhase::Active)], true, false);
        assert!(d.pending.is_none());
    }

    #[test]
    fn retirement_expires_ringing_and_rearms_reused_notification_with_new_action_id() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let old_id = d.pending.as_ref().unwrap().id.clone();
        d.retire(std::slice::from_ref(&incoming.key), 2, false);
        assert!(d.pending.is_none());
        assert!(!d.tracking());
        assert!(d.respond(&old_id, true).is_none());
        d.tick(3, std::slice::from_ref(&incoming), true, false);
        let new_id = d.pending.as_ref().unwrap().id.clone();
        assert_ne!(old_id, new_id);
        assert!(d.respond(&old_id, true).is_none());
        assert_eq!(d.pending.as_ref().unwrap().id, new_id);
        assert!(d.respond(&new_id, false).is_some());
        d.retire(std::slice::from_ref(&incoming.key), 4, false);
        d.tick(5, &[incoming], true, false);
        assert!(d.pending.is_some());
    }

    #[test]
    fn retired_accepted_call_only_offers_end_after_conservative_interval() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&id, true).unwrap();
        d.tick(1, &[hushed(CallPhase::Active)], true, true);
        d.retire(std::slice::from_ref(&incoming.key), 2, true);
        assert!(d.tracking());
        assert!(d.pending.is_none());
        d.tick(121, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(122, &[], false, true);
        assert!(d.pending.is_none());
        d.tick(123, &[], true, true);
        let end = d.pending.as_ref().unwrap().clone();
        assert_ne!(end.id, id);
        assert_eq!(end.kind, "end");
        assert_eq!(end.platform, "Hushed");
        assert_eq!(end.phase, None);
        assert!(d.pending_has_evidence(&[]));
        // A delayed Start response cannot act on the later end-review prompt.
        assert!(d.respond(&id, true).is_none());
        assert_eq!(d.pending.as_ref(), Some(&end));
        d.respond(&end.id, false).unwrap();
        d.tick(200, &[], true, true);
        assert!(d.pending.is_none());
    }

    #[test]
    fn retiring_accepted_call_without_a_running_session_does_not_offer_end() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&id, true).unwrap();
        d.retire(&[incoming.key], 1, false);
        d.tick(200, &[], true, true);
        assert!(d.pending.is_none());
        assert!(!d.tracking());
    }

    #[test]
    fn incoming_respects_dnd_pause_and_existing_sessions() {
        let mut d = Detector::default();
        d.tick(0, &[hushed(CallPhase::Incoming)], false, false);
        assert!(d.pending.is_none());
        d.tick(1, &[hushed(CallPhase::Incoming)], true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.defer_pending();
        assert!(d.pending.is_none());
        d.tick(2, &[hushed(CallPhase::Incoming)], true, false);
        assert_eq!(d.pending.as_ref().unwrap().id, id);
        d.tick(3, &[hushed(CallPhase::Incoming)], true, true);
        assert!(d.pending.is_none());
        d.tick(4, &[hushed(CallPhase::Incoming)], true, false);
        assert!(d.pending.is_none());
        let mut already_active = Detector::default();
        already_active.tick(0, &[hushed(CallPhase::Incoming)], true, true);
        already_active.tick(1, &[hushed(CallPhase::Active)], true, false);
        assert!(already_active.pending.is_none());
    }

    #[test]
    fn disconnecting_hushed_suppresses_calls_even_without_a_key_suffix() {
        let mut d = Detector::default();
        let mut incoming = hushed(CallPhase::Incoming);
        incoming.key = "opaque-android-call-key".into();
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        d.suppress_adapter("Hushed");
        assert!(d.pending.is_none());
        d.tick(1, std::slice::from_ref(&incoming), true, false);
        assert!(d.pending.is_none());

        let mut accepted = Detector::default();
        accepted.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = accepted.pending.as_ref().unwrap().id.clone();
        accepted.respond(&id, true).unwrap();
        accepted.retire(&[incoming.key], 1, true);
        accepted.suppress_adapter("Hushed");
        accepted.tick(200, &[], true, true);
        assert!(accepted.pending.is_none());
    }

    #[test]
    fn missing_adapter_evidence_can_hide_delivery_without_resetting_occurrence() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        assert!(!d.pending_has_evidence(std::slice::from_ref(&incoming)));
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        assert!(d.pending_has_evidence(std::slice::from_ref(&incoming)));
        assert!(!d.pending_has_evidence(&[e()]));
        assert!(!d.pending_has_evidence(&[]));
        // A failed adapter read does not tick or retire. Recovery uses the same
        // action identity and a previous user dismissal remains authoritative.
        d.tick(5, std::slice::from_ref(&incoming), true, false);
        assert_eq!(d.pending.as_ref().unwrap().id, id);
        d.respond(&id, false).unwrap();
        d.tick(6, std::slice::from_ref(&incoming), true, false);
        assert!(!d.pending_has_evidence(&[incoming]));
    }

    #[test]
    fn prolonged_unknown_metadata_preserves_pending_and_user_dismissal() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.tick(600, &[], true, false);
        assert_eq!(d.pending.as_ref().unwrap().id, id);
        assert!(!d.pending_has_evidence(&[]));
        d.tick(601, std::slice::from_ref(&incoming), true, false);
        assert_eq!(d.pending.as_ref().unwrap().id, id);
        d.respond(&id, false).unwrap();
        d.tick(1200, &[], true, false);
        d.tick(1201, std::slice::from_ref(&incoming), true, false);
        assert!(d.pending.is_none());
        assert_eq!(d.calls.len(), 1);
    }

    #[test]
    fn unavailable_metadata_does_not_claim_an_accepted_call_ended() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&id, true).unwrap();
        d.tick(600, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(601, &[hushed(CallPhase::Active)], true, true);
        assert!(d.pending.is_none());
        d.retire(&[incoming.key], 602, true);
        d.tick(721, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(722, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
    }

    #[test]
    fn another_authoritative_call_defers_end_until_every_occurrence_retires() {
        let mut d = Detector::default();
        let first = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&first), true, false);
        let first_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&first_id, true).unwrap();
        d.retire(std::slice::from_ref(&first.key), 1, true);
        let second = hushed(CallPhase::Active);
        let mut third = second.clone();
        third.key = "emulator-5556:notification-42:Hushed".into();
        d.tick(2, &[second.clone(), third.clone()], true, true);
        // Neither later call requires another start acceptance while Copilot is
        // active. Unknown adapter reads must not make either occurrence ended.
        d.tick(600, &[], true, true);
        assert!(d.pending.is_none());
        d.retire(std::slice::from_ref(&second.key), 601, true);
        d.tick(800, &[], true, true);
        assert!(d.pending.is_none());
        d.retire(&[third.key], 801, true);
        d.tick(920, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(921, &[], true, true);
        let end = d.pending.as_ref().unwrap();
        assert_eq!(end.kind, "end");
        assert_eq!(end.id, format!("end:{first_id}"));
    }

    #[test]
    fn new_authoritative_call_withdraws_unanswered_end_review_then_rearms_it() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let start_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&start_id, true).unwrap();
        d.retire(std::slice::from_ref(&incoming.key), 1, true);
        d.tick(121, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        d.tick(122, &[hushed(CallPhase::Active)], true, true);
        assert!(d.pending.is_none());
        assert!(d.respond(&end_id, true).is_none());
        d.tick(400, &[], true, true);
        assert!(d.pending.is_none());
        d.retire(&[incoming.key], 401, true);
        d.tick(520, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(521, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().id, end_id);
        assert_eq!(d.pending.as_ref().unwrap().kind, "end");
    }

    #[test]
    fn connecting_call_withdraws_old_end_review_without_offering_a_start() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let start_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&start_id, true).unwrap();
        d.retire(std::slice::from_ref(&incoming.key), 1, true);
        d.tick(121, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        for now in [122, 200, 400] {
            // New CONNECTING call, continued transition, then confirmed retirement.
            d.defer_end_review(now);
            d.tick(now, &[], true, true);
            assert!(d.pending.is_none());
            assert!(d.respond(&end_id, true).is_none());
        }
        d.tick(519, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(520, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().id, end_id);
        d.respond(&end_id, false).unwrap();
        d.defer_end_review(521);
        d.tick(1000, &[], true, true);
        assert!(d.pending.is_none(), "explicit dismissal must remain dismissed");
    }

    #[test]
    fn connecting_call_also_defers_a_generic_desktop_call_end_review() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        d.respond(&d.pending.as_ref().unwrap().id.clone(), true).unwrap();
        d.tick(125, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        d.defer_end_review(126);
        d.tick(126, &[], true, true);
        assert!(d.pending.is_none());
        assert!(d.respond(&end_id, true).is_none());
        d.tick(245, &[], true, true);
        assert!(d.pending.is_none());
        d.tick(246, &[], true, true);
        assert_eq!(d.pending.as_ref().unwrap().id, end_id);
    }

    #[test]
    fn new_authoritative_call_does_not_reset_an_explicit_end_review_dismissal() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let start_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&start_id, true).unwrap();
        d.retire(std::slice::from_ref(&incoming.key), 1, true);
        d.tick(121, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&end_id, false).unwrap();
        d.tick(122, &[hushed(CallPhase::Active)], true, true);
        d.retire(&[incoming.key], 123, true);
        d.tick(500, &[], true, true);
        assert!(d.pending.is_none());
    }

    #[test]
    fn disconnecting_hushed_clears_a_pending_end_action_with_its_distinct_id() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let start_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&start_id, true).unwrap();
        d.retire(&[incoming.key], 1, true);
        d.tick(121, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        d.suppress_adapter("Hushed");
        assert!(d.pending.is_none());
        assert!(d.respond(&end_id, true).is_none());
        d.tick(500, &[], true, true);
        assert!(d.pending.is_none());
    }

    #[test]
    fn stopping_copilot_retires_old_end_actions_before_an_unrelated_session_starts() {
        let mut d = Detector::default();
        let incoming = hushed(CallPhase::Incoming);
        d.tick(0, std::slice::from_ref(&incoming), true, false);
        let start_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&start_id, true).unwrap();
        d.retire(&[incoming.key], 1, true);
        d.tick(121, &[], true, true);
        let end_id = d.pending.as_ref().unwrap().id.clone();
        d.tick(122, &[], true, false);
        assert!(d.pending.is_none());
        assert!(!d.tracking());
        assert!(d.respond(&end_id, true).is_none());
        d.tick(123, &[], true, true);
        assert!(d.pending.is_none());
    }

    #[test]
    fn disconnected_hushed_adapter_does_not_block_another_app_end_review() {
        let mut d = Detector::default();
        d.tick(0, &[e()], true, false);
        d.tick(5, &[e()], true, false);
        d.respond(&d.pending.as_ref().unwrap().id.clone(), true).unwrap();
        d.tick(6, &[hushed(CallPhase::Active)], true, true);
        d.tick(200, &[], true, true);
        assert!(d.pending.is_none());
        d.suppress_adapter("Hushed");
        d.tick(201, &[], true, true);
        let end = d.pending.as_ref().unwrap();
        assert_eq!(end.kind, "end");
        assert_eq!(end.platform, "Zoom");
        // Re-enabling metadata monitoring restores conservative deferral until
        // healthy idle, without issuing another start for the same occurrence.
        d.suppress_adapter("LDPlayer");
        d.tick(202, &[hushed(CallPhase::Active)], true, true);
        assert!(d.pending.is_none());
    }

    #[test]
    fn separate_emulator_instances_have_independent_call_occurrences() {
        let mut d = Detector::default();
        let first = hushed(CallPhase::Incoming);
        let mut second = first.clone();
        second.key = "emulator-5556:notification-42:Hushed".into();
        d.tick(0, &[first.clone(), second.clone()], true, false);
        let first_id = d.pending.as_ref().unwrap().id.clone();
        d.respond(&first_id, false).unwrap();
        d.tick(1, &[first.clone(), second.clone()], true, false);
        let second_id = d.pending.as_ref().unwrap().id.clone();
        assert_ne!(first_id, second_id);
        d.retire(&[first.key], 2, false);
        assert_eq!(d.pending.as_ref().unwrap().id, second_id);
        assert!(d.pending_has_evidence(&[second]));
    }
}

#[cfg(all(test, windows))]
mod host_diagnostics {
    #[test]
    #[ignore = "requires an interactive Windows desktop; diagnostic only, not call certification"]
    fn windows_accessibility_sample() {
        let started = std::time::Instant::now();
        let sample = super::sample_for_apps(&Default::default(), &mut Default::default()).unwrap();
        println!("First-call sample duration: {}ms", started.elapsed().as_millis());
        println!("Native call diagnostic: {:?}", sample.diagnostics);
        println!("Active microphone matches: {}", sample.evidence.iter().filter(|e| e.audio).count());
    }
}

#[cfg(target_os = "macos")]
pub(super) fn sample_with_tracking(tracking: bool) -> Result<DetectionSample, String> {
    let (evidence, notifications) = super::macos::sample(tracking)?;
    let diagnostics = DetectionDiagnostics {
        matched_calls: evidence.iter().map(|e| e.app.clone()).collect(),
        notifications_allowed: notifications,
        ..Default::default()
    };
    Ok(DetectionSample { evidence, notifications, diagnostics })
}
