import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { TrackerLayout, TrackerPanel } from "./api";
import { defaultTrackerPanels, panelForApplication, type TrackerItem } from "./pairing";
import { Icon } from "./ui/Icon";
import { TrackerScrollbar } from "./TrackerScrollbar";
import "./tracker.css";

interface BoardProps {
  applications: TrackerItem[];
  board: TrackerLayout | null;
  preferenceScope?: string;
  onAdd: (panel: TrackerPanel) => void;
  hasMore: boolean;
  loadMore?: () => void;
  loadingMore?: boolean;
  pending: ReadonlySet<string>;
  onOpen: (app: TrackerItem, button: HTMLButtonElement) => void;
  onMove: (app: TrackerItem, panel: TrackerPanel) => void;
  mockAction: (app: TrackerItem) => ReactNode;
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

function BoardContent({ applications, board, hasMore, loadMore, loadingMore, pending, onOpen, onMove, onAdd, mockAction, storageKey }: BoardProps & { storageKey: string | null }) {
  const panels = board?.lists.length ? board.lists : defaultTrackerPanels;
  const columns = new Map(panels.map(panel => [panel.id, [] as TrackerItem[]]));
  for (const row of applications) columns.get(panelForApplication(row, board))?.push(row);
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
  const pointer = useRef<{ app: TrackerItem; id: number; x: number; y: number } | null>(null);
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
    const grip = Array.from(lane?.querySelectorAll<HTMLButtonElement>(".tracker-grip") ?? []).find(el => el.dataset.card === destination.key);
    grip?.focus({ preventScroll: true });
    grip?.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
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

  function jumpTo(index: number) {
    const area = strip.current;
    if (!area || index < 0) return;
    const id = panels[index].id;
    if (collapsed.has(id)) expand(id);
    reveal(index);
    area.children[index].querySelector<HTMLButtonElement>(".tracker-panel-toggle")?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const id = revealOnResize.current;
    if (id === null || collapsed.has(id)) return;
    reveal(panels.findIndex(panel => panel.id === id));
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) revealOnResize.current = null;
  }, [collapsed, panels]);

  function resetDrag() {
    pointer.current = null;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    setLifted(null);
    setOver(null);
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function panelAt(x: number, y: number) {
    const lane = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tracker-panel]");
    return lane && strip.current?.contains(lane) ? lane.dataset.trackerPanel ?? null : null;
  }

  function panWhileDragging() {
    const area = strip.current, drag = pointer.current;
    if (!area || !drag) return;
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
    if (panel && panel.id !== panelForApplication(app, board)) onMove(app, panel);
    resetDrag();
  }
  function keyboardDrag(event: KeyboardEvent<HTMLButtonElement>, app: TrackerItem, panel: TrackerPanel) {
    if (pending.has(app.id)) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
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
    setOver(panelAt(drag.x, drag.y));
  }

  return <div className="tracker-panels">
    {(loadMore || overflow || collapsed.size > 0) && <div className="tracker-panel-tools">
      {loadMore && <button type="button" className="tracker-load" disabled={loadingMore} onClick={loadMore}>Load more applications</button>}
      {(overflow || collapsed.size > 0) && <label className="tracker-jump">Go to panel
      <select aria-label="Go to panel" value="" onChange={event => jumpTo(panels.findIndex(panel => panel.id === event.target.value))}>
        <option value="" disabled>{panels.length} panels</option>
        {panels.map(panel => <option key={panel.id} value={panel.id}>{panel.title}</option>)}
      </select>
    </label>}</div>}
    <span className="ui-visually-hidden" id={helpId}>Press Space to pick up. Use the arrow keys to choose a panel and Space to drop. Escape cancels.</span>
    <span className="ui-visually-hidden" role="status">{message}</span>
    <div ref={strip} id={helpId + "-strip"} className="tracker-board" data-scroll-cues="off" role="group" aria-label="Application board" tabIndex={overflow ? 0 : -1}
      style={{ "--tracker-visible-panels": Math.min(2.85, panels.length) } as CSSProperties}
      onKeyDown={event => {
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
      onPointerUp={event => { if (pointer.current?.id === event.pointerId) drop(pointer.current.app, panelAt(event.clientX, event.clientY)); }}
      onLostPointerCapture={() => { if (pointer.current) resetDrag(); }} onPointerCancel={resetDrag}>
      {panels.map((panel, index) => {
        const cards = columns.get(panel.id)!;
        const folded = collapsed.has(panel.id);
        const action = (folded ? "Expand " : "Collapse ") + panel.title + " panel";
        const bodyId = helpId + "-panel-" + index;
        const countLabel = `${cards.length} application${cards.length === 1 ? "" : "s"}${hasMore ? " loaded" : ""}`;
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
              <span className="tracker-count" title={countLabel}>{cards.length}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          </h2>
          <div className="tracker-cards" data-scroll-cues="off" id={bodyId} hidden={folded} tabIndex={folded ? -1 : 0}
            role="group" aria-label={panel.title + " cards"}>
          {cards.length ? <ul aria-label={panel.title + " applications"}>{cards.map(app => <li className="tracker-card" key={app.id}>
            <button type="button" className="tracker-open" disabled={pending.has(app.id)}
              aria-label={app.company + " " + app.role} aria-description={app.ownerName ? "Owner: " + app.ownerName : undefined}
              title={[app.company, app.role, app.ownerName].filter(Boolean).join(" · ")} onClick={event => onOpen(app, event.currentTarget)}>
              <strong>{app.company}</strong><span className="tracker-subline"><span className="tracker-role">{app.role}</span>
                {app.ownerName && <small className="tracker-owner">{app.ownerName}</small>}
              </span>
            </button>
            <div className="tracker-card-tools">
              {!app.otherProfile && <button type="button" className="tracker-grip" data-card={focusKey(app)} disabled={pending.has(app.id)}
                aria-label={"Drag " + app.company + " between panels"} aria-describedby={helpId} title="Drag between panels"
                onKeyDown={event => keyboardDrag(event, app, panel)} onBlur={() => { if (lifted === app.id) resetDrag(); }}
                onPointerDown={event => {
                  if (event.button !== 0 || !event.isPrimary || pending.has(app.id)) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  pointer.current = { app, id: event.pointerId, x: event.clientX, y: event.clientY };
                  setOver(panel.id); frame.current = requestAnimationFrame(panWhileDragging);
                }} />}
              {mockAction(app)}
            </div>
          </li>)}</ul> : <p className="tracker-empty">{hasMore ? "No cards loaded" : "No applications"}</p>}
          </div>
          {!folded && <footer className="tracker-panel-footer">
            <button type="button" aria-label={"Add application to " + panel.title} onClick={() => onAdd(panel)}>
              <Icon name="plus" size={13} />Add application
            </button>
          </footer>}
        </section>;
      })}
    </div>
    <TrackerScrollbar area={strip} controls={helpId + "-strip"} panels={panels} onOverflow={setOverflow} />
  </div>;
}
