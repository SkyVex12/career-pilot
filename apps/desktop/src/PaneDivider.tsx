import { useLayoutEffect, useRef, useState } from "react";

type Axis = "horizontal" | "vertical";
type Pane = "notes" | "transcript";
type Metrics = { axis: Axis; extent: number; size: number; min: number; max: number };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const preferenceKey = (pane: Pane, axis: Axis) => `copilot.overlay.${pane}.${axis}`;
const workAreas = ":scope > :is(.ov-conversation-workarea, .ov-shared-screen-panel, .mock-body)";

function measure(handle: HTMLDivElement | null, pane: Pane): Metrics | null {
  const container = handle?.parentElement;
  const previous = handle?.previousElementSibling;
  if (!container || !previous) return null;
  const stacked = getComputedStyle(container).flexDirection.startsWith("column");
  const dimension = stacked ? "height" : "width";
  const extent = container.getBoundingClientRect()[dimension];
  if (!extent) return null;
  const size = previous.getBoundingClientRect()[dimension];
  let max = pane === "notes" ? 62 : 85;
  if (pane === "notes") {
    const workArea = container.querySelector(workAreas + ":not([hidden])");
    if (workArea) {
      const available = size + workArea.getBoundingClientRect().height;
      const reserve = Math.min(70, available / 2);
      max = Math.min(max, Math.floor(100 * (available - reserve) / extent));
    }
  }
  const min = Math.min(max, Math.ceil(clamp(100 * (pane === "notes" ? 42 : 70) / extent, 10, 25)));
  return {
    axis: stacked ? "horizontal" : "vertical", extent, size, min, max,
  };
}

function savePreference(pane: Pane, axis: Axis, percent: number) {
  try { localStorage.setItem(preferenceKey(pane, axis), String(percent)); } catch { /* Keep the size for this window. */ }
}

/** Resize the preceding pane along the container's flex axis, including stacked narrow windows. */
export function PaneDivider({ pane, label }: { pane: Pane; label: string }) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; origin: number; start: number; axis: Axis; percent?: number } | null>(null);
  const [state, setState] = useState({ axis: (pane === "notes" ? "horizontal" : "vertical") as Axis, value: 30, min: 10, max: 85 });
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
    const observer = new ResizeObserver(refresh);
    observer.observe(parent);
    if (pane === "notes") parent.querySelectorAll(workAreas).forEach(area => observer.observe(area));
    return () => { observer.disconnect(); parent.style.removeProperty(variable); };
  }, [pane]);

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
      drag.current = { pointer: e.pointerId, origin: m.axis === "horizontal" ? e.clientY : e.clientX, start: m.size, axis: m.axis };
    }}
    onPointerMove={e => {
      const active = drag.current;
      if (!active || active.pointer !== e.pointerId) return;
      const m = measure(handle.current, pane);
      if (!m || active.axis !== m.axis) return;
      const position = active.axis === "horizontal" ? e.clientY : e.clientX;
      active.percent = setSize(m, 100 * (active.start + position - active.origin) / m.extent);
    }}
    onPointerUp={e => finishDrag(e.pointerId)}
    onPointerCancel={e => finishDrag(e.pointerId)}
    onLostPointerCapture={e => finishDrag(e.pointerId)}
    onKeyDown={e => {
      const m = measure(handle.current, pane);
      if (!m) return;
      const [smaller, larger] = m.axis === "horizontal" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
      const size = 100 * m.size / m.extent;
      const next = e.key === "Home" ? m.min : e.key === "End" ? m.max : e.key === smaller ? size - 5 : e.key === larger ? size + 5 : null;
      if (next === null) return;
      e.preventDefault();
      savePreference(pane, m.axis, setSize(m, next));
    }}
  />;
}
