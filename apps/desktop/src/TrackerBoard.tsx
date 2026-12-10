import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import type { TrackerLayout, TrackerPanel } from "./api";
import { defaultTrackerPanels, panelForApplication, type TrackerItem } from "./pairing";
import { Icon } from "./ui/Icon";
import { TrackerScrollbar } from "./TrackerScrollbar";
import { createPortal } from "react-dom";
import type { TrackerPanelFeed } from "./CareerOs";
import { TrackerPanelCards } from "./TrackerPanelCards";
import "./tracker.css";

interface BoardProps {
  applications: TrackerItem[];
  board: TrackerLayout | null;
  preferenceScope?: string;
  onAdd: (panel: TrackerPanel) => void;
  feeds?: Record<string, TrackerPanelFeed>;
  unavailable?: boolean;
  initializing?: boolean;
  query?: string;
  onRetry?: (panelId: string) => void;
  onApproachEnd?: (panelId: string) => void;
  pending: Pick<ReadonlySet<string>, "has">;
  onOpen: (app: TrackerItem, button: HTMLButtonElement) => void;
  onMove: (app: TrackerItem, panel: TrackerPanel) => void | Promise<void>;
  actions: (app: TrackerItem) => ReactNode;
  onActionClick?: (app: TrackerItem, event: MouseEvent<HTMLDivElement>) => void;
}

// A linked row receives its local UUID on first use. Keep keyboard focus on the same application.
function focusKey(app: TrackerItem) {
  return app.remote ? JSON.stringify([app.remote.user?.id, app.remote.id]) : app.id;
}

function readCollapsed(key: string | null, panels: TrackerPanel[]): Set<string> {
  if (key) {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(stored)) return new Set(panels.filter(panel => stored.includes(panel.id)).map(panel => panel.id));
    } catch { /* Display choices still work in this window. */ }
  }
  return new Set();
}

export function TrackerBoard(props: BoardProps) {
  const id = JSON.stringify([props.preferenceScope ?? null, props.board?.lists.length ? props.board.id : null]);
  const storageKey = props.preferenceScope ? "coruby.tracker.collapsed.v1:" + id : null;
  return <BoardContent key={id} {...props} storageKey={storageKey} />;
}

