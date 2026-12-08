import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { type Stage } from "./api";
import { STAGES, type TrackerItem } from "./pairing";
import "./tracker.css";

interface BoardProps {
  applications: TrackerItem[];
  pending: ReadonlySet<string>;
  onOpen: (app: TrackerItem, button: HTMLButtonElement) => void;
  onMove: (app: TrackerItem, stage: Stage) => void;
  mockAction: (app: TrackerItem) => ReactNode;
}

export function TrackerBoard({ applications, pending, onOpen, onMove, mockAction }: BoardProps) {
  const drag = useRef<{ application: TrackerItem; pointerId: number } | null>(null);
  const [over, setOver] = useState<Stage | null>(null);

  function targetStage(event: PointerEvent<HTMLDivElement>): Stage | undefined {
    const column = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-tracker-stage]");
    return column && event.currentTarget.contains(column) ? column.dataset.trackerStage as Stage : undefined;
  }

  function clearDrag() {
    drag.current = null;
    setOver(null);
  }

  return <div className="tracker-board" role="group" aria-label="Application board"
    onPointerMove={event => {
      if (drag.current?.pointerId === event.pointerId) setOver(targetStage(event) ?? null);
    }}
    onPointerUp={event => {
      if (!drag.current || drag.current.pointerId !== event.pointerId) return;
      const { application } = drag.current;
      const stage = targetStage(event);
      clearDrag();
      if (stage && application.stage !== stage) onMove(application, stage);
    }}
    onLostPointerCapture={clearDrag} onPointerCancel={clearDrag}>
    {STAGES.map(([stage, label]) => {
      const cards = applications.filter(app => app.stage === stage);
      return <section className="tracker-lane" key={stage} data-tracker-stage={stage} aria-label={label} data-drag-over={over === stage}>
        <h2><span className="prep-index-stage" data-stage={stage}>{label}</span><span className="tracker-count">{cards.length}</span></h2>
        {cards.length ? <ul aria-label={label + " applications"}>{cards.map(app => <li className="tracker-card" key={app.id}>
          <button type="button" className="tracker-open" disabled={pending.has(app.id)}
            aria-label={app.company + " " + app.role} aria-description={app.sourceLabel ?? undefined}
            title={[app.company, app.role, app.sourceLabel].filter(Boolean).join(" · ")} onClick={event => onOpen(app, event.currentTarget)}>
            <strong>{app.company}</strong><span className="tracker-subline"><span className="tracker-role">{app.role}</span>
              {app.sourceLabel && <small className={app.ownerName ? "tracker-source is-owner" : "tracker-source"}>{app.ownerName || app.sourceLabel}</small>}
            </span>
          </button>
          <div className="tracker-card-tools">
            {!app.otherProfile && <span aria-hidden="true" className="tracker-grip" title="Drag to move to another stage"
              onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary || pending.has(app.id)) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { application: app, pointerId: event.pointerId };
                setOver(stage);
              }} />}
            {mockAction(app)}
          </div>
        </li>)}</ul> : <p className="tracker-empty">No applications</p>}
      </section>;
    })}
  </div>;
}
