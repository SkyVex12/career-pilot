import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { TrackerPanel } from "./api";

interface ScrollbarProps {
  area: RefObject<HTMLDivElement | null>;
  controls: string;
  panels: TrackerPanel[];
  onOverflow: (overflow: boolean) => void;
}

function geometry(area: HTMLElement, track: HTMLElement) {
  const maximum = Math.max(0, area.scrollWidth - area.clientWidth);
  const width = track.clientWidth;
  const thumb = maximum > 0 ? Math.min(width, Math.max(28, width * area.clientWidth / area.scrollWidth)) : width;
  const travel = width - thumb;
  const ratio = maximum > 0 ? Math.max(0, Math.min(1, area.scrollLeft / maximum)) : 0;
  return { maximum, thumb, travel, left: travel * ratio, percent: Math.round(ratio * 100) };
}

/** A persistent horizontal track for WebViews that hide their native scrollbar at rest. */
export function TrackerScrollbar({ area, controls, panels, onOverflow }: ScrollbarProps) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; grip: number } | null>(null);
  const [view, setView] = useState({ maximum: 0, thumb: 0, left: 0, percent: 0 });

  function measure() {
    if (!area.current || !track.current) return;
    const { maximum, thumb, left, percent } = geometry(area.current, track.current);
    onOverflow(maximum > 1);
    setView(old => old.maximum === maximum && old.thumb === thumb && old.left === left && old.percent === percent
      ? old : { maximum, thumb, left, percent });
  }

  useLayoutEffect(() => {
    const board = area.current, element = track.current;
    if (!board || !element) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(board);
    for (const lane of board.children) observer.observe(lane);
    const wheel = (event: WheelEvent) => {
      const delta = event.deltaX || event.deltaY;
      if (event.ctrlKey || !delta || board.scrollWidth <= board.clientWidth) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? board.clientWidth : 1;
      event.preventDefault();
      scrollTo(board.scrollLeft + delta * unit);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    board.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("wheel", wheel);
      board.removeEventListener("scroll", measure);
    };
  }, [area, panels, onOverflow]);

  function scrollTo(value: number) {
    const board = area.current;
    if (!board) return;
    board.scrollLeft = Math.max(0, Math.min(board.scrollWidth - board.clientWidth, value));
    measure();
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    const board = area.current;
    if (!board || !view.maximum) return;
    const positions: Record<string, number | undefined> = {
      ArrowLeft: board.scrollLeft - 40, ArrowRight: board.scrollLeft + 40,
      PageUp: board.scrollLeft - board.clientWidth, PageDown: board.scrollLeft + board.clientWidth,
      Home: 0, End: board.scrollWidth - board.clientWidth,
    };
    const value = positions[event.key];
    if (value === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    scrollTo(value);
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    const board = area.current, element = event.currentTarget;
    if (!board || !event.isPrimary || event.button !== 0) return;
    const { maximum, thumb, left } = geometry(board, element);
    if (maximum <= 0) return;
    event.preventDefault();
    element.focus({ preventScroll: true });
    const x = event.clientX - element.getBoundingClientRect().left;
    if (x < left || x > left + thumb) {
      scrollTo(board.scrollLeft + (x < left ? -board.clientWidth : board.clientWidth));
      return;
    }
    drag.current = { id: event.pointerId, grip: x - left };
    element.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const held = drag.current, board = area.current, element = event.currentTarget;
    if (!held || held.id !== event.pointerId || !board) return;
    const { maximum, travel } = geometry(board, element);
    if (!travel) return;
    const left = event.clientX - element.getBoundingClientRect().left - held.grip;
    scrollTo(maximum * left / travel);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    if (event.type === "pointerup") move(event);
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return <div ref={track} className="tracker-scrollbar" role="scrollbar" aria-label="Scroll application panels"
    aria-orientation="horizontal" aria-controls={controls} aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent}
    aria-disabled={!view.maximum} aria-valuetext={view.maximum ? view.percent + "%" : "All panels visible"} tabIndex={view.maximum ? 0 : -1}
    onKeyDown={keyboard} onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish}
    onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}>
    <span className="tracker-scrollbar-thumb" aria-hidden="true" style={{ width: view.thumb, transform: `translateX(${view.left}px)` }} />
  </div>;
}
