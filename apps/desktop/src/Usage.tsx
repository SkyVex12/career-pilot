import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { accessRejected, rest, type SettingsView, type UsageTotals } from "./api";
import type { SessionView } from "./session";
import { useDataActivity, usePolling } from "./usePolling";
import { Icon } from "./ui/Icon";
import "./usage.css";

export function connectedMinutes(seconds: number): string {
  return new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.max(0, seconds) / 60);
}

/** These are server snapshots, never a wall-clock estimate. The lifetime total
 * already includes this call, so no local elapsed time is added to either number. */
export function useUsageTotals(sessionId: string | null = null, active = true, running = false, refreshKey = "", scope = sessionId ?? "account", wakeOnStart = false) {
  const owner = useMemo(() => ({ scope }), [scope]);
  const current = useRef(owner);
  const lastRead = useRef<typeof owner | null>(null);
  current.current = owner;
  const empty = { owner, data: null, error: false, refused: false };
  const [state, setState] = useState<{ owner: typeof owner; data: UsageTotals | null; error: boolean; refused: boolean }>(empty);
  usePolling(async () => {
    // A visible workspace starts its first balance read alongside profile discovery.
    // Later polls must let the server go back to sleep.
    if (document.visibilityState === "hidden") return true;
    const wake = wakeOnStart && lastRead.current !== owner;
    lastRead.current = owner;
    try {
      const data = await rest.usageTotals(sessionId, { wake });
      if (current.current !== owner) return true;
      if (data.session_id !== sessionId) throw new Error("Usage response belongs to another session");
      setState({ owner, data, error: false, refused: false });
      return true;
    } catch (error) {
      if (current.current === owner) {
        const refused = accessRejected(error);
        setState(previous => ({
          owner, data: !refused && previous.owner === owner ? previous.data : null, error: true,
          refused: refused || (previous.owner === owner && previous.refused),
        }));
      }
      return false;
    }
  }, running ? 10_000 : 30_000, active, { immediate: true, timeoutMs: Infinity, key: `${running}/${refreshKey}`, scope: owner });
  return state.owner === owner ? state : empty;
}

const AccountTotals = createContext<(ReturnType<typeof useUsageTotals> & { lastKnown?: SettingsView["last_known_credits"] }) | null>(null);

/** The title bar and account detail pages share one account-scoped poll. */
export function AccountUsageProvider({ account, lastKnown, running, children }: { account?: string; lastKnown?: SettingsView["last_known_credits"]; running: boolean; children: ReactNode }) {
  const usage = useUsageTotals(null, Boolean(account), running, "", account ?? "signed-out", true);
  return <AccountTotals.Provider value={account ? { ...usage, lastKnown } : null}>{children}</AccountTotals.Provider>;
}

const compactBalanceOptions = { notation: "compact", maximumSignificantDigits: 2, roundingMode: "trunc" } as const;
const compactBalanceFormat = new Intl.NumberFormat(undefined, compactBalanceOptions);

export function useAccountCredits() {
  return useContext(AccountTotals);
}

export function RemainingMinutes({ onOpen, current = false, availableMinutes }: { onOpen: () => void; current?: boolean; availableMinutes?: number | null }) {
  const usage = useAccountCredits();
  if (!usage) return null;
  const { data, error } = usage;
  const saved = availableMinutes == null && !data && !usage.refused ? usage.lastKnown : null;
  const remaining = availableMinutes ?? data?.remaining_minutes ?? saved?.remaining_minutes;
  return <MinutesBadge onOpen={onOpen} current={current} remaining={remaining}
    unavailable={remaining == null && Boolean(data || error)} assigned={data?.assigned_minutes}
    savedAt={saved?.as_of} refreshFailed={error} />;
}

export function MinutesBadge({ onOpen, current, remaining, unavailable, assigned, savedAt, refreshFailed }: {
  onOpen: () => void; current: boolean; remaining?: number | null; unavailable: boolean;
  assigned?: number | null; savedAt?: string; refreshFailed?: boolean;
}) {
  const state = remaining == null ? "unknown" : remaining <= 0 ? "empty" : remaining < 1 ? "last-minute" : "available";
  const whole = Math.max(0, Math.floor(remaining ?? 0));
  const minutes = remaining == null ? "—" : state === "last-minute" ? "<1" : whole.toLocaleString();
  const shortMinutes = whole >= 1000 ? compactBalanceFormat.format(whole) : null;
  const status = remaining == null ? (unavailable ? "Minutes unavailable" : "Loading minutes…") : null;
  const balance = status ?? (state === "last-minute" ? "Less than one minute left" : `${minutes} min left`);
  const title = [balance, savedAt ? `Last known balance as of ${new Date(savedAt).toLocaleString()}.` : null,
    assigned == null ? null : `${assigned.toLocaleString()} minutes assigned to your account.`,
    refreshFailed && remaining != null ? "Waiting for an update." : null].filter(Boolean).join("\n");
  return <button type="button" id="workspace-credits" className="desktop-minutes" data-balance={state} onClick={onOpen}
    aria-current={current ? "page" : undefined} aria-label={`Session credits, ${savedAt ? "last known balance, " : ""}${balance}`}
    title={`View credits and usage\n${title}`}>
    <Icon name="clock" size={13} />
    <span className="desktop-minutes-label" aria-hidden="true">Credits</span>
    {status && <span className="desktop-minutes-status" aria-hidden="true">{unavailable ? "Unavailable" : "Loading…"}</span>}
    <span className="desktop-minutes-copy" aria-hidden="true">
      <strong className={shortMinutes ? "desktop-minutes-full" : undefined}>{minutes}</strong>
      {shortMinutes && <strong className="desktop-minutes-short">{shortMinutes}</strong>}
      <span>{savedAt ? "min · last known" : "min left"}</span>
    </span>
    <span className="desktop-minutes-chevron" aria-hidden="true"><Icon name="chevronRight" size={13} /></span>
  </button>;
}

