// Commands and events of the Rust core (apps/desktop/src-tauri/src/lib.rs). The UI only
// renders: audio, the gateway connection, the Copilot API client and settings storage all
// live in Rust. `rest` below is the API (ARCHITECTURE.md, "REST API") through `api_call`.
import { Channel as IpcChannel, invoke } from "@tauri-apps/api/core";
import type { CodeSent } from "./emailCode";
import { applicationResumeLabels, importedResumeLabel } from "./resumeLabels";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AnswerStyle, Channel, LatencyMs, Mode, ResponseLength, QuestionType, ServerMessage } from "@copilot/protocol";

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** "outdated": the gateway closed with 4426; the app is updating. */
export type StopReason = "ended" | "retention_failed" | "end_unconfirmed" | "no_minutes" | "session_active" | "replaced" | "unauthorized" | "outdated" | "seat_removed" | "seat_closed" | "left";

export type ConnectionState =
  | { state: "connecting"; attempt: number }
  | { state: "live"; session_id: string; resumed: boolean }
  | { state: "reconnecting"; attempt: number; in_ms: number; close_code: number | null }
  | { state: "stopped"; reason: StopReason };

export interface QuestionLatency {
  question_id: string;
  text: string;
  question_type: QuestionType;
  anchor: "speech_end" | "forced" | "expand" | "unknown";
  detected_ms: number | null;
  fast_first_word_ms: number | null;
  deep_first_word_ms: number | null;
  /** What deep_first_word_ms counts from: the question's anchor, or the expand tap. */
  deep_anchor: "speech_end" | "forced" | "expand" | "unknown";
  fast_gateway: LatencyMs | null;
  deep_gateway: LatencyMs | null;
}

// copilot_client::engine::UiEvent, plus the desktop's profile boundary reset.
export type UiEvent =
  | { kind: "context_reset" }
  | { kind: "audio_capture"; microphone_only: boolean }
  | { kind: "connection"; state: ConnectionState; workspace?: WorkspaceRequestScope }
  | { kind: "server"; message: ServerMessage }
  | { kind: "vad"; channel: Channel; speaking: boolean; edge_ms: number }
  | { kind: "latency"; question: QuestionLatency }
  | { kind: "closed"; code: number | null; reason: string }
  | { kind: "warning"; message: string }
  | { kind: "stopped"; reason: StopReason };

export type Environment = "local" | "cloud";

/** The stage's browser sign-in (Google on GCP, Cognito on AWS), from GET /v1/auth/config. */
export interface OAuthConfig {
  provider: string;
  domain: string;
  client_id: string;
  scopes: string[];
}

export interface Settings {
  environment: Environment;
  /** Local: the gateway's /v1/session WebSocket URL and the API's /v1 root. */
  gateway_url: string;
  api_url: string;
  /** Cloud: the deployed stage's (terraform output gateway_url api_url). */
  cloud_gateway_url: string;
  cloud_api_url: string;
  /** Set by sign-in from the stage's GET /v1/auth/config. */
  oauth: OAuthConfig | null;
  /** Whether the stage also signs in with an emailed code; null until the app has asked it. */
  email_sign_in: boolean | null;
  /** Whether the stage also signs in with a Career-OS account; null until the app has asked it. */
  career_os_sign_in: boolean | null;
  hubruby_accounts: boolean | null;
  mic_device: string | null;
  output_device: string | null;
  echo_cancellation: boolean;
  /** The force-question hotkey, and the overlay's comfort hotkeys (all rebindable). */
  hotkey: string;
  toggle_overlay_hotkey: string;
  toggle_stealth_hotkey: string;
  click_through_hotkey: string;
  click_through_off_hotkey: string;
  opacity_up_hotkey: string;
  opacity_down_hotkey: string;
  /** Add a screenshot to the tray, then send its images as one question. */
  add_shot_hotkey: string;
  solve_hotkey: string;
  read_speed_down_hotkey: string;
  read_speed_up_hotkey: string;
  read_replay_hotkey: string;
  read_stop_continue_hotkey: string;
  /** Coding mode's answer mode and the language picked for the code ("" lets the screen decide);
   * the overlay sets these (`api.setCodingPrefs`), the settings screen sends them back unchanged. */
  coding_mode: CodingMode;
  coding_language: string;
  /** Per-monitor overlay frame/opacity/view and the monitor last used: the app manages these,
   * the settings screen sends them back unchanged. */
  layouts: Record<string, MonitorLayout>;
  overlay_monitor: string | null;
  /** Shared background opacity; absent in older settings files. */
  window_opacity?: number | null;
  /** Both windows stay above other applications ("Keep on top"). */
  overlay_on_top: boolean;
  /** Leave every app window out of screen capture while it stays visible here. */
  stealth: boolean;
  /** Window title Task Manager shows while Stealth is on. The built program name stays Copilot Desktop. */
  display_name: string;
  show_debug: boolean;
  last_session_id: string | null;
  /** The profile the app acts for (set with `api.setProfile`); null is the account ("Me"). */
  profile: string | null;
  /** Release builds: install updates by themselves when no session runs, or ask first. */
  update_mode: "auto" | "ask";
  /** Kept by the app for the "Updated to" note; the screen sends them back unchanged. */
  last_version: string | null;
  pending_update: string | null;
}

/** A single audio edit, applied to the current capture and remembered for future calls. */
export type AudioPreference =
  | { key: "mic_device" | "output_device"; value: string | null }
  | { key: "echo_cancellation"; value: boolean };

export interface MonitorLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  compact: boolean;
}

/** The overlay's comfort hotkeys (src-tauri/src/hotkeys.rs). Each maps to a settings field. */
export type HotkeyAction =
  | "force_question"
  | "toggle_overlay"
  | "toggle_stealth"
  | "click_through"
  | "click_through_off"
  | "opacity_up"
  | "opacity_down"
  | "add_shot"
  | "solve"
  | ReadingHotkey;

export type ReadingHotkey = "read_speed_down" | "read_speed_up" | "read_replay" | "read_stop_continue";

/** Coding mode's answer mode: a call is on (say it, then type it), or an online test (paste it). */
export type CodingMode = "interview" | "assessment";

/** The shots one screenshot question was asked with (lib.rs `SentShots`). */
export interface SentShots {
  question_id: string;
  shots: ShotView[];
}

/** A shot waiting in the coding tray (src-tauri/src/shots.rs `ShotView`). */
export interface ShotView {
  id: number;
  /** The image itself, as a data URL. */
  url: string;
  width: number;
  height: number;
  title: string | null;
  bytes: number;
  source: "window" | "monitor" | "attachment";
  attachment_session?: string | null;
  capture_ms: number;
  encode_ms: number;
}

/** Hotkeys that do not parse, and sets of hotkeys sharing one key (hotkeys.rs `Review`). */
export interface HotkeyReview {
  invalid: { action: HotkeyAction; accelerator: string; error: string }[];
  conflicts: { accelerator: string; actions: HotkeyAction[] }[];
}

/** The overlay's hotkeys shown as chips on its settings menu. */
export interface OverlayHotkeys {
  toggle_overlay: string;
  click_through: string;
  click_through_off: string;
  opacity_up: string;
  opacity_down: string;
  read_speed_down?: string;
  read_speed_up?: string;
  read_replay?: string;
  read_stop_continue?: string;
}

/** The overlay's live comfort prefs, from `overlay_prefs` and the `copilot://overlay` event. */
export interface OverlayPrefs {
  opacity: number;
  compact: boolean;
  click_through: boolean;
  /** The overlay stays above other windows. */
  on_top: boolean;
  hotkeys: OverlayHotkeys;
}

// src-tauri get_settings
export interface SettingsView {
  settings: Settings;
  /** The app's version (the release tag's, in an installed build). */
  version: string;
  /** An installed release build: pinned to its stage, no local environment or dev token. */
  release: { stage: string; api_url: string } | null;
  dev_token_set: boolean;
  /** The cloud environment's signed-in user (their email), if any. */
  signed_in_as: string | null;
  session_only_login?: boolean;
  /** Last confirmed balance for this login, supplied by the native credential store. */
  last_known_credits?: { remaining_minutes: number; as_of: string } | null;
  /** Opaque native scope for this login, including local development credentials. */
  account_scope?: string | null;
  /** The native app is retiring the previous login and temporarily hides private data. */
  account_changing?: boolean;
  /** How they signed in: an emailed code, Career-OS, or the browser (Google or Cognito). */
  signed_in_with: "email" | "career_os" | "browser" | null;
  /** The current environment can make calls: the dev token is set, or the user signed in. */
  ready: boolean;
  /** Plain HTTP or WS to another machine in the current environment. */
  warnings: string[];
  updates: {
    /** A release build: it updates itself. */
    enabled: boolean;
    /** The last update check, Unix milliseconds. */
    checked_at: number | null;
  };
  /** Hotkeys that do not parse, and sets of hotkeys bound to one key. */
  hotkey_review: HotkeyReview;
}

