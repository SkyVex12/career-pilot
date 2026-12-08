// Choice controls: segmented control (a radio group), tabs (Radix), switch, and the menu.
import * as RadixTabs from "@radix-ui/react-tabs";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useOverlayPopover } from "../overlayPopover";
import { useMotionPresence } from "./MotionDisclosure";
import { cx } from "./Button";
import { HelpTip } from "./Feedback";

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
  size = "md",
  disabled,
  equal = false,
}: {
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (v: T) => void;
  /** The group's accessible name. */
  label: string;
  size?: "sm" | "md";
  disabled?: boolean;
  /** Fill the available width with equal-sized choices. */
  equal?: boolean;
}) {
  const name = useId();
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  return (
    <div className={cx("ui-segmented", `ui-segmented-${size}`, equal && "ui-segmented-equal")} role="radiogroup" aria-label={label}>
      {options.map(([v, text], i) => (
        <label key={v} className={cx("ui-segment", value === v && "is-on", disabled && "is-disabled")}>
          <input
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="radio"
            name={name}
            value={v}
            checked={value === v}
            disabled={disabled}
            onChange={() => onChange(v)}
          />
          <span>{text}</span>
        </label>
      ))}
    </div>
  );
}

export interface TabItem {
  value: string;
  label: ReactNode;
  count?: number;
  content: ReactNode;
}

/** Page tabs: a tablist with arrow keys; panels render when chosen. */
export function Tabs({
  items,
  value,
  onChange,
  label,
  variant = "underline",
}: {
  items: TabItem[];
  value: string;
  onChange: (v: string) => void;
  label: string;
  variant?: "underline" | "pill";
}) {
  return (
    <RadixTabs.Root value={value} onValueChange={onChange} className="ui-tabs">
      <RadixTabs.List aria-label={label} className={cx("ui-tablist", `ui-tablist-${variant}`)}>
        {items.map((t) => (
          <RadixTabs.Trigger key={t.value} value={t.value} className="ui-tab">
            {t.label}
            {t.count != null && t.count > 0 && <span className="ui-tab-count">{t.count}</span>}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {items.map((t) => (
        <RadixTabs.Content key={t.value} value={t.value} className="ui-tabpanel">
          {t.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  shortcut,
  shortcutAction,
  hint,
  hintMode = "inline",
  disabled,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  label: ReactNode;
  shortcut?: string;
  shortcutAction?: string;
  hint?: ReactNode;
  hintMode?: "inline" | "tooltip";
  disabled?: boolean;
}) {
  const id = useId();
  const help = hint && hintMode === "tooltip";
  const heading = <span className="ui-switch-label" id={`${id}-label`}>{label}</span>;
  const description = [shortcut && `${id}-shortcut`, hint && `${id}-hint`].filter(Boolean).join(" ");
  return (
    <div className="ui-switch-row">
      <div className="ui-switch-text">
        {shortcut ? (
          <span className="rd-switch-heading">
            {heading}
            <kbd id={`${id}-shortcut`} title={shortcutAction}>
              {shortcutAction && <span className="ui-visually-hidden">{shortcutAction} </span>}{shortcut}
            </kbd>
            {help && <HelpTip label={label}>{hint}</HelpTip>}
          </span>
        ) : help ? <span className="ui-field-heading">{heading}<HelpTip label={label}>{hint}</HelpTip></span> : heading}
        {hint && (
          <span className={help ? "ui-visually-hidden" : "ui-field-hint"} id={`${id}-hint`}>
            {hint}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={description || undefined}
        disabled={disabled}
        className={cx("ui-switch", checked && "is-on")}
        onClick={() => onChange(!checked)}
      >
        <span className="ui-switch-thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

export interface MenuItem {
  label: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  hint?: ReactNode;
}

/** A button that opens a list of actions: arrow keys move, Enter picks, Esc closes and
 * returns focus to the button. */
export function MenuList({ open = true, label, id, items, button, close, align = "end", floating = false, matchButtonWidth = false }: {
  open?: boolean;
  label: string;
  id: string;
  items: (MenuItem | "separator")[];
  button: RefObject<HTMLButtonElement | null>;
  close: () => void;
  align?: "start" | "end";
  floating?: boolean;
  matchButtonWidth?: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const present = useMotionPresence(open);
  const position = useOverlayPopover(open && floating, close, button, list, align, matchButtonWidth);
  const focusItem = (i: number) => {
    const els = list.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)");
    if (!els?.length) return;
    els[(i + els.length) % els.length].focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    if (!floating) { focusItem(0); return; }
    if (position.visibility !== "visible") return;
    const frame = requestAnimationFrame(() => focusItem(0));
    return () => cancelAnimationFrame(frame);
  }, [open, floating, position.visibility]);
  useEffect(() => {
    if (!open || floating) return;
    const onDown = (e: MouseEvent) => {
      if (!list.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, button, close, floating]);

  const onKey = (e: KeyboardEvent) => {
    const els = [...(list.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const at = els.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") (e.preventDefault(), focusItem(at + 1));
    else if (e.key === "ArrowUp") (e.preventDefault(), focusItem(at - 1));
    else if (e.key === "Home") (e.preventDefault(), focusItem(0));
    else if (e.key === "End") (e.preventDefault(), focusItem(-1));
    else if (e.key === "Tab" || e.key === "Escape") {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
      // For Tab, restore focus before the browser advances to the next control.
      close();
      button.current?.focus({ preventScroll: true });
    }
  };
  if (!present) return null;
  const menu = <div ref={list} id={id} role="menu" aria-label={label} onKeyDown={onKey}
    data-rd-open={open} inert={!open || undefined} aria-hidden={!open || undefined}
    className={cx("ui-menu", floating ? "ui-menu-floating" : `ui-menu-${align}`, matchButtonWidth && "ui-menu-button-width")} style={floating ? position : undefined}>
    {items.map((item, index) => item === "separator" ? <div key={index} role="separator" className="ui-menu-sep" /> :
      <button key={index} type="button" role="menuitem" tabIndex={-1} disabled={item.disabled}
        className={cx("ui-menu-item", item.danger && "is-danger")} onClick={() => { close(); item.onSelect(); }}>
        <span>{item.label}</span>
        {item.hint && <span className="ui-menu-hint">{item.hint}</span>}
      </button>)}
  </div>;
  return floating ? createPortal(menu, button.current?.closest(".ui-dialog") ?? document.body) : menu;
}

export function Menu({ label, trigger, items, align = "end", triggerRef }: { label: string; trigger: ReactNode; items: (MenuItem | "separator")[]; align?: "start" | "end"; triggerRef?: RefObject<HTMLButtonElement | null> }) {
  const [open, setOpen] = useState(false);
  const internalButton = useRef<HTMLButtonElement>(null);
  const button = triggerRef ?? internalButton;
  const id = useId();
  return (
    <span className="ui-menu-wrap">
      <button
        ref={button}
        type="button"
        className="ui-icon-btn ui-icon-btn-md ui-icon-btn-ghost"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span aria-hidden="true">{trigger}</span>
      </button>
      <MenuList open={open} id={id} label={label} align={align} items={items} button={button} close={() => setOpen(false)} />
    </span>
  );
}