export function AccountUsage({ active = true, running = false, showAssignment = true }: { active?: boolean; running?: boolean; showAssignment?: boolean }) {
  const shared = useContext(AccountTotals);
  const standalone = useUsageTotals(null, active && !shared, running);
  const { data, error } = shared ?? standalone;
  return <div className="usage-summary" role="group" aria-label="Lifetime account usage">
    <span className="ui-num">
      {data ? <>
        <strong>{connectedMinutes(data.total_seconds)}</strong> total minutes used
        {showAssignment && data.assigned_minutes != null && <> · <strong>{data.assigned_minutes.toLocaleString()}</strong> minutes assigned</>}
      </> : error ? "Usage is temporarily unavailable." : "Loading total usage…"}
    </span>
    <span className="usage-note">Connected live time across all your workspaces. {error && data ? "Waiting for an update." : "Updates periodically."}</span>
  </div>;
}

export function LiveUsage({ session, compact = false }: { session: SessionView; compact?: boolean }) {
  const enabled = Boolean(session.sessionId) && !session.seat;
  const { data, error } = useUsageTotals(session.sessionId, enabled, session.running, session.connection?.state ?? "");
  if (!enabled) return null;
  const minutes = data?.session_seconds == null ? null : connectedMinutes(data.session_seconds);
  const paused = session.running && session.connection?.state !== "live";
  const note = paused ? "Connection paused; reconnect time is excluded." : "Includes silence while connected. Updates periodically.";
  if (compact) return <LiveCallTimer key={session.sessionId} session={session} data={data} error={error} />;
  return <div className="usage-summary" role="group" aria-label="This session's consumed minutes">
    <span className="ui-num">{minutes !== null ? <><strong>{minutes}</strong> minutes used this session <span className="usage-total">· {connectedMinutes(data!.total_seconds)} total minutes used</span></> : error ? "Usage is temporarily unavailable." : "Loading consumed minutes…"}</span>
    <span className="usage-note">{note} {error && data ? "Waiting for an update." : "Confirmed time only."}</span>
  </div>;
}

export function connectedDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const parts = [minutes, total % 60].map(value => String(value).padStart(2, "0"));
  return (hours ? [String(hours), ...parts] : parts).join(":");
}

/** A live display between ledger checkpoints. Account totals remain server-confirmed. */
function LiveCallTimer({ session, data, error }: { session: SessionView; data: UsageTotals | null; error: boolean }) {
  const connected = session.running && session.connection?.state === "live";
  const visible = useDataActivity();
  const clock = useRef({ seconds: data?.session_seconds ?? 0, at: performance.now(), connected, snapshot: data });
  const [seconds, setSeconds] = useState(clock.current.seconds);

  useEffect(() => {
    const now = performance.now();
    const previous = clock.current;
    let elapsed = previous.seconds + (previous.connected ? Math.max(0, now - previous.at) / 1000 : 0);
    if (data !== previous.snapshot && data?.session_seconds != null) {
      // Checkpoints can lag. Keep the live timer steady; use the exact final ledger after end.
      elapsed = session.running ? Math.max(elapsed, data.session_seconds) : data.session_seconds;
    }
    clock.current = { seconds: elapsed, at: now, connected, snapshot: data };
    setSeconds(elapsed);
  }, [connected, session.running, data]);

  useEffect(() => {
    if (!connected || !visible) return;
    let timer: number;
    const update = () => {
      const elapsed = clock.current.seconds + Math.max(0, performance.now() - clock.current.at) / 1000;
      setSeconds(elapsed);
      // Align the next tick to a whole second even when a snapshot arrives between ticks.
      timer = window.setTimeout(update, Math.ceil(1000 - (elapsed * 1000) % 1000));
    };
    update();
    return () => window.clearTimeout(timer);
  }, [connected, visible, data]);

  const note = session.running
    ? connected ? "Connected session time. Updates every second." : "Timer paused while reconnecting."
    : "Final connected session time.";
  const account = data ? " Recorded account total: " + connectedMinutes(data.total_seconds) + " minutes." : "";
  return <span className="ov-usage ui-num" role="timer" aria-label="Session duration" aria-live="off" title={note + account + (error ? " Waiting for a usage update." : "")}>
    {connectedDuration(seconds)}
  </span>;
}
