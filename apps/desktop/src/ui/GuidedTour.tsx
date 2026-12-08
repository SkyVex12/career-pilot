import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { RubyMark } from "./RubyMark";
import "./guidedTour.css";

type Placement = "top" | "right" | "bottom" | "left";
type Bounds = { left: number; top: number; right: number; bottom: number };
export interface GuidedTourProps {
  anchor: HTMLElement | null;
  paused?: boolean;
  focusOnStart?: boolean;
  section: string;
  title: string;
  body: string;
  hint?: string;
  /** The first step is 1. onNext completes the tour on its last step. */
  current: number;
  total: number;
  placement?: Placement;
  onBack: () => void;
  onNext: () => void;
  onSkip: () => void;
}

const viewportMargin = (height: number) => height <= 320 ? 6 : 12;
const padding = 5;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const opposite: Record<Placement, Placement> = { top: "bottom", bottom: "top", right: "left", left: "right" };

function visibleSpot(anchor: HTMLElement, viewport: Bounds) {
  const rect = anchor.getBoundingClientRect();
  const visible = { ...viewport };
  for (let parent = anchor.parentElement; parent && parent !== anchor.ownerDocument.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
      visible.left = Math.max(visible.left, bounds.left + parent.clientLeft);
      visible.right = Math.min(visible.right, bounds.left + parent.clientLeft + parent.clientWidth);
    }
    if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
      visible.top = Math.max(visible.top, bounds.top + parent.clientTop);
      visible.bottom = Math.min(visible.bottom, bounds.top + parent.clientTop + parent.clientHeight);
    }
  }
  if (!anchor.isConnected || Math.min(rect.right, visible.right) <= Math.max(rect.left, visible.left) ||
      Math.min(rect.bottom, visible.bottom) <= Math.max(rect.top, visible.top)) return null;
  return {
    left: Math.max(visible.left, rect.left - padding), top: Math.max(visible.top, rect.top - padding),
    right: Math.min(visible.right, rect.right + padding), bottom: Math.min(visible.bottom, rect.bottom + padding),
  };
}

function placeCard(spot: Bounds, view: Bounds, width: number, height: number, preferred: Placement) {
  const short = view.bottom - view.top <= 320;
  const margin = viewportMargin(view.bottom - view.top);
  const gap = short ? 8 : 14;
  const room = {
    top: spot.top - view.top - margin - gap, bottom: view.bottom - margin - gap - spot.bottom,
    left: spot.left - view.left - margin - gap, right: view.right - margin - gap - spot.right,
  };
  const vertical = (side: Placement) => side === "bottom" || side === "top";
  const others: Placement[] = vertical(preferred) ? ["right", "left"] : ["bottom", "top"];
  const order = [preferred, opposite[preferred], ...others];
  const fit = order.find(side => room[side] >= (vertical(side) ? height : width));
  // If no side can fit the full card, its body can scroll above the actions.
  const side = fit ?? (room.bottom >= room.top ? "bottom" : "top");
  const viewportHeight = Math.max(1, view.bottom - view.top - 2 * margin);
  const maxHeight = fit ? viewportHeight : Math.min(viewportHeight, Math.max(short ? 60 : 138, room[side]));
  const actualHeight = Math.min(height, maxHeight);
  const centerX = (spot.left + spot.right) / 2;
  const centerY = (spot.top + spot.bottom) / 2;
  const left = clamp(side === "left" ? spot.left - gap - width : side === "right" ? spot.right + gap :
    centerX - width / 2, view.left + margin, view.right - margin - width);
  const top = clamp(side === "top" ? spot.top - gap - actualHeight : side === "bottom" ? spot.bottom + gap :
    centerY - actualHeight / 2, view.top + margin, view.bottom - margin - actualHeight);
  const arrow = vertical(side) ? clamp(centerX - left, 18, width - 18) : clamp(centerY - top, 18, actualHeight - 18);
  const separated = side === "top" ? top + actualHeight <= spot.top - 7 : side === "bottom" ? top >= spot.bottom + 7 :
    side === "left" ? left + width <= spot.left - 7 : left >= spot.right + 7;
  return { left, top, maxHeight, side, arrow, separated };
}

