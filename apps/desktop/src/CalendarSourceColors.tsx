import { useEffect, useId, useMemo, useReducer, useState, type CSSProperties } from "react";
import type { CalendarConnection } from "./CalendarConnectionCards";
import type { CalendarEvent } from "./calendarEvents";
import { Button, Dialog, IconButton } from "./ui";
import { MotionDisclosure } from "./ui/MotionDisclosure";

type Identity = { provider: CalendarEvent["provider"]; connection_id: string; calendar_id: string };
type ColorFields = { color?: string; backgroundColor?: string; background_color?: string; hexColor?: string; calendar_color?: string };
type Source = Identity & { name: string; account: string; original?: string };
const choices = {
  Coral: "light-dark(#a14330, #ff9c82)", Blue: "light-dark(#285e9b, #87b7fa)",
  Violet: "light-dark(#7152a0, #c4a8f5)", Teal: "light-dark(#236e67, #71cfc1)",
  Gold: "light-dark(#8c611c, #edbe6d)", Rose: "light-dark(#a53f71, #f0a0c3)",
  Indigo: "light-dark(#4657a3, #a8b4ff)", Green: "light-dark(#476d31, #a0d186)",
};
type Choice = keyof typeof choices;
const names = Object.keys(choices) as Choice[];
const isChoice = (value: unknown): value is Choice => typeof value === "string" && Object.prototype.hasOwnProperty.call(choices, value);
const changed = "coruby:calendar-display-color";
const volatile = new Map<string, string>();

const identity = (source: Identity) => JSON.stringify([source.provider, source.provider === "coruby" ? "" : source.connection_id, source.calendar_id]);
const automaticIndex = (key: string) => Array.from(key).reduce((value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 7) % names.length;
function originalColor(value: ColorFields) {
  return [value.backgroundColor, value.background_color, value.hexColor, value.calendar_color, value.color]
    .find(color => typeof color === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color));
}
function read(key: string) {
  try { return localStorage.getItem(key) ?? volatile.get(key); } catch { return volatile.get(key); }
}
function write(key: string, value: string) {
  volatile.set(key, value);
  try { localStorage.setItem(key, value); } catch { /* A restricted window can still use this selection. */ }
}

