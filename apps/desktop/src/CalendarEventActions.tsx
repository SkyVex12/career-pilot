import { useEffect, useRef, useState } from "react";
import { request, rest } from "./api";
import { useDataActivity } from "./usePolling";
import { Banner, Button, Dialog, Field, SegmentedControl, Select, Spinner } from "./ui";

export type CalendarCallContext =
  | { mode: "interview"; application_id: string }
  | { mode: "meeting" | "standup"; employer_id: string };

type Event = {
  provider: "google" | "outlook"; connection_id: string; calendar_id: string;
  instance_id: string; title: string; call_context?: CalendarCallContext | null;
};
type Choice = { id: string; label: string };
type Mode = CalendarCallContext["mode"];
const modes = [["interview", "Interview"], ["meeting", "Work meeting"], ["standup", "Standup"]] as const;

function eventContextPath(event: Event, includeEvent = false) {
  const query = new URLSearchParams({ connection_id: event.connection_id });
  if (includeEvent) {
    query.set("calendar_id", event.calendar_id); query.set("instance_id", event.instance_id);
  }
  return `/calendars/${event.provider}/context?${query}`;
}

function contextTarget(context: CalendarCallContext | null) {
  return context?.mode === "interview" ? context.application_id : context?.employer_id;
}

export function CalendarEventActions({ event, onStart, onSaved }: {
  event: Event;
  onStart?: (title: string, context: CalendarCallContext) => void;
  onSaved?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(event.call_context ?? null);
  const current = event.call_context ?? null;
  const target = contextTarget(current), readPath = eventContextPath(event, true);
  const active = useDataActivity();
  const latest = useRef({ active, onStart });
  latest.current = { active, onStart };
  const revision = useRef(0), checking = useRef(false);
  const [starting, setStarting] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => {
    checking.current = false; setStarting(false); setNotice("");
    return () => { revision.current++; };
  }, [readPath, active]);
  const start = async () => {
    if (!saved || !onStart || !active || checking.current) return;
    const ticket = revision.current;
    checking.current = true; setStarting(true); setNotice("");
    try {
      const { call_context: fresh } = await request<{ call_context: CalendarCallContext | null }>("GET", readPath, undefined, { refresh: true });
      if (ticket !== revision.current || !latest.current.active || !latest.current.onStart) return;
      if (!fresh || fresh.mode !== saved.mode || contextTarget(fresh) !== contextTarget(saved)) {
        setSaved(fresh ?? null); onSaved?.();
        setNotice(fresh ? "The saved context changed. Review it before starting." : "This event’s saved context was removed.");
        return;
      }
      latest.current.onStart(event.title, fresh);
    } catch { if (ticket === revision.current) setNotice("Couldn’t check this event’s context. Try starting again."); }
    finally { if (ticket === revision.current) { checking.current = false; setStarting(false); } }
  };
  useEffect(() => { setSaved(current); }, [event.connection_id, event.calendar_id, event.instance_id, current?.mode, target]);
  const label = saved ? "Edit call context" : "Add call context";
  return <span className="calendar-event-actions">
    <Button size="sm" variant="ghost" aria-haspopup="dialog" disabled={starting} onClick={() => { setNotice(""); setOpen(true); }}>{label}</Button>
    {saved && <Button size="sm" disabled={!onStart || starting} onClick={() => void start()}>Start call</Button>}
    {notice && <span role="status">{notice}</span>}
    {open && <ContextEditor event={event} title={label} onClose={() => setOpen(false)} onSave={value => {
      setSaved(value); setOpen(false); onSaved?.();
    }} />}
  </span>;
}

function ContextEditor({ event, title, onClose, onSave }: {
  event: Event; title: string; onClose: () => void; onSave: (value: CalendarCallContext | null) => void;
}) {
  const [ready, setReady] = useState(false), [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<Mode>("interview");
  const [application, setApplication] = useState(""), [employer, setEmployer] = useState("");
  const [hasContext, setHasContext] = useState(false);
  const [choices, setChoices] = useState<{ kind: string; rows: Choice[] } | null>(null);
  const [error, setError] = useState(""), [retry, setRetry] = useState(0);
  const alive = useRef(true), writing = useRef(false);
  const path = eventContextPath(event), readPath = eventContextPath(event, true);
  const kind = mode === "interview" ? "application" : "company";
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let live = true;
    if (!ready) {
      setError("");
      void request<{ call_context: CalendarCallContext | null }>("GET", readPath, undefined, { refresh: true })
        .then(({ call_context: context }) => {
          if (!live) return;
          if (context) {
            setMode(context.mode);
            if (context.mode === "interview") setApplication(context.application_id);
            else setEmployer(context.employer_id);
          }
          setHasContext(Boolean(context)); setReady(true);
        }).catch(() => { if (live) setError("Couldn’t load this event’s saved context."); });
    }
    return () => { live = false; };
  }, [readPath, ready, retry]);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setError(""); setChoices(null);
    const list = kind === "application"
      ? rest.applications({ refresh: true }).then(({ applications }) => applications.map(a => ({ id: a.id, label: `${a.company} · ${a.role}` })))
      : rest.employers({ refresh: true }).then(({ employers }) => employers.filter(e => e.status === "active").map(e => ({ id: e.id, label: e.name })));
    void list.then(rows => { if (live) setChoices({ kind, rows }); })
      .catch(() => { if (live) setError(`Couldn’t load your ${kind === "application" ? "applications" : "companies"}.`); });
    return () => { live = false; };
  }, [kind, ready, retry]);
  const rows = choices?.kind === kind ? choices.rows : null;
  const selected = mode === "interview" ? application : employer;
  const canSave = rows?.some(c => c.id === selected);
  const save = async (context: CalendarCallContext | null) => {
    if (writing.current) return;
    writing.current = true; setSaving(true); setError("");
    try {
      await request("PUT", path, { calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: context });
      if (alive.current) onSave(context);
    } catch { if (alive.current) setError("Couldn’t save this context. Try saving again."); }
    finally { writing.current = false; if (alive.current) setSaving(false); }
  };
  return <Dialog open title={title} description={event.title} size="sm" onOpenChange={value => { if (!value && !saving) onClose(); }}
    footer={<>
      {hasContext && <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(null)}>Remove context</Button>}
      <Button size="sm" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button size="sm" variant="primary" disabled={!canSave || saving} onClick={() => void save(mode === "interview"
        ? { mode, application_id: application } : { mode, employer_id: employer })}>{saving ? "Saving…" : "Save context"}</Button>
    </>}>
    {ready && <div className="ui-stack">
      <SegmentedControl label="Call type" value={mode} options={modes} onChange={setMode} disabled={saving} equal />
      <Field label={kind === "application" ? "Application" : "Company"}>
        <Select aria-label={kind === "application" ? "Application" : "Company"} disabled={saving || !rows?.length}
          value={canSave ? selected : ""} onChange={e => kind === "application" ? setApplication(e.target.value) : setEmployer(e.target.value)}>
          <option value="">{kind === "application" ? "Choose an application" : "Choose a company"}</option>
          {rows?.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
        </Select>
      </Field>
      {rows?.length === 0 && <p className="ui-field-hint">{kind === "application" ? "Add an application in Interview prep to use it for this call." : "Add a company in Work context to use it for this call."}</p>}
    </div>}
    {!error && (!ready || !rows) && <Spinner size="sm" label="Loading call context" />}
    {error && <Banner tone="danger" action={!ready || !rows ? <Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button> : undefined}>{error}</Banner>}
  </Dialog>;
}
