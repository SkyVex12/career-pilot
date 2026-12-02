import { useEffect, useRef, useState } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { request } from "./api";
import type { PlannedGuest } from "./guestStorage";
import { useDataActivity } from "./usePolling";
import { Button } from "./ui";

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
  instance_id: string; title: string; call_context?: CalendarCallContext | null;
};

export type CalendarEditTarget = Omit<Event, "call_context"> & { context: CalendarCallContext | null };

function eventContextPath(event: Event, includeEvent = false) {
  const query = new URLSearchParams({ connection_id: event.connection_id });
  if (includeEvent) {
    query.set("calendar_id", event.calendar_id); query.set("instance_id", event.instance_id);
  }
  return `/calendars/${event.provider}/context?${query}`;
}

export function saveEventCallContext(event: CalendarEditTarget, context: CalendarCallContext | null) {
  return request("PUT", eventContextPath(event), { calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: context });
}

// Compare every launch option in a consistent field order, including a guest's planned permissions.
function contextVersion(context: CalendarCallContext | null) {
  if (!context) return "";
  return JSON.stringify([context.mode, context.mode === "interview" ? context.application_id : context.employer_id,
    context.agenda, context.material_ids, context.answer_style, context.response_length, context.spoken_language,
    context.store_transcript, context.guests?.map(guest => [guest.email, guest.name, guest.screen, guest.control])]);
}

export function CalendarEventActions({ event, onStart, onEdit, onSaved }: {
  event: Event;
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
  const [pending, setPending] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => {
    checking.current = false; setPending(false); setNotice("");
    return () => { revision.current++; };
  }, [readPath, active]);
  useEffect(() => { setSaved(current); }, [readPath, version]);

  const open = async (action: "edit" | "start") => {
    if (!active || checking.current || (action === "start" ? !saved || !onStart : !onEdit)) return;
    const ticket = revision.current;
    checking.current = true; setPending(true); setNotice("");
    try {
      const { call_context: fresh } = await request<{ call_context: CalendarCallContext | null }>("GET", readPath, undefined, { refresh: true });
      if (ticket !== revision.current || !latest.current.active) return;
      if (action === "edit") {
        const { provider, connection_id, calendar_id, instance_id, title } = event;
        latest.current.onEdit?.({ provider, connection_id, calendar_id, instance_id, title, context: fresh });
      } else if (!fresh || contextVersion(fresh) !== contextVersion(saved)) {
        setSaved(fresh); latest.current.onSaved?.();
        setNotice(fresh ? "The saved context changed. Review it before starting." : "This event’s saved context was removed.");
      } else {
        latest.current.onStart?.(event.title, fresh);
      }
    } catch {
      if (ticket === revision.current) setNotice("Couldn’t load this event’s saved context. Try again.");
    } finally {
      if (ticket === revision.current) { checking.current = false; setPending(false); }
    }
  };
  return <span className="calendar-event-actions">
    <Button size="sm" variant="ghost" disabled={!onEdit || pending} onClick={() => void open("edit")}>
      {saved ? "Edit call context" : "Add call context"}
    </Button>
    {saved && <Button size="sm" disabled={!onStart || pending} onClick={() => void open("start")}>Start call</Button>}
    {notice && <span role="status">{notice}</span>}
  </span>;
}