export interface DeviceInfo {
  id: string;
  name: string;
  is_default: boolean;
}


export interface Levels {
  them_rms: number;
  me_rms: number;
  them_speech: number;
  me_speech: number;
  them_underruns: number;
  me_underruns: number;
}

export interface ClientStats {
  connects: number;
  resumes: number;
  new_sessions: number;
  frames_sent: number;
  frames_resent: number;
  frames_dropped: number;
  pings_sent: number;
  token_refreshes: number;
  close_codes: (number | null)[];
}

export interface LiveStatus {
  running: boolean;
  captures_audio?: boolean | null;
  session_id: string | null;
  levels: Levels | null;
  stats: ClientStats | null;
}

export interface LiveAudioStatus {
  captures_audio?: boolean;
  isolated: boolean;
  reason: string | null;
  /** Concrete native output, including during a retry. Playback also requires isolated. */
  output_id: string | null;
}

export interface NarrationVoice {
  id: string;
  name: string;
  language: string;
  gender?: string | null;
  source?: "device" | "cloud";
}

export interface StartRequest {
  spoken_language?: string;
  mode: Mode;
  job_id: string | null;
  interview_id: string | null;
  meeting_title: string | null;
  interview_role?: string;
  interview_company?: string;
  calendar_material_id?: string;
  /** A standup or meeting at a company: its pack and its memory. */
  employer_id?: string | null;
  agenda?: string | null;
  /** Supporting files selected for an interview. Work sessions resolve documents by company. */
  material_ids?: string[];
  platform: string;
  store_transcript: boolean;
  /** How the detailed answer is written (the Session tab). */
  answer_style?: AnswerStyle;
  response_length?: ResponseLength;
  /** An online test with no call (coding mode): no audio, nothing transcribed. */
  no_call?: boolean;
  microphone_only?: boolean;
}

/** src-tauri release.rs UpdateState (release builds). */
export type UpdateState =
  | { state: "none" }
  | { state: "checking" }
  /** The last check found nothing newer than this (the running) version. */
  | { state: "up_to_date"; version: string; checked_at: number }
  | { state: "check_failed"; message: string; checked_at: number }
  /** percent: null until the size is known. */
  | { state: "downloading"; version: string; percent: number | null }
  /** Downloaded and verified. auto: installs by itself when no session runs; install_in_s:
   * seconds until it does if nothing changes (null: not by itself, or a session runs). */
  | { state: "ready"; version: string; notes: string | null; auto: boolean; install_in_s: number | null }
  | { state: "installing"; version: string }
  /** The app restarted into this version. */
  | { state: "updated"; version: string }
  /** The server needs a newer app than any that could be installed. */
  | { state: "outdated"; message: string }
  | { state: "failed"; message: string };

export function onLiveAudioChanged(handler: () => void): Promise<UnlistenFn> {
  return listen("copilot://live-audio-changed", handler);
}

export function onReadingHotkey(handler: (action: ReadingHotkey) => void): Promise<UnlistenFn> {
  return listen<ReadingHotkey>("copilot://reading-hotkey", event => handler(event.payload));
}

/** The Rust side changed the settings on its own (e.g. the sign-in settings at startup). */
export function onSettingsChanged(handler: (accountScope?: string) => void): Promise<UnlistenFn> {
  return listen<unknown>("copilot://settings", ({ payload }) => handler(typeof payload === "string" ? payload : undefined));
}

/** The audio test's result per side (audio::check in the Rust core). */
export interface AudioVerdict {
  ok: boolean;
  message: string;
  peak_db: number;
  sound_ms: number;
}
export type AudioPart = "mic" | "call";
export type AudioPrivacyKind = "microphone" | "system_audio";
export interface MacAudioPermissions {
  microphone: "granted" | "not_determined" | "denied" | "restricted" | "unknown";
  system_audio: "granted" | "unknown";
  app_path?: string | null;
  app_read_only?: boolean | null;
}
export interface AudioCheckResult {
  mic: AudioVerdict;
  call: AudioVerdict;
}
/** The live meter while the test runs: "speak" first, then "tone" on the output. */
export interface AudioCheckMeter {
  phase: "speak" | "tone";
  mic_db: number;
  call_db: number;
}

export function onAudioCheck(handler: (m: AudioCheckMeter) => void): Promise<UnlistenFn> {
  return listen<AudioCheckMeter>("copilot://audio-check", (e) => handler(e.payload));
}

/** The on-demand server (src-tauri wake): the VM stops itself when idle and starts when the
 * app needs it, which takes a minute or two. */
export type ServerState =
  | { state: "starting"; detail: string | null }
  | { state: "ready"; detail: null }
  | { state: "failed"; detail: string };

export function onServer(handler: (s: ServerState) => void): Promise<UnlistenFn> {
  return listen<ServerState>("copilot://server", (e) => handler(e.payload));
}

export function onUpdate(handler: (u: UpdateState) => void): Promise<UnlistenFn> {
  return listen<UpdateState>("copilot://update", (e) => handler(e.payload));
}

