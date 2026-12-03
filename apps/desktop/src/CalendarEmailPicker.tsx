import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { request } from "./api";
import type { CalendarEvent } from "./calendarEvents";
import type { AccessResult } from "./CalendarEventMaterials";
import { Button, Input } from "./ui";
import { Icon } from "./ui/Icon";

type Thread = { id: string; subject: string; sender?: string | null; date?: string | null };

function threadDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
}

export function CalendarEmailPicker({ event, searchPath, granted, access, onAllow, disabled, onSelect }: {
  event: CalendarEvent; searchPath: string; granted: boolean; access?: AccessResult;
  onAllow?: () => void; disabled: boolean; onSelect: (id: string) => void;
}) {
  const inputId = useId();
  const [term, setTerm] = useState("");
  const [results, setResults] = useState<Thread[] | null>(null);
  const [error, setError] = useState<"permission" | "search" | null>(null);
  const [searching, setSearching] = useState(false);
  const searchRevision = useRef(0);
  useEffect(() => () => { searchRevision.current++; }, []);
  const mailbox = event.provider === "google" ? "Gmail" : "Outlook";
  const account = event.account_label || mailbox;
  const search = async (e: FormEvent) => {
    e.preventDefault();
    const query = term.trim();
    if (query.length < 2 || !granted || disabled || searching) return;
    const revision = ++searchRevision.current;
    setError(null); setResults(null); setSearching(true);
    try {
      const response = await request<{ items: Thread[] }>("POST", searchPath, { query });
      if (searchRevision.current === revision) setResults(response.items);
    } catch (failure) {
      if (searchRevision.current === revision) setError(/HTTP 40[13]/.test(String(failure)) ? "permission" : "search");
    } finally {
      if (searchRevision.current === revision) setSearching(false);
    }
  };
  if (!granted || error === "permission") return <div className="event-materials-picker">
    <p>Allow CoRuby to search {account} and read the thread you choose for this event.</p>
    {onAllow && <Button size="sm" autoFocus disabled={disabled || access?.status === "waiting"} icon={<Icon name="shield" size={15} />} onClick={onAllow}>Allow email access</Button>}
    {access?.status === "waiting" && <p role="status">Waiting for {mailbox} sign-in…</p>}
    {access?.status === "failed" && <p role="alert">{access.message}</p>}
  </div>;
  return <div className="event-materials-picker">
    <form onSubmit={e => void search(e)}>
      <label htmlFor={inputId}>Search {account}</label>
      <div className="event-materials-search">
        <Input id={inputId} type="search" autoFocus value={term} onChange={e => {
          searchRevision.current++; setTerm(e.target.value); setSearching(false); setError(null); setResults(null);
        }} placeholder="Subject or sender" maxLength={120} disabled={disabled} />
        <Button type="submit" size="sm" loading={searching} disabled={term.trim().length < 2 || disabled}>Search</Button>
      </div>
    </form>
    {error && <p role="alert">Couldn’t search this mailbox. Try again.</p>}
    {results?.length === 0 && <p role="status">No matching threads.</p>}
    {results && results.length > 0 && <ul className="event-thread-results" aria-label="Matching email threads">{results.map(thread => <li key={thread.id}>
      <button type="button" disabled={disabled} onClick={() => onSelect(thread.id)}>
        <span><strong>{thread.subject || "(No subject)"}</strong><small>{[thread.sender, threadDate(thread.date)].filter(Boolean).join(" · ")}</small></span>
        <Icon name="plus" size={15} />
      </button>
    </li>)}</ul>}
  </div>;
}
