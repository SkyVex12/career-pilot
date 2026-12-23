import { useCallback, useEffect, useRef, useState } from "react";
import { accessRejected, rest, type CreditHistoryItem, type WalletSources } from "./api";
import { useAccountCredits } from "./Usage";
import { InterviewTimeEstimate, rubyAmount, useWallet } from "./Wallet";
import { Button, EmptyState, Select, SkeletonList } from "./ui";
import { Icon } from "./ui/Icon";
import "./credits.css";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const sessionType = { interview: "Interview", meeting: "Work", standup: "Standup" };
const sessionIcon = { interview: "briefcase", meeting: "work", standup: "users" } as const;

function duration(seconds: number) {
  const total = Math.floor(Math.abs(seconds));
  if (!total && seconds !== 0) return "<1 sec";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const remainder = total % 60;
  const parts = [];
  if (hours) parts.push(`${number.format(hours)} hr`);
  if (minutes) parts.push(`${minutes} min`);
  if (remainder || !parts.length) parts.push(`${remainder} sec`);
  return parts.join(" ");
}

function BalanceAmount({ seconds }: { seconds: number }) {
  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const remainder = wholeSeconds % 60;
  const secondsOnly = seconds > 0 && minutes === 0;
  return <p className="minutes-amount ui-num" title={duration(seconds)}>
    <span className="ui-visually-hidden">{duration(seconds)}</span>
    <span className="minutes-number" aria-hidden="true">{secondsOnly ? remainder || "<1" : number.format(minutes)}</span>
    <span className="minutes-unit" aria-hidden="true">{secondsOnly ? "sec" : "min"}</span>
    {minutes > 0 && remainder > 0 && <span className="minutes-seconds" aria-hidden="true">{remainder} sec</span>}
  </p>;
}

function CreditBalance() {
  const usage = useAccountCredits();
  const wallet = useWallet();
  const latest = usage?.data;
  if (wallet && wallet.data?.mode !== "legacy") {
    const rubies = wallet.data?.available_rubies;
    return <section className="minutes-balance" aria-label="Ruby wallet">
      <h2 className="minutes-balance-title">{wallet.data?.workspace_name
        ? (wallet.data.sponsored ? "Sponsored by " : "Team wallet · ") + wallet.data.workspace_name
        : wallet.data ? "Personal wallet" : "Ruby wallet"}</h2>
      <div className="minutes-balance-main">
        <div className="minutes-available" data-tour="usage-balance">
          {rubies != null
            ? <><p className="minutes-amount ui-num"><span className="minutes-number">{rubyAmount(rubies)}</span></p><InterviewTimeEstimate /></>
            : <p className="credits-pending" role="status">{wallet.error || wallet.data ? "Wallet unavailable" : "Loading wallet…"}</p>}
          {wallet.data?.workspace_id && !wallet.data.sponsored && wallet.data.member_limited && !wallet.data.seats?.renewalRequired && (
            <span className="credits-balance-note">This balance reflects your team spending limit for this billing period.</span>
          )}
        </div>
        {wallet.data?.assigned_minutes != null && wallet.data.assigned_minutes > 0 && (
          <p className="credits-balance-note">Includes {duration(Math.round(wallet.data.assigned_minutes * 60))} of assigned time. Your interviews use that time first, then personal Rubies.</p>
        )}
        {latest && <dl className="minutes-totals"><div><dt>Session time used</dt><dd>{duration(latest.total_seconds)}</dd></div></dl>}
      </div>
    </section>;
  }
  const legacyMinutes = wallet?.data?.estimated_minutes;
  const cached = legacyMinutes == null && !latest && !usage?.refused ? usage?.lastKnown : null;
  const remaining = legacyMinutes ?? latest?.remaining_minutes ?? cached?.remaining_minutes;
  const seconds = remaining == null ? null : remaining * 60;
  const assigned = latest?.assigned_minutes;
  return <section className="minutes-balance" aria-label="Credit balance">
    <h2 className="minutes-balance-title">Available time</h2>
    <div className="minutes-balance-main">
      <div className="minutes-available" data-tour="usage-balance">
        {seconds != null
          ? <BalanceAmount seconds={seconds} />
          : <p className="credits-pending" role="status">{usage && !latest && !usage.error ? "Loading balance…" : "Balance unavailable"}</p>}
        {remaining != null && assigned != null && assigned > 0 && remaining >= 0 && remaining <= assigned &&
          <meter className="minutes-meter" min={0} max={assigned} value={remaining}
            aria-label="Available portion of assigned time"
            aria-valuetext={`${duration(remaining * 60)} available of ${duration(Math.round(assigned * 60))} assigned`} />}
        {cached && <span className="credits-balance-note">Last confirmed {new Date(cached.as_of).toLocaleString()}</span>}
        {latest && usage?.error && <span className="credits-balance-note">Waiting for a balance update.</span>}
      </div>
      {latest && <dl className="minutes-totals">
        {assigned != null && <div><dt>Time assigned</dt><dd>{duration(Math.round(assigned * 60))}</dd></div>}
        <div><dt>Time used</dt><dd>{duration(latest.total_seconds)}</dd></div>
      </dl>}
    </div>
  </section>;
}

