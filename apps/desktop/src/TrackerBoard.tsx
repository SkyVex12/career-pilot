import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { type ApplicationItem, type Stage } from "./api";
import { STAGES } from "./pairing";
import { Select } from "./ui";
import { Icon } from "./ui/Icon";
import "./tracker.css";

interface BoardProps {
  applications: ApplicationItem[];
  pending: ReadonlySet<string>;
  onOpen: (app: ApplicationItem, button: HTMLButtonElement) => void;
  onMove: (app: ApplicationItem, stage: Stage) => void;
  mockAction: (app: ApplicationItem) => ReactNode;
}

export function TrackerBoard({ applications, pending, onOpen, onMove, mockAction }: BoardProps) {
  const drag = useRef<{ application: ApplicationItem; pointerId: number } | null>(null);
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
          <div className="tracker-card-top">
            <button type="button" className="tracker-open" aria-label={app.company + " " + app.role} onClick={event => onOpen(app, event.currentTarget)}>
              <strong>{app.company}</strong><span>{app.role}</span>
            </button>
            <span aria-hidden="true" className="tracker-grip" title="Drag to move to another stage"
              onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary || pending.has(app.id)) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { application: app, pointerId: event.pointerId };
                setOver(stage);
              }} />
          </div>
          <span className="tracker-resume"><Icon name="document" size={14} />{app.resume?.label ?? "No resume attached"}</span>
          <div className="tracker-actions">
            <Select id={"tracker-stage-" + app.id} value={stage} aria-label={`Stage for ${app.role} at ${app.company}`} displayValue={pending.has(app.id) ? "Moving…" : "Move to…"}
              disabled={pending.has(app.id)} onChange={event => onMove(app, event.target.value as Stage)}>
              {STAGES.map(([value, name]) => <option value={value} key={value}>{name}</option>)}
            </Select>
            {mockAction(app)}
          </div>
          {app.career_os && <small className="tracker-source" title="Pulling again updates this stage from HubRuby.">From HubRuby</small>}
        </li>)}</ul> : <p className="tracker-empty">No applications</p>}
      </section>;
    })}
  </div>;
}
