/* Generated from protocol.schema.json by json-schema-to-typescript. Do not edit; run `pnpm codegen`. */

/**
 * Realtime protocol between the desktop client and the gateway (ARCHITECTURE.md, section 1). JSON text frames carry these messages; binary frames carry audio with AudioFrameHeader. Python and TypeScript types are generated from this file; edit it, then run `pnpm codegen`.
 */
export type Message = ClientMessage | ServerMessage;
/**
 * Any JSON message the client sends to the gateway.
 */
export type ClientMessage =
  | SessionStart
  | SessionResume
  | AuthRefresh
  | QuestionForce
  | Screenshot
  | AnswerExpand
  | AnswerFeedback
  | LatencyReport
  | ModeSet
  | AnswerStyleSet
  | SessionSetLanguage
  | SessionEnd
  | SharingSet
  | SeatJoin
  | SeatCommand;
/**
 * Session mode; picks the session pack and prompt template.
 */
export type Mode = "interview" | "standup" | "meeting";
/**
 * UUID (v7 for ids we generate), lowercase hex with dashes.
 */
export type Uuid = string;
/**
 * Answer pass: fast (Haiku talking points) or deep (Sonnet).
 */
export type Pass = "fast" | "deep";
/**
 * How the detailed (deep) answer is written: bullets = short lines to speak from, deeper than the talking points; paragraph = connected spoken prose. The talking points stay bullets either way.
 */
export type AnswerStyle = "bullets" | "paragraph";
/**
 * Any JSON message the gateway sends to the client. Every server message carries seq.
 */
export type ServerMessage =
  | SessionReady
  | SessionLanguage
  | TranscriptPartial
  | TranscriptFinal
  | QuestionDetected
  | QuestionCancelled
  | AnswerDelta
  | AnswerDone
  | AnswerError
  | Status
  | AuthExpiring
  | ServerError
  | SeatsUpdate
  | SeatNote
  | Sharing
  | SeatReady
  | SeatSnapshot
  | SeatHost
  | SeatUpdate
  | SeatCommandResult;
/**
 * Per-session server message counter. Starts at 1 and increases by one per message; the client sends the last one it processed on resume (0 if none).
 */
export type Seq = number;
/**
 * Question type from the detector. respond: not a question, but said to the user and needing a reply (a request, a reminder, "makes sense?"); also what the Respond button forces. Clients before desktop 0.1.5 get other instead.
 */
export type QuestionType =
  | "behavioral"
  | "technical"
  | "system_design"
  | "coding"
  | "standup_status"
  | "small_talk"
  | "respond"
  | "other";
/**
 * Audio source: them = system output (the other side), me = microphone (the user).
 */
export type Channel = "them" | "me";
/**
 * Number assigned to a detected remote voice in this session, starting at 1. A new recognition stream assigns fresh numbers.
 */
export type SpeakerId = number;
/**
 * What a task on the screen asks for. code: write a solution; choice: pick the option(s); short: a short or conceptual answer; output: what the code prints; fix: find and fix the bug; sql: write a query; complete: complete or refactor given code; design: system design.
 */
export type TaskKind =
  "code" | "choice" | "short" | "output" | "fix" | "sql" | "complete" | "design";
export type SeatStatus =
  "invited" | "accepted" | "admitted" | "declined" | "removed" | "expired" | "ended";
/**
 * What a guest seat may do. view: follow the overlay (always granted). note: typed notes to the host. The others are for later phases and are refused for now.
 */
export type Capability =
  | "view"
  | "note"
  | "voice"
  | "control.answer"
  | "control.session"
  | "device.view"
  | "device.control";

/**
 * First message of a new session.
 */
