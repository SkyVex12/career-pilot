// A HubRuby link shares 60 reads per minute across application pages, card details and other tools.
// Only timestamps are shared across profiles, never layouts, counts, search terms or source rows.
const minute = 60_000;
const backgroundReads = 24;
const visibleReads = 36;
const budgets = new Map<string, LegacyReadBudget>();

export class LegacyReadBudget {
  private requests: number[] = [];
  private holdUntil = 0;
  private backgroundUntil = 0;
  touched = Date.now();
  delayForThrottle() { return Math.max(0, this.holdUntil - Date.now()); }
  avoidExpensiveBootstrap() { return this.backgroundUntil > Date.now(); }
  providerBudgetUsed() { this.backgroundUntil = Date.now() + minute; }
  throttled(error: unknown) {
    const seconds = /retry[- ]after[:= ]+(\d+)\s*(?:s|seconds)?/i.exec(String(error));
    this.holdUntil = Date.now() + (seconds ? Math.max(1, Number(seconds[1])) * 1000 : minute);
    this.touched = Date.now();
  }
  note() {
    this.prune();
    this.requests.push(Date.now());
  }
  reserve(visible: boolean) {
    this.prune();
    const now = Date.now();
    // A 501 with the explicit count-budget marker means the proxy already spent up to 36 reads.
    const limit = this.backgroundUntil > now ? 12 : visible ? visibleReads : backgroundReads;
    let wait = this.delayForThrottle();
    if (!visible) wait = Math.max(wait, this.backgroundUntil - now);
    if (this.requests.length >= limit) wait = Math.max(wait, this.requests[this.requests.length - limit] + minute - now);
    if (wait > 0) return wait;
    this.requests.push(now);
    return 0;
  }
  private prune() {
    this.touched = Date.now();
    while (this.requests.length && this.requests[0] <= this.touched - minute) this.requests.shift();
  }
}

export function legacyReadBudget(accountScope: string, owner: string | null): LegacyReadBudget {
  const now = Date.now(), key = JSON.stringify([accountScope, owner]);
  for (const [id, value] of budgets) if (id !== key && now - value.touched > 5 * minute) budgets.delete(id);
  const existing = budgets.get(key);
  if (existing) return existing;
  const created = new LegacyReadBudget();
  budgets.set(key, created);
  return created;
}

export const legacyPageSize = 50;
const maxOffset = 999_999;
export interface OffsetProbe { offset: number; size: number }

/** The shipped provider uses offset+limit when another row exists and null on the actual last row. */
export class StageOffsetCount {
  private lower = legacyPageSize + 1;
  private upper = maxOffset + 1;
  private bounded = false;
  private usedHint = false;
  result: number | null = null;
  valid = true;
  plan(slots: number, hint?: number): OffsetProbe[] {
    if (!slots || !this.valid || this.result !== null) return [];
    if (!this.usedHint && hint && hint >= this.lower && hint <= maxOffset + 1) {
      this.usedHint = true;
      // A small window still needs a single authoritative read after a few applications are added or removed.
      return [{ offset: Math.max(0, hint - 4), size: 9 }];
    }
    // One more ordinary page can finish both the count and the card inventory for this lane.
    // When it fills, its cursor advances the lower bound before we probe large offsets.
    if (!this.bounded && this.lower === legacyPageSize + 1) {
      return [{ offset: legacyPageSize, size: legacyPageSize }];
    }
    const span = this.upper - this.lower + 1;
    if (span <= slots * legacyPageSize) {
      return Array.from({ length: Math.ceil(span / legacyPageSize) }, (_, i) =>
        ({ offset: this.lower - 1 + i * legacyPageSize, size: legacyPageSize }));
    }
    const n = Math.min(slots, this.bounded ? 3 : 4);
    const size = this.bounded && span < 4000 ? 20 : 1;
    const gap = (span - n * size) / (n + 1);
    const offsets = Array.from({ length: n }, (_, i) => this.bounded
      ? this.lower - 1 + Math.floor((i + 1) * gap + i * size)
      : Math.min(maxOffset, this.lower * 4 ** (i + 1)));
    return [...new Set(offsets)].map(offset => ({ offset, size }));
  }
  accept({ offset, size }: OffsetProbe, length: number, cursor: string | null) {
    if (!this.valid) return;
    if (length > size || (cursor !== null && (length !== size || cursor !== String(offset + size)))) this.valid = false;
    else if (length && cursor === null) {
      const count = offset + length;
      this.lower = Math.max(this.lower, count); this.upper = Math.min(this.upper, count); this.result = count;
    } else if (length) this.lower = Math.max(this.lower, offset + length + 1);
    else { this.upper = Math.min(this.upper, offset); this.bounded = true; }
    if (this.lower > this.upper) this.valid = false;
    if (!this.valid) this.result = null;
  }
}

const hintStorageKey = "coruby.trackerOffsetHints.v1";
type Hint = { key: string; time: number; stages: Record<string, number> };
function readHints(): Hint[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(hintStorageKey) || "[]");
    return Array.isArray(stored) ? stored.filter((v): v is Hint => v && typeof v.key === "string" &&
      Number.isFinite(v.time) && Date.now() - v.time < 7 * 86_400_000 && v.stages && typeof v.stages === "object").slice(-8) : [];
  } catch { return []; }
}

/** Unfiltered numeric offsets only. A hint can choose a read but cannot authorize data or certify a count. */
export async function countHintKey(identity: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  } catch { return null; }
}
export function readCountHints(key: string | null) {
  if (!key) return {};
  const record = readHints().find(item => item.key === key);
  return Object.fromEntries(Object.entries(record?.stages ?? {}).filter(([stage, n]) =>
    ["applied", "interview", "offer", "rejected"].includes(stage) && Number.isInteger(n) && n >= 0 && n <= maxOffset + 1));
}
export function saveCountHints(key: string | null, stages: Record<string, number>) {
  if (!key) return;
  try {
    const keep = readHints().filter(item => item.key !== key).slice(-7);
    localStorage.setItem(hintStorageKey, JSON.stringify([...keep, { key, time: Date.now(), stages }]));
  } catch { /* Storage is optional. The authoritative reads work without it. */ }
}
