import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import items from "./callLanguages.json";
import type { SessionView } from "./session";
import { Banner, Select } from "./ui";
import "./liveCallLanguage.css";

/** One selected language applies to both incoming speech and new answers. Existing text stays. */
export function LiveCallLanguage({ session, compact = false, inPreferences = false }: { session: SessionView; compact?: boolean; inPreferences?: boolean }) {
  const [pending, setPending] = useState<{ id: string; language: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const lastRequest = useRef<string | null>(null);
  const connected = session.running && session.connection?.state === "live";

  useEffect(() => {
    generation.current++;
    setPending(null);
    setError(null);
    lastRequest.current = null;
    return () => { generation.current++; };
  }, [session.sessionId]);

  useEffect(() => {
    if (!lastRequest.current || session.languageResult?.requestId !== lastRequest.current) return;
    setPending(null); setError(session.languageResult.error); lastRequest.current = null;
  }, [session.languageResult]);

  useEffect(() => {
    if (!connected && pending) { setPending(null); setError("Connection interrupted. The current language will be confirmed after reconnecting."); }
    else if (connected) setError(value => value?.startsWith("Connection interrupted.") ? null : value);
  }, [connected, pending]);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => { setPending(null); setError("The language change was not confirmed. Check the current language, then try again."); }, 30000);
    return () => clearTimeout(timer);
  }, [pending]);

  const change = async (language: string) => {
    if (!connected || session.seat || !session.languageSwitching || pending || language === session.spokenLanguage || !items.some(item => item.id === language)) return;
    const requestId = crypto.randomUUID(), ticket = generation.current;
    lastRequest.current = requestId; setPending({ id: requestId, language }); setError(null);
    try { await api.setSpokenLanguage(language, requestId); }
    catch (reason) { if (ticket === generation.current && lastRequest.current === requestId) { setPending(null); setError(`Could not change the session language. ${String(reason)}`); } }
  };

  const value = session.spokenLanguage ?? "";
  const pendingName = items.find(item => item.id === pending?.language)?.name ?? pending?.language;
  const disabled = !connected || !!session.seat || !session.languageSwitching || !value || !!pending;
  const hint = pending ? `Changing to ${pendingName}…` : !connected ? "Reconnect to change language." : !session.languageSwitching ? "Update the server to change language during sessions." : "Changes apply to new speech and answers.";
  return <div className={`live-call-language${compact ? " is-compact" : ""}`}>
    {!compact && !inPreferences && <span className="ui-field-label">Spoken language</span>}
    <Select aria-label="Session language" searchLabel="Search session languages" searchPlaceholder="Search" popupClassName="session-language-menu"
      openOnHover={compact} popupMinWidth={compact ? 160 : 0} popupMaxHeight={252}
      value={value} disabled={disabled} title={hint} onChange={event => void change(event.target.value)}>
      {!items.some(item => item.id === value) && <option value={value} disabled>{value || "Language unavailable"}</option>}
      {items.map(item => <option key={item.id} value={item.id} lang={item.id} dir={item.direction ?? "auto"}>{item.native_name && item.native_name !== item.name ? `${item.native_name} · ${item.name}` : item.name}</option>)}
    </Select>
    {(pending || (!compact && (!inPreferences || disabled))) && <span className="ui-field-hint" role={pending ? "status" : undefined}>{hint}</span>}
    {error && <Banner tone="danger">{error}</Banner>}
  </div>;
}