export interface SessionStart {
  type: "session.start";
  mode: Mode;
  /**
   * Spoken call language, fixed for the session. Omitted by older clients means English. Validated against the server's enabled catalog.
   */
  spoken_language?: string;
  job_id?: Uuid;
  /**
   * UUID (v7 for ids we generate), lowercase hex with dashes.
   */
  interview_id?: string;
  meeting_title?: string;
  /**
   * Job role entered for a general interview without a linked application.
   */
  interview_role?: string;
  /**
   * Company entered for a general interview without a linked application.
   */
  interview_company?: string;
  /**
   * UUID (v7 for ids we generate), lowercase hex with dashes.
   */
  calendar_material_id?: string;
  /**
   * UUID (v7 for ids we generate), lowercase hex with dashes.
   */
  employer_id?: string;
  /**
   * The meeting's agenda or topic, as the user typed it; added to the meeting pack.
   */
  agenda?: string;
  /**
   * Supporting documents selected in interview setup. Meetings and standups automatically use eligible documents from the selected company.
   */
  material_ids?: Uuid[];
  /**
   * Call platform, for example zoom, meet or teams.
   */
  platform: string;
  client_version: string;
  consent: Consent;
  audio: AudioFormat;
  /**
   * The detailed answer's style; absent means bullets.
   */
  answer_style?: "bullets" | "paragraph";
  /**
   * Answer length preference; absent means default.
   */
  response_length?: "default" | "concise" | "detailed";
  /**
   * An online test with no call (coding mode): the client sends no audio and nothing is transcribed; screenshots and typed questions are answered, and keep the session from ending as idle.
   */
  no_call?: boolean;
}
export interface Consent {
  /**
   * Whether the transcript may be stored after the call.
   */
  store_transcript: boolean;
}
/**
 * Audio frames are 16 kHz, mono, 16-bit little-endian PCM.
 */
export interface AudioFormat {
  sample_rate: 16000;
  encoding: "pcm16";
}
/**
 * First message after a reconnect.
 */
export interface SessionResume {
  type: "session.resume";
  session_id: Uuid;
  /**
   * seq of the last server message the client processed, 0 if none.
   */
  last_seq: number;
}
/**
 * Sent before the current access token expires.
 */
export interface AuthRefresh {
  type: "auth.refresh";
  access_token: string;
}
/**
 * Hotkey pressed (no text) or a typed question (with text). At most once per second.
 */
export interface QuestionForce {
  type: "question.force";
  text?: string;
  /**
   * answer (the default): answer it as a question. respond: suggest a reply to what was just said (or to text), as the detector's respond type.
   */
  kind?: "answer" | "respond";
  /**
   * UUID (v7 for ids we generate), lowercase hex with dashes.
   */
  note_id?: string;
}
/**
 * Tasks on the screen (coding mode): 1 to 6 shots of one problem, in order (a long page scrolled, other files or tabs), answered together. The whole message is at most 4 MB. Answered like a question: question.detected (question_type coding, then again with screen once read), answer.delta and answer.done.
 */
export interface Screenshot {
  type: "screenshot";
  /**
   * The user’s question about the attached images.
   */
  question?: string;
  /**
   * @minItems 1
   * @maxItems 6
   */
  images:
    | [ScreenImage]
    | [ScreenImage, ScreenImage]
    | [ScreenImage, ScreenImage, ScreenImage]
    | [ScreenImage, ScreenImage, ScreenImage, ScreenImage]
    | [ScreenImage, ScreenImage, ScreenImage, ScreenImage, ScreenImage]
    | [ScreenImage, ScreenImage, ScreenImage, ScreenImage, ScreenImage, ScreenImage];
  /**
   * UUID (v7 for ids we generate), lowercase hex with dashes.
   */
  question_id?: string;
  /**
   * interview: what to say first, then code to type while talking. assessment: the answer or complete code first, ready to paste. Absent: interview.
   */
  answer_mode?: "interview" | "assessment";
  /**
   * The language the user picked for the code; it beats what the screen shows.
   */
  language?: string;
  /**
   * The language when neither the screen, the call nor the user names one (a setting; Python by default).
   */
  default_language?: string;
}
/**
 * One screenshot of the problem: the window it came from, shrunk to at most 1568 px on its long side.
 */
