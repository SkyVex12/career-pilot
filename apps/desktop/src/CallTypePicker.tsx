import { useId } from "react";
import { Icon } from "./ui/Icon";
import "./callTypePicker.css";

type CallType = "interview" | "meeting";

export function CallTypePicker({ value, onChange, disabled }: {
  value: CallType; onChange: (value: CallType) => void; disabled: boolean;
}) {
  const name = useId();
  return <fieldset className="call-type-picker" data-tour="session-type" role="radiogroup" disabled={disabled}>
    <legend>Session type</legend>
    <div className="call-type-options">
      {([["interview", "Interview", "briefcase"], ["meeting", "Work", "work"]] as const).map(([mode, label, icon]) => (
        <label key={mode} className="call-type-option">
          <Icon name={icon} size={16} /><span>{label}</span>
          <input type="radio" name={name} value={mode} checked={value === mode} onChange={() => onChange(mode)} />
        </label>
      ))}
    </div>
  </fieldset>;
}
