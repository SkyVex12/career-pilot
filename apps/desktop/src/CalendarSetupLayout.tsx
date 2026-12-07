import { useId, type ReactNode } from "react";
import { Button } from "./ui";
import { Icon } from "./ui/Icon";

function BackToCalendar({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return <Button className="rd-calendar-back" variant="ghost" size="sm" disabled={disabled} onClick={onClick}
    icon={<Icon name="chevronRight" size={16} />}>Back to Calendar</Button>;
}

type CalendarSetupProps = {
  title: string;
  source: string;
  isLocal: boolean;
  creating: boolean;
  durationMinutes?: number;
  contextSummary: string;
  notices: ReactNode;
  appointment?: ReactNode;
  context: ReactNode;
  preferences: ReactNode;
  audio: ReactNode;
  consent: ReactNode;
  busy: boolean;
  disabled: boolean;
  canSave: boolean;
  onCancel: () => void;
  onSave: () => void;
  onRemove?: () => void;
};

function CalendarFold({ icon, label, value, children }: {
  icon: "briefcase" | "settings" | "headphones";
  label: string;
  value?: string;
  children: ReactNode;
}) {
  return <details className="rd-cal-fold">
    <summary>
      <Icon name={icon} size={17} />
      <span className="rd-cal-fold-label">{label}</span>
      {value && <span className="rd-cal-fold-value" title={value}>{value}</span>}
      <Icon name="chevronDown" size={15} />
    </summary>
    <div className="rd-cal-fold-body">{children}</div>
  </details>;
}

export function CalendarSetupLayout({
  title, source, isLocal, creating, durationMinutes, contextSummary, notices, appointment, context,
  preferences, audio, consent, busy, disabled, canSave, onCancel, onSave, onRemove,
}: CalendarSetupProps) {
  const titleId = useId();
  const bookingFormId = useId();
  if (creating) {
    return <section className="rd-appointment-page" aria-labelledby={titleId}>
      <div className="rd-appointment-scroll" data-select-boundary>
        <div className="rd-appointment-content">
          <BackToCalendar onClick={onCancel} disabled={disabled} />
          <h1 id={titleId}>Schedule a session</h1>
          {notices}
          <form id={bookingFormId} className="rd-appointment-form" onSubmit={event => {
            event.preventDefault();
            if (canSave && !disabled) onSave();
          }}>
            {appointment}
          </form>
          <section className="rd-booking-context" aria-label="Session setup">
            <h2><Icon name="briefcase" size={17} />Session setup</h2>
            {context}
          </section>
        </div>
      </div>
      <footer className="rd-booking-footer">
        {durationMinutes !== undefined && Number.isFinite(durationMinutes) && durationMinutes > 0 &&
          <span className="rd-appointment-duration"><Icon name="clock" size={15} />{durationMinutes} min</span>}
        <Button type="submit" form={bookingFormId} variant="primary" loading={busy} disabled={!canSave || disabled}
          icon={<Icon name="calendar" size={16} />}>Schedule session</Button>
      </footer>
    </section>;
  }
  const saveLabel = isLocal ? "Save changes" : "Save setup";
  return <section className="rd-calendar-setup" aria-labelledby={titleId} data-local={isLocal || undefined}>
    <div className="rd-cal-body">
      <header className="rd-cal-header">
        <div className="rd-cal-heading">
          <BackToCalendar onClick={onCancel} disabled={disabled} />
          <h1 id={titleId}>{title}</h1>
          <p>{source}</p>
        </div>
      </header>

      <div className="rd-cal-scroll">
        {notices}
        <div className="rd-cal-columns">
          {isLocal && <div className="rd-cal-schedule">
            <h2 className="rd-cal-schedule-heading"><span className="ss-section-icon"><Icon name="clock" size={22} /></span>Event details</h2>
            {appointment}
          </div>}
          <div className="rd-cal-setup-options">
            {isLocal && <h2 className="rd-cal-options-title"><span className="ss-section-icon"><Icon name="layers" size={22} /></span>Session setup</h2>}
            {isLocal ? <CalendarFold icon="briefcase" label="Session context" value={contextSummary}>{context}</CalendarFold>
              : <div className="rd-cal-event-context"><h2><Icon name="briefcase" size={17} />Session context</h2>{context}</div>}
            <CalendarFold icon="settings" label="Session preferences">{preferences}{consent}</CalendarFold>
            {audio && <CalendarFold icon="headphones" label="Audio devices" value="This computer">{audio}</CalendarFold>}
          </div>
        </div>
      </div>
    </div>

    <footer className="rd-cal-actions">
      {onRemove && <Button className="rd-cal-remove" variant="ghost" disabled={disabled} onClick={onRemove}
        icon={<Icon name="trash" size={15} />}>Remove context</Button>}
      <div className="rd-cal-finish">
        <Button variant="secondary" disabled={disabled} onClick={onCancel}>Cancel</Button>
        <Button className="rd-cal-save" variant="primary" loading={busy} disabled={!canSave || disabled} onClick={onSave}
          icon={<Icon name="save" size={16} />}>{saveLabel}</Button>
      </div>
    </footer>
  </section>;
}