export interface ScreenImage {
  /**
   * The image, base64: at most 500,000 characters (about 375 KB). Lossless WebP or PNG keeps code sharp; JPEG blurs small text.
   */
  data: string;
  media_type: "image/webp" | "image/png" | "image/jpeg";
  width: number;
  height: number;
  /**
   * The captured window's title (a file name in an editor, a page in a browser), which tells shots of different files apart.
   */
  title?: string;
}
/**
 * User opens the deep answer.
 */
export interface AnswerExpand {
  type: "answer.expand";
  question_id: Uuid;
}
/**
 * Thumbs up or down on an answer.
 */
export interface AnswerFeedback {
  type: "answer.feedback";
  question_id: Uuid;
  rating: "up" | "down";
  reason?: string;
}
/**
 * The client's own first-word time for one answer pass, sent once per pass when its first non-empty answer.delta arrives, so the gateway can store it with the answer (answers.latency_ms.client_first_word_ms). Measurement only: the gateway drops a report for a question it does not hold, without an error.
 */
export interface LatencyReport {
  type: "latency.report";
  question_id: Uuid;
  pass: Pass;
  /**
   * Anchor to the first answer word, measured on the client.
   */
  first_word_ms: number;
  /**
   * What first_word_ms counts from: speech_end (the true end of the other side's speech, VAD hangover included), forced (the hotkey or a typed question), or expand (the tap that started a deep pass).
   */
  anchor: "speech_end" | "forced" | "expand";
}
/**
 * User switches mode mid-call.
 */
export interface ModeSet {
  type: "mode.set";
  mode: Mode;
}
/**
 * User changes answer presentation preferences mid-call; applies to the next answers.
 */
export interface AnswerStyleSet {
  type: "answer_style.set";
  answer_style: AnswerStyle;
  /**
   * Optional length preference; omitted leaves the current preference unchanged.
   */
  response_length?: "default" | "concise" | "detailed";
}
/**
 * Change the spoken language of an active call. The server acknowledges the effective language before clients update their selection.
 */
export interface SessionSetLanguage {
  type: "session.set_language";
  spoken_language: string;
  request_id: Uuid;
}
/**
 * User ends the session.
 */
export interface SessionEnd {
  type: "session.end";
  /**
   * Whether to write the post-call outputs (summary, standup report, commitments). Absent means true; false keeps the transcript only.
   */
  summarize?: boolean;
}
/**
 * Host: pause (on: false) or resume what guests see. While paused, nothing of the call reaches a guest, then or on a later replay.
 */
export interface SharingSet {
  type: "sharing.set";
  on: boolean;
}
/**
 * Guest: the first message on /v1/seat. last_seq is the last host seq the guest processed (0: none), so a reconnect continues where it stopped.
 */
export interface SeatJoin {
  type: "seat.join";
  session_id: Uuid;
  seat_id: Uuid;
  last_seq: number;
  client_version: string;
}
/**
 * Guest: an action on the call, carried out by the host's session if the seat may (seat.command.result says how it went). note: text for the host alone, never for the call, the transcript or the answer models.
 */
export interface SeatCommand {
  type: "seat.command";
  command_id: Uuid;
  kind: "note";
  text: string;
}
/**
 * Session accepted; audio may flow.
 */
export interface SessionReady {
  type: "session.ready";
  seq: Seq;
  session_id: Uuid;
  server_time: string;
  limits: SessionLimits;
  spoken_language?: string;
  /**
   * True when this gateway accepts session.set_language. Absent means live switching is unavailable.
   */
  language_switching?: boolean;
  /**
   * true: the gateway transcribes the user's own speech live, so the client sends speech audio on the me channel (after echo cancellation and VAD, never silence). Absent or false: me frames carry speech flags only, as before.
   */
  me_audio?: boolean;
  /**
   * Question types whose deep answer starts on its own once the fast answer is done; other types get one only on answer.expand. Absent: the client assumes behavioral, technical and system_design.
   */
  deep_auto_types?: QuestionType[];
}
export interface SessionLimits {
  /**
   * Minutes this session may run under the user's plan.
   */
  max_minutes: number;
}
/**
 * Authoritative current call language. A correlated error retains the previous language; an absent error confirms the switch. Historical transcript and answers retain their original text.
 */
