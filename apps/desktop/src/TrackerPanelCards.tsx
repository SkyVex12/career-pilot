import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TrackerPanel } from "./api";
import type { TrackerPanelFeed } from "./CareerOs";
import { useTrackerScrollPaging } from "./trackerScroll";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Feedback";

interface Props {
  id: string;
  panel: TrackerPanel;
  folded: boolean;
  hasCards: boolean;
  loading: boolean;
  query: string;
  feed?: TrackerPanelFeed;
  unavailable: boolean;
  onMore?: (id: string) => void;
  onRetry?: (id: string) => void;
  onAdd: (panel: TrackerPanel) => void;
  children: ReactNode;
}

export function TrackerPanelCards({ id, panel, folded, hasCards, loading, query, feed, unavailable,
  onMore, onRetry, onAdd, children }: Props) {
  const area = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  const paging = useTrackerScrollPaging(feed?.error ? null : feed?.cursor, onMore, query);
  function measure() {
    const el = area.current;
    if (el) setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
  }
  useLayoutEffect(() => {
    if (area.current) area.current.scrollTop = 0;
  }, [query]);
  useLayoutEffect(() => {
    if (!area.current || !content.current || folded) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area.current);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [folded]);

  const failed = unavailable || !!feed?.error;
  const busy = loading && !failed;
  return <>
    <div ref={area} className="tracker-cards" data-scroll-cues="off" data-more-below={moreBelow && !busy || undefined}
      id={id} hidden={folded} tabIndex={folded ? -1 : 0} role="group" aria-busy={busy || undefined}
      aria-label={panel.title + " cards"} data-tracker-feed={panel.id}
      {...paging} onScroll={event => { paging.onScroll(event); measure(); }}>
      <div ref={content} className="tracker-panel-content">
        {hasCards && children}
        {busy && !hasCards && <div className="tracker-skeletons" aria-hidden="true">
          {[0, 1, 2].map(index => <div key={index} className="tracker-skeleton-card"><i /><i /></div>)}
        </div>}
        {!busy && !failed && !hasCards && <p className="tracker-empty">{query ? "No matches in this panel" : "No applications"}</p>}
        {failed && (!hasCards || feed?.error) && <div className="tracker-panel-issue">
          <span>{query && unavailable ? "Search interrupted" : hasCards ? "Couldn’t load more cards" : "Applications unavailable"}</span>
          {feed?.error && onRetry && <button type="button" className="tracker-retry" aria-label={"Retry " + panel.title + " applications"}
            onClick={() => onRetry(panel.id)}>Retry</button>}
        </div>}
        {busy && <div className="tracker-page-status" role="status" aria-label={"Loading " + panel.title + " applications"}>
          <Spinner size="sm" label={null} /><span>{query && (!hasCards || feed?.counting) ? "Searching…" : hasCards ? "Loading more…" : "Loading applications…"}</span>
        </div>}
      </div>
    </div>
    {!folded && <footer className="tracker-panel-footer">
      <button type="button" className="tracker-panel-add" aria-label={"Add application to " + panel.title} onClick={() => onAdd(panel)}>
        <Icon name="plus" size={13} /><span>Add application</span>
      </button>
    </footer>}
  </>;
}
