import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { request } from "./api";
import { notifyCalendarChanged } from "./calendarEvents";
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
  /** Resolved for this occurrence at launch. Never saved as a series setting. */
  calendar_material_id?: string;
};

type Event = {
  provider: "google" | "outlook"; connection_id: string; calendar_id: string;
  instance_id: string; title: string; is_recurring?: boolean | null; call_context?: CalendarCallContext | null;
  supports_series_setup?: boolean; setup_version?: string;
};

export type CalendarSetupScope = "occurrence" | "series";
const scopeOptions = [
  ["occurrence", "This event"],
  ["series", "Entire series"],
] as const;
export type CalendarEditTarget = Omit<Event, "call_context" | "is_recurring"> & {
  context: CalendarCallContext | null;
  scope?: CalendarSetupScope;
};

function eventPath(event: Event, resource: "context" | "materials", includeEvent = false) {
  const query = new URLSearchParams({ connection_id: event.connection_id });
  if (includeEvent) {
    query.set("calendar_id", event.calendar_id); query.set("instance_id", event.instance_id);
  }
  return `/calendars/${event.provider}/${resource}?${query}`;
}

export async function saveEventCallContext(event: CalendarEditTarget, context: CalendarCallContext | null, scope: CalendarSetupScope) {
  const result = await request("PUT", eventPath(event, "context"), {
    calendar_id: event.calendar_id, instance_id: event.instance_id, call_context: context,
    ...(event.supports_series_setup && { scope }),
    ...(event.setup_version !== undefined && { expected_setup_version: event.setup_version }),
  });
  notifyCalendarChanged();
  return result;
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
  const version = contextVersion(current), readPath = eventPath(event, "context", true);
  const [checkedSetup, setCheckedSetup] = useState<{
    path: string; sourceContext: string; sourceRevision?: string; context: CalendarCallContext | null; revision?: string;
  } | null>(null);
  // Start can discover a newer context before the calendar refresh arrives. Keep its revision paired with its contents.
  const checked = checkedSetup?.path === readPath && checkedSetup.sourceContext === version && checkedSetup.sourceRevision === event.setup_version
    ? checkedSetup : null;
  const saved = checked ? checked.context : current;
  const setupVersion = checked ? checked.revision : event.setup_version;
  const active = useDataActivity();
  const latest = useRef({ active, onStart, onSaved });
  latest.current = { active, onStart, onSaved };
  const revision = useRef(0), checking = useRef(false);
  const [starting, setStarting] = useState(false), [notice, setNotice] = useState("");
  const [materialChoice, setMaterialChoice] = useState<"guests" | "unavailable" | null>(null);
  const editButton = useRef<HTMLButtonElement>(null), menuId = useId();
  const [scopeFor, setScopeFor] = useState<string | null>(null);
  const closeMenu = useCallback(() => setScopeFor(null), []);
  const canEditSeries = event.is_recurring === true && event.supports_series_setup === true;
  const scopeOpen = canEditSeries && scopeFor === readPath && active && Boolean(onEdit);
  useEffect(() => {
    checking.current = false; setStarting(false); setCheckedSetup(null); setNotice(""); closeMenu(); setMaterialChoice(null);
    return () => { revision.current++; };
  }, [readPath, active, closeMenu]);

  const editSetup = (scope?: CalendarSetupScope) => {
    if (!active || checking.current || !onEdit) return;
    setNotice(""); setMaterialChoice(null);
    if (canEditSeries && !scope) {
      setScopeFor(scopeOpen ? null : readPath);
      return;
    }
    const { provider, connection_id, calendar_id, instance_id, title } = event;
    onEdit({ provider, connection_id, calendar_id, instance_id, title, context: saved,
      ...(setupVersion !== undefined && { setup_version: setupVersion }),
      ...(canEditSeries && scope && { supports_series_setup: true, scope }) });
  };
  const startCall = async (materialMode?: "private" | "without") => {
    if (!active || checking.current || !saved || !onStart) return;
    const ticket = revision.current;
    checking.current = true; setStarting(true); setNotice(""); setMaterialChoice(null); closeMenu();
    try {
      const setup = await request<{
        call_context: CalendarCallContext | null; setup_version?: string;
        supports_call_materials?: boolean; calendar_material_id?: string | null; auto_import_materials?: boolean;
      }>("GET", readPath, undefined, { refresh: true });
      if (ticket !== revision.current || !latest.current.active) return;
      const fresh = setup.call_context;
      if (!fresh || contextVersion(fresh) !== contextVersion(saved)) {
        setCheckedSetup({ path: readPath, sourceContext: version, sourceRevision: event.setup_version,
          context: fresh, revision: setup.setup_version });
        latest.current.onSaved?.();
        setNotice(fresh ? "The saved context changed. Review it before starting." : "This event’s saved context was removed.");
      } else {
        const autoImport = setup.supports_call_materials && setup.auto_import_materials;
        if (!materialMode && fresh.guests?.length && (setup.calendar_material_id || autoImport)) {
          setMaterialChoice("guests");
          setNotice("This setup includes guests. Imported calendar materials are private to your account.");
          return;
        }
        let id = materialMode === "without" ? null : setup.calendar_material_id;
        if (!id && materialMode !== "without" && autoImport) {
          try {
            const imported = await request<{ calendar_material_id: string | null }>("POST",
              eventPath(event, "materials", true), { automatic: true });
            id = imported.calendar_material_id;
          } catch {
            if (ticket === revision.current && latest.current.active) {
              setMaterialChoice("unavailable");
              setNotice("Couldn’t import the invitation. Retry Start session or continue without these materials.");
            }
            return;
          }
          if (ticket !== revision.current || !latest.current.active) return;
        }
        const launch = materialMode === "private" ? { ...fresh, guests: [] } : fresh;
        latest.current.onStart?.(event.title, id ? { ...launch, calendar_material_id: id } : launch);
      }
    } catch {
      if (ticket === revision.current) setNotice("Couldn’t load this event’s saved context. Try again.");
    } finally {
      if (ticket === revision.current) { checking.current = false; setStarting(false); }
    }
  };
  const edit = {
    ref: editButton,
    icon: <Icon name={saved ? "edit" : "plus"} size={16} />,
    disabled: !onEdit || starting,
    "aria-haspopup": canEditSeries ? "menu" as const : undefined,
    "aria-expanded": canEditSeries ? scopeOpen : undefined,
    "aria-controls": scopeOpen ? menuId : undefined,
    onClick: () => editSetup(),
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === "ArrowDown" && canEditSeries && !scopeOpen) { e.preventDefault(); editSetup(); }
    },
  };
  const start = {
    icon: starting ? <Spinner size="sm" label={null} /> : <Icon name="phone" size={17} />,
    disabled: !onStart || starting, "aria-busy": starting || undefined, onClick: () => void startCall(),
  };
  return <span className="calendar-event-actions">
    {showLabels
      ? <Button variant={saved ? "secondary" : "primary"} {...edit}>{saved ? "Edit setup" : "Set up session"}{canEditSeries && <Icon name="chevronDown" size={13} />}</Button>
      : <IconButton label={saved ? "Edit session context" : "Add session context"} variant="subtle" {...edit} />}
    {scopeOpen && <MenuList floating matchButtonWidth={showLabels} label="Session setup scope" id={menuId} button={editButton} close={closeMenu}
      items={scopeOptions.map(([scope, label]) => ({ label, onSelect: () => editSetup(scope) }))} />}
    {saved && (showLabels
      ? <Button variant="primary" {...start}>Start session</Button>
      : <IconButton label="Start session" className="calendar-start-call" {...start} />)}
    {notice && <span role="status">{notice}</span>}
    {materialChoice && saved && onStart && <>
      <Button variant="secondary" disabled={starting} onClick={() => void startCall("without")}>
        {materialChoice === "guests" ? "Start with guests" : "Start without materials"}
      </Button>
      {materialChoice === "guests" && <Button variant="primary" disabled={starting}
        onClick={() => void startCall("private")}>Start privately</Button>}
    </>}
  </span>;
}