export interface SessionLanguage {
  type: "session.language";
  seq: Seq;
  spoken_language: string;
  request_id?: Uuid;
  error?: string;
}
/**
 * Interim STT text, replaced by later partials for the same segment.
 */
export interface TranscriptPartial {
  type: "transcript.partial";
  seq: Seq;
  channel: Channel;
  seg_id: number;
  text: string;
  speaker_id?: SpeakerId;
  /**
   * Ordered runs for a mixed-speaker interim result on the them channel. Their text concatenates exactly to the full text. Each revision replaces all previous runs.
   */
  speaker_runs?: SpeakerRun[];
}
/**
 * Consecutive words from one remote voice. An absent speaker_id means the voice is unknown.
 */
export interface SpeakerRun {
  speaker_id?: SpeakerId;
  text: string;
}
/**
 * Final text for a segment, on either channel (the me channel only when session.ready said me_audio).
 */
export interface TranscriptFinal {
  type: "transcript.final";
  seq: Seq;
  channel: Channel;
  seg_id: number;
  text: string;
  speaker_id?: SpeakerId;
  start_ms: number;
  end_ms: number;
  /**
   * Only on the me channel: true when the gateway took the segment for the other side's voice leaking into the microphone. Its text is not used or stored, and the client drops the line.
   */
  echo?: boolean;
}
/**
 * A question aimed at the user. speculative: true means it may still be cancelled; confirmation repeats the same question_id with speculative: false.
 */
export interface QuestionDetected {
  /**
   * Live-answer strategy. Missing means the legacy dual-answer presentation.
   */
  answer_strategy?: "legacy_dual" | "adaptive" | "adaptive_hybrid" | "adaptive_on_demand";
  type: "question.detected";
  seq: Seq;
  question_id: Uuid;
  text: string;
  question_type: QuestionType;
  /**
   * Whether answering this detected question needs evidence from a private project or connected work service. Only an explicit true is eligible for automatic Project AI dispatch.
   */
  requires_project_context?: boolean;
  confidence: number;
  speculative: boolean;
  screen?: ScreenReading;
}
/**
 * A screenshot question, once the screen is read: its tasks in screen order. Sent again under the same question_id.
 */
export interface ScreenReading {
  tasks: ScreenTask[];
  /**
   * The language the code is written in.
   */
  language?: string;
  /**
   * Why nothing could be read.
   */
  unreadable?: string;
}
export interface ScreenTask {
  /**
   * Its place on the screen, from 1.
   */
  n: number;
  kind: TaskKind;
  /**
   * A short name for it.
   */
  title?: string;
  /**
   * The language of its code, if it has any.
   */
  language?: string;
}
/**
 * A speculative question was dropped because the speaker kept talking.
 */
export interface QuestionCancelled {
  type: "question.cancelled";
  seq: Seq;
  question_id: Uuid;
}
/**
 * Next chunk of streamed answer text.
 */
export interface AnswerDelta {
  /**
   * Zero-based chunk sequence within this question and pass.
   */
  sequence?: number;
  /**
   * Exclusive chunk sequence end for a compacted snapshot chunk.
   */
  sequence_end?: number;
  type: "answer.delta";
  seq: Seq;
  question_id: Uuid;
  pass: Pass;
  text: string;
}
/**
 * Answer pass finished.
 */
export interface AnswerDone {
  /**
   * Total number of chunks sent for this question and pass.
   */
  delta_count?: number;
  type: "answer.done";
  seq: Seq;
  question_id: Uuid;
  pass: Pass;
  memory_refs: MemoryRef[];
  usage: Usage;
  /**
   * Where the answer came from: model, prepared (a prepared answer in the session pack) or cache (an exact repeat).
   */
  source?: "model" | "prepared" | "cache";
  latency_ms?: LatencyMs;
}
/**
 * A memory node an answer cited; the gateway maps short ids like n:3f2a back to node ids.
 */
