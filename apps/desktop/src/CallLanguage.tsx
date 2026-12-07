import { useEffect, useRef, useState, type ReactNode } from "react";
import items from "./callLanguages.json";
import { request } from "./api";
import { Banner, Field, HelpTip, Select } from "./ui";
import { Icon } from "./ui/Icon";
import { useDataActivity } from "./usePolling";

type Preference = { spoken_language: string };
/** Mounted under the account/profile boundary; a draft never crosses profiles. */
export function CallLanguage({ value, onChange, disabled = false, standalone = false, onReady, onSettled, requestKey, savedLanguage, answerFormat, children }: { value: string; onChange: (value: string) => void; disabled?: boolean; standalone?: boolean; onReady?: (ready: boolean) => void; onSettled?: () => void; requestKey?: number; savedLanguage?: string; answerFormat?: ReactNode; children?: ReactNode }) {
  const active = useDataActivity();
  const initialized = useRef<{ key?: number } | null>(null);
  const edits = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (!active || (initialized.current && initialized.current.key === requestKey)) return;
    let alive = true;
    const beforeEdit = edits.current;
    const apply = (language: string) => {
      if (!alive || edits.current !== beforeEdit) return;
      initialized.current = { key: requestKey };
      onChange(language);
      onReady?.(items.some(item => item.id === language));
    };
    onReady?.(items.some(item => item.id === value));
    setError(null);
    if (savedLanguage) {
      apply(savedLanguage);
      onSettled?.();
      return;
    }
    // Choices are bundled. Only the account's saved preference is loaded in the
    // background, and an explicit selection always wins over a late response.
    void request<Preference>("GET", "/profile/call-preferences").then(pref => {
      if (!pref || typeof pref.spoken_language !== "string") throw new Error("Invalid saved language.");
      apply(pref.spoken_language);
    }).catch(reason => {
      if (!alive || edits.current !== beforeEdit) return;
      if (!String(reason).includes("HTTP 404")) setError("Couldn’t load your saved language. You can choose one for this session.");
      apply(value);
    }).finally(() => { if (alive) onSettled?.(); });
    return () => { alive = false; };
  }, [active, requestKey, savedLanguage]); // Profile switches remount the component.
  const change = (language: string) => {
    edits.current++;
    initialized.current = { key: requestKey };
    onChange(language);
    onReady?.(items.some(item => item.id === language));
    setError(null);
  };
  const selection = items.find(item => item.id === value);
  const controls = <div className="ui-disclosure-body call-customize">
      {error && <Banner tone="danger" title="Saved language">{error}</Banner>}
      {answerFormat && <div className="customize-group">{answerFormat}</div>}
      <div className="customize-group">
        {children}
        <div className="customize-row">
          <span className="customize-label">Language<HelpTip label="Language">Spoken language for transcription and answers.</HelpTip></span>
          <div className="customize-control customize-language-control">
            <Field label="Language" hideLabel>
              <Select aria-label="Language" searchLabel="Search languages" searchPlaceholder="Search" popupClassName="session-language-menu" value={value} disabled={disabled} onChange={e => change(e.target.value)}>
                {!items.some(item => item.id === value) && <option value={value} disabled>{value} · unavailable</option>}
                {items.map(item => <option key={item.id} value={item.id} lang={item.id} dir={item.direction ?? "auto"}>{item.native_name && item.native_name !== item.name ? `${item.native_name} · ${item.name}` : item.name}</option>)}
              </Select>
            </Field>
          </div>
        </div>
      </div>
    </div>;
  if (standalone) return controls;
  return <details className="call-options ui-disclosure" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <Icon name="settings" size={16} /><span className="call-options-title">Customize</span>
      <span className="ui-disclosure-meta">
        {selection?.name ?? value} · session language
      </span>
    </summary>
    {controls}
  </details>;
}
