import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Dialog } from "./ui";
import { Icon } from "./ui/Icon";
import { useDataActivity, usePolling } from "./usePolling";

type Attachment = { attachment_id: string; session_id: string; device_name: string; revoked: boolean; expires_at: string };

const phoneIcon = <svg className="ui-symbol" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true" focusable="false">
  <rect x="6.5" y="2" width="11" height="20" rx="2.5" />
  <path d="M10 5h4m-3 14h2" />
</svg>;

export function CompanionDevices({ sessionId }: { sessionId: string | null }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Attachment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const revision = useRef(0);
  const lifecycle = useRef(0);
  const active = useDataActivity(!!sessionId);

  const load = useCallback(async () => {
    if (!sessionId) return;
    const ticket = ++revision.current;
    setLoading(true);
    try {
      const response = await invoke<{ items: Attachment[] }>("api_call", { method: "GET", path: "/companion/attachments", body: null, refresh: true });
      if (ticket !== revision.current) return;
      setItems(response.items.filter(item => item.session_id === sessionId && !item.revoked && Date.parse(item.expires_at) > Date.now()));
      setError(null);
    } catch (reason) {
      if (ticket === revision.current) setError(String(reason));
      return false;
    } finally {
      if (ticket === revision.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setItems(null);
    setError(null);
    setOpen(false);
    setBusyId(null);
    return () => { lifecycle.current++; revision.current++; };
  }, [load]);

  useEffect(() => { if (active) void load(); }, [active, load]);
  usePolling(load, 5000, open && !busyId && !!sessionId);

  const manage = () => {
    setOpen(true);
    void load();
  };

  const revoke = async (id: string) => {
    const generation = lifecycle.current;
    setBusyId(id);
    try {
      await invoke("api_call", { method: "DELETE", path: `/companion/attachments/${encodeURIComponent(id)}`, body: null });
      if (generation === lifecycle.current) await load();
    } catch (reason) {
      if (generation === lifecycle.current) setError(String(reason));
    } finally {
      if (generation === lifecycle.current) setBusyId(null);
    }
  };

  const count = items?.length ?? 0;
  const status = !sessionId ? "Waiting for session" : error ? "Status unavailable" : items === null ? "Checking…" : count === 0 ? "No phone linked" : count === 1 ? items[0].device_name : `${count} phones linked`;

  return <section className="rd-phone-display" data-phone-display aria-label="Phone guidance">
    <span className="rd-phone-symbol">{phoneIcon}</span>
    <div className="rd-phone-info">
      <strong>Phone guidance</strong>
      <span className="rd-phone-status" role="status" title={status}>{count > 0 && !error && <i aria-hidden="true" />}{status}</span>
    </div>
    <Button size="sm" aria-label={count || error ? "Manage phone displays" : "Connect a phone"} disabled={!sessionId} onClick={manage}>{count || error ? "Manage" : "Connect"}</Button>
    <Dialog open={open} onOpenChange={setOpen} title={count ? "Phone displays" : "Connect a phone"} size="sm"
      footer={<><Button size="sm" icon={<Icon name="refresh" size={15} />} loading={loading} disabled={!!busyId} onClick={() => void load()}>Refresh</Button><Button size="sm" variant="primary" onClick={() => setOpen(false)}>Done</Button></>}>
      <div className="rd-phone-setup">
        <span className="rd-phone-symbol">{phoneIcon}</span>
        <p>In <strong>CoRuby Mobile</strong>, sign in with this account and profile. Open <strong>Session</strong> and connect to this desktop.</p>
      </div>
      {!!count && <ul className="rd-phone-devices" aria-label="Linked phones">{items?.map(item =>
        <li key={item.attachment_id}>
          <div><strong>{item.device_name}</strong><small>Access until {new Date(item.expires_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</small></div>
          <Button size="sm" variant="ghost" icon={<Icon name="unlink" size={15} />} aria-label={`Disconnect ${item.device_name}`} disabled={loading || !!busyId} loading={busyId === item.attachment_id} onClick={() => void revoke(item.attachment_id)}>Disconnect</Button>
        </li>
      )}</ul>}
      <p className="rd-phone-audio"><Icon name="headphones" size={15} />Audio stays on this computer.</p>
      {error && <p role="alert" className="ui-field-error">{error}</p>}
    </Dialog>
  </section>;
}
