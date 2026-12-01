// After a call (ARCHITECTURE.md, "REST API"): the app polls GET /sessions/{id} for up to
// 5 minutes until the post-call outputs are ready. Pure functions, so the tests drive them
// with a fake clock.
import type { Mode } from "@copilot/protocol";
import type { OutputKind, Segment, SessionDetail } from "./api";
import { remoteSpeakerLabel } from "../../mobile/shared/speaker";

export const POLL_INTERVAL_MS = 3_000;
export const POLL_TIMEOUT_MS = 5 * 60_000;

export type PollState =
  | { phase: "waiting"; session: SessionDetail | null; elapsedMs: number; error: string | null }
  | { phase: "ready"; session: SessionDetail }
  | { phase: "timeout"; session: SessionDetail | null; error: string | null }
  /** The session no longer exists (deleted, for example from History): polling stops. */
  | { phase: "gone" };

/** A 404 from the API: the session is not there, and asking again will not change that. */
export function isGone(error: unknown): boolean {
  return /(HTTP 404)/.test(String(error));
}

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Stop early (the screen closed); the last state is returned as it was. */
  cancelled?: () => boolean;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/// Fetch until the session is `ready` or the time is up. Errors (the API restarting, a
/// session not flushed yet) keep the poll going; they show in `error`. A 404 means the
/// session is gone (the API answers a just-ended session from the gateway's state): it stops.
export async function pollSession(
  fetch: () => Promise<SessionDetail>,
  onUpdate: (s: PollState) => void,
  { intervalMs = POLL_INTERVAL_MS, timeoutMs = POLL_TIMEOUT_MS, now = Date.now, sleep = realSleep, cancelled = () => false }: PollOptions = {},
): Promise<PollState> {
  const started = now();
  let session: SessionDetail | null = null;
  let error: string | null = null;
  let failures = 0;
  for (;;) {
    if (cancelled()) return { phase: "waiting", session, elapsedMs: now() - started, error };
    let gone = false;
    try {
      session = await fetch();
      error = null;
      failures = 0;
    } catch (e) {
      error = String(e);
      gone = isGone(e);
      failures++;
    }
    if (cancelled()) return { phase: "waiting", session, elapsedMs: now() - started, error };
    if (gone) {
      const out: PollState = { phase: "gone" };
      onUpdate(out);
      return out;
    }
    if (session?.status === "ready") {
      const ready: PollState = { phase: "ready", session };
      onUpdate(ready);
      return ready;
    }
    const elapsedMs = now() - started;
    if (elapsedMs >= timeoutMs) {
      const timeout: PollState = { phase: "timeout", session, error };
      onUpdate(timeout);
      return timeout;
    }
    onUpdate({ phase: "waiting", session, elapsedMs, error });
    await sleep(Math.min(intervalMs * 2 ** Math.min(failures, 4), 30_000, timeoutMs - elapsedMs));
  }
}

export const OUTPUT_TITLES: Record<OutputKind, string> = {
  summary: "Summary",
  feedback: "Feedback",
  follow_up_email: "Follow-up email",
  standup_report: "Standup report",
};

const ORDER: Record<Mode, OutputKind[]> = {
  interview: ["summary", "feedback", "follow_up_email"],
  standup: ["standup_report", "summary"],
  meeting: ["summary", "feedback"],
};

/// The outputs to show, in the mode's order, then anything else the worker wrote.
export function outputsInOrder(session: SessionDetail): [OutputKind, string][] {
  const order = ORDER[session.mode ?? "meeting"] ?? ORDER.meeting;
  const all = Object.entries(session.outputs).filter((e): e is [OutputKind, string] => typeof e[1] === "string" && e[1].length > 0);
  const known = order.flatMap((k) => all.filter(([kind]) => kind === k));
  return [...known, ...all.filter(([kind]) => !order.includes(kind))];
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export interface TranscriptRow {
  key: string;
  at: string;
  who: string;
  text: string;
}

/// Both channels interleaved by start time.
export function transcriptRows(segments: Segment[]): TranscriptRow[] {
  return [...segments]
    .sort((a, b) => a.start_ms - b.start_ms || a.channel.localeCompare(b.channel) || a.seg_id - b.seg_id)
    .map((s) => ({ key: `${s.channel}:${s.seg_id}`, at: clock(s.start_ms), who: s.channel === "me" ? "You" : remoteSpeakerLabel(s.speaker_id, "Them"), text: s.text }));
}

/// What the post-call screen says while it waits.
export function waitingText(state: PollState, storeTranscript: boolean): string {
  if (state.phase === "ready") return "Ready.";
  if (state.phase === "gone") return "This session no longer exists; it was deleted.";
  if (state.phase === "timeout") return "Not ready after 5 minutes. The workers may be busy or stopped; look again in History.";
  const s = state.session;
  if (!s || s.status === "live") return "Ending the session…";
  // Both sides were transcribed live: nothing waits for an upload any more.
  void storeTranscript;
  return "Writing the summary…";
}

/** Worker-generated notices are empty states, not a written summary to copy. Keep
 * recognizing older saved notices as well as the current localized templates. */
export function isSummaryNotice(text: string): boolean {
  return /^(?:Interview|Standup|Meeting) of about \d+ minutes?\./.test(text) &&
    /(?:The transcript was not stored for this session|No conversation was captured for this session)/.test(text)
    || /^Llamada de unos \d+ minutos\./.test(text) && /(?:No se guardó la transcripción|No se capturó ninguna conversación)/.test(text)
    || /^Cuộc gọi khoảng \d+ phút\./.test(text) && /(?:Bản chép lời không được lưu|Không ghi nhận được cuộc hội thoại)/.test(text);
}
