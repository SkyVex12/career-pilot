import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { dayFormat, monthFormat, weekdayFormat } from "../calendarEvents";
import { useOverlayPopover } from "../overlayPopover";
import { Icon } from "./Icon";
import { useMotionPresence } from "./MotionDisclosure";

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const localTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const two = (number: number) => String(number).padStart(2, "0");
const dayKey = (day: Date) => [String(day.getFullYear()).padStart(4, "0"), two(day.getMonth() + 1), two(day.getDate())].join("-");

function shiftDay(day: Date, amount: number) {
  const next = new Date(day);
  next.setDate(next.getDate() + amount);
  return next;
}

function shiftMonth(day: Date, amount: number) {
  const next = new Date(day);
  next.setDate(1);
  next.setMonth(next.getMonth() + amount + 1, 0);
  next.setDate(Math.min(day.getDate(), next.getDate()));
  return next;
}

function readTime(text: string) {
  const match = /^(\d{1,2})(?::(\d{1,2})|(\d{2}))?\s*(am|pm)?$/i.exec(text.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? match[3] ?? 0);
  if (hour > 23 || minute > 59) return null;
  if (match[4]) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (match[4].toLowerCase() === "pm" ? 12 : 0);
  }
  return two(hour) + ":" + two(minute);
}

type Props = {
  label: string; value: string; onChange: (value: string) => void;
  id?: string; disabled?: boolean; required?: boolean; dateOnly?: boolean; error?: string | null;
};

