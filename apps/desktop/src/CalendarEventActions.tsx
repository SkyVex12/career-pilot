import { useEffect, useRef, useState } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { request } from "./api";
import type { PlannedGuest } from "./guestStorage";
import { useDataActivity } from "./usePolling";
import { Button, IconButton, Spinner } from "./ui";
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
export type CalendarEditTarget = Omit<Event, "call_context" | "is_recurring"> & {
  context: CalendarCallContext | null;
  supports_series_setup?: boolean;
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
  useEffect(() => {
    checking.current = false; setPending(null); setNotice("");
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
        const canEditSeries = setup.supports_series_setup === true && (setup.is_recurring ?? event.is_recurring) === true;
        latest.current.onEdit?.({ provider, connection_id, calendar_id, instance_id, title, context: fresh,
          ...(canEditSeries && { supports_series_setup: true }) });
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
  const edit = {
    icon: pending === "edit" ? <Spinner size="sm" label={null} /> : <Icon name={saved ? "edit" : "plus"} size={16} />,
    disabled: !onEdit || pending !== null, "aria-busy": pending === "edit" || undefined, onClick: () => void open("edit"),
  };
  const start = {
    icon: pending === "start" ? <Spinner size="sm" label={null} /> : <Icon name="phone" size={17} />,
    disabled: !onStart || pending !== null, "aria-busy": pending === "start" || undefined, onClick: () => void open("start"),
  };
  return <span className="calendar-event-actions">
    {showLabels
      ? <Button variant={saved ? "secondary" : "primary"} {...edit}>{saved ? "Edit setup" : "Set up call"}</Button>
      : <IconButton label={saved ? "Edit call context" : "Add call context"} variant="subtle" {...edit} />}
    {saved && (showLabels
      ? <Button variant="primary" {...start}>Start call</Button>
      : <IconButton label="Start call" className="calendar-start-call" {...start} />)}
    {notice && <span role="status">{notice}</span>}
  </span>;
}
