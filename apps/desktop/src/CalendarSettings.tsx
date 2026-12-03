import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import { notifyCalendarPreferencesChanged } from "./calendarEvents";
import { Button, Card, ConfirmDialog, Switch } from "./ui";
import { useDataActivity } from "./usePolling";

type Preferences = { sync_invitation_materials: boolean; excluded_event_count?: number };
const path = "/calendars/preferences";
// A user can reopen Settings while their previous change is still reaching the server.
const pendingWrites = new Map<string, Promise<Preferences>>();

export function CalendarSettings({ accountScope }: { accountScope: string }) {
  const active = useDataActivity();
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    if (!active) return;
    const ticket = ++generation.current;
    const load = async () => {
      setBusy(true); setError(null);
      try {
        await pendingWrites.get(accountScope)?.catch(() => {});
        if (generation.current !== ticket) return;
        const value = await request<Preferences>("GET", path, undefined, { accountScope, refresh: true });
        if (generation.current === ticket) setPrefs(value);
      } catch {
        if (generation.current === ticket) setError("Couldn’t load calendar settings.");
      } finally {
        if (generation.current === ticket) setBusy(false);
      }
    };
    void load();
    return () => { generation.current++; };
  }, [accountScope, active, attempt]);

  const save = async (enabled?: boolean) => {
    if (!active || busy || pendingWrites.has(accountScope)) return;
    const ticket = ++generation.current;
    setBusy(true); setError(null);
    const pending = enabled === undefined
      ? request<Preferences>("DELETE", path + "/exclusions", undefined, { accountScope })
      : request<Preferences>("PUT", path, { sync_invitation_materials: enabled }, { accountScope });
    pendingWrites.set(accountScope, pending);
    try {
      const value = await pending;
      notifyCalendarPreferencesChanged(accountScope);
      if (generation.current === ticket) setPrefs(value);
    } catch {
      if (enabled === undefined) throw new Error("Couldn’t restore excluded events. Try again.");
      if (generation.current === ticket) setError("Couldn’t save calendar settings.");
    } finally {
      pendingWrites.delete(accountScope);
      if (generation.current === ticket) setBusy(false);
    }
  };

  const excluded = prefs?.excluded_event_count ?? 0;
  return <Card title="Session materials">
    <div className="ui-stack">
      {prefs && <Switch label="Automatically sync invitations and attachments" checked={prefs.sync_invitation_materials}
        hint="Applies to all your connected calendars and profiles. Sessions that use these materials are private to your CoRuby account."
        disabled={busy} onChange={enabled => void save(enabled)} />}
      {!prefs && busy && <p role="status" className="ui-field-hint">Loading calendar settings…</p>}
      {error && <div className="ui-row-inline"><span role="alert" className="ui-field-error">{error}</span>
        <Button size="sm" onClick={() => setAttempt(value => value + 1)}>Retry</Button></div>}
      {excluded > 0 && <div className="ui-row-inline">
        <span className="ui-field-hint">{excluded} {excluded === 1 ? "event excluded" : "events excluded"} from sync</span>
        <Button variant="link" size="sm" disabled={busy} onClick={() => setConfirm(true)}>Restore excluded events</Button>
      </div>}
    </div>
    <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Restore excluded events?" confirmLabel="Restore events" danger={false}
      onConfirm={() => save()}>
      Previously excluded events across your profiles will include their invitations and attachments when automatic sync is on.
    </ConfirmDialog>
  </Card>;
}
