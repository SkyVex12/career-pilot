import { Children, forwardRef, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { cx } from "./Button";
import { useHoverMenu } from "./useHoverMenu";
import { useMotionPresence } from "./MotionDisclosure";
import { announceOverlayMenu, onOtherOverlayMenu } from "../overlayPopover";
import { Icon } from "./Icon";

type Option = { value: string; label: string; disabled: boolean; group?: string; direction?: string; language?: string; keywords?: string };
function text(node: ReactNode): string {
  return Children.toArray(node).map(child => isValidElement<{ children?: ReactNode }>(child) ? text(child.props.children) : String(child)).join("");
}
function optionsFrom(children: ReactNode, group?: string, disabled = false): Option[] {
  return Children.toArray(children).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode; value?: string; label?: string; disabled?: boolean; dir?: string; lang?: string; "data-search"?: string }>(child)) return [];
    const props = child.props;
    if (child.type === "option") return [{ value: String(props.value ?? text(props.children)), label: props.label ?? text(props.children), disabled: disabled || !!props.disabled, group, direction: props.dir, language: props.lang, keywords: props["data-search"] }];
    return optionsFrom(props.children, child.type === "optgroup" ? props.label : group, disabled || !!props.disabled);
  });
}

function searchText(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase().trim();
}