export const api = {
  openXRubyAccount: async (support = false) => {
    if (inTauri) return invoke<void>("open_xruby_account", { support });
    window.open(support ? "https://xruby.tech/account/support/?product=CoRuby" : "https://xruby.tech/account/",
      "_blank", "noopener,noreferrer");
  },
  openRecordingsFolder: () => invoke<void>("recording_open_folder"),
  getSettings: () => invoke<SettingsView>("get_settings"),
  wakeServer: () => invoke<void>("wake_server"),
  updateStatus: () => invoke<UpdateState>("update_status"),
  installUpdate: () => invoke<void>("install_update"),
  checkUpdates: () => invoke<void>("check_updates"),
  /** A click, key or scroll (throttled): an automatic update waits for a quiet moment. */
  noteActivity: () => invoke<void>("note_activity"),
  signIn: () => invoke<string>("sign_in"),
  discoverSignIn: () => invoke<Pick<Settings, "hubruby_accounts" | "email_sign_in" | "career_os_sign_in">>("discover_sign_in"),
  /** Email sign-in: mail a code to the address. Rejects with an EmailFailure (emailCode.ts). */
  emailSignInStart: (email: string) => invoke<CodeSent>("email_sign_in_start", { email }),
  /** Email sign-in: the code for the sign-in. Resolves to the address; rejects like the above. */
  emailSignInVerify: (email: string, code: string) => invoke<string>("email_sign_in_verify", { email, code }),
  /** Career-OS sign-in. Only explicit account linking reuses the current sign-in. */
  careerOsSignIn: (linkAccount = false) => invoke<CareerOsOutcome>("career_os_sign_in", { linkAccount }),
  /** The answer to a Career-OS choice. `existing` uses the sign-in now on this computer as proof. */
  careerOsComplete: (ticket: string, choice: "existing" | "new", accountId: string | null) =>
    invoke<CareerOsOutcome>("career_os_complete", { ticket, choice, accountId }),
  signOut: () => invoke<void>("sign_out"),
  /** The profile switch: every API call and the next session act for it (null: "Me"). */
  setProfile: (profile: string | null) => invoke<void>("set_profile", { profile }),
  /** Save general settings. Device and echo changes go through setAudioPreference. */
  saveSettings: (settings: Settings, devToken: string | null) =>
    invoke<void>("save_settings", { settings, devToken }),
  setAudioPreference: (preference: AudioPreference) => invoke<void>("set_audio_preference", { preference }),
  listDevices: () => invoke<{ inputs: DeviceInfo[]; outputs: DeviceInfo[] }>("list_devices"),
  /** About five seconds: speak for three, then a test sound plays on the output. */
  /** "mic" listens only, "call" plays the test tone only; without a part, both in turn. */
  getAudioPermissions: () => invoke<MacAudioPermissions | null>("get_audio_permissions"),
  openAudioPrivacySettings: (kind: AudioPrivacyKind) => invoke<void>("open_audio_privacy_settings", { kind }),
  audioCheck: (micDevice: string | null, outputDevice: string | null, part?: AudioPart) =>
    invoke<AudioCheckResult>("audio_check", { micDevice, outputDevice, part: part ?? null }),
  /** `target`: a tailored resume's application, a version whose content it replaces, a label;
   * or the application a job description belongs to. */
  uploadDocument: (kind: DocumentKind, file: File, target?: UploadTarget) =>
    file.arrayBuffer().then((buf) =>
      invoke<DocumentItem>("upload_document", new Uint8Array(buf), {
        headers: {
          "x-kind": kind,
          "x-file-name": encodeURIComponent(file.name),
          ...(target ? { "x-target": encodeURIComponent(JSON.stringify(target)) } : {}),
        },
      }),
    ),
  /** A company document or work log attachment, posted raw to `path` (the API seals it). */
  uploadCompanyFile: (path: string, file: File) =>
    file.arrayBuffer().then((buf) =>
      invoke<CompanyDocument>("upload_company_file", new Uint8Array(buf), {
        headers: { "x-api-path": encodeURIComponent(path), "x-file-name": encodeURIComponent(file.name) },
      }),
    ),
  deleteAccount: () => invoke<{ status: string; sign_out_error?: string }>("delete_account"),
  startSession: (request: StartRequest) => invoke<void>("start_session", { request }),
  /** `summarize: false` keeps the transcript only, with no post-call outputs. */
  endSession: (summarize = true) => invoke<void>("end_session", { summarize }),
  endOtherSession: () => invoke<string>("end_other_session"),
  /** Take over the profile's running call in this app (Session and History, "Live now"). */
  openSession: (live: LiveSession, microphoneOnly = false) =>
    invoke<void>("open_session", {
      request: {
        session_id: live.id,
        mode: live.mode,
        platform: live.platform ?? "",
        next_frame: [Math.max(0, live.next_frame.them), Math.max(0, live.next_frame.me)],
        me_audio: live.me_audio,
        no_call: live.no_call ?? false,
        ...(microphoneOnly && { microphone_only: true }),
        elapsed_ms: live.started_at ? Math.max(0, Date.now() - Date.parse(live.started_at)) : 0,
      },
    }),
  /** End the profile's running call wherever it runs; `profile` is the app's (null: "Me"). */
  endLiveSession: (sessionId: string, profile: string | null) => invoke<string>("end_live_session", { sessionId, profile }),
  forceQuestion: (text: string | null) => invoke<void>("force_question", { text }),
  /** Capture a screenshot or import an image into the current session's tray. */
  codingAddShot: (windowOnly: boolean, sessionId: string | null) => invoke<void>("coding_add_shot", { windowOnly, sessionId }),
  codingAttachImage: async (file: File, sessionId: string) => {
    if (file.size > 16 * 1024 * 1024) throw new Error("Choose an image of 16 MB or less.");
    await invoke<void>("coding_attach_image", new Uint8Array(await file.arrayBuffer()), {
      headers: { "x-session-id": sessionId, "x-file-name": encodeURIComponent(file.name || "Pasted image") },
    });
  },
  codingSolve: (question: string | null, shotIds: number[], sessionId: string | null) =>
    invoke<void>("coding_solve", { question, shotIds, sessionId }),
  codingShots: () => invoke<ShotView[]>("coding_shots"),
  /** The shots of the last problems sent, by question, for their cards. */
  codingSentShots: () => invoke<SentShots[]>("coding_sent_shots"),
  codingRemoveShot: (id: number) => invoke<void>("coding_remove_shot", { id }),
  setCodingPrefs: (mode: CodingMode, language: string) => invoke<void>("set_coding_prefs", { mode, language }),
  /** A suggested reply to what was just said (or to `text`), for a remark that is not a question. */
  respond: (text: string | null) => invoke<void>("respond", { text }),
  expandAnswer: (questionId: string) => invoke<void>("expand_answer", { questionId }),
  sendFeedback: (questionId: string, up: boolean) =>
    invoke<void>("send_feedback", { questionId, up, reason: null }),
  setMode: (mode: Mode) => invoke<void>("set_mode", { mode }),
  setSpokenLanguage: (language: string, requestId: string) => invoke<void>("set_spoken_language", { language, requestId }),
  setAnswerStyle: (style: AnswerStyle, responseLength?: ResponseLength) => invoke<void>("set_answer_style", { style, responseLength }),
  // Guest seats (ARCHITECTURE.md, "Guest seats"). The host: Ask AI on a note, and pause or
  // resume what guests see. The guest: join an admitted seat, leave it, send a note.
  askNote: (noteId: string, text: string) => invoke<void>("ask_note", { noteId, text }),
  setSharing: (on: boolean) => invoke<void>("set_sharing", { on }),
  seatJoin: (sessionId: string, seatId: string) => invoke<void>("seat_join", { request: { session_id: sessionId, seat_id: seatId } }),
  seatLeave: (seatId: string) => invoke<void>("seat_leave", { seatId }),
  seatNote: (text: string) => invoke<string>("seat_note", { text }),
  // Guest seats' voice: what Windows says each output device is (the window plays voice).
  voiceDevices: () => invoke<VoiceDevice[]>("voice_devices"),
  /** The session's events so far (compacted), whether one is running, and the next event's n. */
  snapshot: () => invoke<[Numbered[], boolean, number, number?]>("snapshot"),
  liveStatus: () => invoke<LiveStatus>("live_status"),
  liveAudioStatus: (sessionId: string) => invoke<LiveAudioStatus>("live_audio_status", { sessionId }),
  liveNarrationVoices: () => invoke<NarrationVoice[]>("live_narration_voices"),
  speakLiveAnswer: (sessionId: string, text: string, voiceId: string | null, rate: number, requestId: string, outputId: string) =>
    invoke<void>("speak_live_answer", { sessionId, text, voiceId, rate, requestId, outputId }),
  stopLiveAnswer: (sessionId: string, requestId: string) =>
    invoke<void>("stop_live_answer", { sessionId, requestId }),
  controlLiveAnswer: (sessionId: string, requestId: string, paused: boolean, rate: number, revision: number) =>
    invoke<void>("control_live_answer", { sessionId, requestId, paused, rate, revision }),
  setReadingHotkeys: (sessionId: string, enabled: boolean, revision: number) =>
    invoke<void>("set_reading_hotkeys", { sessionId, enabled, revision }),
  showOverlay: (show: boolean, followWorkspace = false) => invoke<void>("show_overlay", { show, followWorkspace }),
  /** Preferences for the main workspace window. The live overlay remains independent. */
  windowPrefs: () => invoke<OverlayPrefs>("window_prefs"),
  setWindowOpacity: (value: number) => invoke<void>("set_window_opacity", { value }),
  setWindowOnTop: (on: boolean) => invoke<void>("set_window_on_top", { on }),
  setWindowClickThrough: (on: boolean) => invoke<void>("set_window_click_through", { on }),
  /** The overlay's starting opacity, view and click-through (the overlay asks on mount). */
  overlayPrefs: () => invoke<OverlayPrefs>("overlay_prefs"),
  /** Set the overlay's opacity for the monitor it is on (the settings slider). */
  setOverlayOpacity: (value: number) => invoke<void>("set_overlay_opacity", { value }),
  /** Remember the overlay's view (compact or full) for the monitor it is on. */
  setOverlayView: (compact: boolean) => invoke<void>("set_overlay_view", { compact }),
  /** Turn click-through on (clicks pass to the window below). Off is a hotkey, always working. */
  setClickThrough: (on: boolean) => invoke<void>("set_click_through", { on }),
  /** The overlay "Keep on top" toggle. */
  setOverlayOnTop: (on: boolean) => invoke<void>("set_overlay_on_top", { on }),
  /** Bring the main window forward on its Settings screen ("All settings…"). */
  openMainSettings: (destination?: "local-project") => invoke<void>("open_main_settings", destination ? { destination } : undefined),
  /** Return from the overlay to the main Call screen. */
  openMainCall: () => invoke<void>("open_main_call"),
  /** Show one session-bound consent prompt without changing saved window preferences. */
  screenControlPrompt: (sessionId: string, requestId: string, active: boolean, durationMs: number) =>
    invoke<void>("screen_control_prompt", { sessionId, requestId, active, durationMs }),
  /** Minimize the overlay (it gets a taskbar button until it is restored). */
  minimizeOverlay: () => invoke<void>("minimize_overlay"),
  /** Quit the whole app. */
  quitApp: () => invoke<void>("quit_app"),
};

/** Main-window preferences changed through quick settings or a native hotkey. */
export function onWorkspaceWindowPrefs(handler: (p: OverlayPrefs) => void): Promise<UnlistenFn> {
  return listen<OverlayPrefs>("copilot://workspace-window", (e) => handler(e.payload));
}

