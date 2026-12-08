import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type TouchEvent, type UIEvent, type WheelEvent } from "react";

/** Keep about a screen and a half of cards ahead of the reader. */
export function nearTrackerEnd(element: HTMLElement, anticipatedScroll = 0) {
  const remaining = element.scrollHeight - element.clientHeight - element.scrollTop;
  return remaining - anticipatedScroll <= Math.max(240, element.clientHeight * 1.5);
}

function visibleFeed(element: HTMLElement) {
  if (!element.isConnected || element.closest("[hidden]")) return false;
  const board = element.closest(".tracker-board");
  if (!board?.clientWidth) return true;
  const viewport = board.getBoundingClientRect(), feed = element.getBoundingClientRect();
  return feed.right > viewport.left && feed.left < viewport.right;
}

/** Only the list a person is reading may ask for another page of the shared feed. */
export function useTrackerScrollPaging(cursor: string | null | undefined, onApproachEnd?: (panelId: string) => void, resetKey?: string) {
  const reading = useRef<HTMLElement | null>(null);
  const lastTop = useRef(new WeakMap<HTMLElement, number>());
  const touchY = useRef<number | null>(null);
  const load = useRef(onApproachEnd);
  load.current = onApproachEnd;
  useLayoutEffect(() => {
    reading.current = null;
    touchY.current = null;
    lastTop.current = new WeakMap();
  }, [resetKey]);

  function check(element: HTMLElement, anticipatedScroll = 0) {
    if (cursor && visibleFeed(element) && nearTrackerEnd(element, anticipatedScroll)) {
      load.current?.(element.dataset.trackerFeed ?? "list");
    }
  }
  function read(element: HTMLElement, anticipatedScroll = 0) {
    reading.current = element;
    check(element, anticipatedScroll);
  }

  useEffect(() => {
    const element = reading.current;
    if (!cursor || !element || !visibleFeed(element)) {
      reading.current = null;
      return;
    }
    // Sparse panels may receive no cards in a page. Keep filling the one being read.
    if (nearTrackerEnd(element)) load.current?.(element.dataset.trackerFeed ?? "list");
  }, [cursor]);

  return {
    onScroll(event: UIEvent<HTMLElement>) {
      const el = event.currentTarget, last = lastTop.current.get(el) ?? 0;
      lastTop.current.set(el, el.scrollTop);
      if (el.scrollTop > last) read(el);
      if (el.scrollTop < last) reading.current = null;
    },
    onWheel(event: WheelEvent<HTMLElement>) {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (event.deltaY > 0) {
        const el = event.currentTarget;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
        read(el, event.deltaY * unit);
      } else if (event.deltaY < 0) reading.current = null;
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
      const el = event.currentTarget;
      if (event.key === "End") read(el, el.scrollHeight);
      else if (event.key === "PageDown" || (event.key === " " && !event.shiftKey && event.target === el)) read(el, el.clientHeight);
      else if (event.key === "ArrowDown") read(el, 40);
      else if (["Home", "PageUp", "ArrowUp"].includes(event.key)) reading.current = null;
    },
    onTouchStart(event: TouchEvent<HTMLElement>) {
      touchY.current = event.touches.length === 1 ? event.touches[0].clientY : null;
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const previous = touchY.current;
      touchY.current = event.touches.length === 1 ? event.touches[0].clientY : null;
      if (previous === null || touchY.current === null) return;
      const distance = previous - touchY.current;
      if (distance > 0) read(event.currentTarget, distance);
      if (distance < 0) reading.current = null;
    },
  };
}
