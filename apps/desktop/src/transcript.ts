// The transcript as the split overlay shows it: the speech-to-text sends a line for every short
// stretch of speech, often a few words, so one speaker's consecutive lines are joined into
// a block until the speaker changes, a long pause, or the block gets long. Also the overlay's
// view prefs (split or one column, text size), kept per computer in localStorage.
import type { SessionView, TranscriptLine } from "./session";

export function speakerNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function remoteSpeakerLabel(value: unknown): string {
  const id = speakerNumber(value);
  return id === undefined ? "Them" : `Speaker ${id}`;
}

/// A pause longer than this starts a new block, even from the same speaker.
export const BLOCK_GAP_MS = 8_000;
/// A block this long starts a new one with the next line, so a monologue stays readable.
export const BLOCK_MAX_CHARS = 900;

export interface BlockPart {
  key: string;
  text: string;
  final: boolean;
}

export interface TranscriptBlock {
  /** The first line's key: stable while the block grows. */
  key: string;
  who: "them" | "me";
  speakerId?: number;
  parts: BlockPart[];
  /** Questions detected right after this block's lines, so the block can point at its card. */
  asked: string[];
}

export function blockText(b: TranscriptBlock): string {
  return b.parts.map((p) => p.text).join(" ");
}

/** A mixed interim result keeps a single segment key until the gateway finalizes its turns. */
export function transcriptTurns(line: TranscriptLine): Pick<TranscriptLine, "key" | "text" | "speakerId">[] {
  if (!line.speakerRuns?.length) return [line];
  return line.speakerRuns.map((run, index) => ({
    key: index === 0 ? line.key : `${line.key}:run:${index}`,
    text: run.text.trim(),
    speakerId: speakerNumber(run.speaker_id),
  })).filter(turn => turn.text.length > 0);
}

/// `showMe: false` leaves the user's own blocks out (the live overlay); they still end the
/// other side's block, and a question detected after them points at the block before.
export function transcriptBlocks(s: SessionView, { showMe = true }: { showMe?: boolean } = {}): TranscriptBlock[] {
  const lines = new Map(s.transcript.map((t) => [t.key, t]));
  const live = new Set(s.questions.filter((q) => !q.cancelled).map((q) => q.id));
  const out: TranscriptBlock[] = [];
  let lastEnd: number | undefined;
  for (const ref of s.timeline) {
    if (ref.kind === "question") {
      if (live.has(ref.id) && out.length) out[out.length - 1].asked.push(ref.id);
      continue;
    }
    const t = lines.get(ref.key);
    if (!t || !t.text) continue;
    const who = t.channel === "me" ? "me" : "them";
    const paused = lastEnd !== undefined && t.startMs !== undefined && t.startMs - lastEnd > BLOCK_GAP_MS;
    for (const turn of transcriptTurns(t)) {
      const prev = out[out.length - 1];
      const part = { key: turn.key, text: turn.text, final: t.final };
      if (prev && prev.who === who && prev.speakerId === turn.speakerId && !paused && blockText(prev).length < BLOCK_MAX_CHARS) {
        prev.parts.push(part);
      } else {
        out.push({ key: turn.key, who, speakerId: turn.speakerId, parts: [part], asked: [] });
      }
    }
    if (t.endMs !== undefined) lastEnd = t.endMs;
  }
  if (showMe) return out;
  const kept: TranscriptBlock[] = [];
  for (const b of out) {
    if (b.who === "them") kept.push(b);
    else kept[kept.length - 1]?.asked.push(...b.asked);
  }
  return kept;
}

/// The text sizes the overlay steps through; 1 is the size it always had.
export const TEXT_SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2];

/// The size `steps` away from `v` (snapped to the nearest step first), held to the ends.
export function stepScale(v: number, steps: number): number {
  let i = 0;
  for (let j = 1; j < TEXT_SCALES.length; j++) {
    if (Math.abs(TEXT_SCALES[j] - v) < Math.abs(TEXT_SCALES[i] - v)) i = j;
  }
  return TEXT_SCALES[Math.max(0, Math.min(TEXT_SCALES.length - 1, i + steps))];
}

export type OverlayLayout = "split" | "stacked";

export const TEXT_SCALE_KEY = "overlay.textScale";
export const LAYOUT_KEY = "overlay.layout";

export function loadTextScale(store: Pick<Storage, "getItem"> | null = safeStorage()): number {
  const v = Number(read(store, TEXT_SCALE_KEY));
  return Number.isFinite(v) && v > 0 ? stepScale(v, 0) : 1;
}

/// Split by default; "stacked" is the one-column view the overlay had before.
export function loadLayout(store: Pick<Storage, "getItem"> | null = safeStorage()): OverlayLayout {
  return read(store, LAYOUT_KEY) === "stacked" ? "stacked" : "split";
}

export function savePref(key: string, value: string, store: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try {
    store?.setItem(key, value);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("copilot:preferences"));
  } catch {
    // A per-computer convenience only.
  }
}

function read(store: Pick<Storage, "getItem"> | null, key: string): string | null {
  try {
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
