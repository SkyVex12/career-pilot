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
const maxPage = Math.floor(999_999 / legacyPageSize);

/** Only for the released offset protocol. Find its final page, whose length gives the exact count. */
export class StageOffsetCount {
  page = 1;
  private lower = 1;
  private upper: number | null = null;
  result: number | null = null;
  valid = true;
  accept(length: number, cursor: string | null) {
    const offset = this.page * legacyPageSize;
    if (length > legacyPageSize || (cursor !== null && (length !== legacyPageSize || cursor !== String(offset + legacyPageSize)))) {
      this.valid = false; return;
    }
    if (length && cursor === null) { this.result = offset + length; return; }
    if (length) this.lower = this.page + 1;
    else this.upper = this.page - 1;
    if (this.lower > (this.upper ?? maxPage)) { this.valid = false; return; }
    this.page = this.upper === null ? Math.min(maxPage, this.page * 2) : Math.floor((this.lower + this.upper) / 2);
  }
}
