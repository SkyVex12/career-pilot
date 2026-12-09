import { useId, useRef, useState } from "react";
import { ACCENT_PRESETS, Button, Input, normalizeAccent, useAccent } from "./ui";
import { Icon } from "./ui/Icon";

export function AccentPicker() {
  const [accent, setAccent] = useAccent();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(accent);
  const id = useId();
  const customButton = useRef<HTMLButtonElement>(null);
  const selection = ACCENT_PRESETS.find(preset => preset.color === accent);
  const validColor = normalizeAccent(draft);

  function closeEditor() {
    setEditing(false);
    customButton.current?.focus();
  }

  return <div className="prefs-accent">
    <div className="prefs-accent-row">
      <div className="prefs-accent-heading">
        <span id={id} className="ui-field-label">Accent color</span>
        <span className="prefs-accent-name">{selection?.name ?? accent.toUpperCase()}</span>
      </div>
      <div className="prefs-accent-controls">
        <div role="radiogroup" aria-labelledby={id} className="prefs-accent-presets">
          {ACCENT_PRESETS.map(({ name, color }) => <label className="prefs-accent-swatch" key={color} title={name}>
            <input type="radio" name={id} aria-label={name} checked={accent === color}
              onChange={() => { setAccent(color); setEditing(false); }} />
            <span aria-hidden="true" style={{ backgroundColor: color }}>
              {accent === color && <Icon name="check" size={14} />}
            </span>
          </label>)}
        </div>
        <Button size="sm" ref={customButton} aria-expanded={editing} aria-controls={editing ? id + "-editor" : undefined}
          icon={selection ? undefined : <span className="prefs-custom-swatch" aria-hidden="true" style={{ backgroundColor: accent }} />}
          onClick={() => { setDraft(accent); setEditing(!editing); }}>
          Custom
        </Button>
      </div>
    </div>
    {editing && <form id={id + "-editor"} aria-label="Custom accent" className="prefs-accent-editor"
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); closeEditor(); } }}
      onSubmit={event => { event.preventDefault(); if (validColor) { setAccent(validColor); closeEditor(); } }}>
      <input type="color" aria-label="Choose custom color" value={validColor ?? accent}
        onChange={event => setDraft(event.currentTarget.value)} />
      <label htmlFor={id + "-hex"}>Hex color</label>
      <Input id={id + "-hex"} autoFocus value={draft} spellCheck={false} maxLength={7}
        placeholder="#3366cc" onChange={event => setDraft(event.currentTarget.value)} />
      <Button size="sm" type="submit" disabled={!validColor}>Apply</Button>
    </form>}
  </div>;
}