/** The overlay's comfort prefs changed (a hotkey, or a move to another monitor). */
export function onOverlayPrefs(handler: (p: OverlayPrefs) => void): Promise<UnlistenFn> {
  return listen<OverlayPrefs>("copilot://overlay", (e) => handler(e.payload));
}

/** The overlay asked the main window to open its Settings screen ("All settings…"). */
export function onOpenSettings(handler: (destination?: "local-project") => void): Promise<UnlistenFn> {
  return listen<unknown>("copilot://open-settings", ({ payload }) => handler(payload === "local-project" ? payload : undefined));
}

/** A native call transition asks the workspace to show its Call screen. */
export function onOpenCall(handler: () => void): Promise<UnlistenFn> {
  return listen("copilot://open-call", () => handler());
}

/// `n` numbers events within a session, from 0.
export interface Numbered {
  n: number;
  /** Native session generation; absent in older desktop cores. */
  epoch?: number;
  event: UiEvent;
}

/** The coding tray changed; and what went wrong with a hotkey's shot. */
export function onShots(handler: (shots: ShotView[]) => void): Promise<UnlistenFn> {
  return listen<ShotView[]>("copilot://coding-shots", (e) => handler(e.payload));
}
export function onShotsSent(handler: (sent: SentShots) => void): Promise<UnlistenFn> {
  return listen<SentShots>("copilot://coding-sent", (e) => handler(e.payload));
}
export function onShotError(handler: (message: string) => void): Promise<UnlistenFn> {
  return listen<string>("copilot://coding-error", (e) => handler(e.payload));
}

export function onEvent(handler: (e: Numbered) => void): Promise<UnlistenFn> {
  return listen<Numbered>("copilot://event", (e) => handler(e.payload));
}

// The Copilot API's responses (apps/api/src/copilot_api/routes).

export type DocumentKind = "resume" | "job_description" | "interview_document";

export interface DocumentItem {
  id: string;
  kind: DocumentKind | "linkedin_export" | "other";
  content_type: string | null;
  status: "uploaded" | "ingesting" | "ingested" | "failed";
  created_at: string;
  job_id: string | null;
  application_id?: string | null;
  label?: string | null;
  resume_version_id?: string | null;
  replacement_status?: "ingesting" | "failed" | null;
  replacement_label?: string | null;
}

export interface UploadTarget {
  replace_document_id?: string;
  application_id?: string | null;
  resume_version_id?: string | null;
  label?: string | null;
}

// Applications and resume versions (routes/applications.py, routes/resumes.py).

export type Stage = "applied" | "interview" | "offer" | "rejected";

export interface TrackerPlacement {
  board_id: string;
  list_id: string;
}

export interface TrackerPanel {
  id: string;
  title: string;
  color: string;
  position: number;
  locked: boolean;
  on_enter_stage: Stage | null;
  default_for_stages: Stage[];
}

export interface TrackerLayout {
  id: string;
  version: number;
  lists: TrackerPanel[];
}

export interface PairedResume {
  version_id: string;
  kind: "base" | "tailored";
  label: string;
  source?: ResumeVersion["source"];
  status: ResumeStatus;
  /** The user chose it; otherwise the automatic rule (its tailored version, else the base). */
  manual: boolean;
}

export interface ApplicationItem {
  id: string;
  session_setup_eligible?: boolean;
  tracker_placement?: TrackerPlacement | null;
  company: string;
  role: string;
  url: string | null;
  source_site: string | null;
  stage: Stage;
  note: string | null;
  created_at: string | null;
  updated_at: string | null;
  resume: PairedResume | null;
  career_os: { application_id: string; pulled_at: string | null; content_hash: string | null } | null;
  pack: PackInfo | null;
}

export interface ApplicationDetail extends ApplicationItem {
  source_resume?: { kind: "base" | "tailored"; label: string; filename?: string | null } | null;
  /** The scoped source summary is current; its full materials still need to be fetched. */
  source_detail_pending?: boolean;
  jd_text: string;
  /** The versions it may pair with: the base and its own tailored versions. */
  versions: { id: string; kind: "base" | "tailored"; label: string; source?: ResumeVersion["source"]; status: ResumeStatus }[];
  pulled?: "new" | "again";
}

export interface ApplicationFields {
  company: string;
  role: string;
  url: string | null;
  source_site: string | null;
  stage: Stage;
  note: string | null;
  jd_text: string;
}

export type ResumeStatus = "saved" | "extracting" | "extracted" | "failed";

export interface ResumeVersion {
  id: string;
  kind: "base" | "tailored";
  label: string;
  source: "file" | "text" | "career_os";
  status: ResumeStatus;
  application: { id: string; company: string; role: string } | null;
  career_os: { ref: string; pulled_at: string } | null;
  file: { content_type: string } | null;
  created_at: string;
  updated_at: string;
  used_by: string[];
  digest: DigestInfo | null;
  text?: string | null;
}

// Profiles (routes/profiles.py): "Me" and one per Career-OS user an admin link reads.

export interface Profile {
  id: string;
  name: string;
  career_os_user_id: string | null;
  /** The account itself. */
  me: boolean;
}

// The Career-OS link (routes/career_os.py).

export interface CareerOsConnection {
  connected: boolean;
  /** This server has Career-OS set up. */
  available: boolean;
  /** The stage requires a link before the app does anything else (Settings stays open). */
  required?: boolean;
  status?: "active" | "revoked";
  /** The linked Career-OS account: a user, or an admin (who reads their users' applications). */
  user?: CareerOsUser;
  account_type?: "user" | "admin" | "super_admin";
  connected_at?: string | null;
  last_pull_at?: string | null;
}

export interface CareerOsUser {
  id: string;
  name: string;
}

export interface CareerOsItem {
  id: string;
  board_list_id?: string | null;
  company: string;
  role: string;
  stage: string;
  source_site: string | null;
  url: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** Whose application it is in Career-OS, and the profile it is (or would be) pulled into. */
  user: CareerOsUser | null;
  profile_id: string | null;
  resume: "tailored" | "base" | "none";
  /** Board cards defer the source content comparison until opened. */
  pulled: { application_id: string; pulled_at: string | null; changed: boolean | null; tracker?: { company: string; role: string; stage: Stage; tracker_placement?: TrackerPlacement | null } } | null;
}

export interface CareerOsPage {
  items: CareerOsItem[];
  next_cursor: string | null;
  board?: TrackerLayout | null;
}

export interface TrackerSourcePanel {
  items: CareerOsItem[];
  total: number;
  next_cursor: string | null;
  next_page_limit?: 25 | 50;
}

export interface TrackerBoardPage {
  board: TrackerLayout | null;
  panels: Record<string, TrackerSourcePanel>;
  linked_local_ids?: string[];
  complete_board?: boolean;
}

export interface CareerOsQuery {
  include_board?: boolean;
  cursor?: string | null;
  limit?: number;
  q?: string;
  stage?: Stage | "";
}

export interface DigestInfo {
  version: string;
  built_at: string | null;
  facts: number;
}

export interface PackInfo {
  pack_id: string | null;
  available: boolean;
  operation_state?: "queued" | "running" | "succeeded" | "failed" | "idle";
  availability?: "current" | "missing" | "expired";
  resume_version_id?: string | null;
  built_at?: string;
  round?: string | null;
  prepared_answers?: number;
  ranked_stories?: number;
}

export interface JobItem {
  id: string;
  company: string;
  title: string;
  url: string | null;
  created_at: string;
  pack: PackInfo | null;
}

export type Round = "phone_screen" | "technical" | "system_design" | "final";

export interface InterviewItem {
  id: string;
  /** The application's id. */
  job_id: string;
  round: Round;
  starts_at: string;
  pack_id: string | null;
  company: string | null;
  title: string | null;
  pack?: PackInfo | null;
}

export type SessionStatus = "live" | "processing" | "ready";

export interface HistoryCounts {
  total: number;
  active: number;
  completed: number;
}
export interface HistoryOptions {
  order?: "newest" | "oldest";
  state?: "all" | "active" | "completed";
  kind?: "all" | "interview" | "work" | "mock_interview";
  includeCounts?: boolean;
  includeMock?: boolean;
}

interface SessionJob {
  job_title?: string | null;
  company?: string | null;
}

export type InterviewIdentity = Required<SessionJob>;

