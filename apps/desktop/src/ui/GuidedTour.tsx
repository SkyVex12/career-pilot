import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { RubyMark } from "./RubyMark";
import "./guidedTour.css";

type Placement = "top" | "right" | "bottom" | "left";
type Bounds = { left: number; top: number; right: number; bottom: number };
export interface GuidedTourProps {
  anchor: HTMLElement | null;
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
  const maxHeight = fit ? viewportHeight : Math.min(viewportHeight, Math.max(short ? 88 : 138, room[side]));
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

export function GuidedTour({ anchor, section, title, body, hint, current, total, placement = "bottom", onBack, onNext, onSkip }: GuidedTourProps) {
  const id = useId();
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const callbacks = useRef({ current, onBack, onNext, onSkip, anchor });
  const [placed, setPlaced] = useState<HTMLElement | null>(null);
  const ready = !!anchor && placed === anchor;
  useLayoutEffect(() => { callbacks.current = { current, onBack, onNext, onSkip, anchor }; });

  useLayoutEffect(() => {
    const host = layer.current;
    const panel = card.current;
    if (!anchor || !host || !panel) { setPlaced(null); return; }
    const win = anchor.ownerDocument.defaultView!;
    let frame = 0, revealAttempts = 0;
    let tracked = false, layoutChanged = false;
    const measure = () => {
      frame = 0;
      const visual = win.visualViewport;
      const left = visual?.offsetLeft ?? 0, top = visual?.offsetTop ?? 0;
      const width = visual?.width ?? (win.document.documentElement.clientWidth || win.innerWidth);
      const height = visual?.height ?? (win.document.documentElement.clientHeight || win.innerHeight);
      const view = { left, top, right: left + width, bottom: top + height };
      let spot = visibleSpot(anchor, view);
      // A loading page can replace content above the target and reset a nested scroll position.
      if (!spot && tracked && layoutChanged && revealAttempts < 3 && anchor.isConnected && anchor.getClientRects().length) {
        ++revealAttempts;
        anchor.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        spot = visibleSpot(anchor, view);
      }
      layoutChanged = false;
      if (spot) tracked = true;
      if (!spot) { setPlaced(null); return; }
      host.style.setProperty("--tour-card-width", Math.max(1, Math.min(height <= 320 ? 388 : 352, width - 2 * viewportMargin(height))) + "px");
      const box = panel.getBoundingClientRect();
      const clipped = copy.current ? Math.max(0, copy.current.scrollHeight - copy.current.clientHeight) : 0;
      const place = placeCard(spot, view, box.width, box.height + clipped, placement);
      const radius = Math.min(16, (parseFloat(getComputedStyle(anchor).borderTopLeftRadius) || 4) + padding);
      const values = {
        "--tour-left": spot.left, "--tour-top": spot.top, "--tour-width": spot.right - spot.left,
        "--tour-height": spot.bottom - spot.top, "--tour-radius": radius, "--tour-card-x": place.left,
        "--tour-card-y": place.top, "--tour-card-height": place.maxHeight, "--tour-arrow": place.arrow,
      };
      for (const [key, value] of Object.entries(values)) host.style.setProperty(key, value + "px");
      host.dataset.side = place.side;
      host.toggleAttribute("data-arrow", place.separated);
      setPlaced(anchor);
    };
    const schedule = () => { if (!frame) frame = win.requestAnimationFrame(measure); };
    const layout = () => { layoutChanged = true; schedule(); };
    measure();
    const resize = new ResizeObserver(layout);
    const mutations = new MutationObserver(records => {
      if (records.some(record => !host.contains(record.target))) layout();
    });
    mutations.observe(anchor.closest(".desktop-workspace") ?? anchor.ownerDocument.body, {
      childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"],
    });
    resize.observe(panel);
    for (let parent: HTMLElement | null = anchor; parent; parent = parent.parentElement) resize.observe(parent);
    win.addEventListener("scroll", schedule, true);
    win.addEventListener("resize", layout);
    win.visualViewport?.addEventListener("scroll", schedule);
    win.visualViewport?.addEventListener("resize", layout);
    return () => {
      mutations.disconnect();
      resize.disconnect();
      win.cancelAnimationFrame(frame);
      win.removeEventListener("scroll", schedule, true);
      win.removeEventListener("resize", layout);
      win.visualViewport?.removeEventListener("scroll", schedule);
      win.visualViewport?.removeEventListener("resize", layout);
    };
  }, [anchor, placement, current, section, title, body, hint, total]);

  useLayoutEffect(() => {
    const host = layer.current;
    const panel = card.current;
    if (!ready || !host || !panel) return;
    const doc = panel.ownerDocument;
    const win = doc.defaultView!;
    const focused = doc.activeElement;
    if (focused instanceof HTMLElement && focused !== doc.body && !host.contains(focused)) origin.current = focused;
    const masked = new Set<HTMLElement>();
    const maskBackground = () => {
      for (const element of Array.from(doc.body.children)) {
        if (element !== host && element instanceof HTMLElement && !element.hasAttribute("inert")) {
          element.setAttribute("inert", "");
          masked.add(element);
        }
      }
    };
    panel.focus({ preventScroll: true });
    maskBackground();
    const observer = new MutationObserver(maskBackground);
    observer.observe(doc.body, { childList: true });
    let active = true;
    const returnToCard = () => {
      if (active && host.hasAttribute("data-ready") && !host.contains(doc.activeElement)) panel.focus({ preventScroll: true });
    };
    const afterBlur = () => queueMicrotask(returnToCard);
    const keepFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !host.contains(event.target)) panel.focus({ preventScroll: true });
    };
    const handleKey = (event: KeyboardEvent) => {
      event.stopImmediatePropagation();
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const actions = callbacks.current;
      if (event.key === "Tab") {
        const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && (doc.activeElement === first || doc.activeElement === panel)) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && doc.activeElement === last) {
          event.preventDefault(); first?.focus();
        }
      } else if (["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        if (event.repeat) return;
        if (event.key === "Escape") actions.onSkip();
        else if (event.key === "ArrowRight") actions.onNext();
        else if (actions.current > 1) actions.onBack();
      }
    };
    doc.addEventListener("focusout", afterBlur, true);
    win.addEventListener("focus", afterBlur);
    doc.addEventListener("focusin", keepFocus, true);
    win.addEventListener("keydown", handleKey, true);
    return () => {
      active = false;
      observer.disconnect();
      doc.removeEventListener("focusout", afterBlur, true);
      win.removeEventListener("focus", afterBlur);
      doc.removeEventListener("focusin", keepFocus, true);
      win.removeEventListener("keydown", handleKey, true);
      for (const element of masked) element.removeAttribute("inert");
      const fallback = callbacks.current.anchor;
      const focusable = "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]";
      const target = origin.current?.isConnected && origin.current !== doc.body ? origin.current :
        fallback?.matches(focusable) ? fallback : fallback?.querySelector<HTMLElement>(focusable);
      if (target?.isConnected) {
        target.focus({ preventScroll: true });
        // React can restore its previous selection after a hidden portal's layout cleanup.
        queueMicrotask(() => {
          if (doc.activeElement === panel && !host.hasAttribute("data-ready") && target.isConnected) {
            target.focus({ preventScroll: true });
          }
        });
      }
    };
  }, [ready]);
  useLayoutEffect(() => {
    const panel = card.current;
    if (!ready || !panel) return;
    const doc = panel.ownerDocument;
    const win = doc.defaultView!;
    panel.focus({ preventScroll: true });
    // Native focus restoration and page navigation can settle after React commits.
    let frame = 0;
    const focusWhenVisible = () => {
      if (win.getComputedStyle(panel).visibility !== "visible") {
        frame = win.requestAnimationFrame(focusWhenVisible);
      } else if (!panel.contains(doc.activeElement)) panel.focus({ preventScroll: true });
    };
    frame = win.requestAnimationFrame(focusWhenVisible);
    return () => win.cancelAnimationFrame(frame);
  }, [ready, current]);
  if (!anchor) return null;
  const last = current >= total;
  return createPortal(
    <div ref={layer} className="guided-tour" data-ready={ready || undefined} aria-hidden={!ready || undefined}>
      <div className="guided-tour-shade is-top" aria-hidden="true" />
      <div className="guided-tour-shade is-left" aria-hidden="true" />
      <div className="guided-tour-shade is-right" aria-hidden="true" />
      <div className="guided-tour-shade is-bottom" aria-hidden="true" />
      <div className="guided-tour-ring" aria-hidden="true" />
      <div ref={card} role="dialog" aria-modal="true" aria-labelledby={id + "-title"}
        aria-describedby={[id + "-position", id + "-body", hint && id + "-hint", current === 1 && id + "-keys"].filter(Boolean).join(" ")}
        tabIndex={-1} className="guided-tour-card">
        <div className="guided-tour-panel">
          <div className="guided-tour-progress" aria-hidden="true"
            style={{ "--tour-progress": Math.min(100, 100 * current / Math.max(total, 1)) + "%" } as CSSProperties} />
          <header className="guided-tour-header">
            <span className="guided-tour-section"><RubyMark />{section}</span>
            <span id={id + "-position"} className="guided-tour-count"><span className="ui-visually-hidden">Step </span>{current} of {total}</span>
          </header>
          <div ref={copy} className="guided-tour-copy">
            <h2 id={id + "-title"}>{title}</h2>
            <p id={id + "-body"}>{body}</p>
            {hint && <p id={id + "-hint"} className="guided-tour-hint"><Icon name="mouse" size={15} />{hint}</p>}
            {current === 1 && <p id={id + "-keys"} className="guided-tour-keys">
              <span className="ui-visually-hidden">Use the left and right arrow keys to change steps, or press Escape to exit.</span>
              <span aria-hidden="true"><kbd>←</kbd><kbd>→</kbd> Move between steps</span>
              <span aria-hidden="true"><kbd>Esc</kbd> Exit</span>
            </p>}
          </div>
          <footer className="guided-tour-actions">
            <Button variant="ghost" size="sm" className="guided-tour-skip" onClick={onSkip}>Skip tour</Button>
            {current > 1 && <Button variant="ghost" size="sm" onClick={onBack}>Back</Button>}
            <Button variant="primary" size="sm" className="guided-tour-next" onClick={onNext}>
              {last ? "Finish" : "Next"}<Icon name={last ? "check" : "arrow"} size={15} />
            </Button>
          </footer>
        </div>
      </div>
    </div>, anchor.ownerDocument.body,
  );
}
