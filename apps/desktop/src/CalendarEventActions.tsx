import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { request } from "./api";
import type { PlannedGuest } from "./guestStorage";
import { useDataActivity } from "./usePolling";
import { Button, IconButton, MenuList, Spinner } from "./ui";
import { Icon } from "./ui/Icon";
import "./calendarCallActions.css";

export type CalendarCallContext = (
  | { mode: "interview"; application_id: string | null }
  | { mode: "meeting" | "standup"; employer_id: string | null }
) & {
  agenda?: string | null;
  material_ids?: string[];
  answer_style?: AnswerStyle;
  response_length?: ResponseLength;
  spoken_language?: string;
  store_transcript?: boolean;
  guests?: PlannedGuest[];
};

type Event = {
  provider: "google" | "outlook"; connection_id: string; calendar_id: string;
  instance_id: string; title: string; is_recurring?: boolean | null; call_context?: CalendarCallContext | null;
};

export type CalendarSetupScope = "occurrence" | "following" | "series";
const scopeOptions = [
  ["occurrence", "This event"],
  ["following", "This and future events"],
  ["series", "Entire series"],
] as const;
export type CalendarEditTarget = Omit<Event, "call_context" | "is_recurring"> & {
  context: CalendarCallContext | null;
  supports_series_setup?: boolean;
  scope?: CalendarSetupScope;
};

function eventContextPath(event: Event, includeEvent = false) {
  const query = new URLSearchParams({ connection_id: event.connection_id });
  if (includeEvent) {
    query.set("calendar_id", event.calendar_id); query.set("instance_id", event.instance_id);
  }
  return `/calendars/${event.provider}/context?${query}`;
}

export function saveEventCallContext(event: CalendarEditTarget, context: CalendarCallContext | null, scope: CalendarSetupScope) {
  return request("PUT", eventContextPath(event), {
    calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: context,
    ...(event.supports_series_setup && { scope }),
  });
}

// Compare every launch option in a consistent field order, including a guest's planned permissions.
function contextVersion(context: CalendarCallContext | null) {
  if (!context) return "";
  return JSON.stringify([context.mode, context.mode === "interview" ? context.application_id : context.employer_id,
    context.agenda, context.material_ids, context.answer_style, context.response_length, context.spoken_language,
    context.store_transcript, context.guests?.map(guest => [guest.email, guest.name, guest.screen, guest.control])]);
}

export function CalendarEventActions({ event, onStart, onEdit, onSaved, showLabels = false }: {
  event: Event;
  showLabels?: boolean;
  onStart?: (title: string, context: CalendarCallContext) => void;
  onEdit?: (target: CalendarEditTarget) => void;
  onSaved?: () => void;
}) {
  const current = event.call_context ?? null;
  const [saved, setSaved] = useState(current);
  const version = contextVersion(current), readPath = eventContextPath(event, true);
  const active = useDataActivity();
  const latest = useRef({ active, onStart, onEdit, onSaved });
  latest.current = { active, onStart, onEdit, onSaved };
  const revision = useRef(0), checking = useRef(false);
  const [pending, setPending] = useState<"edit" | "start" | null>(null), [notice, setNotice] = useState("");
  const editButton = useRef<HTMLButtonElement>(null), menuId = useId();
  const [scopeTarget, setScopeTarget] = useState<CalendarEditTarget | null>(null);
  const closeMenu = useCallback(() => setScopeTarget(null), []);
  useEffect(() => {
    checking.current = false; setPending(null); setNotice(""); setScopeTarget(null);
    return () => { revision.current++; };
  }, [readPath, active]);
  useEffect(() => { setSaved(current); }, [readPath, version]);

  const open = async (action: "edit" | "start") => {
    if (!active || checking.current || (action === "start" ? !saved || !onStart : !onEdit)) return;
    const ticket = revision.current;
    checking.current = true; setPending(action); setNotice("");
    try {
      const setup = await request<{
        call_context: CalendarCallContext | null; supports_series_setup?: boolean; is_recurring?: boolean | null;
      }>("GET", readPath, undefined, { refresh: true });
      if (ticket !== revision.current || !latest.current.active) return;
      const fresh = setup.call_context;
      if (action === "edit") {
        const { provider, connection_id, calendar_id, instance_id, title } = event;
        const target = { provider, connection_id, calendar_id, instance_id, title, context: fresh };
        const canEditSeries = setup.supports_series_setup === true && (setup.is_recurring ?? event.is_recurring) === true;
        if (canEditSeries) setScopeTarget({ ...target, supports_series_setup: true });
        else latest.current.onEdit?.(target);
      } else if (!fresh || contextVersion(fresh) !== contextVersion(saved)) {
        setSaved(fresh); latest.current.onSaved?.();
        setNotice(fresh ? "The saved context changed. Review it before starting." : "This event’s saved context was removed.");
      } else {
        latest.current.onStart?.(event.title, fresh);
      }
    } catch {
      if (ticket === revision.current) setNotice("Couldn’t load this event’s saved context. Try again.");
    } finally {
      if (ticket === revision.current) { checking.current = false; setPending(null); }
    }
  };
  const cancelPendingEdit = () => {
    if (!checking.current || pending !== "edit") return;
    revision.current++;
    checking.current = false;
    setPending(null);
  };
  const hasScopeMenu = Boolean(scopeTarget || event.is_recurring);
  const edit = {
    ref: editButton,
    icon: pending === "edit" ? <Spinner size="sm" label={null} /> : <Icon name={saved ? "edit" : "plus"} size={16} />,
    disabled: !onEdit || pending === "start", "aria-busy": pending === "edit" || undefined,
    "aria-haspopup": hasScopeMenu ? "menu" as const : undefined,
    "aria-expanded": hasScopeMenu ? Boolean(scopeTarget) : undefined,
    "aria-controls": scopeTarget ? menuId : undefined,
    onClick: () => scopeTarget ? closeMenu() : void open("edit"),
    onBlur: cancelPendingEdit,
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === "ArrowDown" && hasScopeMenu && !scopeTarget) { e.preventDefault(); void open("edit"); }
      if (e.key === "Escape" && pending === "edit") { e.preventDefault(); cancelPendingEdit(); }
    },
  };
  const start = {
    icon: pending === "start" ? <Spinner size="sm" label={null} /> : <Icon name="phone" size={17} />,
    disabled: !onStart || pending !== null, "aria-busy": pending === "start" || undefined, onClick: () => void open("start"),
  };
  return <span className="calendar-event-actions">
    {showLabels
      ? <Button variant={saved ? "secondary" : "primary"} {...edit}>{saved ? "Edit setup" : "Set up call"}{hasScopeMenu && <Icon name="chevronDown" size={13} />}</Button>
      : <IconButton label={saved ? "Edit call context" : "Add call context"} variant="subtle" {...edit} />}
    {scopeTarget && onEdit && active && <MenuList floating label="Call setup scope" id={menuId} button={editButton} close={closeMenu}
      items={scopeOptions.map(([scope, label]) => ({ label, onSelect: () => onEdit({ ...scopeTarget, scope }) }))} />}
    {saved && (showLabels
      ? <Button variant="primary" {...start}>Start call</Button>
      : <IconButton label="Start call" className="calendar-start-call" {...start} />)}
    {notice && <span role="status">{notice}</span>}
  </span>;
}
