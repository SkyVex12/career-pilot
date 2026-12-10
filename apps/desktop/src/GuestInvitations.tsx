import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, inTauri, rest, type MySeat } from "./api";
import { Notification } from "./AppNotifications";
import { ASSIST_INVITATION_CHANNEL, type AssistInvitationMessage, type AssistInvitationNotice } from "./assistInvitationChannel";
import { MODE_LABEL } from "./calls";
import { Button } from "./ui";
import { ActiveNotificationOutlet } from "./ui/NotificationScope";
import { usePolling } from "./usePolling";
import { prepareForRealCall } from "./practiceAudio";
import { holdSessionNotifications } from "./sessionNotificationQuiet";

interface Invitations {
  seats: MySeat[];
  previousSeat: string | null;
  joining: string | null;
  error: { seatId: string; message: string } | null;
  join: (seat: MySeat) => Promise<boolean>;
  hide: (seatId: string) => void;
  setStarting: (busy: boolean) => void;
}

const InvitationContext = createContext<Invitations | null>(null);
export const useGuestInvitations = () => useContext(InvitationContext);

/** One account-scoped, non-waking read serves the workspace notices and Call's invitation menu. */
export function GuestInvitationProvider({ enabled, running, suppressNotices = false, currentSeat, leftSeat, account, onJoined, children }: {
  enabled: boolean; running: boolean; suppressNotices?: boolean; currentSeat?: string; leftSeat?: string; account?: string; onJoined?: () => void; children: ReactNode;
}) {
  const storageKey = account ? "copilot.assistance.last-seat." + account : null;
  const [previousSeat, setPreviousSeat] = useState<string | null>(() => {
    try { return storageKey ? localStorage.getItem(storageKey) : null; } catch { return null; }
  });
  useEffect(() => {
    if (!currentSeat || !enabled) return;
    setPreviousSeat(currentSeat);
    if (storageKey) try { localStorage.setItem(storageKey, currentSeat); } catch { /* The current window still remembers it. */ }
  }, [currentSeat, enabled, storageKey]);
  const [seats, setSeats] = useState<MySeat[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [quiet, setQuiet] = useState<Set<string>>(() => new Set());
  const announcedDeparture = useRef<string | null>(null);
  useEffect(() => {
    if (running) { announcedDeparture.current = null; return; }
    if (!enabled || suppressNotices || !leftSeat || announcedDeparture.current === leftSeat) return;
    announcedDeparture.current = leftSeat;
    setPreviousSeat(leftSeat);
    setQuiet(ids => { const next = new Set(ids); next.delete(leftSeat); return next; });
  }, [running, enabled, suppressNotices, leftSeat]);
  const [starting, setStarting] = useState(false);
  const [joining, setJoining] = useState<string | null>(null);
  const [error, setError] = useState<Invitations["error"]>(null);
  const joiningNow = useRef(false);
  const active = useRef(false);
  const revision = useRef(0);
  const outlet = useContext(ActiveNotificationOutlet);
  useEffect(() => {
    active.current = enabled;
    if (!enabled) { setSeats([]); setJoining(null); setError(null); }
    return () => { active.current = false; revision.current++; };
  }, [enabled]);
  const load = useCallback(async () => {
    const version = revision.current;
    try {
      const response = await rest.mySeats();
      if (active.current && revision.current === version) setSeats(response.seats);
    } catch {
      if (active.current && revision.current === version) setSeats([]);
      return false;
    }
  }, []);
  usePolling(load, 5000, inTauri && enabled, { immediate: true, timeoutMs: Infinity, whileHidden: running });
  const wasRunning = useRef(running);
  useEffect(() => {
    if (enabled && !running && wasRunning.current) void load();
    wasRunning.current = running;
  }, [running, enabled, load]);
  const shown = enabled ? seats.filter(seat => seat.status === "admitted" && !hidden.has(seat.seat_id)
    && (!seat.expires_at || Date.parse(seat.expires_at) > Date.now())) : [];
  const silence = useCallback((id: string) => setQuiet(ids => ids.has(id) ? ids : new Set(ids).add(id)), []);
  useEffect(() => { if (running && currentSeat) silence(currentSeat); }, [running, currentSeat, silence]);
  const join = async (seat: MySeat) => {
    if (!enabled || running || starting || joiningNow.current || !shown.some(s => s.seat_id === seat.seat_id)) return false;
    const releaseNotifications = holdSessionNotifications();
    joiningNow.current = true;
    const version = revision.current;
    setJoining(seat.seat_id);
    setError(null);
    try {
      if (seat.seat_id === previousSeat) {
        const live = await rest.mySeats();
        if (!active.current || revision.current !== version) return false;
        setSeats(live.seats);
        if (!live.seats.some(row => row.seat_id === seat.seat_id && row.session_id === seat.session_id
          && row.status === "admitted" && (!row.expires_at || Date.parse(row.expires_at) > Date.now()))) return false;
      }
      return await prepareForRealCall(async () => {
        if (!active.current || revision.current !== version) return false;
        await api.seatJoin(seat.session_id, seat.seat_id);
        if (active.current && revision.current === version) { silence(seat.seat_id); onJoined?.(); }
        return true;
      });
    } catch (err) {
      if (active.current && revision.current === version) setError({ seatId: seat.seat_id, message: String(err) });
      return false;
    } finally {
      releaseNotifications();
      joiningNow.current = false;
      if (active.current) setJoining(null);
    }
  };
  const hide = (id: string) => setHidden(ids => new Set(ids).add(id));
  const muted = suppressNotices || running || starting || joining !== null;
  // Invitations stay in the menu. Suppress old pop-ups even after the current session ends.
  useEffect(() => {
    if (!running && !suppressNotices) return;
    for (const seat of shown) if (seat.seat_id !== joining) silence(seat.seat_id);
  }, [running, suppressNotices, joining, shown, silence]);
  const notices = muted ? [] : shown.filter(seat => seat.seat_id !== currentSeat && !quiet.has(seat.seat_id));
  const mutedNow = useRef(muted);
  mutedNow.current = muted;
  const channel = useRef<BroadcastChannel | null>(null);
  const lastShared = useRef<AssistInvitationNotice[]>([]);
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel === "undefined") return;
    const port = new BroadcastChannel(ASSIST_INVITATION_CHANNEL);
    channel.current = port;
    port.onmessage = ({ data }: MessageEvent<AssistInvitationMessage>) => {
      if (data?.type === "request") port.postMessage({ type: "snapshot", requests: mutedNow.current ? [] : lastShared.current } satisfies AssistInvitationMessage);
      if (data?.type === "dismiss" && typeof data.seatId === "string") silence(data.seatId);
    };
    return () => {
      port.postMessage({ type: "snapshot", requests: [] } satisfies AssistInvitationMessage);
      port.close();
      channel.current = null;
    };
  }, [enabled, silence]);
  useEffect(() => {
    const previous = lastShared.current;
    if (notices.length === previous.length && notices.every((seat, i) => seat.seat_id === previous[i].seatId && seat.host_name === previous[i].hostName)) return;
    const requests = notices.map(seat => ({ seatId: seat.seat_id, hostName: seat.host_name }));
    lastShared.current = requests;
    channel.current?.postMessage({ type: "snapshot", requests } satisfies AssistInvitationMessage);
  }, [notices]);
  return <InvitationContext.Provider value={{ seats: shown, previousSeat, joining, error, join, hide, setStarting }}>
    {children}
    {outlet && createPortal(notices.map(seat => (
      <Notification key={seat.seat_id} title={seat.seat_id === previousSeat ? "Assistance available" : "Invitation to assist"} onDismiss={() => silence(seat.seat_id)}
        actions={<Button size="sm" variant="primary" disabled={running || starting || joining !== null} loading={joining === seat.seat_id} onClick={() => void join(seat)}>{seat.seat_id === previousSeat ? "Rejoin" : "Assist"}</Button>}>
        <p><strong>{seat.host_name}</strong>{seat.seat_id === previousSeat
          ? "’s session is still live." : " invited you to assist with " + (seat.title || MODE_LABEL[seat.mode] || "a session") + "."}</p>
        {error?.seatId === seat.seat_id && <p role="alert" className="ui-field-error">{error.message}</p>}
      </Notification>
    )), outlet)}
  </InvitationContext.Provider>;
}
