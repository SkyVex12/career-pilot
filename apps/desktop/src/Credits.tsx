import { useCallback, useEffect, useRef, useState } from "react";
import { accessRejected, rest, type CreditHistoryItem } from "./api";
import { useAccountCredits } from "./Usage";
import { InterviewTimeEstimate, rubyAmount, useWallet } from "./Wallet";
import { Button, EmptyState, PageHeader, SkeletonList } from "./ui";
import { Icon } from "./ui/Icon";
import "./credits.css";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const sessionType = { interview: "Interview", meeting: "Work", standup: "Standup" };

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

function CreditBalance() {
  const usage = useAccountCredits();
  const wallet = useWallet();
  const latest = usage?.data;
  if (wallet && wallet.data?.mode !== "legacy") {
    const rubies = wallet.data?.available_rubies;
    return <section className="credits-balance" aria-label="Ruby wallet">
      <div className="credits-available">
        <h2>Shared wallet</h2>
        {rubies != null
          ? <><p className="credits-amount ui-num">{rubyAmount(rubies)}</p><InterviewTimeEstimate /></>
          : <p className="credits-pending" role="status">{wallet.error || wallet.data ? "Wallet unavailable" : "Loading wallet…"}</p>}
      </div>
      {latest && <dl className="credits-totals"><div><dt>Session time used</dt><dd>{duration(latest.total_seconds)}</dd></div></dl>}
    </section>;
  }
  const legacyMinutes = wallet?.data?.estimated_minutes;
  const cached = legacyMinutes == null && !latest && !usage?.refused ? usage?.lastKnown : null;
  const remaining = legacyMinutes ?? latest?.remaining_minutes ?? cached?.remaining_minutes;
  const seconds = remaining == null ? null : remaining * 60;
  return <section className="credits-balance" aria-label="Credit balance">
    <div className="credits-available">
      <h2><Icon name="clock" size={16} /> Available time</h2>
      {seconds != null
        ? <p className="credits-amount ui-num">{duration(seconds)}</p>
        : <p className="credits-pending" role="status">{usage && !latest && !usage.error ? "Loading balance…" : "Balance unavailable"}</p>}
      {cached && <span className="credits-balance-note">Last confirmed {new Date(cached.as_of).toLocaleString()}</span>}
      {latest && usage?.error && <span className="credits-balance-note">Waiting for a balance update.</span>}
    </div>
    {latest && <dl className="credits-totals">
      {latest.assigned_minutes != null && <div><dt>Time assigned</dt><dd>{duration(Math.round(latest.assigned_minutes * 60))}</dd></div>}
      <div><dt>Time used</dt><dd>{duration(latest.total_seconds)}</dd></div>
    </dl>}
  </section>;
}

function ActivityTable({ items }: { items: CreditHistoryItem[] }) {
  return <table className="credits-table" aria-label="Time history">
    <thead><tr><th scope="col">Date</th><th scope="col">Details</th><th scope="col">Time</th><th scope="col">Session type</th></tr></thead>
    <tbody>{items.map(item => {
      const occurred = new Date(item.occurred_at);
      const added = item.delta_seconds > 0;
      const details = item.kind === "live_usage" ? "Session time used" : added ? "Time added" : item.delta_seconds < 0 ? "Time removed" : "Allocation updated";
      return <tr key={`${item.kind}:${item.id}`}>
        <td><time dateTime={item.occurred_at}>{date.format(occurred)}<span>{time.format(occurred)}</span></time></td>
        <td>{details}</td>
        <td className={`credits-delta ui-num${added ? " is-addition" : ""}`}>{added ? "+" : item.delta_seconds < 0 ? "−" : ""}{duration(item.delta_seconds)}</td>
        <td>{item.mode ? sessionType[item.mode] : item.kind === "live_usage" ? "Live session" : <span aria-label="Not applicable">—</span>}</td>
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
  if (usage?.refused || denied) return <p role="status">Sign in again to view your credits.</p>;
  return <>
    <CreditBalance />
    <CreditActivity accountScope={accountScope} onRejected={onRejected} />
  </>;
}

export function Credits({ onBack, accountScope }: { onBack: () => void; accountScope: string }) {
  return <div className="credits-page">
    <PageHeader title="Credits" back={<Button size="sm" variant="ghost" onClick={onBack} icon={<span aria-hidden="true">←</span>}>Back</Button>} />
    <AccountCredits key={accountScope} accountScope={accountScope} />
  </div>;
}
