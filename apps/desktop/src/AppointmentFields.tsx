import { Field, Input } from "./ui";

type Appointment = { title: string; start?: string; end?: string; all_day?: boolean };
export type AppointmentForm = { title: string; start: string; end: string };

function localInput(instant: string | undefined, allDay: boolean) {
  if (!instant) return "";
  if (allDay) return instant.slice(0, 10);
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function appointmentForm(event: Appointment): AppointmentForm {
  return { title: event.title, start: localInput(event.start, !!event.all_day), end: localInput(event.end, !!event.all_day) };
}

function inputInstant(value: string, original: string | undefined, allDay: boolean) {
  if (!value) return null;
  if (allDay) {
    const date = new Date(value);
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime())
      && date.toISOString().slice(0, 10) === value ? value : null;
  }
  // Keep the original offset at an ambiguous daylight-saving boundary if the time was untouched.
  if (original && value === localInput(original, allDay)) return original;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || localInput(date.toISOString(), false) !== value) return null;
  return date.toISOString();
}

function appointmentTimes(event: Appointment, form: AppointmentForm) {
  const start = inputInstant(form.start, event.start, !!event.all_day);
  const end = inputInstant(form.end, event.end, !!event.all_day);
  if (!start || !end || Date.parse(end) <= Date.parse(start)) return null;
  return { start, end, all_day: !!event.all_day };
}

export function appointmentValues(event: Appointment, form: AppointmentForm) {
  const title = form.title.trim(), times = appointmentTimes(event, form);
  return title && times ? { title, ...times } : null;
}

export function AppointmentFields({ value, event, disabled, onChange }: {
  value: AppointmentForm; event: Appointment; disabled: boolean; onChange: (value: AppointmentForm) => void;
}) {
  const allDay = !!event.all_day;
  const type = allDay ? "date" : "datetime-local";
  return <section aria-label="Appointment">
    <Field label="Title"><Input required maxLength={200} disabled={disabled} value={value.title}
      onChange={e => onChange({ ...value, title: e.target.value })} /></Field>
    <div className="calendar-appointment-times">
      <Field label="Start"><Input required type={type} value={value.start} disabled={disabled}
        onChange={e => onChange({ ...value, start: e.target.value })} /></Field>
      <Field label={allDay ? "End (exclusive)" : "End"} error={value.start && value.end && !appointmentTimes(event, value) ? "Choose an end after the start." : null}>
        <Input required type={type} value={value.end} disabled={disabled}
          onChange={e => onChange({ ...value, end: e.target.value })} />
      </Field>
    </div>
  </section>;
}
