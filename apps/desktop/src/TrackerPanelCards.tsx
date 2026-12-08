import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TrackerPanel } from "./api";
import type { TrackerPanelFeed } from "./CareerOs";
import { nearTrackerEnd, useTrackerScrollPaging } from "./trackerScroll";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Feedback";

interface Props {
  id: string;
  panel: TrackerPanel;
  folded: boolean;
  hasCards: boolean;
  total: number | null;
  feed?: TrackerPanelFeed;
  unavailable: boolean;
  onMore?: (id: string) => void;
  onRetry?: (id: string) => void;
  onAdd: (panel: TrackerPanel) => void;
  children: ReactNode;
}

export function TrackerPanelCards({ id, panel, folded, hasCards, total, feed, unavailable,
  onMore, onRetry, onAdd, children }: Props) {
  const area = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ up: false, down: false });
  const cursor = feed?.error ? null : feed?.cursor;
  const paging = useTrackerScrollPaging(cursor, onMore);
  function measure() {
    const el = area.current;
    if (!el) return;
    const up = el.scrollTop > 1, down = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setEdges(old => old.up === up && old.down === down ? old : { up, down });
  }
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || folded) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [folded, hasCards]);

  const down = edges.down || !!cursor;
  function scrollPanel() {
    const el = area.current;
    if (!el) return;
    const distance = Math.max(1, Math.round(el.clientHeight * 0.85));
    if (down && cursor && nearTrackerEnd(el, distance)) onMore?.(panel.id);
    el.scrollTo({ top: down ? el.scrollTop + distance : 0,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  const failed = unavailable || !!feed?.error;
  return <>
    <div ref={area} className="tracker-cards" data-scroll-cues="off" id={id} hidden={folded} tabIndex={folded ? -1 : 0}
      role="group" aria-busy={feed?.loading || undefined} aria-label={panel.title + " cards"} data-tracker-feed={panel.id}
      {...paging} onScroll={event => { paging.onScroll(event); measure(); }}>
      {hasCards ? children : <p className="tracker-empty">{failed ? "Applications unavailable" :
        total === 0 ? "No applications" : "Loading applications…"}</p>}
    </div>
    {!folded && <footer className="tracker-panel-footer">
      <button type="button" className="tracker-panel-add" aria-label={"Add application to " + panel.title} onClick={() => onAdd(panel)}>
        <Icon name="plus" size={13} /><span>Add application</span>
      </button>
      {feed?.error && onRetry ?
        <button type="button" className="tracker-scroll-cue" aria-label={"Retry " + panel.title + " applications"}
          title={feed.error} onClick={() => onRetry(panel.id)}>Retry</button>
        : feed?.loading ? <span className="tracker-page-status" role="status" aria-label={"Loading " + panel.title + " applications"}>
          <Spinner size="sm" label={null} />Loading…
        </span> : (down || edges.up) && <button type="button" className="tracker-scroll-cue" onClick={scrollPanel}
          aria-controls={id} aria-label={down ? "Scroll down in " + panel.title : "Back to top of " + panel.title}
          title={down ? "More applications below" : "End of panel. Back to top"}>
          {down ? "Scroll" : "Top"}<Icon name="chevronDown" size={14} />
        </button>}
    </footer>}
  </>;
}