export interface MemoryRef {
  node_id: Uuid;
  label: string;
}
/**
 * Token usage for one answer pass.
 */
export interface Usage {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
}
/**
 * Server-side timings for one answer pass, in milliseconds from t0 (speech end, or the force message) unless noted. turn_end_ms: question confirmed; detector_ms: detector call (a duration); first_token_ms: request to first model token (a duration); first_delta_ms: the first answer.delta sent; final_ms: the STT final arrived; start_ms: the pass started (the model request, or the prepared-answer lookup); expand_ms: the user tapped expand (deep pass after expand; its first word on screen is first_delta_ms minus expand_ms after the tap); release_ms: a fast pass started speculatively before the detector decided was released to the client (its first_delta_ms is never earlier); prepared_ms: the prepared-answer embedding and match (a duration); prepared_similarity: the best prepared answer's cosine similarity, hit or miss; memory_wait_ms: how long the pass waited for live memory search (a standup or meeting at a company); memory_hits: the <memory> lines it got; memory_fts_ms and memory_hybrid_ms: the full-text and hybrid queries (durations). Fields are absent when they do not apply.
 */
export interface LatencyMs {
  turn_end_ms?: number;
  detector_ms?: number;
  first_token_ms?: number;
  first_delta_ms?: number;
  /**
   * First sentence boundary observed in emitted text; a syntactic proxy, not a semantic usefulness score.
   */
  first_complete_sentence_ms?: number;
  total_ms?: number;
  final_ms?: number;
  start_ms?: number;
  expand_ms?: number;
  release_ms?: number;
  prepared_ms?: number;
  prepared_similarity?: number;
  memory_wait_ms?: number;
  memory_hits?: number;
  memory_fts_ms?: number;
  memory_hybrid_ms?: number;
}
/**
 * That pass failed; the other pass may still arrive.
 */
export interface AnswerError {
  type: "answer.error";
  seq: Seq;
  question_id: Uuid;
  pass: Pass;
  code: string;
}
/**
 * Drives the small status badge in the overlay.
 */
export interface Status {
  type: "status";
  seq: Seq;
  component: "stt" | "llm" | "memory";
  state: "ok" | "degraded" | "reconnecting";
  message: string;
}
/**
 * Asks the client to send auth.refresh now.
 */
export interface AuthExpiring {
  type: "auth.expiring";
  seq: Seq;
  expires_in_s: number;
}
/**
 * Protocol or server error; fatal: true is followed by a close. Before a 4429 close, retry_after_ms says when to retry.
 */
export interface ServerError {
  type: "error";
  seq: Seq;
  code: string;
  message: string;
  fatal: boolean;
  retry_after_ms?: number;
}
/**
 * Host: the call's guest seats changed (invited, accepted, admitted, permissions, removed). The whole list.
 */
export interface SeatsUpdate {
  type: "seats.update";
  seq: Seq;
  seats: SeatInfo[];
}
/**
 * One guest seat as the host sees it.
 */
export interface SeatInfo {
  seat_id: Uuid;
  name: string;
  status: SeatStatus;
  capabilities: Capability[];
  /**
   * An admitted guest's app is following the call now. Absent: not known (an older gateway).
   */
  connected?: boolean;
}
/**
 * Host: a guest's note. Only the host sees it; it never reaches the call, the transcript or the answer models.
 */
export interface SeatNote {
  type: "seat.note";
  seq: Seq;
  seat_id: Uuid;
  note_id: Uuid;
  name: string;
  text: string;
  at: string;
}
/**
 * Host: guests see the call (on) or nothing of it (off), after sharing.set.
 */
export interface Sharing {
  type: "sharing";
  seq: Seq;
  on: boolean;
}
/**
 * Guest: the seat is open. seq is the host's position the guest starts from; a seat.snapshot follows.
 */
