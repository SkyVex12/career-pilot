import { useLayoutEffect, useRef, useState } from "react";

type Axis = "horizontal" | "vertical";
type Metrics = { axis: Axis; extent: number; size: number; min: number; max: number };
type PaneLayout = { side: "before" | "after"; initialAxis: Axis; minPixels: number; remainder?: string };
const conversation = ":scope > :is(.ov-conversation-workarea, .ov-shared-screen-panel, .mock-body):not([hidden])";
const projectFeed = ":scope > .project-chat-feed";
const layouts = {
  transcript: { side: "before", initialAxis: "vertical", minPixels: 70 },
  notes: { side: "before", initialAxis: "horizontal", minPixels: 42, remainder: conversation },
  "note-list": { side: "before", initialAxis: "vertical", minPixels: 70 },
  project: { side: "after", initialAxis: "vertical", minPixels: 200 },
  "project-input": { side: "after", initialAxis: "horizontal", minPixels: 80, remainder: projectFeed },
  messages: { side: "after", initialAxis: "horizontal", minPixels: 44, remainder: conversation },
  composer: { side: "after", initialAxis: "horizontal", minPixels: 48, remainder: conversation },
  pinned: { side: "after", initialAxis: "horizontal", minPixels: 50 },
} satisfies Record<string, PaneLayout>;
type Pane = keyof typeof layouts;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const preferenceKey = (pane: Pane, axis: Axis) => `copilot.overlay.${pane}.${axis}`;

function measure(handle: HTMLDivElement | null, pane: Pane): Metrics | null {
  const container = handle?.parentElement;
  const layout: PaneLayout = layouts[pane];
  const target = layout.side === "after" ? handle?.nextElementSibling : handle?.previousElementSibling;
  if (!container || !target) return null;
  const stacked = getComputedStyle(container).flexDirection.startsWith("column");
  const dimension = stacked ? "height" : "width";
  const extent = container.getBoundingClientRect()[dimension];
  if (!extent) return null;
  const size = target.getBoundingClientRect()[dimension];
  let max = layout.remainder ? 62 : 85;
  const remainder = layout.remainder && container.querySelector(layout.remainder);
  if (remainder) {
    const available = size + remainder.getBoundingClientRect()[dimension];
    const reserve = Math.min(70, available / 2);
    max = Math.min(max, Math.floor(100 * (available - reserve) / extent));
  }
  if (pane === "project") {
    const minConversation = Math.min(layout.minPixels, extent / 2);
    max = getComputedStyle(target).position === "absolute" ? 100 : Math.floor(100 * (extent - minConversation) / extent);
  }
  const minimum = 100 * layout.minPixels / extent;
  const min = Math.min(max, Math.ceil(pane === "notes" || pane === "transcript" ? clamp(minimum, 10, 25) : minimum));
  return {
    axis: stacked ? "horizontal" : "vertical", extent, size, min, max,
  };
}

function savePreference(pane: Pane, axis: Axis, percent: number) {
  try { localStorage.setItem(preferenceKey(pane, axis), String(percent)); } catch { /* Keep the size for this window. */ }
}

/** Resize a pane along its container's layout axis, including stacked narrow windows. */
export function PaneDivider({ pane, label }: { pane: Pane; label: string }) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; origin: number; start: number; axis: Axis; percent?: number } | null>(null);
  const layout: PaneLayout = layouts[pane];
  const [state, setState] = useState({ axis: layout.initialAxis, value: 30, min: 10, max: 85 });
  const direction = layout.side === "after" ? -1 : 1;
  const variable = `--ov-${pane}-size`;

  function setSize(m: Metrics, percent: number) {
    const value = clamp(percent, m.min, m.max);
    handle.current?.parentElement?.style.setProperty(variable, value + "%");
    setState({ axis: m.axis, value: Math.round(value), min: m.min, max: m.max });
    return value;
  }

  function finishDrag(pointer: number) {
    const active = drag.current;
    if (!active || active.pointer !== pointer) return;
    if (active.percent !== undefined) savePreference(pane, active.axis, active.percent);
    drag.current = null;
    handle.current?.removeAttribute("data-pane-resizing");
  }

  useLayoutEffect(() => {
    const parent = handle.current?.parentElement;
    if (!parent) return;
    function refresh() {
      const m = measure(handle.current, pane);
      if (!m || !parent) return;
      const active = drag.current;
      if (active) {
        if (active.axis === m.axis) return;
        finishDrag(active.pointer);
        if (handle.current?.hasPointerCapture(active.pointer)) handle.current.releasePointerCapture(active.pointer);
      }
      let saved = NaN;
      try { saved = Number.parseFloat(localStorage.getItem(preferenceKey(pane, m.axis)) ?? ""); } catch { /* Use the layout default. */ }
      if (Number.isFinite(saved)) {
        setSize(m, saved);
        return;
      }
      parent.style.removeProperty(variable);
      const defaults = measure(handle.current, pane) ?? m;
      const percent = 100 * defaults.size / defaults.extent;
      if (percent < defaults.min || percent > defaults.max) setSize(defaults, percent);
      else setState({ axis: defaults.axis, value: Math.round(percent), min: defaults.min, max: defaults.max });
    }
    refresh();
    // Sibling dividers can share one flexible pane. Apply changes after layout
    // so one observer's writes do not interrupt another observer's delivery.
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => { frame = undefined; refresh(); });
    });
    observer.observe(parent);
    if (layout.remainder) parent.querySelectorAll(layout.remainder).forEach(area => observer.observe(area));
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      parent.style.removeProperty(variable);
    };
  }, [pane, layout, variable]);

  return <div ref={handle} className={`ov-divider ov-divider-${pane}`} role="separator" tabIndex={0}
    aria-label={label} aria-orientation={state.axis} aria-valuemin={state.min} aria-valuemax={state.max}
    aria-valuenow={state.value} aria-valuetext={state.value + "%"}
    onPointerDown={e => {
      if (e.button !== 0 || drag.current) return;
      const m = measure(handle.current, pane);
      if (!m) return;
      e.preventDefault();
      e.currentTarget.focus();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.setAttribute("data-pane-resizing", "");
      drag.current = { pointer: e.pointerId, origin: m.axis === "horizontal" ? e.clientY : e.clientX, start: m.size, axis: m.axis };
    }}
    onPointerMove={e => {
      const active = drag.current;
      if (!active || active.pointer !== e.pointerId) return;
      const m = measure(handle.current, pane);
      if (!m || active.axis !== m.axis) return;
      const position = active.axis === "horizontal" ? e.clientY : e.clientX;
      active.percent = setSize(m, 100 * (active.start + direction * (position - active.origin)) / m.extent);
    }}
    onPointerUp={e => finishDrag(e.pointerId)}
    onPointerCancel={e => finishDrag(e.pointerId)}
    onLostPointerCapture={e => finishDrag(e.pointerId)}
    onKeyDown={e => {
      const m = measure(handle.current, pane);
      if (!m) return;
      const [smaller, larger] = m.axis === "horizontal" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
      const size = 100 * m.size / m.extent;
      const next = e.key === "Home" ? m.min : e.key === "End" ? m.max : e.key === smaller ? size - 5 * direction : e.key === larger ? size + 5 * direction : null;
      if (next === null) return;
      e.preventDefault();
      savePreference(pane, m.axis, setSize(m, next));
    }}
  />;
}