/** Notices can sit above the guide, especially in a 400 × 240 workspace. */
function placeAroundNotices(spot: Bounds, view: Bounds, width: number, height: number, preferred: Placement, notices: DOMRect[]) {
  const place = (available: Bounds) => placeCard(spot, available, width, height, preferred);
  const initial = place(view);
  const overlapping = notices.filter(n => initial.left < n.right && initial.left + width > n.left &&
    initial.top < n.bottom && initial.top + Math.min(height, initial.maxHeight) > n.top);
  if (!overlapping.length) return initial;
  const options = [
    { ...view, bottom: Math.min(view.bottom, ...overlapping.map(n => n.top)) },
    { ...view, right: Math.min(view.right, ...overlapping.map(n => n.left)) },
    { ...view, left: Math.max(view.left, ...overlapping.map(n => n.right)) },
    { ...view, top: Math.max(view.top, ...overlapping.map(n => n.bottom)) },
  ].filter(room => room.right - room.left >= width && room.bottom - room.top >= 66).map(place);
  return options.find(option => option.separated) ?? options[0] ?? initial;
}

export function GuidedTour({ anchor, paused = false, focusOnStart = false, section, title, body, hint, current, total, placement = "bottom", onBack, onNext, onSkip }: GuidedTourProps) {
  const id = useId();
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const [placed, setPlaced] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const focusedInitially = useRef(false);
  const ready = placed && !paused;

  function syncCopyCue() {
    const host = layer.current, text = copy.current;
    if (!host || !text) return;
    const overflow = text.scrollHeight - text.clientHeight;
    text.tabIndex = overflow > 1 ? 0 : -1;
    host.toggleAttribute("data-copy-more", overflow - text.scrollTop > 1);
    host.style.setProperty("--tour-copy-cue-y", text.offsetTop + text.clientHeight - 15 + "px");
  }

  useLayoutEffect(() => {
    const host = layer.current;
    const panel = card.current;
    if (!anchor || !host || !panel || paused || minimized) return;
    const win = anchor.ownerDocument.defaultView!;
    let frame = 0, revealAttempts = 0;
    let tracked = false, layoutChanged = false, manualScroll = false;
    const measure = () => {
      frame = 0;
      const visual = win.visualViewport;
      const left = visual?.offsetLeft ?? 0, top = visual?.offsetTop ?? 0;
      const width = visual?.width ?? (win.document.documentElement.clientWidth || win.innerWidth);
      const height = visual?.height ?? (win.document.documentElement.clientHeight || win.innerHeight);
      const view = { left, top, right: left + width, bottom: top + height };
      if (!anchor.isConnected) return;
      // Leave the title bar, compact page menu and sidebar available throughout the tour.
      const content = anchor.closest(".desktop-workspace")?.querySelector(".workspace-card-body")?.getBoundingClientRect();
      const cardView = content?.width && content.height
        ? { ...view, left: Math.max(view.left, content.left), top: Math.max(view.top, content.top) } : view;
      let spot = visibleSpot(anchor, view);
      // A loading page can replace content above the target and reset a nested scroll position.
      if (!spot && tracked && !manualScroll && layoutChanged && revealAttempts < 3 && anchor.isConnected && anchor.getClientRects().length) {
        ++revealAttempts;
        anchor.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        spot = visibleSpot(anchor, view);
      }
      layoutChanged = false;
      if (spot) tracked = true;
      const fullWidth = Math.max(1, Math.min(height <= 320 ? 388 : 352, cardView.right - cardView.left - 2 * viewportMargin(height)));
      const setWidth = (width: number) => {
        host.toggleAttribute("data-slim", width < fullWidth);
        host.style.setProperty("--tour-card-width", width + "px");
        const bounds = panel.getBoundingClientRect();
        const clipped = copy.current ? Math.max(0, copy.current.scrollHeight - copy.current.clientHeight) : 0;
        return { width: bounds.width, height: bounds.height, fullHeight: bounds.height + clipped };
      };
      let box = setWidth(fullWidth);
      host.toggleAttribute("data-offscreen", !spot);
      if (!spot) {
        // Keep the controls available when the user scrolls past the highlight.
        const margin = viewportMargin(height);
        host.style.setProperty("--tour-card-x", Math.max(cardView.left + margin, cardView.right - box.width - margin) + "px");
        host.style.setProperty("--tour-card-y", Math.max(cardView.top + margin, cardView.bottom - box.height - margin) + "px");
        host.style.setProperty("--tour-card-height", Math.max(1, cardView.bottom - cardView.top - 2 * margin) + "px");
        host.removeAttribute("data-arrow");
        syncCopyCue();
        setPlaced(true);
        return;
      }
      const notices = Array.from(win.document.querySelectorAll(".ui-floating-notice"), el => el.getBoundingClientRect())
        .filter(rect => rect.width > 0 && rect.height > 0);
      const position = (bounds: Bounds) => placeAroundNotices(bounds, cardView, box.width, box.fullHeight, placement, notices);
      let place = position(spot);
      // A group may fill the entire compact viewport. Highlight one of its actual controls so it remains usable.
      if (!place.separated && height <= 320) {
        const controls = Array.from(anchor.querySelectorAll<HTMLElement>('button, input:not([type=hidden]), [role="tab"], [role="combobox"]'));
        const active = win.document.activeElement;
        if (active instanceof HTMLElement && controls.includes(active)) controls.unshift(active);
        const choices = controls.map(control => visibleSpot(control, view)).filter((bounds): bounds is Bounds => bounds !== null);
        const choose = (options: Bounds[]) => {
          for (const bounds of options) {
            const candidate = position(bounds);
            if (candidate.separated) { spot = bounds; place = candidate; return true; }
          }
          return false;
        };
        if (!choose(choices) && fullWidth > 274) {
          // A short card beside a tab can leave both the tab and a bottom notice accessible.
          box = setWidth(248);
          if (!choose([spot, ...choices])) box = setWidth(fullWidth);
        }
      }
      const radius = Math.min(16, (parseFloat(getComputedStyle(anchor).borderTopLeftRadius) || 4) + padding);
      const values = {
        "--tour-left": spot.left, "--tour-top": spot.top, "--tour-width": spot.right - spot.left,
        "--tour-height": spot.bottom - spot.top, "--tour-radius": radius, "--tour-card-x": place.left,
        "--tour-card-y": place.top, "--tour-card-height": place.maxHeight, "--tour-arrow": place.arrow,
      };
      for (const [key, value] of Object.entries(values)) host.style.setProperty(key, value + "px");
      host.dataset.side = place.side;
      host.toggleAttribute("data-arrow", place.separated);
      syncCopyCue();
      setPlaced(true);
    };
    const schedule = () => { if (!frame) frame = win.requestAnimationFrame(measure); };
    const layout = () => { layoutChanged = true; schedule(); };
    const afterMotion = (event: Event) => {
      if (event.target instanceof Element && !host.contains(event.target)) layout();
    };
    const onUserScroll = (event: Event) => {
      if (event instanceof win.KeyboardEvent && !["PageUp", "PageDown", "Home", "End", "ArrowDown", "ArrowUp", " "].includes(event.key)) return;
      if (event.target instanceof Node && !host.contains(event.target)) manualScroll = true;
    };
    for (const name of ["wheel", "touchmove", "keydown"]) win.addEventListener(name, onUserScroll, { capture: true, passive: true });
    measure();
    schedule();
    // A fixed notice can move when :has() resolves for the new page without changing its size.
    const shifts = typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("layout-shift")
      ? new PerformanceObserver(list => {
        if (list.getEntries().some(entry => (entry as PerformanceEntry & { sources?: { node?: Node }[] }).sources?.some(source =>
          source.node instanceof Element && !host.contains(source.node)))) layout();
      }) : null;
    shifts?.observe({ type: "layout-shift" });
    win.addEventListener("transitionend", afterMotion, true);
    win.addEventListener("animationend", afterMotion, true);
    const resize = new ResizeObserver(layout);
    const mutations = new MutationObserver(records => {
      if (records.some(record => !host.contains(record.target))) layout();
    });
    mutations.observe(anchor.ownerDocument.body, {
      childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open", "data-page", "data-mini", "data-state"],
    });
    resize.observe(panel);
    for (const outlet of win.document.querySelectorAll(".ui-toast-viewport")) resize.observe(outlet);
    win.addEventListener("focusin", schedule);
    for (let parent: HTMLElement | null = anchor; parent; parent = parent.parentElement) resize.observe(parent);
    win.addEventListener("scroll", schedule, true);
    win.addEventListener("resize", layout);
    win.visualViewport?.addEventListener("scroll", schedule);
    win.visualViewport?.addEventListener("resize", layout);
    return () => {
      for (const name of ["wheel", "touchmove", "keydown"]) win.removeEventListener(name, onUserScroll, true);
      shifts?.disconnect();
      win.removeEventListener("transitionend", afterMotion, true);
      win.removeEventListener("animationend", afterMotion, true);
      win.removeEventListener("focusin", schedule);
      mutations.disconnect();
      resize.disconnect();
      win.cancelAnimationFrame(frame);
      win.removeEventListener("scroll", schedule, true);
      win.removeEventListener("resize", layout);
      win.visualViewport?.removeEventListener("scroll", schedule);
      win.visualViewport?.removeEventListener("resize", layout);
    };
  }, [anchor, paused, minimized, placement, current, section, title, body, hint, total]);

  useLayoutEffect(() => {
    const panel = card.current;
    if (!ready || !panel || focusedInitially.current) return;
    focusedInitially.current = true;
    // Replay was requested explicitly. On first run, keep focus on any workspace control already in use.
    if (focusOnStart || panel.ownerDocument.activeElement === panel.ownerDocument.body) panel.focus({ preventScroll: true });
  }, [ready, focusOnStart]);

  useLayoutEffect(() => { if (copy.current) copy.current.scrollTop = 0; }, [current]);

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (event.key === "Escape") onSkip();
    else if (event.key === "ArrowRight") onNext();
    else if (current > 1) onBack();
  }

  function toggleMinimized() {
    setMinimized(!minimized);
    requestAnimationFrame(() => (minimized ? card.current : restore.current)?.focus({ preventScroll: true }));
  }
  const last = current >= total;
  return createPortal(
    <div ref={layer} className="guided-tour" data-ready={ready || undefined} data-minimized={minimized || undefined}
      aria-hidden={!ready || undefined} inert={!ready || undefined}>
      <div className="guided-tour-ring" aria-hidden="true" />
      {minimized && <button ref={restore} type="button" className="guided-tour-restore" onClick={toggleMinimized}
        onKeyDown={keyDown} aria-label="Expand tour" title="Expand tour"><RubyMark />Tour <span>{current} / {total}</span><Icon name="chevronUp" size={14} /></button>}
      <div ref={card} role="dialog" aria-labelledby={id + "-title"} hidden={minimized} onKeyDown={keyDown}
        aria-describedby={[id + "-position", id + "-body", hint && id + "-hint", current === 1 && id + "-keys"].filter(Boolean).join(" ")}
        tabIndex={-1} className="guided-tour-card">
        <div className="guided-tour-panel">
          <div className="guided-tour-progress" aria-hidden="true"
            style={{ "--tour-progress": Math.min(100, 100 * current / Math.max(total, 1)) + "%" } as CSSProperties} />
          <header className="guided-tour-header">
            <span className="guided-tour-section"><RubyMark />{section}</span>
            <span id={id + "-position"} className="guided-tour-count"><span className="ui-visually-hidden">Step </span>{current} of {total}</span>
            <button type="button" className="guided-tour-collapse" aria-label="Minimize tour" title="Minimize tour" onClick={toggleMinimized}><Icon name="minus" size={15} /></button>
          </header>
          <div ref={copy} className="guided-tour-copy" data-scroll-cues="off" onScroll={syncCopyCue}>
            <h2 id={id + "-title"} aria-live="polite" aria-atomic="true">{title}</h2>
            <p id={id + "-body"}>{body}</p>
            {hint && <p id={id + "-hint"} className="guided-tour-hint"><Icon name="mouse" size={15} />{hint}</p>}
            {current === 1 && <p id={id + "-keys"} className="guided-tour-keys">
              <span className="ui-visually-hidden">When the tour is focused, use the left and right arrow keys to change steps, or press Escape to exit.</span>
              <span aria-hidden="true"><kbd>←</kbd><kbd>→</kbd> Move between steps</span>
              <span aria-hidden="true"><kbd>Esc</kbd> Exit</span>
            </p>}
          </div>
          <span aria-hidden="true" className="guided-tour-copy-cue"><Icon name="chevronDown" size={13} /></span>
          <footer className="guided-tour-actions">
            <Button variant="ghost" size="sm" className="guided-tour-skip" onClick={onSkip}>Skip tour</Button>
            {current > 1 && <Button variant="ghost" size="sm" onClick={onBack}>Back</Button>}
            <Button variant="primary" size="sm" className="guided-tour-next" onClick={onNext}>
              {last ? "Finish" : "Next"}<Icon name={last ? "check" : "arrow"} size={15} />
            </Button>
          </footer>
        </div>
      </div>
    </div>, document.body,
  );
}