export interface SeatReady {
  type: "seat.ready";
  seq: Seq;
  session_id: Uuid;
  seat_id: Uuid;
  host_name: string;
  mode: Mode;
  title?: string;
  started_at?: string;
  capabilities: Capability[];
  host_connected: boolean;
  sharing: boolean;
}
/**
 * Guest: the call so far, as the overlay shows it (each message a ServerMessage the guest may see, answer chunks merged), up to seq. Replaces everything the guest showed before; live messages after seq follow.
 */
export interface SeatSnapshot {
  type: "seat.snapshot";
  seq: Seq;
  messages: {}[];
}
/**
 * Guest: the host's app lost (connected: false) or regained its connection to the call, or paused or resumed sharing; the call itself goes on.
 */
export interface SeatHost {
  type: "seat.host";
  seq: Seq;
  connected: boolean;
  sharing: boolean;
}
/**
 * Guest: the host changed what this seat may do.
 */
export interface SeatUpdate {
  type: "seat.update";
  seq: Seq;
  capabilities: Capability[];
}
/**
 * Guest: what became of a seat.command. ok: done. denied: the seat may not (any more). expired: it waited too long (the host was reconnecting). rate_limited: too many too fast. failed: it could not be done.
 */
export interface SeatCommandResult {
  type: "seat.command.result";
  seq: Seq;
  command_id: Uuid;
  result: "ok" | "denied" | "expired" | "rate_limited" | "failed";
}

/**
 * Answer depth preference: default adapts to the question; concise is direct and compact; detailed includes relevant explanation without padding simple answers.
 */
export type ResponseLength = "default" | "concise" | "detailed";

/**
 * How a screen's tasks are answered: interview (a call is on) or assessment (an online test, no call).
 */
export type AnswerMode = "interview" | "assessment";

/**
 * WebSocket close codes. 1000 ended normally; 1001 server going away (resume); 4401 token invalid or expired; 4403 no minutes left; 4408 no start or resume in time; 4409 another session active; 4410 replaced by a newer connection for this session (do not reconnect or prompt); 4426 the app is older than the server supports (do not reconnect; update first; the error before it is client_outdated); 4429 rate limited; 4500 internal error (resume). Guest seats only: 4411 the host removed the guest (do not reconnect); 4412 the seat is not open (not admitted, closed, or another session's; do not reconnect).
 */
export type CloseCode =
  1000 | 1001 | 4401 | 4403 | 4408 | 4409 | 4410 | 4411 | 4412 | 4426 | 4429 | 4500;

/**
 * The app is older than the oldest version the server supports (its min_client_version setting). The REST API answers any request with HTTP 426 and this as the JSON body; the gateway sends an error with code client_outdated (this message) before closing with 4426. The app names its version as desktop-<version>: in session.start's client_version and in the x-copilot-client header of API requests.
 */
export interface ClientOutdated {
  code: "client_outdated";
  message: string;
  min_version: string;
  client_version?: string;
}

/**
 * Header of a binary audio frame: 10 bytes, then 16 kHz mono pcm16 audio (a 100 ms frame is 3,200 bytes; may be empty on a speech-end frame; on the me channel empty unless session.ready said me_audio). Byte layout: [0] channel uint8, [1] flags uint8, [2..5] frame_seq uint32 big-endian, [6..9] capture_ms uint32 big-endian. Binary frames are at most 64 KB.
 */
export interface AudioFrameHeader {
  /**
   * 0 = them (system output), 1 = me (microphone, echo-cancelled; speech audio when session.ready said me_audio, else speech flags only).
   */
  channel: 0 | 1;
  /**
   * Bit 0 = VAD speech start, bit 1 = VAD speech end. Other bits are 0.
   */
  flags: number;
  /**
   * Per channel, starts at 0. The server drops frames it has already seen.
   */
  frame_seq: number;
  /**
   * Milliseconds since session start.
   */
  capture_ms: number;
}
