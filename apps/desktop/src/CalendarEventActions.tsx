import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { AnswerStyle, ResponseLength } from "@copilot/protocol";
import { request, type WorkspaceRequestScope } from "./api";
import { notifyCalendarChanged } from "./calendarEvents";
import type { PlannedGuest } from "./guestStorage";
import { useDataActivity } from "./usePolling";
import { useInterviewMinutesExhausted } from "./Wallet";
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
  provider: "google" | "outlook" | "coruby"; connection_id: string; calendar_id: string;
  instance_id: string; title: string; is_recurring?: boolean | null; call_context?: CalendarCallContext | null;
  start?: string; end?: string; all_day?: boolean;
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
  creating?: boolean;
};
export type CalendarEditReference = Pick<CalendarEditTarget, "provider" | "connection_id" | "calendar_id" | "instance_id" | "title" | "scope" | "start" | "end" | "all_day" | "creating">;

export function appointmentPath(id: string) {
  return "/calendars/appointments/" + encodeURIComponent(id);
}

function eventPath(event: Event, resource: "context" | "materials", includeEvent = false) {
  if (event.provider === "coruby") {
    if (resource === "materials") throw new Error("CoRuby appointments have no external invitation.");
    return appointmentPath(event.instance_id);
  }
  const query = new URLSearchParams({ connection_id: event.connection_id });
  if (includeEvent) {
    query.set("calendar_id", event.calendar_id); query.set("instance_id", event.instance_id);
  }
  return `/calendars/${event.provider}/${resource}?${query}`;
}

export async function loadCalendarEditTarget(event: CalendarEditReference, workspaceScope?: WorkspaceRequestScope): Promise<CalendarEditTarget> {
  if (event.creating) return { ...event, context: null };
  const fresh = await request<Partial<Event>>(
    "GET", eventPath(event, "context", true), undefined, { refresh: true, workspaceScope },
  ).catch(() => { throw new Error("Couldn’t load session setup for this profile."); });
  if (event.scope === "series" && !fresh.supports_series_setup) {
    throw new Error("This event no longer supports series setup. Return to the calendar to choose this event.");
  }
  return { ...event, ...(event.provider === "coruby" && { title: fresh.title ?? event.title, start: fresh.start, end: fresh.end, all_day: fresh.all_day }),
    context: fresh.call_context ?? null, supports_series_setup: fresh.supports_series_setup,
    setup_version: fresh.setup_version };
}

export async function saveEventCallContext(event: CalendarEditTarget, context: CalendarCallContext | null, scope: CalendarSetupScope, workspaceScope?: WorkspaceRequestScope) {
  const slot = event.provider === "coruby";
  const result = await request("PUT", eventPath(event, "context"), {
    ...(slot ? { title: event.title, start: event.start, end: event.end, all_day: event.all_day ?? false }
      : { calendar_id: event.calendar_id, instance_id: event.instance_id }),
    call_context: context, ...(!slot && event.supports_series_setup && { scope }),
    ...(event.setup_version !== undefined && { expected_setup_version: event.setup_version }),
  }, workspaceScope && { workspaceScope });
  notifyCalendarChanged(event.provider === "coruby" ? event.start : undefined);
  return result;
}

// Compare every launch option in a consistent field order, including a guest's planned permissions.
function contextVersion(context: CalendarCallContext | null) {
  if (!context) return "";
  return JSON.stringify([context.mode, context.mode === "interview" ? context.application_id : context.employer_id,
    context.agenda, context.material_ids, context.answer_style, context.response_length, context.spoken_language,
    context.store_transcript, context.guests?.map(guest => [guest.email, guest.name, guest.screen, guest.control, guest.control_on_share])]);
}