export function useCalendarSourceColors(owner: string | undefined, connections: CalendarConnection[]) {
  const [revision, update] = useReducer(n => n + 1, 0);
  const prefix = owner ? "coruby.calendar.colors.v1:" + JSON.stringify(owner) + ":" : null;
  const sources = useMemo(() => {
    const local: Source = { provider:"coruby", connection_id:"", calendar_id:"local", name:"CoRuby Calendar", account:"" };
    const result = new Map([[identity(local), local]]);
    for (const c of connections) {
      if (!c.connection_id || !c.connected) continue;
      for (const calendar of c.calendars) {
        const source: Source = { provider:c.provider, connection_id:c.connection_id, calendar_id:calendar.id, name:calendar.name,
          account:c.account_label || (c.provider === "google" ? "Google Calendar" : "Outlook Calendar"), original:originalColor(calendar as ColorFields) };
        result.set(identity(source), source);
      }
    }
    return result;
  }, [connections]);
  useEffect(() => {
    if (!prefix) return;
    const storage = (e: StorageEvent) => { if (e.key === null || e.key.startsWith(prefix)) update(); };
    const local = (e: Event) => { if ((e as CustomEvent<string>).detail === prefix) update(); };
    window.addEventListener("storage", storage); window.addEventListener(changed, local);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener(changed, local); };
  }, [prefix]);
  const automatic = useMemo(() => {
    const selected = new Map<string, Choice>(), used = new Set<Choice>();
    const keys = [...sources.keys()].sort();
    for (const key of keys) {
      const value = prefix && read(prefix + key + ":auto");
      if (isChoice(value)) { selected.set(key, value); used.add(value); }
    }
    for (const key of keys) {
      if (selected.has(key)) continue;
      const index = automaticIndex(key);
      const color = names.slice(index).concat(names.slice(0, index)).find(name => !used.has(name)) ?? names[index];
      selected.set(key, color); used.add(color);
    }
    return selected;
  }, [sources, prefix]);
  useEffect(() => {
    if (prefix) for (const [key, color] of automatic) {
      if (!isChoice(read(prefix + key + ":auto"))) write(prefix + key + ":auto", color);
    }
  }, [prefix, automatic]);
  const localChoices = useMemo(() => {
    const values = new Map<string, Choice>();
    if (prefix) for (const key of sources.keys()) {
      const choice = read(prefix + key);
      if (isChoice(choice)) values.set(key, choice);
    }
    return values;
  }, [sources, prefix, revision]);
  function choiceFor(source: Identity) {
    const key = identity(source);
    if (sources.has(key)) return localChoices.get(key);
    const value = prefix && read(prefix + key);
    return isChoice(value) ? value : undefined;
  }
  function colorFor(source: Identity & ColorFields) {
    const key = identity(source), choice = choiceFor(source);
    return choice ? choices[choice] : sources.get(key)?.original ?? originalColor(source) ?? choices[automatic.get(key) ?? names[automaticIndex(key)]];
  }
  const setChoice = (source: Identity, value: string) => {
    if (!prefix || (value !== "" && !isChoice(value))) return;
    write(prefix + identity(source), value);
    window.dispatchEvent(new CustomEvent(changed, {detail:prefix}));
  };
  return { sources, colorFor, choiceFor, setChoice, canEdit: Boolean(prefix) };
}
export type CalendarColors = ReturnType<typeof useCalendarSourceColors>;
export function eventColorStyle(color: string): CSSProperties {
  return { "--event-color": color } as CSSProperties;
}
function CalendarColorRow({ source, colors, open, onToggle }: {
  source: Source; colors: CalendarColors; open: boolean; onToggle: () => void;
}) {
  const id = useId();
  const name = [source.name, source.account].filter(Boolean).join(" · ");
  const selected = colors.choiceFor(source) ?? "";
  return <li>
    <button type="button" className="rd-calendar-color-row" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-label={"Color for " + name + ", " + (selected || "Automatic")} onClick={onToggle}>
      <i className="rd-calendar-swatch" aria-hidden="true" style={{ backgroundColor: colors.colorFor(source) }}/>
      <span className="rd-calendar-color-name"><strong>{source.name}</strong>{source.account && <small>{source.account}</small>}</span>
      <span className="rd-calendar-choice">{selected || "Automatic"}</span>
      <i className="rd-calendar-color-caret" aria-hidden="true"/>
    </button>
    <MotionDisclosure id={id} open={open}>
      <fieldset className="rd-calendar-palette" aria-label={"Color for " + name}>
        {(["", ...names] as const).map(choice => {
          const label = choice || "Automatic";
          return <label key={choice} title={label} className="rd-calendar-option">
            <input type="radio" name={id} aria-label={label} checked={choice === selected}
              onChange={() => colors.setChoice(source, choice)}/>
            <span aria-hidden="true" className={choice ? "rd-color-dot" : "rd-color-auto"}
              style={choice ? { backgroundColor: choices[choice] } : undefined}>{choice ? "" : "Auto"}</span>
          </label>;
        })}
      </fieldset>
    </MotionDisclosure>
  </li>;
}

export function CalendarColorsPicker({ colors, events }: { colors: CalendarColors; events: CalendarEvent[] }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  if (!colors.canEdit) return null;
  const sources = new Map(colors.sources);
  for (const event of events) {
    const key = identity(event);
    if (!sources.has(key)) {
      sources.set(key, { ...event, name: event.calendar_name || "Calendar", account: event.account_label,
        original: originalColor(event as ColorFields) });
    }
  }
  function show(next: boolean) {
    setOpen(next);
    if (!next) setActive(null);
  }
  return <>
    <IconButton className="rd-calendar-colors-trigger" label="Calendar colors" aria-haspopup="dialog"
      icon={<span className="rd-palette-icon"><i/><i/><i/></span>} onClick={() => show(true)} />
    <Dialog open={open} onOpenChange={show} title="Calendar colors" size="sm" footer={<Button onClick={() => show(false)}>Done</Button>}>
      <ul className="rd-calendar-color-list">{Array.from(sources, ([key, source]) =>
        <CalendarColorRow key={key} colors={colors} source={source} open={active === key}
          onToggle={() => setActive(value => value === key ? null : key)}/>
      )}</ul>
    </Dialog>
  </>;
}