function BoardContent({ applications, board, feeds, initializing = false, query = "", unavailable = false, onRetry, onApproachEnd, pending, onOpen, onMove, onAdd, actions, onActionClick, storageKey }: BoardProps & { storageKey: string | null }) {
  const panels = board?.lists.length ? board.lists : defaultTrackerPanels;
  const [moving, setMoving] = useState<ReadonlyMap<string, string>>(new Map());
  const columns = new Map(panels.map(panel => [panel.id, [] as TrackerItem[]]));
  for (const row of applications) columns.get(moving.get(focusKey(row)) ?? panelForApplication(row, board))?.push(row);
  // Paint a full screen in every lane before mounting the offscreen shortcuts on a large board.
  // Even the smallest card is 38px high. The whole window is an upper bound on the scrollport.
  const firstScreen = Math.ceil(window.innerHeight / 38) + 1;
  const [allRows, setAllRows] = useState(false);
  const staged = !allRows && [...columns.values()].some(items => items.length > firstScreen);
  const revealRows = staged ? () => setAllRows(true) : undefined;
  useEffect(() => {
    if (!staged) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setAllRows(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [staged]);
  const strip = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const [collapsed, setCollapsed] = useState(() => readCollapsed(storageKey, panels));
  const revealOnResize = useRef<string | null>(null);
  useEffect(() => {
    const valid = panels.filter(panel => collapsed.has(panel.id)).map(panel => panel.id);
    if (valid.length !== collapsed.size) setCollapsed(new Set(valid));
    if (storageKey) {
      try {
        if (valid.length) localStorage.setItem(storageKey, JSON.stringify(valid));
        else localStorage.removeItem(storageKey);
      } catch { /* Keep the current window's choices in memory. */ }
    }
  }, [panels, collapsed, storageKey]);
  const pointer = useRef<{ app: TrackerItem; id: number; x: number; y: number; startX: number; startY: number;
    offsetX: number; offsetY: number; width: number; target: HTMLButtonElement; dragging: boolean } | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const suppressClick = useRef<string | null>(null);
  const [dragCard, setDragCard] = useState<TrackerItem | null>(null);
  const frame = useRef(0);
  const [over, setOver] = useState<string | null>(null);
  const [lifted, setLifted] = useState<string | null>(null);
  const [overflow, setOverflow] = useState(false);
  const [message, announce] = useState("");
  const keyboardDestination = useRef<{ key: string; requestId: string; panel: string } | null>(null);

  useLayoutEffect(() => {
    const destination = keyboardDestination.current;
    if (!destination) return;
    if (pending.has(destination.requestId)) return;
    const arrived = applications.some(app => focusKey(app) === destination.key && panelForApplication(app, board) === destination.panel);
    const active = document.activeElement;
    if (!arrived || (active instanceof HTMLElement && active !== document.body && active.dataset.card !== destination.key)) {
      keyboardDestination.current = null;
      return;
    }
    if (collapsed.has(destination.panel)) {
      expand(destination.panel);
      return;
    }
    const lane = Array.from(strip.current?.children ?? []).find(el => (el as HTMLElement).dataset.trackerPanel === destination.panel);
    const card = Array.from(lane?.querySelectorAll<HTMLButtonElement>(".tracker-open") ?? []).find(el => el.dataset.card === destination.key);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
    keyboardDestination.current = null;
  }, [applications, board, collapsed, pending]);

  function reveal(index: number) {
    const area = strip.current, lane = area?.children[index];
    if (!area || !lane) return;
    const bounds = area.getBoundingClientRect(), target = lane.getBoundingClientRect();
    const right = bounds.left + area.clientWidth;
    if (target.left < bounds.left) area.scrollLeft += target.left - bounds.left;
    else if (target.right > right) area.scrollLeft += target.right - right;
  }

  function expand(id: string) {
    revealOnResize.current = id;
    setCollapsed(current => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }

  useLayoutEffect(() => {
    const id = revealOnResize.current;
    if (id === null || collapsed.has(id)) return;
    reveal(panels.findIndex(panel => panel.id === id));
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) revealOnResize.current = null;
  }, [collapsed, panels]);

  function resetDrag() {
    const drag = pointer.current;
    pointer.current = null;
    if (drag?.target.hasPointerCapture?.(drag.id)) drag.target.releasePointerCapture(drag.id);
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    setLifted(null);
    setOver(null);
    setDragCard(null);
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function panelAt(x: number, y: number) {
    const lane = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tracker-panel]");
    return lane && strip.current?.contains(lane) ? lane.dataset.trackerPanel ?? null : null;
  }

  function panWhileDragging() {
    const area = strip.current, drag = pointer.current;
    if (!area || !drag?.dragging) return;
    if (ghost.current) ghost.current.style.transform = `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0)`;
    const rect = area.getBoundingClientRect();
    const edge = 34;
    const inside = drag.y >= rect.top && drag.y <= rect.bottom && drag.x >= rect.left && drag.x <= rect.right;
    const direction = inside && drag.x < rect.left + edge ? -1 : inside && drag.x > rect.right - edge ? 1 : 0;
    if (direction) {
      area.scrollLeft += direction * 9;
      setOver(panelAt(drag.x, drag.y));
    }
    frame.current = requestAnimationFrame(panWhileDragging);
  }

  function drop(app: TrackerItem, target: string | null) {
    const panel = panels.find(entry => entry.id === target);
    resetDrag();
    if (!panel || panel.id === panelForApplication(app, board)) return;
    const key = focusKey(app);
    setMoving(previous => new Map(previous).set(key, panel.id));
    void Promise.resolve(onMove(app, panel)).finally(() => {
      setMoving(previous => { const next = new Map(previous); next.delete(key); return next; });
    });
  }
  function keyboardDrag(event: KeyboardEvent<HTMLButtonElement>, app: TrackerItem, panel: TrackerPanel) {
    if (app.otherProfile || pending.has(app.id)) return;
    if (event.key === " " || (event.key === "Enter" && lifted === app.id)) {
      event.preventDefault();
      if (event.repeat) return;
      if (lifted === app.id) {
        if (over && over !== panel.id) keyboardDestination.current = { key: focusKey(app), requestId: app.id, panel: over };
        drop(app, over);
      } else {
        setLifted(app.id); setOver(panel.id);
        announce(app.company + " picked up in " + panel.title + ".");
      }
      return;
    }
    if (lifted !== app.id) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      resetDrag(); announce("Move cancelled."); return;
    }
    const index = panels.findIndex(entry => entry.id === over);
    const next = event.key === "ArrowRight" ? Math.min(panels.length - 1, index + 1)
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? panels.length - 1 : null;
    if (next !== null) {
      event.preventDefault(); setOver(panels[next].id); reveal(next); announce(panels[next].title);
    }
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = pointer.current;
    if (drag?.id !== event.pointerId) return;
    drag.x = event.clientX; drag.y = event.clientY;
    if (!drag.dragging) {
      if (!(event.buttons & 1)) { resetDrag(); return; }
      const dx = drag.x - drag.startX, dy = drag.y - drag.startY;
      if (Math.hypot(dx, dy) < 8) return;
      if (event.pointerType === "touch" && Math.abs(dy) > Math.abs(dx)) { resetDrag(); return; }
      drag.target.setPointerCapture(event.pointerId);
      drag.dragging = true;
      suppressClick.current = focusKey(drag.app);
      setDragCard(drag.app);
      frame.current = requestAnimationFrame(panWhileDragging);
    }
    setOver(panelAt(drag.x, drag.y));
  }

  function startPointer(event: PointerEvent<HTMLLIElement>, app: TrackerItem) {
    if (event.button !== 0 || !event.isPrimary || pending.has(app.id) || app.otherProfile) return;
    const target = (event.target as Element).closest<HTMLButtonElement>("button");
    if (!target || !target.matches(".tracker-open")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    suppressClick.current = null;
    pointer.current = { app, target, id: event.pointerId, x: event.clientX, y: event.clientY,
      startX: event.clientX, startY: event.clientY, offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top, width: rect.width, dragging: false };
  }

  return <div className="tracker-panels" onFocusCapture={revealRows} onKeyDownCapture={revealRows}
    onWheelCapture={revealRows} onPointerDownCapture={revealRows} onScrollCapture={revealRows}>
    {dragCard && pointer.current && createPortal(<div ref={ghost} className="tracker-drag-preview" aria-hidden="true"
      style={{ width: pointer.current.width, transform: `translate3d(${pointer.current.x - pointer.current.offsetX}px, ${pointer.current.y - pointer.current.offsetY}px, 0)` }}>
      <strong>{dragCard.company}</strong><span>{dragCard.role}</span>
    </div>, document.body)}
    <span className="ui-visually-hidden" id={helpId}>Press Enter to open the application. Press Space to pick it up, use the left and right arrow keys to choose a panel, then press Space to drop. Escape cancels.</span>
    <span className="ui-visually-hidden" role="status">{message}</span>
    <div ref={strip} id={helpId + "-strip"} className="tracker-board" data-scroll-cues="off" role="group" aria-label="Application board" tabIndex={overflow ? 0 : -1}
      style={{ "--tracker-visible-panels": Math.min(2.85, panels.length) } as CSSProperties}
      onKeyDown={event => {
        if (event.key === "Escape" && pointer.current) { resetDrag(); return; }
        if (event.target !== event.currentTarget) return;
        if (event.key === "Home" || event.key === "End" || event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          if (event.key === "Home" || event.key === "End") reveal(event.key === "Home" ? 0 : panels.length - 1);
          else {
            const area = event.currentTarget;
            const start = area.getBoundingClientRect().left;
            const edges = Array.from(area.children, lane => lane.getBoundingClientRect().left - start);
            area.scrollLeft += event.key === "ArrowLeft" ? edges.reverse().find(edge => edge < -1) ?? 0 : edges.find(edge => edge > 1) ?? 0;
          }
        }
      }}
      onPointerMove={pointerMove}
      onPointerUp={event => {
        const drag = pointer.current;
        if (drag?.id !== event.pointerId) return;
        if (drag.dragging) drop(drag.app, panelAt(event.clientX, event.clientY));
        else resetDrag();
      }}
      onLostPointerCapture={() => { if (pointer.current) resetDrag(); }} onPointerCancel={resetDrag}>
      {panels.map((panel, index) => {
        const cards = columns.get(panel.id)!;
        const visible = staged ? cards.slice(0, firstScreen) : cards;
        const folded = collapsed.has(panel.id);
        const action = (folded ? "Expand " : "Collapse ") + panel.title + " panel";
        const bodyId = helpId + "-panel-" + index;
        const feed = feeds?.[panel.id];
        const total = feeds || initializing || unavailable ? feed?.total ?? null : cards.length;
        const failed = unavailable || !!feed?.error;
        const countLabel = total === null ? (failed ? "Count unavailable" : "Loading panel total") :
          `${total.toLocaleString()} application${total === 1 ? "" : "s"}`;
        return <section className="tracker-lane" key={panel.id} data-tracker-panel={panel.id} data-tracker-stage={panel.on_enter_stage}
          aria-label={panel.title} data-collapsed={folded} data-drag-over={over === panel.id}
          onTransitionEnd={event => {
            if (event.target === event.currentTarget && revealOnResize.current === panel.id) {
              revealOnResize.current = null;
              reveal(index);
            }
          }}>
          <h2 aria-label={panel.title}>
            <button type="button" className="tracker-panel-toggle" aria-label={action} title={action}
              aria-expanded={!folded} aria-controls={bodyId} aria-description={countLabel}
              onClick={() => folded ? expand(panel.id) : setCollapsed(current => new Set(current).add(panel.id))}>
              <span className="tracker-panel-title" data-color={panel.color} title={panel.title}>{panel.title}</span>
              <span className="tracker-count" data-pending={total === null && !failed || undefined} title={countLabel} aria-hidden="true">{total === null ? (failed ? "—" : null) : total.toLocaleString()}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          </h2>
          <TrackerPanelCards id={bodyId} panel={panel} folded={folded} hasCards={!!cards.length} query={query}
            loading={!!feed?.loading || (initializing && !feed)}
            feed={feed} unavailable={unavailable} onMore={onApproachEnd} onRetry={onRetry} onAdd={onAdd}>
          <ul aria-label={panel.title + " applications"}>{visible.map(app => <li className="tracker-card" key={focusKey(app)}
            data-dragging={dragCard && focusKey(dragCard) === focusKey(app) ? true : undefined}
            data-settling={moving.has(focusKey(app)) || undefined} onPointerDown={event => startPointer(event, app)}>
            <button type="button" className="tracker-open" data-card={focusKey(app)} disabled={pending.has(app.id)}
              aria-describedby={app.otherProfile ? undefined : helpId} aria-keyshortcuts={app.otherProfile ? undefined : "Enter Space"}
              onKeyDown={event => keyboardDrag(event, app, panel)} onBlur={() => { if (lifted === app.id) resetDrag(); }}
              aria-label={app.company + " " + app.role} aria-description={app.ownerName ? "Owner: " + app.ownerName : undefined}
              title={[app.company, app.role, app.ownerName].filter(Boolean).join(" · ")} onClick={event => {
                if (event.detail && suppressClick.current === focusKey(app)) { suppressClick.current = null; return; }
                onOpen(app, event.currentTarget);
              }}>
              <strong>{app.company}</strong><span className="tracker-subline"><span className="tracker-role">{app.role}</span>
                {app.ownerName && <small className="tracker-owner">{app.ownerName}</small>}
              </span>
            </button>
            <div className="tracker-card-tools" onClick={event => onActionClick?.(app, event)}>
              {actions(app)}
            </div>
          </li>)}
            {visible.length < cards.length && <li aria-hidden="true" className="tracker-paint-spacer"
              style={{ "--tracker-deferred-rows": cards.length - visible.length } as CSSProperties} />}
          </ul>
          </TrackerPanelCards>
        </section>;
      })}
    </div>
    <TrackerScrollbar area={strip} controls={helpId + "-strip"} panels={panels} onOverflow={setOverflow} />
  </div>;
}