/** A popup is portaled after the page, so Tab must resume at its trigger's position. */
function advanceFocus(trigger: HTMLElement | null, backwards: boolean) {
  if (!trigger) return;
  const scope = trigger.closest(".ui-dialog") ?? document.body;
  const controls = [...scope.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')].filter(element => {
    if (element.tabIndex < 0 || element.matches(":disabled") || element.closest('[hidden], [inert], [aria-hidden="true"], .ui-select-searchable')) return false;
    const closed = element.closest("details:not([open])");
    if (closed && closed.querySelector("summary") !== element) return false;
    for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
  const next = controls[controls.indexOf(trigger) + (backwards ? -1 : 1)];
  (next ?? trigger).focus({ preventScroll: true });
}

/** A themed select; searchLabel opts into an editable search popup for large catalogs.
 * A hidden native select preserves form values and the existing change-event API. */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { displayValue?: ReactNode; renderOption?: (value: string, label: string) => ReactNode; searchLabel?: string; searchNote?: { text: string; describesSelection?: boolean }; searchPlaceholder?: string; fieldSearchPlaceholder?: string; pinnedValue?: string; openOnHover?: boolean; popupMinWidth?: number; popupMaxHeight?: number; popupClassName?: string }>(function Select(props, forwardedRef) {
  const { children, className, value, defaultValue, disabled, id, onChange, displayValue, renderOption, searchLabel, searchNote, searchPlaceholder, fieldSearchPlaceholder, pinnedValue, openOnHover = false, popupMinWidth = 160, popupMaxHeight, popupClassName, ...rest } = props;
  const generated = useId();
  const listId = `${generated}-options`;
  const noteId = `${generated}-search-note`;
  const native = useRef<HTMLSelectElement | null>(null);
  const trigger = useRef<HTMLInputElement | HTMLButtonElement | null>(null);
  const bindTrigger = (element: HTMLButtonElement | HTMLInputElement | null) => { trigger.current = element; };
  const popup = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [openMode, setOpenMode] = useState<"hover" | "active" | null>(null);
  const open = openMode !== null;
  const present = useMotionPresence(open);
  const [active, setActive] = useState(0);
  const [local, setLocal] = useState(defaultValue);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0, maxHeight: 0 });
  const search = useRef({ value: "", at: 0 });
  const options = optionsFrom(children);
  const selected = options.findIndex(o => o.value === String(value ?? local ?? options[0]?.value));
  const enabled = options.map((o, i) => o.disabled ? -1 : i).filter(i => i >= 0);
  const matchesQuery = (option: Option, input: string) => {
    const queryText = searchText(input);
    if (!fieldSearchPlaceholder) return searchText(`${option.label} ${option.value} ${option.group ?? ""} ${option.keywords ?? ""}`).includes(queryText);
    const label = searchText(option.label);
    return queryText.split(/\s+/).every(word => label.includes(word));
  };
  const visible = options.map((option, index) => ({ option, index })).filter(({ option }) =>
    (!fieldSearchPlaceholder && !searchLabel) || option.value === pinnedValue || matchesQuery(option, query));
  const matching = visible.filter(({ option }) => !option.disabled).map(({ index }) => index);
  const hover = useHoverMenu({
    onOpen: () => { if (!open) show(false, "hover"); },
    onClose: () => { if (openMode === "hover") setOpenMode(null); },
  }, openOnHover && !disabled);
  const hoverEvents = openOnHover && !disabled ? { onPointerEnter: hover.onPointerEnter, onPointerLeave: hover.onPointerLeave } : {};
  const close = () => { hover.cancel(); setOpenMode(null); };
  useEffect(() => {
    if (openOnHover && trigger.current) return onOtherOverlayMenu(trigger.current, () => {
      hover.cancel();
      setOpenMode(null);
    });
  }, [openOnHover, hover.cancel]);
  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled || !native.current) return;
    native.current.value = option.value;
    setLocal(option.value);
    native.current.dispatchEvent(new Event("change", { bubbles: true }));
    close();
    trigger.current?.focus({ preventScroll: true });
  };
  const show = (last = false, mode: "active" | "hover" = "active") => {
    if (disabled || !enabled.length) return;
    if (openOnHover && trigger.current) announceOverlayMenu(trigger.current);
    setQuery("");
    setActive(last ? enabled[enabled.length - 1] : enabled.includes(selected) ? selected : enabled[0]);
    hover.cancel();
    setOpenMode(mode);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const boundary = trigger.current?.closest<HTMLElement>("[data-select-boundary]");
    let anchor: DOMRect | undefined;
    const fit = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      anchor = rect;
      const gap = 4, edge = 8;
      const bounds = boundary?.getBoundingClientRect();
      const topEdge = Math.max(0, bounds?.top ?? 0) + edge;
      const bottomEdge = Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight) - edge;
      const below = bottomEdge - rect.bottom - gap;
      const above = rect.top - gap - topEdge;
      // A short call overlay can have less than one result row left above or below
      // the search box. Use its viewport for the picker and return to the trigger.
      if (searchLabel && Math.max(above, below) < 160 && trigger.current?.closest(".ov-menu")) {
        setPosition({ left: edge, top: edge, width: window.innerWidth - 2 * edge, maxHeight: window.innerHeight - 2 * edge });
        return;
      }
      const up = below < Math.min(240, options.length * 32 + (searchLabel ? 76 : 8)) && above > below;
      const maxHeight = Math.max(0, Math.min(popupMaxHeight ?? (searchLabel ? 340 : 280), up ? above : below));
      const height = Math.min(popup.current ? popup.current.scrollHeight + 2 : maxHeight, maxHeight);
      const width = Math.min(Math.max(rect.width, popupMinWidth), window.innerWidth - edge * 2);
      const dialog = trigger.current?.closest<HTMLElement>(".ui-dialog");
      const origin = dialog?.getBoundingClientRect();
      setPosition({ left: Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge)) - (origin ? origin.left + dialog!.clientLeft : 0), top: (up ? Math.max(topEdge, rect.top - gap - height) : rect.bottom + gap) - (origin ? origin.top + dialog!.clientTop : 0), width, maxHeight });
    };
    fit();
    const observer = new ResizeObserver(fit);
    if (trigger.current) observer.observe(trigger.current);
    if (popup.current) observer.observe(popup.current);
    if (boundary) observer.observe(boundary);
    window.addEventListener("resize", fit);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".ov-reading-menu") && target.contains(trigger.current)) { fit(); return; }
      if (target !== window && !(target instanceof Node && target.contains(trigger.current))) return;
      const rect = trigger.current?.getBoundingClientRect();
      // Scrolling the trigger into view can queue a scroll event that arrives after the click.
      if (rect && anchor && rect.top === anchor.top && rect.left === anchor.left) return;
      // A collapsing form can keep moving its scrollport after the user reopens the picker.
      const bounds = boundary?.getBoundingClientRect();
      if (rect && bounds && rect.bottom > bounds.top && rect.top < bounds.bottom) {
        fit();
        return;
      }
      close();
    };
    const outside = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) close();
    };
    const blur = () => close();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", blur);
    document.addEventListener("pointerdown", outside);
    return () => {
      observer.disconnect(); window.removeEventListener("resize", fit);
      window.removeEventListener("scroll", onScroll, true); window.removeEventListener("blur", blur);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, options.length, searchLabel, popupMinWidth, popupMaxHeight]);
  useEffect(() => { if (disabled) close(); }, [disabled]);
  useEffect(() => { if (openMode === "active" && searchLabel) searchInput.current?.focus({ preventScroll: true }); }, [openMode, searchLabel]);
  useEffect(() => {
    if (openMode !== "hover") return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { hover.cancel(); setOpenMode(null); }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [openMode, hover.cancel]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);

  // Multi-select/list controls retain their native semantics.
  if (props.multiple || (props.size ?? 0) > 1) return <select {...rest} value={value} defaultValue={defaultValue} disabled={disabled} id={id} onChange={onChange} ref={forwardedRef} className={cx("ui-input", className)}>{children}</select>;
  const renderLabel = (option: Option) => renderOption ? renderOption(option.value, option.label) : option.label;
  const optionRows = visible.map(({ option, index }, at) => <div key={`${option.value}-${index}`}>
    {option.group && option.group !== visible[at - 1]?.option.group && <div className="ui-select-group">{option.group}</div>}
    <div id={`${listId}-${index}`} role="option" aria-selected={index === selected} aria-disabled={option.disabled || undefined}
      className={cx("ui-select-option", active === index && "is-active")} onPointerMove={() => !option.disabled && setActive(index)}
      onClick={() => choose(index)}><bdi dir={option.direction ?? "auto"} lang={option.language}>{renderLabel(option)}</bdi><span aria-hidden="true">{index === selected ? "✓" : ""}</span></div>
  </div>);
  return <span className={cx("ui-select-wrap", className)}>
    <select {...rest} ref={element => {
      native.current = element;
      if (typeof forwardedRef === "function") forwardedRef(element);
      else if (forwardedRef) forwardedRef.current = element;
    }} hidden aria-hidden="true" tabIndex={-1} disabled={disabled} value={value} defaultValue={defaultValue} onChange={onChange}
      onInvalid={e => { e.preventDefault(); trigger.current?.focus(); props.onInvalid?.(e); }}>{children}</select>
    {fieldSearchPlaceholder ? <span className="rd-picker-field"><Icon name="search" size={16} />
      <input ref={bindTrigger} id={id} type="text" role="combobox" className="ui-input" disabled={disabled}
        autoComplete="off" spellCheck={false} placeholder={fieldSearchPlaceholder} value={open ? query : options[selected]?.label ?? ""}
        aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]} aria-describedby={props["aria-describedby"]}
        aria-expanded={open} aria-autocomplete="list" aria-controls={open ? listId : undefined}
        aria-activedescendant={open && matching.includes(active) ? `${listId}-${active}` : undefined}
        title={open ? undefined : options[selected]?.label} onFocus={e => e.currentTarget.select()}
        onClick={() => { if (!open) show(); }} onBlur={close}
        onChange={e => {
          const input = e.currentTarget.value;
          if (!open) show();
          setQuery(input);
          const first = options.findIndex(option => !option.disabled && option.value !== pinnedValue && matchesQuery(option, input));
          setActive(first >= 0 ? first : options.findIndex(option => !option.disabled && option.value === pinnedValue));
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Tab") { close(); return; }
          if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); close(); return; }
          if (e.key === "Enter") { e.preventDefault(); if (!open) show(); else if (matching.includes(active)) choose(active); return; }
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          if (!open) { show(e.key === "ArrowUp"); return; }
          if (matching.length) setActive(matching[(matching.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1) + matching.length) % matching.length]);
        }} /></span> : <button ref={bindTrigger} id={id} type="button" value={options[selected]?.value ?? ""} role={searchLabel ? undefined : "combobox"} className="ui-input ui-select" disabled={disabled}
      aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]} aria-describedby={[props["aria-describedby"], searchLabel ? `${generated}-selected` : undefined, searchNote?.describesSelection ? noteId : undefined].filter(Boolean).join(" ") || undefined}
      aria-invalid={props["aria-invalid"]} aria-required={searchLabel ? undefined : props.required} aria-expanded={open} aria-haspopup={searchLabel ? "dialog" : "listbox"}
      aria-controls={open ? searchLabel ? `${generated}-popup` : listId : undefined} aria-activedescendant={open && !searchLabel ? `${listId}-${active}` : undefined}
      {...hoverEvents} title={props.title ?? options[selected]?.label} onClick={() => openMode === "active" ? close() : show()}
      onBlur={event => { if (!searchLabel || !popup.current?.contains(event.relatedTarget)) close(); }} onKeyDown={event => {
        const { key } = event;
        if (key === "Escape") {
          if (open) { event.preventDefault(); event.stopPropagation(); close(); }
          return;
        }
        if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(key)) {
          event.preventDefault();
          if (!open || openMode === "hover") { show(key === "End"); return; }
          if (key === "Enter" || key === " ") { choose(active); return; }
          const at = enabled.indexOf(active);
          const next = key === "Home" ? enabled[0] : key === "End" ? enabled[enabled.length - 1] : enabled[(at + (key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length];
          if (next != null) setActive(next);
        } else if (key === "Tab") close();
        else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (searchLabel) {
            event.preventDefault(); show(); setQuery(key);
            setActive(options.findIndex(option => !option.disabled && matchesQuery(option, key)));
            return;
          }
          const now = Date.now();
          search.current = { value: now - search.current.at < 700 ? search.current.value + key : key, at: now };
          const query = search.current.value.toLocaleLowerCase();
          const index = enabled.find(i => options[i].label.toLocaleLowerCase().startsWith(query));
          if (index != null) { if (open) setActive(index); else choose(index); }
        }
      }}><span id={searchLabel ? `${generated}-selected` : undefined}><bdi dir={options[selected]?.direction ?? "auto"} lang={options[selected]?.language}>{displayValue ?? (options[selected] ? renderLabel(options[selected]) : "Choose…")}</bdi></span></button>}
    {!present && searchNote?.describesSelection && <span id={noteId} hidden>{searchNote.text}</span>}
    {present && createPortal(<div ref={popup} id={searchLabel ? `${generated}-popup` : listId} role={searchLabel ? "dialog" : "listbox"} aria-label={props["aria-label"]}
      data-rd-open={open} inert={!open || undefined} aria-hidden={!open || undefined}
      {...hoverEvents}
      aria-labelledby={props["aria-label"] ? undefined : id} className={cx("ui-select-menu", searchLabel && "ui-select-searchable", popupClassName)} style={position}
      onBlur={event => { if (searchLabel && !popup.current?.contains(event.relatedTarget) && !trigger.current?.contains(event.relatedTarget)) close(); }}
      onPointerDown={e => { if ((e.target as Element).closest('[role="option"]')) e.preventDefault(); }}>
      {searchLabel ? <>
        <div className="ui-select-search"><input ref={searchInput} type="text" role="combobox" className="ui-input" value={query}
          onFocus={() => { if (openMode === "hover") setOpenMode("active"); }}
          aria-describedby={searchNote ? noteId : undefined}
          aria-label={searchLabel} placeholder={searchPlaceholder ?? searchLabel} aria-expanded={open} aria-autocomplete="list" aria-controls={listId}
          aria-activedescendant={open && matching.includes(active) ? `${listId}-${active}` : undefined} autoComplete="off" autoCorrect="off" spellCheck={false}
          onChange={event => {
            const next = event.target.value; setQuery(next);
            setActive(options.findIndex(option => !option.disabled && matchesQuery(option, next)));
          }} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); trigger.current?.focus({ preventScroll: true }); }
            else if (event.key === "Enter") { event.preventDefault(); if (matching.includes(active)) choose(active); }
            else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const at = matching.indexOf(active);
              const next = matching[(at + (event.key === "ArrowDown" ? 1 : -1) + matching.length) % matching.length];
              if (next != null) setActive(next);
            } else if (event.key === "Tab") {
              event.preventDefault(); advanceFocus(trigger.current, event.shiftKey); close();
            }
          }} /></div>
        {searchNote && <p id={noteId} className="ui-select-search-note">{searchNote.text}</p>}
        <div id={listId} role="listbox" aria-label={props["aria-label"]} aria-labelledby={props["aria-label"] ? undefined : id} className="ui-select-results">{optionRows}</div>
        <p className={searchNote && visible.length ? "ui-visually-hidden" : "ui-select-result-count"} role="status">{visible.length ? `${visible.length} ${visible.length === 1 ? "result" : "results"}` : "No matches. Try another name or language code."}</p>
      </> : optionRows}
    </div>, trigger.current?.closest(".ui-dialog") ?? document.fullscreenElement ?? document.body)}
  </span>;
});