export interface SessionItem extends SessionJob {
  history_title?: string | null;
  resume_kind?: "base" | "tailored" | null;
  id: string;
  mode: Mode;
  title: string | null;
  platform: string | null;
  job_id: string | null;
  interview_id: string | null;
  employer_id?: string | null;
  can_edit_interview_identity?: boolean;
  store_transcript: boolean;
  started_at: string | null;
  ended_at: string | null;
  billed_seconds: number;
  /** "live": the user's words came from the live stream; the others are from before it. */
  me_audio_status: "live" | "pending" | "uploaded" | "transcribed" | "none";
  status: SessionStatus;
}

export type OutputKind = "summary" | "feedback" | "standup_report";

export type HistorySession = SessionItem | (Omit<SessionItem, "mode"> & {
  mode: "mock_interview";
  practice_status: string;
  elapsed_seconds: number;
});

export interface SessionDetail extends Partial<SessionItem> {
  spoken_language?: string | null;
  revision?: number;
  id: string;
  status: SessionStatus;
  outputs: Partial<Record<OutputKind, string>>;
  questions: number;
  /** Explicitly saved personal notes; omitted by older API deployments. */
  notes?: string;
}

/** A native output device, including the call route and current system default. */
export interface VoiceDevice {
  id: string;
  name: string;
  form_factor: "headphones" | "headset" | "speakers" | "other" | "unknown";
  private: boolean;
  call: boolean;
  system_default?: boolean;
}

/** A guest seat as the host lists it (GET /sessions/{id}/seats). */
export interface ScreenReturnGrant {
  session_id: string;
  seat_id: string | null;
  grant_id: string | null;
  revision: number;
  quality?: "720p" | "1080p" | "1440p" | "2160p" | null;
}
interface ScreenReturnToken {
  url: string;
  token: string;
  identity: string;
  room: string;
  grant_id: string;
  seat_id: string;
}
export interface HostSeat {
  seat_id: string;
  name: string;
  email: string;
  status: "invited" | "accepted" | "admitted" | "declined" | "removed" | "expired" | "ended";
  capabilities: string[];
  control_on_share?: boolean;
  created_at: string | null;
  accepted_at: string | null;
  admitted_at: string | null;
}

/** An open seat of this account on someone else's live call (GET /seats). */
export interface MySeat {
  seat_id: string;
  session_id: string;
  host_name: string;
  mode: Mode;
  title: string | null;
  status: "invited" | "accepted" | "admitted";
  capabilities: string[];
  expires_at: string | null;
}

/** GET /sessions/live: the profile's call still running on the gateway. */
export interface LiveSession extends SessionJob {
  resume_kind?: SessionItem["resume_kind"];
  id: string;
  mode: Mode;
  title: string | null;
  platform: string | null;
  started_at: string | null;
  /** False while the gateway waits for an app to come back. */
  connected: boolean;
  next_frame: { them: number; me: number };
  me_audio: boolean;
  /** An online test with no call (coding mode); absent from older stages. */
  no_call?: boolean;
}

