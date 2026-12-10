use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

macro_rules! choices {
    ($name:ident { $($item:ident),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
        #[serde(rename_all = "snake_case")]
        pub(crate) enum $name { $($item),+ }
    }
}
choices!(Audio {
    DeviceUnavailable,
    MicrophoneDenied,
    DiscoveryFailed,
    StreamConfigurationFailed,
    StreamStartFailed,
    StreamStopped,
    CheckFailed,
    StateSnapshot
});
choices!(Session { StartFailed, ResumeFailed });
choices!(Project { StorageUnavailable, FolderDenied, FolderUnavailable, NoReadableText, ScanInterrupted });
choices!(Network { Reconnecting, ConnectionClosed, RequestFailed });
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) enum Updater {
    #[serde(rename = "check_failed")]
    Check,
    #[serde(rename = "download_failed")]
    Download,
    #[serde(rename = "install_failed")]
    Install,
}
choices!(Agent {
    RequestFailed,
    UsageLimit,
    RegionRestricted,
    AuthenticationFailed,
    Unavailable,
    LaunchOptionRejected,
    WorkToolPolicyBlocked,
    Interrupted
});
choices!(Ui { WindowError, UnhandledRejection, RenderError, WindowLoadFailed, RecordingError, AgentError });
choices!(Runtime { Panic });
choices!(Surface { Workspace, Overlay, Other });
choices!(Domain { Screencapturekit, Osstatus, Cocoa, Posix, Authorization, Other });
choices!(Mic { Granted, Denied, Restricted, NotDetermined, Unknown });
choices!(Platform { Macos, Windows, Linux });
choices!(Signing { AdHoc, Signed, Unknown });
choices!(Arch { Aarch64, X86_64, X86, Arm, Other });

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub(crate) enum ExceptionClass {
    TypeError,
    RangeError,
    ReferenceError,
    SyntaxError,
    Error,
    Other,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "component", content = "code", rename_all = "snake_case")]
pub(crate) enum Code {
    Audio(Audio),
    Session(Session),
    Project(Project),
    Network(Network),
    Updater(Updater),
    Agent(Agent),
    Ui(Ui),
    Runtime(Runtime),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Event {
    #[serde(flatten)]
    pub code: Code,
    pub at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_domain: Option<Domain>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mic_authorization: Option<Mic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_preflight: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub surface: Option<Surface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exception_class: Option<ExceptionClass>,
}

impl Event {
    pub fn new(code: Code) -> Self {
        Self {
            code,
            at: Utc::now(),
            native_domain: None,
            native_code: None,
            mic_authorization: None,
            screen_preflight: None,
            surface: None,
            line: None,
            column: None,
            exception_class: None,
        }
    }

    pub fn ui(
        kind: Ui,
        label: &str,
        line: Option<u32>,
        column: Option<u32>,
        class: Option<ExceptionClass>,
    ) -> Self {
        let mut event = Self::new(Code::Ui(kind));
        event.surface = Some(match label {
            "main" => Surface::Workspace,
            "overlay" => Surface::Overlay,
            _ => Surface::Other,
        });
        let bounded = |n: &u32| (1..=1_000_000).contains(n);
        event.line = line.filter(bounded);
        event.column = column.filter(bounded);
        event.exception_class = class;
        event
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Snapshot {
    pub schema_version: u8,
    pub submission_id: Uuid,
    pub platform: Platform,
    pub app_version: String,
    pub arch: Arch,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signing: Option<Signing>,
    pub events: Vec<Event>,
}

fn numeric_version(s: &str, max: usize, components: std::ops::RangeInclusive<usize>) -> bool {
    s.len() <= max
        && components.contains(&s.split('.').count())
        && s.split('.').all(|v| (1..=5).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()))
}

impl Snapshot {
    pub fn validate(&self) -> bool {
        // Only the structured identifiers emitted by our own builds may come back from disk.
        let (app, suffix) = match self.app_version.split_once('-') {
            Some((app, version)) => (app, Some(version)),
            None => (self.app_version.as_str(), None),
        };
        let valid_suffix = suffix.is_none_or(|v| {
            let (label, index) = v.split_once('.').map_or((v, None), |(s, n)| (s, Some(n)));
            matches!(label, "ci" | "alpha" | "beta" | "rc")
                && index.is_none_or(|n| numeric_version(n, 5, 1..=1))
        });
        valid_suffix
            && self.schema_version == 1
            && self.submission_id.get_version_num() == 4
            && numeric_version(app, 22, 3..=3)
            && self.os_version.as_deref().is_none_or(|v| numeric_version(v, 24, 1..=4))
            && (self.platform == Platform::Macos || self.signing.is_none())
            && self.events.len() <= super::MAX_EVENTS
    }

    pub fn new(version: String, mut events: Vec<Event>) -> Self {
        let platform = if cfg!(target_os = "macos") {
            Platform::Macos
        } else if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Linux
        };
        let arch = match std::env::consts::ARCH {
            "aarch64" => Arch::Aarch64,
            "x86_64" => Arch::X86_64,
            "x86" => Arch::X86,
            "arm" => Arch::Arm,
            _ => Arch::Other,
        };
        #[cfg(target_os = "macos")]
        let (os_version, signing) = {
            use copilot_client::audio::capture;
            let (version, signature) = capture::support_environment();
            let (mic, screen) = capture::audio_permissions();
            let mut status = Event::new(Code::Audio(Audio::StateSnapshot));
            status.mic_authorization = Some(match mic {
                "granted" => Mic::Granted,
                "denied" => Mic::Denied,
                "restricted" => Mic::Restricted,
                "not_determined" => Mic::NotDetermined,
                _ => Mic::Unknown,
            });
            status.screen_preflight = Some(screen == "granted");
            if events.len() >= super::MAX_EVENTS {
                events.remove(0);
            }
            events.push(status);
            (
                Some(version),
                Some(match signature {
                    1 => Signing::AdHoc,
                    2 => Signing::Signed,
                    _ => Signing::Unknown,
                }),
            )
        };
        #[cfg(not(target_os = "macos"))]
        let (os_version, signing) = {
            let _ = &mut events;
            (None, None)
        };
        Self {
            schema_version: 1,
            submission_id: Uuid::new_v4(),
            platform,
            app_version: version,
            arch,
            os_version,
            signing,
            events,
        }
    }
}