const sourceId = (workspace: string | null, grant?: string | null) =>
  workspace ? workspace + "/" + (grant || "") : "personal";

function InterviewBilling({ accountScope, onRejected }: { accountScope: string; onRejected: () => void }) {
  const wallet = useWallet();
  const [sources, setSources] = useState<WalletSources | null>(null);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const revision = useRef(0);
  const load = useCallback(async (notice = "") => {
    const current = ++revision.current;
    setBusy(true);
    try {
      const data = await rest.walletSources(accountScope);
      if (current !== revision.current) return;
      setSources(data);
      setChoice(sourceId(data.workspace_id, data.sponsorship_id));
      setMessage(notice);
    } catch (error) {
      if (current !== revision.current) return;
      if (accessRejected(error) || /sign-in changed/i.test(String(error))) onRejected();
      else if (!/HTTP 404\b/.test(String(error))) {
        setSources(null);
        setMessage("Couldn’t check interview billing.");
      }
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }, [accountScope, onRejected]);
  useEffect(() => {
    void load();
    return () => { revision.current++; };
  }, [load]);

  // The wallet is polled and can switch payers in another window while Credits is open.
  // Compare stable IDs, since separate workspaces can have the same name.
  const saved = sources ? sourceId(sources.workspace_id, sources.sponsorship_id) : null;
  const currentWallet = wallet?.data;
  const payer = currentWallet?.workspace_id === undefined ? null
    : sourceId(currentWallet.workspace_id, currentWallet.sponsorship_id);
  const changed = saved !== null && payer !== null && saved !== payer;
  const checked = useRef<typeof currentWallet>(undefined);
  useEffect(() => {
    if (busy || !sources || checked.current === currentWallet) return;
    const lost = checked.current && wallet?.error;
    checked.current = currentWallet;
    const stored = sources.items.find(item => sourceId(item.workspaceId, item.sponsorshipId) === saved);
    if (changed || lost || (payer && currentWallet?.seats &&
        !!currentWallet.seats.renewalRequired !== !!stored?.seats?.renewalRequired))
      void load();
  }, [busy, sources, saved, currentWallet, payer, changed, wallet?.error, load]);

  if (!sources || saved === null) return message ? <div className="credits-read-error" role="alert">{message}
    <Button size="sm" loading={busy} onClick={() => void load()}>Retry</Button></div> : null;
  if (!sources.items.length && !sources.workspace_id && !message) return null;
  if (changed) return <div className="credits-read-error" role="status">The billing source changed.
    <Button size="sm" loading={busy} onClick={() => { wallet?.refresh(); void load(); }}>Refresh billing</Button></div>;
  const key = (item: WalletSources["items"][number]) => sourceId(item.workspaceId, item.sponsorshipId);
  const selected = sources.items.find(item => key(item) === choice);
  const seats = selected && !selected.sponsorshipId
    ? (choice === payer ? currentWallet?.seats ?? selected.seats : selected.seats)
    : null;
  const unavailable = saved !== "personal" && !sources.items.some(item => key(item) === saved);
  const save = async () => {
    if (busy || saved === choice || seats?.renewalRequired) return;
    const next = sources.items.find(item => key(item) === choice);
    if (!next && choice !== "personal") return;
    const current = ++revision.current;
    setBusy(true);
    let notice = "Saved for new interviews.";
    try {
      await rest.setWalletSource(accountScope, {
        workspace_id: next?.workspaceId ?? null, sponsorship_id: next?.sponsorshipId ?? null,
      }, sources);
    } catch (error) {
      // This PUT returns 403 for a withdrawn team grant. Refresh the account-scoped
      // source list below to distinguish that from a rejected sign-in.
      if (next && /\bHTTP 403\b/i.test(String(error))) {
        notice = "The team billing source is no longer available. Review your saved default.";
      } else if (accessRejected(error) || /sign-in changed/i.test(String(error))) {
        if (current === revision.current) onRejected();
        return;
      } else {
        notice = "Couldn’t confirm that change. Check the current selection.";
      }
    }
    if (current === revision.current) {
      wallet?.refresh();
      await load(notice);
    }
  };
  return <section className="credits-source" aria-label="Interview billing">
    <div className="credits-source-row">
      <label htmlFor="interview-source">Default for interviews</label>
      <Select id="interview-source" value={choice} disabled={busy} onChange={event => { setChoice(event.target.value); setMessage(""); }}>
        {unavailable && <option value={saved} disabled>Saved team unavailable</option>}
        <option value="personal">Personal</option>
        {sources.items.map(item => {
          const duplicate = sources.items.some(other => other.name === item.name && other.workspaceId !== item.workspaceId);
          const renewal = !item.sponsorshipId && item.seats?.renewalRequired;
          return <option key={key(item)} value={key(item)} disabled={renewal}>
            {item.name}{duplicate && " · " + item.workspaceId}{item.sponsorshipId ? " · Sponsored" : " · Team"}
            {renewal ? " · Renewal required" : item.remainingSeconds != null && " · " + duration(item.remainingSeconds) + " left"}
          </option>;
        })}
      </Select>
      {saved !== choice && !seats?.renewalRequired && <Button size="sm" loading={busy} onClick={() => void save()}>Save default</Button>}
    </div>
    {seats && <p className="ui-num">
      <strong>{seats.planName || "Team plan"}</strong> · {seats.used}{seats.seatLimit != null && " of " + seats.seatLimit} seats used
      {" · "}{seats.reserved} reserved for invitations{seats.available != null && " · " + seats.available + " available"}
    </p>}
    {seats?.overLimit && <p role="status">This team is over its seat limit. Ask an owner or admin to review membership in HubRuby.</p>}
    <p>{saved !== choice ? "Save this choice to use it for new interviews. Your current default is unchanged."
      : unavailable ? "Choose a new source before starting another interview. Personal time stays untouched."
      : seats?.renewalRequired ? "Ask an owner or admin to renew this team before your next interview. Personal time stays untouched."
      : "New interviews use this balance. Changing it leaves live interviews and reconnects on their original balance."}</p>
    {message && <p role="status">{message}</p>}
  </section>;
}

function ActivityTable({ items }: { items: CreditHistoryItem[] }) {
  return <table className="minutes-ledger" aria-label="Time history">
    <thead><tr><th scope="col">Activity</th><th scope="col" className="minutes-when">Date</th><th scope="col">Time change</th></tr></thead>
    <tbody>{items.map(item => {
      const occurred = new Date(item.occurred_at);
      const live = item.kind === "live_usage";
      const added = item.delta_seconds > 0;
      const allocation = added ? "Time added" : item.delta_seconds < 0 ? "Time removed" : "Allocation updated";
      const modeName = item.mode ? sessionType[item.mode] : "Live";
      const modeIcon = item.mode ? sessionIcon[item.mode] : "call";
      const allocationIcon = added ? "plus" : item.delta_seconds < 0 ? "minus" : "refresh";
      const when = <time dateTime={item.occurred_at}>{date.format(occurred)}<span>{time.format(occurred)}</span></time>;
      return <tr key={`${item.kind}:${item.id}`}>
        <th scope="row"><div className="minutes-entry">
          <span className={`minutes-entry-icon${added ? " is-addition" : ""}`}><Icon name={live ? modeIcon : allocationIcon} size={18} /></span>
          <span className="minutes-entry-main">
            <span>{live ? <><span>{modeName}</span> session</> : allocation}</span>
            <span className="minutes-mobile-when">{when}</span>
          </span>
        </div></th>
        <td className="minutes-when">{when}</td>
        <td className={`minutes-change ui-num${added ? " is-addition" : ""}`}>{added ? "+" : item.delta_seconds < 0 ? "−" : ""}{duration(item.delta_seconds)}</td>
      </tr>;
    })}</tbody>
  </table>;
}

function CreditActivity({ accountScope, onRejected }: { accountScope: string; onRejected: () => void }) {
  const [items, setItems] = useState<CreditHistoryItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<"unavailable" | "failed" | null>(null);
  const [loading, setLoading] = useState(false);
  const mounted = useRef(false);
  const pending = useRef(false);

  const load = useCallback(async (cursor?: string) => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setError(null);
    try {
      const result = await rest.creditHistory(accountScope, cursor);
      if (!mounted.current) return;
      setItems(previous => cursor
        ? [...new Map([...(previous ?? []), ...result.items].map(item => [`${item.kind}:${item.id}`, item])).values()]
        : result.items);
      setNext(result.next_cursor);
    } catch (reason) {
      if (!mounted.current) return;
      if (accessRejected(reason) || /sign-in changed/i.test(String(reason))) onRejected();
      else setError(/HTTP 404\b/.test(String(reason)) ? "unavailable" : "failed");
    } finally {
      pending.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [accountScope, onRejected]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  return <section className="credits-activity" aria-labelledby="credit-history-title">
    <h2 id="credit-history-title">Time history</h2>
    {items?.length ? <ActivityTable items={items} /> : !error && (items
      ? <EmptyState icon={<Icon name="history" size={24} />} title="No credit activity yet" />
      : <SkeletonList rows={3} label="Loading time history" />)}
    {error && <div className="credits-read-error" role="alert">
      <span>{error === "unavailable" ? "Time history is unavailable on this server." : items?.length ? "Couldn’t load more activity." : "Couldn’t load time history."}</span>
      <Button size="sm" onClick={() => void load(next ?? undefined)}>Retry</Button>
    </div>}
    {next && !error && <div className="credits-more"><Button size="sm" loading={loading} onClick={() => void load(next)}>Load more activity</Button></div>}
  </section>;
}

function AccountCredits({ accountScope }: { accountScope: string }) {
  const usage = useAccountCredits();
  const [denied, setDenied] = useState(false);
  const onRejected = useCallback(() => setDenied(true), []);
  if (usage?.refused || denied) return <p className="minutes-access" role="status">Sign in again to view your credits.</p>;
  return <>
    <CreditBalance />
    <InterviewBilling accountScope={accountScope} onRejected={onRejected} />
    <CreditActivity accountScope={accountScope} onRejected={onRejected} />
  </>;
}

export function Credits({ onBack, accountScope }: { onBack: () => void; accountScope: string }) {
  return <div className="credits-page minutes-page">
    <h1 className="ui-visually-hidden">Credits</h1>
    <Button className="minutes-back" size="sm" variant="ghost" onClick={onBack} icon={<Icon name="arrow" size={14} />}>Back</Button>
    <AccountCredits key={accountScope} accountScope={accountScope} />
  </div>;
}