export interface Segment {
  channel: "them" | "me";
  speaker_id?: number | null;
  seg_id: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

/** One pass of a question's answer, as it was shown in the overlay. */
export interface ReplayPass {
  text: string;
  source: "model" | "prepared";
  refs: { node_id: string; label: string }[];
  expanded: boolean;
}

/** A question the overlay showed, timed from the start of the call. */
export interface ReplayQuestion {
  answer_strategy?: "legacy_dual" | "adaptive" | "adaptive_hybrid" | "adaptive_on_demand";
  id: string;
  text: string;
  type: string;
  forced: boolean;
  offset_ms: number;
  feedback: "up" | "down" | null;
  fast: ReplayPass | null;
  deep: ReplayPass | null;
}

/** GET /sessions/{id}/replay: the call as the overlay showed it. */
export interface Replay {
  session_id: string;
  stored: boolean;
  started_at: string | null;
  segments: Segment[];
  questions: ReplayQuestion[];
}

export interface Usage {
  period: string;
  period_start?: string;
  period_end?: string;
  as_of?: string;
  last_recorded_at?: string | null;
  /** Compatibility display totals include historical estimates; never use them for billing. */
  live_seconds: number;
  live_minutes: number;
  sessions: number;
  tracking_only?: boolean;
  measurement?: "connected-v1";
  measured_seconds?: number;
  measured_sessions?: number;
  legacy_estimated_seconds?: number;
  legacy_sessions?: number;
  legacy_billable?: false;
  /** estimated_minor already includes adjustment_minor. Currencies are never combined. */
  estimated_costs?: { currency: string; estimated_minor: number; adjustment_minor: number }[];
  prices?: { currency: string; price_version: string; rate_minor_per_hour: number; measured_seconds: number }[];
  days?: { day: string; live_seconds: number; measured_seconds: number; legacy_estimated_seconds: number }[];
}

export interface TeamSeats {
  planName: string | null;
  seatLimit: number | null;
  used: number;
  reserved: number;
  available: number | null;
  overLimit: boolean;
  renewalRequired: boolean;
}

export interface AccountWallet {
  workspace_id?: string | null;
  sponsorship_id?: string | null;
  member_limited?: boolean;
  seats?: TeamSeats | null;
  assigned_minutes?: number | null;
  mode: "legacy" | "paid";
  available_rubies: number | null;
  rubies_per_hour: number | null;
  estimated_minutes: number | null;
  workspace_name?: string | null;
  sponsored?: boolean;
}

export interface WalletSource {
  workspace_id: string | null;
  sponsorship_id: string | null;
}

export interface WalletSources extends WalletSource {
  items: {
    workspaceId: string;
    name: string;
    sponsorshipId?: string | null;
    remainingSeconds?: number | null;
    seats?: TeamSeats | null;
  }[];
}

/** Confirmed connected live time for the signed-in account, across all workspaces. */
export interface UsageTotals {
  tracking_only: true;
  measurement: "connected-v1";
  as_of: string;
  total_seconds: number;
  total_minutes: number;
  /** Older servers report usage before supporting minute assignments. */
  assigned_minutes?: number;
  remaining_minutes?: number;
  total_sessions: number;
  session_id: string | null;
  session_seconds: number | null;
  session_minutes: number | null;
  last_connected_at: string | null;
}

export interface CreditHistoryItem {
  id: string;
  kind: "live_usage" | "allocation";
  occurred_at: string;
  delta_seconds: number;
  mode: "interview" | "meeting" | "standup" | null;
}

export interface Me {
  id: string;
  email: string;
  display_name: string;
  plan: string;
  /** How this account signs in. Career-OS cannot be disconnected while it is the only one. */
  sign_in_methods?: { provider: string; label: string; added_at: string }[];
}

/** One account on the Career-OS choice screen. `id` is present when several accounts match. */
export interface CareerOsAccount {
  id?: string;
  email?: string;
  methods: string[];
  created_at: string;
}

/** `POST /auth/career-os/sign-in` and `/auth/career-os/complete`. */
export type CareerOsOutcome =
  | { status: "signed_in"; name: string; account: string }
  | { status: "added" }
  | { status: "choose_account"; ticket: string; expires_in_s: number; accounts: CareerOsAccount[] }
  | { status: "existing_or_new"; ticket: string; expires_in_s: number; verified: boolean; account: CareerOsAccount | null };

// Company workspaces (apps/api/src/copilot_api/routes/employers.py).

export interface Employer {
  id: string;
  name: string;
  title: string;
  team: string;
  started_on: string | null;
  ended_on: string | null;
  status: "active" | "archived";
  current: boolean;
  created_at: string;
  logs?: number;
  last_log?: string | null;
  documents?: number;
  pending_proposals?: number;
}

export type EmployerFields = Partial<Pick<Employer, "name" | "title" | "team" | "started_on" | "ended_on" | "status">>;

export type WorkplaceKind = "work_item" | "commitment" | "project" | "system" | "person" | "decision" | "term" | "flow" | "constraint" | "risk";

export interface MemoryItem {
  id: string;
  kind: WorkplaceKind;
  title: string;
  summary: string;
  body: Record<string, unknown>;
  day: string | null;
  status: "active" | "archived";
  source: { type?: string; ref?: string };
  edited: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  content_type: string;
  size_bytes: number;
}

export interface WorkLog {
  revision?: number;
  id: string;
  day: string;
  text: string;
  status: "saved" | "extracting" | "extracted" | "failed";
  attachments: Attachment[];
  updated_at: string | null;
  items?: MemoryItem[];
}

export interface CompanyDocument {
  id: string;
  name: string;
  content_type: string;
  size_bytes: number;
  status: "uploaded" | "ingesting" | "ingested" | "failed";
  created_at?: string;
  pending_proposals?: number;
  approved_proposals?: number;
  /// Engineering context: how many searchable sections and facts the file gave, why it
  /// could not be read, and the earlier upload it replaces once it is read.
  sections?: number;
  facts?: number;
  error?: string | null;
  replaces?: string | null;
}

/// What one file gave: its sections' headings and the facts taken from it.
export interface DocumentDetail {
  id: string;
  name: string;
  status: CompanyDocument["status"];
  error: string | null;
  sections: number;
  headings: string[];
  facts: MemoryItem[];
}

/// "Test a question": pending until a worker has answered, then the type a standup would
/// give the question, the answer and where each cited fact came from.
export interface AskResult {
  ask_id: string;
  status: "pending" | "done" | "failed";
  type?: string;
  answer?: string;
  sources?: { kind: "fact" | "section"; label: string }[];
  error?: string;
}

export interface Proposal {
  id: string;
  source?: { type?: string; origin?: string };
  target_node_id?: string | null;
  employer_id: string | null;
  company_document_id: string | null;
  document_name: string | null;
  status: "pending" | "approved" | "rejected";
  kind: WorkplaceKind;
  title: string;
  summary: string;
  evidence: string | null;
  body: Record<string, unknown>;
}

export interface PackState {
  mode: "standup" | "meeting";
  status: "none" | "stale" | "ready" | "building";
  pack_id?: string;
  built_at?: string;
  day?: string | null;
  token_count?: number;
}

export type ReadPolicy = { refresh?: boolean; wake?: boolean };
export interface OverlayNote {
  id: string;
  title: string;
  body: string;
  revision: number;
  updated_at: string;
}
export function accessRejected(error: unknown): boolean {
  // Native token providers also prefix network and 5xx refresh errors with "not signed in".
  const message = String(error);
  return /\bHTTP 40[13]\b|rejected the token|\binvalid_(?:grant|refresh_token)\b/i.test(message)
    || /sign in (?:again )?under settings|set the gateway dev token in settings/i.test(message);
}
export const POLL_READ: ReadPolicy = { refresh: true, wake: false };
export type WorkspaceRequestScope = { accountScope: string; profile: string | null };
export const request = <T>(method: string, path: string, body?: unknown, policy?: ReadPolicy & { accountScope?: string; workspaceScope?: WorkspaceRequestScope }) =>
  invoke<T>("api_call", { method, path, body: body ?? null,
    ...(method === "GET" && typeof document !== "undefined" && document.visibilityState === "hidden" ? { wake: false } : {}), ...policy });
const call = request;

/** `?q=…&stage=…`, leaving out empty values. */
export function queryString(query: object): string {
  const parts = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

export type SupportMessage = { role: "user" | "assistant"; content: string };
export type SupportAnswer = { answer: string; sources: string[] };
export type SupportHandoff = "bot" | "waiting" | "active";
export type SupportImageMime = "image/jpeg" | "image/png" | "image/webp";
export type SupportChatMessage = {
  id: string;
  role: "user" | "assistant" | "staff" | "system";
  text: string;
  createdAt?: string;
  authorName?: string;
  authorAvatarUrl?: string;
  image?: { id: string; mimeType: SupportImageMime; width: number; height: number };
  sources?: { id?: string; title: string; url?: string; kind?: "action" }[];
};
export type SupportTicket = { id: string; subject: string };
export type SupportHistory = {
  conversationId: string | null;
  messages: SupportChatMessage[];
  handoff?: SupportHandoff;
  staffTyping?: string | null;
  updatedAt?: string | null;
  tickets: SupportTicket[];
  nextCursor: string | null;
};
export type SupportConversation = { id: string; title: string; preview?: string; updatedAt: string; isDefault?: boolean };
export type SupportConversationPage = { conversations: SupportConversation[]; nextCursor: string | null };
export type SupportPresence = { handoff: SupportHandoff; staffTyping: string | null; updatedAt: string | null };
export type SupportChatTurn = {
  text: string;
  requestId: string;
  conversationId?: string;
  replyTo?: string;
  image?: { data: string; mimeType: SupportImageMime };
};
export type SupportChatReply = {
  conversationId: string;
  messages: SupportChatMessage[];
  handoff?: SupportHandoff;
  ticket?: SupportTicket;
  tickets?: SupportTicket[];
};
export type SupportProgress = { type: "status" | "delta"; text: string };

export const rest = {
  askSupport: (question: string, history: SupportMessage[], workspaceScope: WorkspaceRequestScope) =>
    call<SupportAnswer>("POST", "/support/ask", { question, history }, { workspaceScope }),
  supportSession: (workspaceScope: WorkspaceRequestScope, conversationId?: string | null, cursor?: string | null) =>
    call<SupportHistory>("GET", "/support/session" + queryString({ conversationId, cursor }), undefined, { workspaceScope, refresh: true }),
  supportConversations: (workspaceScope: WorkspaceRequestScope, cursor?: string | null) =>
    call<SupportConversationPage>("GET", "/support/conversations" + queryString({ cursor }), undefined, { workspaceScope, refresh: true }),
  createSupportConversation: (workspaceScope: WorkspaceRequestScope, conversationId: string) =>
    call<SupportHistory>("POST", "/support/conversations", { conversationId }, { workspaceScope }),
  sendSupportMessage: (workspaceScope: WorkspaceRequestScope, body: SupportChatTurn, onProgress?: (event: SupportProgress) => void) => {
    if (!onProgress) return call<SupportChatReply>("POST", "/support/messages", body, { workspaceScope });
    const supportProgress = new IpcChannel<SupportProgress>(onProgress);
    return invoke<SupportChatReply>("api_call", { method: "POST", path: "/support/messages", body, workspaceScope, supportProgress });
  },
  supportTyping: (workspaceScope: WorkspaceRequestScope, conversationId: string, typing: boolean) =>
    call<{ ok: true }>("POST", "/support/typing", { conversationId, typing }, { workspaceScope, wake: false }),
  supportPresence: (workspaceScope: WorkspaceRequestScope, conversationId: string) =>
    call<SupportPresence>("GET", "/support/typing" + queryString({ conversationId }), undefined, { workspaceScope, ...POLL_READ }),
  supportImage: (workspaceScope: WorkspaceRequestScope, id: string) =>
    call<{ dataUrl: string }>("GET", "/support/image" + queryString({ id }), undefined, { workspaceScope, refresh: true }),
  supportGreeting: (workspaceScope: WorkspaceRequestScope) =>
    call<{ hasChatted: boolean }>("GET", "/support/greeting", undefined, { workspaceScope, ...POLL_READ }),
  walletSources: (accountScope: string) =>
    call<WalletSources>("GET", "/usage/wallet/sources", undefined, { accountScope, refresh: true }),
  setWalletSource: (accountScope: string, source: WalletSource, previous: WalletSource) =>
    call<WalletSources>("PUT", "/usage/wallet/source", {
      ...source, previous_workspace_id: previous.workspace_id, previous_sponsorship_id: previous.sponsorship_id,
    }, { accountScope }),
  wallet: (accountScope: string, policy?: ReadPolicy) =>
    call<AccountWallet>("GET", "/usage/wallet", undefined, { ...policy, accountScope, refresh: true }),
  me: (accountScope?: string) => call<Me>("GET", "/me", undefined, accountScope ? { accountScope } : undefined),
  creditHistory: (accountScope: string, cursor?: string | null) =>
    call<{ items: CreditHistoryItem[]; next_cursor: string | null }>("GET",
      `/usage/history${queryString({ limit: 20, cursor })}`, undefined, { accountScope }),
  overlayNotes: (accountScope: string, accountId?: string) =>
    call<{ account_id: string; limit: number; notes: OverlayNote[] }>("GET", `/me/overlay-notes${queryString({ account_id: accountId })}`, undefined, { accountScope }),
  createOverlayNote: (accountScope: string, accountId: string, note: Pick<OverlayNote, "id" | "title" | "body">) =>
    call<OverlayNote>("POST", "/me/overlay-notes", { ...note, account_id: accountId }, { accountScope }),
  updateOverlayNote: (accountScope: string, accountId: string, id: string, note: Pick<OverlayNote, "title" | "body" | "revision">) =>
    call<OverlayNote>("PUT", `/me/overlay-notes/${encodeURIComponent(id)}`, { ...note, account_id: accountId }, { accountScope }),
  deleteOverlayNote: (accountScope: string, accountId: string, id: string, revision: number) =>
    call<{ deleted: boolean }>("DELETE", `/me/overlay-notes/${encodeURIComponent(id)}${queryString({ account_id: accountId, revision })}`, undefined, { accountScope }),
  usage: (policy?: ReadPolicy) => call<Usage>("GET", "/usage", undefined, { ...policy, refresh: true }),
  usageTotals: (sessionId?: string | null, policy?: ReadPolicy) => call<UsageTotals>("GET", `/usage/totals${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ""}`, undefined, { ...policy, refresh: true }),
  documents: (policy?: ReadPolicy) => call<{ documents: DocumentItem[]; digest: DigestInfo | null }>("GET", "/documents", undefined, policy),
  deleteInterviewDocument: (id: string) => call<null>("DELETE", `/documents/${encodeURIComponent(id)}`),
  jobs: () => call<{ jobs: JobItem[] }>("GET", "/jobs"),
  interviews: (policy?: ReadPolicy) => call<{ interviews: InterviewItem[] }>("GET", "/interviews", undefined, policy),
  applications: async (policy?: ReadPolicy) => {
    const { applications } = await call<{ applications: ApplicationItem[] }>("GET", "/applications", undefined, policy);
    return { applications: applications.map(applicationResumeLabels) };
  },
  catalogStatus: () => call<{
    applications: { id: string; resume_status: ResumeStatus | null; pack: Pick<PackInfo, "available" | "availability" | "operation_state"> }[];
    interviews: { id: string; pack: Pick<PackInfo, "available" | "availability" | "operation_state"> }[];
    resumes: { id: string; status: ResumeStatus }[];
    documents: { id: string; status: string }[];
  }>("GET", "/applications/status", undefined, POLL_READ),
  application: (id: string, policy?: ReadPolicy & { workspaceScope?: WorkspaceRequestScope }) =>
    call<ApplicationDetail>("GET", `/applications/${encodeURIComponent(id)}`, undefined, policy).then(applicationResumeLabels),
  savedHubRubyApplication: async (localId: string, sourceId: string, workspaceScope: WorkspaceRequestScope) => {
    const app = await rest.application(localId, { workspaceScope });
    if (app.id !== localId || app.career_os?.application_id !== sourceId) {
      throw new Error("The saved application no longer matches this HubRuby card (HTTP 404).");
    }
    return app;
  },
  hubRubyApplicationUrl: async (sourceId: string, workspaceScope: WorkspaceRequestScope) => {
    const config = await call<{ career_os?: { authorize_url?: string } }>("GET", "/auth/config", undefined, { workspaceScope });
    try {
      const auth = new URL(config.career_os?.authorize_url ?? "");
      if (auth.protocol !== "https:" || auth.username || auth.password) return null;
      const dest = new URL("/applications", auth.origin);
      dest.searchParams.set("application_id", sourceId);
      dest.searchParams.set("detail_readonly", "1");
      return dest.href;
    } catch { return null; }
  },
  createApplication: (fields: ApplicationFields & { prepare_for_session?: true; resume_text?: string | null; resume_label?: string | null; tracker_placement?: TrackerPlacement },
    workspaceScope?: WorkspaceRequestScope) =>
    call<ApplicationDetail>("POST", "/applications", fields, workspaceScope ? { workspaceScope } : undefined).then(applicationResumeLabels),
  updateApplication: (id: string, fields: Partial<ApplicationFields> & { resume_version_id?: string; tracker_placement?: TrackerPlacement | null }, workspaceScope?: WorkspaceRequestScope) =>
    call<ApplicationDetail>("PATCH", `/applications/${id}`, fields, workspaceScope ? { workspaceScope } : undefined).then(applicationResumeLabels),
  prepareSessionApplication: (id: string, workspaceScope?: WorkspaceRequestScope, context: "real" | "mock" = "real") =>
    call<ApplicationDetail>("PATCH", `/applications/${encodeURIComponent(id)}`, {
      prepare_for_session: true,
      preparation_context: context,
    }, workspaceScope ? { workspaceScope } : undefined),
  deleteApplication: (id: string) => call<null>("DELETE", `/applications/${id}`),
  resumes: async (policy?: ReadPolicy) => {
    const { base, versions } = await call<{ base: ResumeVersion | null; versions: ResumeVersion[] }>("GET", "/resumes", undefined, policy);
    return { base: base && importedResumeLabel(base), versions: versions.map(importedResumeLabel) };
  },
  resume: (id: string) => call<ResumeVersion>("GET", `/resumes/${id}`).then(importedResumeLabel),
  createResume: (body: { kind: "base" | "tailored"; application_id?: string | null; label?: string | null; text: string }, workspaceScope?: WorkspaceRequestScope) =>
    call<ResumeVersion>("POST", "/resumes", body, workspaceScope ? { workspaceScope } : undefined).then(importedResumeLabel),
  updateResume: (id: string, body: { label?: string; text?: string }, workspaceScope?: WorkspaceRequestScope) =>
    call<ResumeVersion>("PATCH", `/resumes/${encodeURIComponent(id)}`, body, workspaceScope ? { workspaceScope } : undefined).then(importedResumeLabel),
  deleteResume: (id: string, workspaceScope?: WorkspaceRequestScope) =>
    call<null>("DELETE", `/resumes/${encodeURIComponent(id)}`, undefined, workspaceScope ? { workspaceScope } : undefined),
  careerOs: () => call<CareerOsConnection>("GET", "/career-os/connection"),
  connectCareerOs: (code: string) => call<CareerOsConnection>("POST", "/career-os/connect", { code }),
  disconnectCareerOs: () => call<null>("DELETE", "/career-os/connection"),
  careerOsUsers: () => call<{ items: CareerOsUser[] }>("GET", "/career-os/users"),
  profiles: () => call<{ items: Profile[]; career_os: "user" | "admin" | "super_admin" | null }>("GET", "/profiles"),
  trackerBoard: (query: { q?: string; list_id?: string; cursor?: string | null; limit: number; progressive?: true; complete_if_small?: true; complete_board_limit?: number }, scope: WorkspaceRequestScope, refresh = false) =>
    call<TrackerBoardPage | CareerOsPage>("GET", `/career-os/applications${queryString({ ...query, view: "board", include_board: true, card_view: true })}`, undefined, { workspaceScope: scope, refresh }),
  searchCareerOs: (query: CareerOsQuery, workspaceScope: WorkspaceRequestScope, refresh = false) =>
    call<CareerOsPage>("GET", `/career-os/applications${queryString(query)}`, undefined, { workspaceScope, refresh }),
  openCareerOs: async (id: string, userId: string, workspaceScope: WorkspaceRequestScope, includeMaterials = true, companyHint?: string) => {
    const path = `/career-os/applications/${encodeURIComponent(id)}/open`;
    const hint = companyHint?.trim().slice(0, 200);
    const intent = includeMaterials ? { preview_only: true } : { include_materials: false };
    const open = (company?: string) => call<ApplicationDetail & { profile_id: string }>("POST", path,
      { user_id: userId, ...intent, ...(company ? { company_hint: company } : {}) }, { workspaceScope }).then(applicationResumeLabels);
    try { return await open(hint); }
    catch (error) {
      // The display hint is optional. Keep the passive intent on every attempt.
      if (hint && /HTTP 422\b/.test(String(error)) && /company_hint/i.test(String(error))) return open();
      throw error;
    }
  },
  scheduleInterview: (jobId: string, round: Round, startsAt: string) =>
    call<InterviewItem>("POST", "/interviews", { job_id: jobId, round, starts_at: startsAt }),
  sessions: (before?: string | null, policy?: ReadPolicy, cursor?: string | null, options: HistoryOptions = {}) =>
    call<{ sessions: HistorySession[]; next_before: string | null; next_cursor?: string | null; counts?: HistoryCounts }>(
      "GET",
      `/sessions${queryString({
        limit: 20, cursor, before: cursor ? undefined : before,
        order: options.order === "oldest" ? options.order : undefined,
        state: options.state === "all" ? undefined : options.state,
        kind: options.kind === "all" ? undefined : options.kind,
        include_counts: options.includeCounts || undefined,
        include_mock: options.includeMock || undefined,
      })}`, undefined, policy,
    ),
  liveSessions: (policy?: ReadPolicy) => call<{ sessions: LiveSession[] }>("GET", "/sessions/live", undefined, policy),
  session: (id: string, policy?: ReadPolicy) => call<SessionDetail>("GET", `/sessions/${id}`, undefined, policy),
  saveInterviewIdentity: (id: string, fields: { role?: string | null; company?: string | null }) =>
    call<InterviewIdentity>("PATCH", `/sessions/${encodeURIComponent(id)}/interview-identity`, fields),
  updateSessionTitle: (id: string, title: string | null, workspaceScope?: WorkspaceRequestScope) =>
    call<{ history_title: string | null }>("PATCH", `/sessions/${encodeURIComponent(id)}/title`, { title }, { workspaceScope }),
  sessionStatus: (id: string) => call<{ id: string; status: SessionDetail["status"]; revision: number }>("GET", `/sessions/${id}/status`, undefined, POLL_READ),
  saveSessionNotes: (id: string, text: string, expectedRevision?: number) => call<{ notes: string; revision?: number }>("PUT", `/sessions/${id}/notes`, { text, ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }) }),
  transcript: (id: string) => call<{ stored: boolean; segments: Segment[] }>("GET", `/sessions/${id}/transcript`),
  replay: (id: string, policy?: ReadPolicy) => call<Replay>("GET", `/sessions/${id}/replay`, undefined, policy),
  deleteSession: (id: string) => call<null>("DELETE", `/sessions/${id}`),
  /** Invite with what the guest may do besides watching (`view` is always included). */
  inviteGuest: (sessionId: string, email: string, capabilities: string[], controlOnShare = false) =>
    call<{ status: string }>("POST", `/sessions/${sessionId}/seats`, { email, capabilities: ["view", ...capabilities.filter((c) => c !== "view")], ...(controlOnShare && capabilities.includes("device.control") && { control_on_share: true }) }),
  checkInvitedControl: (sessionId: string, seatId: string) =>
    call<{ valid_for_ms: number }>("POST", `/sessions/${sessionId}/seats/${seatId}/control-check`),
  /** The call's seats, and whether this server can carry guests' voice and the host's screen. */
  seatsOf: (sessionId: string) => call<{ seats: HostSeat[]; voice?: boolean; screen?: boolean; screen_return?: boolean }>("GET", `/sessions/${sessionId}/seats`),
  admitGuest: (sessionId: string, seatId: string) => call<HostSeat>("PATCH", `/sessions/${sessionId}/seats/${seatId}`, { admit: true }),
  setGuestCapabilities: (sessionId: string, seatId: string, capabilities: string[], expectedCapabilities?: string[], controlOnShare?: boolean) =>
    call<HostSeat>("PATCH", `/sessions/${sessionId}/seats/${seatId}`, { capabilities, ...(expectedCapabilities ? { expected_capabilities: expectedCapabilities } : {}), ...(controlOnShare !== undefined && { control_on_share: controlOnShare }) }),
  removeGuest: (sessionId: string, seatId: string) => call<null>("DELETE", `/sessions/${sessionId}/seats/${seatId}`),
  hostVoice: (sessionId: string) => call<{ url: string; token: string }>("POST", `/sessions/${sessionId}/voice`),
  guestVoice: (seatId: string) => call<{ url: string; token: string }>("POST", `/seats/${seatId}/voice`),
  hostScreen: (sessionId: string) => call<{ url: string; token: string }>("POST", `/sessions/${sessionId}/screen`),
  guestScreen: (seatId: string) => call<{ url: string; token: string; control: boolean; can_request_control?: boolean; control_on_share?: boolean }>("POST", `/seats/${seatId}/screen`),
  hostReturnGrant: (sid: string) => call<ScreenReturnGrant>("GET", `/sessions/${sid}/screen-return`, undefined, POLL_READ),
  helperReturnGrant: (seat: string) => call<ScreenReturnGrant>("GET", `/seats/${seat}/screen-return`, undefined, POLL_READ),
  setReturnPresenter: (sid: string, seat: string | null, revision: number) =>
    call<ScreenReturnGrant>("PUT", `/sessions/${sid}/screen-return`, { seat_id: seat, expected_revision: revision }),
  hostReturnToken: (sid: string, grant: string) => call<ScreenReturnToken>("POST", `/sessions/${sid}/screen-return/token`, { grant_id: grant }),
  setReturnQuality: (sid: string, grant: string, quality: ScreenReturnGrant["quality"]) =>
    call<ScreenReturnGrant>("POST", `/sessions/${sid}/screen-return/quality`, { grant_id: grant, quality }),
  helperReturnToken: (seat: string, grant: string) => call<ScreenReturnToken>("POST", `/seats/${seat}/screen-return/token`, { grant_id: grant }),
  mySeats: () => call<{ seats: MySeat[] }>("GET", "/seats", undefined, POLL_READ),
  acceptSeat: (seatId: string) => call<{ status: string }>("POST", `/seats/${seatId}/accept`),
  declineSeat: (seatId: string) => call<{ status: string }>("POST", `/seats/${seatId}/decline`),