export function CalendarEventActions({ event, workspaceScope, onStart, onEdit, onSaved, showLabels = false, startFromReminder = false }: {
  event: Event;
  workspaceScope?: WorkspaceRequestScope;
  showLabels?: boolean;
  startFromReminder?: boolean;
  onStart?: (title: string, context: CalendarCallContext) => void;
  onEdit?: (target: CalendarEditTarget) => void;
  onSaved?: () => void;
}) {
  const current = event.call_context ?? null;
  const version = contextVersion(current), readPath = eventPath(event, "context", true);
  const [checkedSetup, setCheckedSetup] = useState<{
    path: string; sourceContext: string; sourceRevision?: string; context: CalendarCallContext | null; revision?: string;
    appointment?: Pick<Event, "title" | "start" | "end" | "all_day">;
  } | null>(null);
  // Start can discover a newer context before the calendar refresh arrives. Keep its revision paired with its contents.
  const checked = checkedSetup?.path === readPath && checkedSetup.sourceContext === version && checkedSetup.sourceRevision === event.setup_version
    ? checkedSetup : null;
  const saved = checked ? checked.context : current;
  const minutesExhausted = useInterviewMinutesExhausted();
  const interviewBlocked = saved?.mode === "interview" && minutesExhausted;
  const setupVersion = checked ? checked.revision : event.setup_version;
  const active = useDataActivity();
  const latest = useRef({ active, onStart, onSaved, onEdit, minutesExhausted });
  latest.current = { active, onStart, onSaved, onEdit, minutesExhausted };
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
  }, [readPath, active, closeMenu, workspaceScope]);

  // A material preference may change while a launch is checking the saved setup.
  const startAvailable = Boolean(onStart);
  useEffect(() => {
    if (!startAvailable) {
      revision.current++; checking.current = false; setStarting(false); setMaterialChoice(null);
    }
  }, [startAvailable]);

  const editSetup = (scope?: CalendarSetupScope) => {
    if (!active || checking.current || !onEdit) return;
    setNotice(""); setMaterialChoice(null);
    if (canEditSeries && !scope) {
      setScopeFor(scopeOpen ? null : readPath);
      return;
    }
    const { provider, connection_id, calendar_id, instance_id } = event;
    const { title, start, end, all_day } = checked?.appointment ?? event;
    onEdit({ provider, connection_id, calendar_id, instance_id, title, context: saved,
      ...((provider === "coruby" || start) && { start, end, all_day }),
      ...(setupVersion !== undefined && { setup_version: setupVersion }),
      ...(canEditSeries && scope && { supports_series_setup: true, scope }) });
  };
  const startCall = async (materialMode?: "private" | "without") => {
    if (!active || checking.current || (!saved && !startFromReminder) || !onStart || interviewBlocked) return;
    const ticket = revision.current;
    checking.current = true; setStarting(true); setNotice(""); setMaterialChoice(null); closeMenu();
    try {
      const setup = await request<Partial<Event> & {
        call_context: CalendarCallContext | null;
        supports_call_materials?: boolean; calendar_material_id?: string | null; auto_import_materials?: boolean;
      }>("GET", readPath, undefined, { refresh: true, workspaceScope });
      if (ticket !== revision.current || !latest.current.active) return;
      const fresh = setup.call_context;
      if (startFromReminder && !fresh) {
        latest.current.onEdit?.({ ...event, title: setup.title ?? event.title, context: null, scope: "occurrence",
          setup_version: setup.setup_version, supports_series_setup: setup.supports_series_setup });
        return;
      }
      if (startFromReminder && fresh && !saved) {
        setCheckedSetup({ path: readPath, sourceContext: version, sourceRevision: event.setup_version,
          context: fresh, revision: setup.setup_version });
      }
      if (!fresh || (saved && contextVersion(fresh) !== contextVersion(saved))) {
        setCheckedSetup({ path: readPath, sourceContext: version, sourceRevision: event.setup_version,
          context: fresh, revision: setup.setup_version,
          ...(event.provider === "coruby" && { appointment: {
            title: setup.title ?? event.title, start: setup.start, end: setup.end, all_day: setup.all_day,
          } }) });
        latest.current.onSaved?.();
        setNotice(fresh ? "The saved context changed. Review it before starting." : "This event’s saved context was removed.");
      } else {
        if (fresh.mode === "interview" && latest.current.minutesExhausted) return;
        const hasMaterials = event.provider !== "coruby" && setup.supports_call_materials;
        const autoImport = hasMaterials && setup.auto_import_materials;
        const materialId = event.provider === "coruby" ? null : setup.calendar_material_id;
        if (!materialMode && fresh.guests?.length && (materialId || autoImport)) {
          setMaterialChoice("guests");
          setNotice("This setup includes guests. Imported calendar materials are private to your account.");
          return;
        }
        let id = materialMode === "without" ? null : materialId;
        if (materialMode !== "without" && hasMaterials && (id || autoImport)) {
          try {
            const imported = await request<{ calendar_material_id: string | null }>("POST",
              eventPath(event, "materials", true), { automatic: true }, { workspaceScope });
            id = imported.calendar_material_id;
          } catch {
            if (ticket === revision.current && latest.current.active) {
              setMaterialChoice("unavailable");
              setNotice("Couldn’t import the invitation. Retry Start session or continue without these materials.");
            }
            return;
          }
          if (ticket !== revision.current || !latest.current.active) return;
          if (fresh.mode === "interview" && latest.current.minutesExhausted) return;
        }
        const launch = materialMode === "private" ? { ...fresh, guests: [] } : fresh;
        const title = event.provider === "coruby" ? setup.title ?? event.title : event.title;
        latest.current.onStart?.(title, id ? { ...launch, calendar_material_id: id } : launch);
      }
    } catch {
      if (ticket === revision.current) setNotice("Couldn’t load this event’s saved context. Try again.");
    } finally {
      if (ticket === revision.current) { checking.current = false; setStarting(false); }
    }
  };
  const startIntent = useRef(startCall);
  startIntent.current = startCall;
  const startedFromReminder = useRef(false);
  useEffect(() => {
    if (!startFromReminder || !active || !startAvailable) return;
    let current = true;
    queueMicrotask(() => {
      if (!current || startedFromReminder.current) return;
      startedFromReminder.current = true;
      void startIntent.current();
    });
    return () => { current = false; };
  }, [startFromReminder, active, startAvailable]);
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
    disabled: !onStart || starting || interviewBlocked, "aria-busy": starting || undefined, onClick: () => void startCall(),
  };
  return <span className="calendar-event-actions">
    {(!startFromReminder || saved) && (showLabels
      ? <Button variant={saved ? "secondary" : "primary"} {...edit}>{saved ? "Edit setup" : "Set up session"}{canEditSeries && <Icon name="chevronDown" size={13} />}</Button>
      : <IconButton label={saved ? "Edit session context" : "Add session context"} variant="subtle" {...edit} />)}
    <MenuList open={scopeOpen} floating matchButtonWidth={showLabels} label="Session setup scope" id={menuId} button={editButton} close={closeMenu}
      items={scopeOptions.map(([scope, label]) => ({ label, onSelect: () => editSetup(scope) }))} />
    {(saved || startFromReminder) && (showLabels
      ? <Button variant="primary" {...start}>{interviewBlocked ? "No minutes left" : "Start session"}</Button>
      : <IconButton label={interviewBlocked ? "Start session: no interview minutes left" : "Start session"} className="calendar-start-call" {...start} />)}
    {notice && <span role="status">{notice}</span>}
    {materialChoice && saved && onStart && !interviewBlocked && <>
      <Button variant="secondary" disabled={starting} onClick={() => void startCall("without")}>
        {materialChoice === "guests" ? "Start with guests" : "Start without materials"}
      </Button>
      {materialChoice === "guests" && <Button variant="primary" disabled={starting}
        onClick={() => void startCall("private")}>Start privately</Button>}
    </>}
  </span>;
}