export function ScheduleDateTime({ label, value, onChange, id, disabled, required, dateOnly = false, error }: Props) {
  const generated = useId(), fieldId = id ?? generated, popupId = generated + "-picker";
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), timeInput = useRef<HTMLInputElement>(null);
  const focusDay = useRef(false);
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(() => new Date()), [cursor, setCursor] = useState(day);
  const [clock, setClock] = useState(""), [timeError, setTimeError] = useState("");
  const dismiss = useCallback(() => setOpen(false), []);
  const present = useMotionPresence(open);
  const position = useOverlayPopover(open, dismiss, trigger, panel, "start", false, dateOnly ? 244 : 278);
  const compact = typeof position.maxHeight === "number" && position.maxHeight < (dateOnly ? 310 : 370);
  const datePart = value.split("T")[0], parsed = new Date(datePart + "T12:00");
  const hasDay = Number.isFinite(parsed.getTime()) && dayKey(parsed) === datePart;
  const parsedTime = dateOnly ? null : readTime(value.split("T")[1] ?? "");
  const instant = parsedTime ? new Date(datePart + "T" + parsedTime) : null;
  const display = hasDay ? shortDate.format(parsed) + (instant ? " · " + localTime.format(instant) : "")
    : value || (dateOnly ? "Choose date" : "Choose date and time");

  function show() {
    if (disabled) return;
    const now = new Date(), initial = hasDay ? parsed : new Date(dayKey(now) + "T12:00");
    setDay(initial); setCursor(initial); setClock(parsedTime ?? two(now.getHours()) + ":" + two(now.getMinutes()));
    setTimeError(""); focusDay.current = true; setOpen(true);
  }

  function finish(next: string) {
    if (next !== value) onChange(next);
    dismiss();
    trigger.current?.focus({ preventScroll: true });
  }

  function commit() {
    const date = dayKey(day);
    if (dateOnly) { finish(date); return; }
    const time = readTime(clock);
    const local = time && new Date(date + "T" + time);
    if (!time || !local || dayKey(local) !== date || two(local.getHours()) + ":" + two(local.getMinutes()) !== time) {
      setTimeError(time ? "This time does not exist on that date. Choose another time." : "Enter a time such as 09:30.");
      timeInput.current?.focus();
      return;
    }
    finish(date + "T" + time);
  }

  function move(next: Date, focus = false) {
    if (next.getFullYear() < 1 || next.getFullYear() > 9999) return;
    focusDay.current = focus; setCursor(next);
  }

  function select(next: Date) {
    setDay(next); setTimeError(""); move(next, true);
  }

  useLayoutEffect(() => {
    if (!open || position.visibility === "hidden" || !focusDay.current) return;
    focusDay.current = false;
    const cell = panel.current?.querySelector<HTMLButtonElement>('.schedule-datetime-day[tabindex="0"]');
    if (!cell) return;
    cell.focus({ preventScroll: true });
    const grid = cell.closest<HTMLElement>('[role="grid"]');
    if (grid && grid.scrollHeight > grid.clientHeight) {
      const box = cell.getBoundingClientRect(), visible = grid.getBoundingClientRect();
      if (box.top < visible.top) grid.scrollTop += box.top - visible.top;
      else if (box.bottom > visible.bottom) grid.scrollTop += box.bottom - visible.bottom;
    }
  }, [open, cursor, position.visibility]);

  useEffect(() => {
    if (!open) return;
    // Escape dismisses the picker before an enclosing appointment dialog.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      dismiss(); trigger.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [open, dismiss]);

  function navigateDay(event: KeyboardEvent<HTMLButtonElement>) {
    let next: Date;
    switch (event.key) {
      case "ArrowLeft": next = shiftDay(cursor, -1); break;
      case "ArrowRight": next = shiftDay(cursor, 1); break;
      case "ArrowUp": next = shiftDay(cursor, -7); break;
      case "ArrowDown": next = shiftDay(cursor, 7); break;
      case "Home": next = shiftDay(cursor, -cursor.getDay()); break;
      case "End": next = shiftDay(cursor, 6 - cursor.getDay()); break;
      case "PageUp": next = shiftMonth(cursor, event.shiftKey ? -12 : -1); break;
      case "PageDown": next = shiftMonth(cursor, event.shiftKey ? 12 : 1); break;
      default: return;
    }
    event.preventDefault(); move(next, true);
  }

  const first = shiftDay(cursor, 1 - cursor.getDate()), start = shiftDay(first, -first.getDay());
  const today = dayKey(new Date()), selectedKey = dayKey(day), focusedKey = dayKey(cursor);
  const scope = trigger.current?.closest(".ui-dialog") ?? document.fullscreenElement ?? document.body;

  return <div className={"ui-field schedule-datetime-field" + (error ? " has-error" : "")}>
    <label className="ui-field-label" htmlFor={fieldId}>{label}</label>
    <div className="ui-field-control"><button ref={trigger} type="button" id={fieldId} className="schedule-datetime-trigger"
      disabled={disabled} aria-label={label + ", " + display} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? popupId : undefined}
      aria-invalid={error ? true : undefined} aria-describedby={error ? generated + "-error" : undefined}
      onClick={() => { if (open) dismiss(); else show(); }} onKeyDown={event => {
        if (!open && event.key === "ArrowDown") { event.preventDefault(); show(); }
      }}>
      <Icon name="calendar" size={16} /><span className="schedule-datetime-value">{display}</span><Icon name="chevronDown" size={14} />
    </button></div>
    {error && <p id={generated + "-error"} role="alert" className="ui-field-error">{error}</p>}
    {required && !disabled && !value && <input hidden required aria-hidden="true" onInvalid={event => { event.preventDefault(); show(); }} />}
    {present && createPortal(<div ref={panel} id={popupId} role="dialog" aria-label={"Choose " + label.toLowerCase()}
      className="schedule-datetime-popover" style={position} data-compact={compact || undefined} data-state={open ? "open" : "closing"}
      inert={open ? undefined : true} aria-hidden={!open || undefined} onKeyDown={event => {
        if (event.key !== "Tab") return;
        const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]),input:not(:disabled)') ?? []);
        const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
        if (event.target === edge) { dismiss(); trigger.current?.focus({ preventScroll: true }); }
      }}>
      <div className="schedule-datetime-month">
        <button type="button" aria-label="Previous month" disabled={cursor.getFullYear() === 1 && cursor.getMonth() === 0}
          onClick={() => move(shiftMonth(cursor, -1))}><span style={{ display: "flex", transform: "rotate(180deg)" }}><Icon name="chevronRight" size={16} /></span></button>
        <strong id={generated + "-month"} aria-live="polite">{monthFormat.format(cursor)}</strong>
        <button type="button" aria-label="Next month" disabled={cursor.getFullYear() === 9999 && cursor.getMonth() === 11}
          onClick={() => move(shiftMonth(cursor, 1))}><Icon name="chevronRight" size={16} /></button>
      </div>
      <div className="schedule-datetime-grid" role="grid" aria-labelledby={generated + "-month"}>
        <div className="schedule-datetime-week" role="row">
          {Array.from({ length: 7 }, (_, index) => <span key={index} className="schedule-datetime-weekday" role="columnheader">{weekdayFormat.format(shiftDay(start, index))}</span>)}
        </div>
        {Array.from({ length: 6 }, (_, week) => <div className="schedule-datetime-week" role="row" key={week}>
          {Array.from({ length: 7 }, (_, weekday) => {
            const date = shiftDay(start, week * 7 + weekday), key = dayKey(date);
            return <div role="gridcell" aria-selected={key === selectedKey} key={key}>
              <button type="button" className="schedule-datetime-day" data-outside={date.getMonth() !== cursor.getMonth() || undefined}
                data-selected={key === selectedKey || undefined} aria-current={key === today ? "date" : undefined}
                aria-label={dayFormat.format(date)} tabIndex={key === focusedKey ? 0 : -1} disabled={date.getFullYear() < 1 || date.getFullYear() > 9999}
                onKeyDown={navigateDay} onClick={() => select(date)}>{date.getDate()}</button>
            </div>;
          })}
        </div>)}
      </div>
      <div className="schedule-datetime-controls">
        {!dateOnly && <div className="schedule-datetime-time">
          <Icon name="clock" size={16} /><label htmlFor={generated + "-clock"}>Time <small aria-hidden="true">24h</small></label>
          <input ref={timeInput} id={generated + "-clock"} className="schedule-datetime-clock" type="text" inputMode="numeric"
            autoComplete="off" spellCheck={false} placeholder="HH:mm" value={clock} aria-invalid={timeError ? true : undefined}
            aria-describedby={timeError ? generated + "-time-error" : undefined} onChange={event => { setClock(event.target.value); setTimeError(""); }}
            onBlur={() => { const formatted = readTime(clock); if (formatted) setClock(formatted); }}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); } }} />
        </div>}
        {timeError && <p className="schedule-datetime-error" role="alert" id={generated + "-time-error"}>{timeError}</p>}
        <div className="schedule-datetime-actions">
          <button type="button" onClick={() => select(new Date(today + "T12:00"))}>Today</button>
          <button type="button" onClick={() => finish("")}>Clear</button>
          <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" data-primary onClick={commit}>Done</button>
        </div>
      </div>
    </div>, scope)}
  </div>;
}