  employers: (policy?: ReadPolicy) => call<{ employers: Employer[] }>("GET", "/employers", undefined, policy),
  createEmployer: (fields: EmployerFields & { name: string }) => call<Employer>("POST", "/employers", fields),
  updateEmployer: (id: string, fields: EmployerFields) => call<Employer>("PATCH", `/employers/${id}`, fields),
  deleteEmployer: (id: string, confirm: string) =>
    call<{ deleted: Record<string, number> }>("DELETE", `/employers/${id}?confirm=${encodeURIComponent(confirm)}`),
  workStatus: (employerId: string) => call<{ revision: number; work_logs: { id: string; status: string }[]; documents: { id: string; status: string }[]; pending: boolean }>("GET", `/employers/${employerId}/status`, undefined, POLL_READ),
  logs: (employerId: string, before?: string | null, policy?: ReadPolicy) =>
    call<{ logs: WorkLog[]; next_before: string | null }>(
      "GET",
      `/employers/${employerId}/logs${before ? `?before=${encodeURIComponent(before)}` : ""}`, undefined, policy,
    ),
  log: (employerId: string, day: string, policy?: ReadPolicy) => call<WorkLog>("GET", `/employers/${employerId}/logs/${day}`, undefined, policy),
  putLog: (employerId: string, day: string, text: string, expectedRevision?: number) => call<WorkLog>("PUT", `/employers/${employerId}/logs/${day}`, { text, ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }) }),
  deleteLog: (employerId: string, day: string) => call<null>("DELETE", `/employers/${employerId}/logs/${day}`),
  companyDocuments: (employerId: string, policy?: ReadPolicy) => call<{ documents: CompanyDocument[] }>("GET", `/employers/${employerId}/documents`, undefined, policy),
  deleteCompanyDocument: (employerId: string, id: string) => call<null>("DELETE", `/employers/${employerId}/documents/${id}`),
  companyDocumentSource: (employerId: string, id: string) => call<{ text: string }>("GET", `/employers/${employerId}/documents/${id}/source`),
  companyDocument: (employerId: string, id: string) => call<DocumentDetail>("GET", `/employers/${employerId}/documents/${id}`),
  askKnowledge: (employerId: string, question: string) => call<AskResult>("POST", `/employers/${employerId}/knowledge/ask`, { question }),
  askedKnowledge: (employerId: string, askId: string) => call<AskResult>("GET", `/employers/${employerId}/knowledge/ask/${askId}`, undefined, POLL_READ),
  memory: (employerId: string, kind?: WorkplaceKind) =>
    call<{ memory: MemoryItem[] }>("GET", `/employers/${employerId}/memory${kind ? `?kind=${kind}` : ""}`),
  updateMemory: (id: string, fields: { title?: string; summary?: string; body?: Record<string, unknown> }) =>
    call<MemoryItem>("PATCH", `/memory/${id}`, fields),
  archiveMemory: (id: string) => call<null>("DELETE", `/memory/${id}`),
  proposals: (employerId: string, policy?: ReadPolicy) => call<{ proposals: Proposal[] }>("GET", `/proposals?employer_id=${employerId}`, undefined, policy),
  approveProposal: (id: string, edit?: { title?: string; summary?: string }) => call<unknown>("POST", `/proposals/${id}/approve`, edit ?? null),
  rejectProposal: (id: string) => call<unknown>("POST", `/proposals/${id}/reject`),
  decideDocument: (documentId: string, action: "approve" | "reject") =>
    call<{ decided: number }>("POST", "/proposals/bulk", { action, company_document_id: documentId }),
  packs: (employerId: string, policy?: ReadPolicy) => call<{ packs: PackState[] }>("GET", `/employers/${employerId}/packs`, undefined, policy),
  ensurePack: (employerId: string, mode: "standup" | "meeting") => call<PackState>("POST", `/employers/${employerId}/packs/${mode}`),
};
