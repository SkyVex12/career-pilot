import { MotionDisclosure } from "./ui/MotionDisclosure";
// Guest seats in the UI (ARCHITECTURE.md, "Guest seats"). The host invites another Copilot
// account to follow a live call; the guest watches it read only in their own overlay and, if
// allowed, sends notes that only the host sees.
//
// The host's side: a Guests button in the overlay's header (who is watching, at a glance) that
// opens the guest panel; the guests' notes in a lane of their own (never mixed into the answers,
// each with Ask AI). Invitations include notes and voice; screen access stays explicit.
// Guests' voice turns on by itself on the call's audio output once a guest may talk.
// The guest's side: the invites (Call screen), a notice that this is someone else's private
// call, the note box when notes are allowed, and Leave.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { createPortal } from "react-dom";
import { useOverlayPopover } from "./overlayPopover";
import { useHoverMenu } from "./ui/useHoverMenu";
import { GUESTS_CHANGED, guestScope, invitePlannedGuests, inviteProgress, learnGuestNames, recentGuests, rememberGuest, validGuestEmail, type InviteProgress } from "./guestStorage";
import { Icon, type IconName } from "./ui/Icon";
import "./callDesign.css";
import type { SeatInfo } from "@copilot/protocol";
import { api, inTauri, onLiveAudioChanged, rest } from "./api";
import { useGuestInvitations } from "./GuestInvitations";
import { VOICE_OFF, onVoiceStatus, voiceCommand, type VoiceStatus } from "./voice";
import { MODE_LABEL } from "./calls";
import { GuestScreenView, HostScreenSection, STOP_CONTROL_KEY } from "./screenui";
import { HostReturnControls, HelperReturnControls } from "./returnScreenUI";
import type { SentNote, SessionView } from "./session";
import { Banner, Button, IconButton, Input, MenuList, Select, Switch, cx, type MenuItem } from "./ui";

type Dispatcher = Dispatch<{ type: "note_sent"; id: string; text: string } | { type: "note_asked"; id: string }>;

const OPEN = new Set(["invited", "accepted", "admitted"]);

/** The seats still in play: invited, accepted (waiting to be let in), admitted. */
export function openSeats(seats: SeatInfo[]): SeatInfo[] {
  return seats.filter((x) => OPEN.has(x.status));
}

/** An admitted guest whose app follows the call now. A gateway that does not say counts as
 * connected, as before. */
export function isWatching(x: SeatInfo): boolean {
  return x.status === "admitted" && x.connected !== false;
}

/** "Pavlo, Dana", or "Pavlo · 1 invited": who watches, then who is invited and has not joined. */
export function watchingText(seats: SeatInfo[]): string {
  const watching = seats.filter(isWatching).map((x) => x.name);
  const invited = seats.filter((x) => OPEN.has(x.status) && !isWatching(x)).length;
  const parts = [watching.join(", "), invited ? `${invited} invited` : ""].filter(Boolean);
  return parts.join(" · ");
}

export const NOTE_RESULT: Record<NonNullable<SentNote["result"]>, string> = {
  ok: "Delivered",
  denied: "Notes are off for you",
  expired: "Not delivered: the host was reconnecting",
  rate_limited: "Too fast; wait a moment",
  failed: "Not delivered",
};

const STATUS_TEXT: Record<SeatInfo["status"], string> = {
  invited: "Invited",
  accepted: "Ready to assist",
  admitted: "Not connected",
  declined: "Declined",
  removed: "Removed",
  expired: "Invite expired",
  ended: "Ended",
};

// --- The host ------------------------------------------------------------------------------

/** The host's assistant controls and live connection indicator. Voice stays active when the panel closes. */
export function GuestsButton({ s }: { s: SessionView }) {
  useGuestVoice(s);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const hoverOpened = useRef(false);
  const cancelHover = useRef(() => {});
  const close = useCallback(() => { cancelHover.current(); hoverOpened.current = false; setOpen(false); }, []);
  const hover = useHoverMenu({
    onOpen: () => { if (!open) { hoverOpened.current = true; setOpen(true); } },
    onClose: () => { if (hoverOpened.current) close(); },
    keepOpen: () => Boolean(panel.current?.contains(document.activeElement)),
  });
  cancelHover.current = hover.cancel;
  const position = useOverlayPopover(open, close, button, panel);
  if (!s.running || s.seat) return null;
  const connected = s.connection?.state === "live" && !s.socketClosed
    ? s.seats.filter(seat => seat.status === "admitted" && seat.connected === true).length
    : 0;
  const presence = connected > 0 ? `${connected} assistant${connected === 1 ? "" : "s"} connected` : undefined;
  const paused = !s.sharing && openSeats(s.seats).length > 0;
  return <span className="ov-menu-wrap">
    <IconButton ref={button} label="Assistants" size="sm"
      className={cx("ov-assistants-button", paused && "is-paused")}
      icon={<><Icon name="users" size={16} />{connected > 0 && <span className="ov-assistant-presence" />}</>}
      aria-description={presence} aria-expanded={open} aria-haspopup="dialog"
      title={["Manage assistants", presence, paused && "Sharing paused"].filter(Boolean).join(" · ")}
      onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave}
      onClick={() => { hover.cancel(); hoverOpened.current = false; setOpen(value => !value); }}
    />
    {open && createPortal(<div ref={panel} onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave} className="ov-menu ov-guests call-popover" role="dialog" aria-label="Assistants" style={position}><GuestPanel s={s} /></div>, document.body)}
  </span>;
}
/** The guests' notes, apart from the answers: a small chat that scrolls, newest at the bottom
 * and followed while the host reads there. Ask AI asks a note on the call, as a typed question;
 * nothing else of a note ever reaches the call or a model. */
export function NotesLane({ s, dispatch }: { s: SessionView; dispatch: Dispatcher }) {
  const [error, setError] = useState<string | null>(null);
  const body = useRef<HTMLOListElement>(null);
  const atBottom = useRef(true);
  const count = s.notes.length;
  useLayoutEffect(() => {
    const el = body.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [count]);
  if (count === 0) return null;
  const ask = (id: string, text: string) => {
    setError(null);
    api.askNote(id, text).then(
      () => dispatch({ type: "note_asked", id }),
      (e) => setError(String(e)),
    );
  };
  return (
    <section className="ov-assistant-messages" aria-label="Notes from assistants">
      <h2 className="ov-notes-head">Notes from assistants · only you see them</h2>
      <ol
        className="ov-notes-body"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {s.notes.map((n) => (
          <li key={n.id} className="ov-note">
            <p className="ov-note-from">
              {n.name} <span className="ov-note-time">{noteTime(n.at)}</span>
            </p>
            <p className="ov-note-text">{n.text}</p>
            <button type="button" className="ov-note-ask" disabled={n.asked || !s.running} onClick={() => ask(n.id, n.text)}>
              {n.asked ? "Asked" : "Ask AI"}
            </button>
          </li>
        ))}
      </ol>
      {error && (
        <Banner tone="danger" inlineWhenQuiet>
          {error}
        </Banner>
      )}
    </section>
  );
}

/** "15:04", in the reader's time. */
function noteTime(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const CONSENT_KEY = "seats.consent-seen";

function consentSeen(): boolean {
  try {
    return window.localStorage.getItem(CONSENT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Optional screen permissions. Notes and voice are included with the invitation. */
export const PERMS: { cap: string; label: string; icon: string; title: string; needs?: "voice" | "screen" }[] = [
  { cap: "device.view", label: "Screen", icon: "🖥", title: "Sees your screen while you share it", needs: "screen" },
  {
    cap: "device.control",
    label: "Control",
    icon: "🖱",
    title: `Uses your mouse and keys while you share a whole screen. Stop it any time, or press ${STOP_CONTROL_KEY}`,
    needs: "screen",
  },
];

type Media = { voice: boolean; screen: boolean; screenReturn?: boolean };

/** The capabilities among `caps` this server can grant. */
function grantable(caps: string[], media: Media): string[] {
  return ["note", ...(media.voice ? ["voice"] : []), ...caps.filter((c) => {
    const p = PERMS.find((x) => x.cap === c);
    return p !== undefined && (!p.needs || media[p.needs]);
  })];
}

const screenAccessOptions = [
  { value: "off", label: "No screen access", icon: "shield" },
  { value: "view", label: "View only", icon: "monitor" },
  { value: "control", label: "Remote control", icon: "mouse" },
] as const satisfies readonly { value: string; label: string; icon: IconName }[];
type ScreenAccess = (typeof screenAccessOptions)[number]["value"];

function screenAccessLabel(value: string, label: string) {
  const option = screenAccessOptions.find(item => item.value === value);
  return <span className="ha-menu-label">{option && <Icon name={option.icon} size={16} />}{label}</span>;
}

function screenAccess(caps: string[]): ScreenAccess {
  return caps.includes("device.control") ? "control" : caps.includes("device.view") ? "view" : "off";
}

function withScreenAccess(caps: string[], access: ScreenAccess): string[] {
  if (access === "off") return withCapability(caps, "device.view", false);
  if (access === "control") return withCapability(caps, "device.control", true);
  return withCapability(withCapability(caps, "device.control", false), "device.view", true);
}

function InviteScreenAccess({ caps, media, disabled, onChange }: { caps: string[]; media: Media; disabled?: boolean; onChange: (access: ScreenAccess) => void }) {
  if (!media.screen) return null;
  return <div className="assistant-access"><span>Screen access</span>
    <Select aria-label="What a new assistant may do" value={screenAccess(caps)} disabled={disabled}
      renderOption={screenAccessLabel} popupMinWidth={192} popupClassName="ha-invite-access-menu"
      onChange={event => onChange(event.target.value as ScreenAccess)}>
      {screenAccessOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </Select>
  </div>;
}

function AssistantAccessMenu({ seat, direct, busy, onAccess, onRemove }: {
  seat: SeatInfo; direct: boolean; busy: boolean; onAccess: (access: ScreenAccess) => void; onRemove: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const access = screenAccess(seat.capabilities);
  const implicit = access === "control" && !direct;
  const selected = implicit ? { icon: "mouse" as const, label: "Control by request" } : screenAccessOptions.find(option => option.value === access)!;
  const items: (MenuItem | "separator")[] = screenAccessOptions.map(option => ({
    label: screenAccessLabel(option.value, option.label),
    hint: !implicit && option.value === access && <><Icon name="check" size={14} /><span className="ui-visually-hidden">Selected</span></>,
    disabled: busy,
    onSelect: () => {
      trigger.current?.focus({ preventScroll: true });
      if (option.value !== access || implicit) onAccess(option.value);
    },
  }));
  items.push("separator", {
    label: <span className="ha-menu-label"><Icon name="trash" size={15} />Remove assistant</span>,
    danger: true, disabled: busy,
    onSelect: () => { trigger.current?.focus({ preventScroll: true }); onRemove(); },
  });
  return <span className="ha-actions ui-menu-wrap">
    <button ref={trigger} type="button" className="ha-access-trigger" aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} aria-label={"Screen access and actions for " + seat.name}
      aria-description={selected.label} title={"Screen access: " + selected.label}
      onClick={() => setOpen(value => !value)} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); }
      }}>
      <Icon name={selected.icon} size={16} /><span>{selected.label}</span><Icon name="chevronDown" size={13} />
    </button>
    <MenuList open={open} button={trigger} id={menuId} label={"Screen access for " + seat.name} items={items}
      floating={!trigger.current?.closest(".ov-guests")} close={close} />
  </span>;
}
const INVITE_CAPS_KEY = "seats.invite-caps";

/** Keep optional screen permissions from the last invite; always include notes and voice. */
export function savedInviteCaps(): string[] {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(INVITE_CAPS_KEY) ?? "null");
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      return ["note", "voice", ...v.filter((cap) => cap === "device.view")];
    }
  } catch {
    // Nothing saved, or unreadable: the first-time choice.
  }
  return ["note", "voice"];
}

function saveInviteCaps(caps: string[]) {
  try {
    window.localStorage.setItem(INVITE_CAPS_KEY, JSON.stringify(caps.filter(cap => cap !== "device.control")));
  } catch {
    // Remembered only for convenience.
  }
}

/** Invite with what the guest may do, change it per guest, remove; the screen, guests' voice,
 * and pausing what guests see. In the overlay's Guests popover and on the Call screen. */
export function GuestPanel({ s }: { s: SessionView }) {
  const sid = s.sessionId;
  const panelId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const [inviting, setInviting] = useState(false);
  const [email, setEmail] = useState("");
  const [caps, setCaps] = useState(savedInviteCaps);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seatErrors, setSeatErrors] = useState<Record<string, string>>({});
  const [media, setMedia] = useState<Media>({ voice: false, screen: false });
  const [mediaReady, setMediaReady] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [mediaAttempt, setMediaAttempt] = useState(0);
  const [directSeats, setDirectSeats] = useState<string[]>([]);
  const [showConsent, setShowConsent] = useState(() => !consentSeen());
  const [scope, setScope] = useState<string | null>(null);
  const [progress, setProgress] = useState<InviteProgress | null>(() => sid ? inviteProgress(sid) : null);
  const activeSeats = openSeats(s.seats);
  const rosterKey = activeSeats.map(seat => seat.seat_id + seat.capabilities.join(",")).join("|");
  const hasSpace = activeSeats.length < 2;
  useEffect(() => {
    if (!hasSpace) setInviting(false);
  }, [hasSpace]);
  useEffect(() => {
    api.getSettings().then(value => { if (value?.settings) setScope(guestScope(value.settings, value.signed_in_as)); }, () => undefined);
  }, [sid]);
  useEffect(() => {
    const update = () => setProgress(sid ? inviteProgress(sid) : null);
    update(); window.addEventListener("storage", update); window.addEventListener(GUESTS_CHANGED, update);
    return () => { window.removeEventListener("storage", update); window.removeEventListener(GUESTS_CHANGED, update); };
  }, [sid]);
  // Whether the server can carry voice and the screen at all: no chip that can only fail.
  useEffect(() => {
    if (!sid || !inTauri) return;
    let disposed = false;
    setMediaReady(false);
    setMediaError(false);
    rest.seatsOf(sid).then(
      (r) => {
        if (disposed) return;
        setMedia({ voice: r.voice === true, screen: r.screen === true, screenReturn: r.screen_return === true });
        setDirectSeats(r.seats.filter(seat => seat.control_on_share).map(seat => seat.seat_id));
        setMediaReady(true);
        if (scope) learnGuestNames(scope, r.seats);
      },
      () => { if (!disposed) setMediaError(true); },
    );
    return () => { disposed = true; };
  }, [sid, mediaAttempt, scope, rosterKey]);
  const guarded = async (f: () => Promise<unknown>, done?: string) => {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await f();
      if (done) setMessage(done);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const forSeat = async (seatId: string, f: () => Promise<unknown>) => {
    setSeatErrors(({ [seatId]: _gone, ...rest }) => rest);
    setBusy(true);
    try {
      await f();
    } catch (e) {
      setSeatErrors((m) => ({ ...m, [seatId]: String(e) }));
    } finally {
      setBusy(false);
    }
  };
  if (!sid || !s.running || s.seat) return null;
  const invite = () =>
    guarded(async () => {
      const granted = grantable(caps, media);
      await rest.inviteGuest(sid, email.trim(), granted, granted.includes("device.control"));
      saveInviteCaps(caps);
      setCaps(savedInviteCaps());
      if (scope) {
        rememberGuest(scope, { email: email.trim() });
        void rest.seatsOf(sid).then(value => learnGuestNames(scope, value.seats), () => undefined);
      }
      try {
        window.localStorage.setItem(CONSENT_KEY, "1");
      } catch {
        // Shown again next time; harmless.
      }
      setEmail("");
      setShowConsent(false);
      setInviting(false);
      heading.current?.focus({ preventScroll: true });
    }, "Invitation sent.");
  const pastSeats = s.seats.filter(seat => seat.status !== "removed" && !OPEN.has(seat.status));
  const showInvite = inviting && hasSpace;
  const closeInvite = () => {
    setInviting(false);
    setCaps(savedInviteCaps());
    inviteButton.current?.focus({ preventScroll: true });
  };
  const recentName = showInvite && scope && recentGuests(scope).find(person => person.email === email.trim().toLowerCase())?.name;
  const removeSeat = (seat: SeatInfo) => forSeat(seat.seat_id, async () => {
    await rest.removeGuest(sid, seat.seat_id);
    heading.current?.focus({ preventScroll: true });
  });

  return (
    <section className="host-assistants" aria-labelledby={panelId + "-title"}>
      <header className="ha-header">
        <h2 ref={heading} id={panelId + "-title"} tabIndex={-1}>Assistants</h2>
        <span className="ha-capacity" title={activeSeats.length + " of 2 assistant places used"}>
          <span aria-hidden="true">{activeSeats.length}/2</span>
          <span className="ui-visually-hidden">{activeSeats.length} of 2 assistant places used</span>
        </span>
        {hasSpace && <Button ref={inviteButton} size="sm" variant={showInvite ? "ghost" : "secondary"}
          icon={<Icon name={showInvite ? "close" : "plus"} size={15} />}
          aria-label={showInvite ? "Cancel invitation form" : "Invite assistant"} aria-expanded={showInvite}
          aria-controls={showInvite ? panelId + "-invite" : undefined} disabled={busy}
          onClick={() => {
            if (showInvite) closeInvite();
            else { setError(null); setMessage(null); setInviting(true); }
          }}>{showInvite ? "Cancel" : "Invite"}</Button>}
      </header>

      <MotionDisclosure open={showInvite}><form id={panelId + "-invite"} aria-label="Invite an assistant" className="ha-invite"
        onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && !busy && !event.currentTarget.querySelector('[aria-expanded="true"]')) {
            event.preventDefault(); event.stopPropagation(); closeInvite();
          }
        }}
        onSubmit={event => {
          event.preventDefault();
          if (validGuestEmail(email) && mediaReady && !busy && hasSpace) void invite();
        }}>
        <label htmlFor={panelId + "-email"}>Assistant email</label>
        <Input id={panelId + "-email"} type="email" autoFocus placeholder="name@example.com" value={email}
          onChange={event => setEmail(event.target.value)} disabled={busy} />
        {recentName && <small className="ha-short-name" title={recentName}>{recentName}</small>}
        <InviteScreenAccess caps={caps} media={media} disabled={busy}
          onChange={access => setCaps(current => withScreenAccess(current, access))} />
        {mediaReady && <small>{media.voice ? "Includes private notes and voice." : "Includes private notes."}</small>}
        {media.screen && caps.includes("device.control") && <small>This assistant can use your mouse and keyboard when you share a display during this session.</small>}
        {showConsent && <small>Get the session participants’ agreement before inviting someone.</small>}
        <Button type="submit" size="sm" variant="primary" disabled={busy || !mediaReady || !validGuestEmail(email)}>
          Send invite
        </Button>
      </form></MotionDisclosure>

      {mediaError && <Banner tone="danger" inlineWhenQuiet>Couldn’t load assistant options.{" "}
        <Button size="sm" variant="ghost" onClick={() => setMediaAttempt(attempt => attempt + 1)}>Retry</Button>
      </Banner>}
      {progress && progress.pending > 0 && <p className="ha-feedback" role="status">Sending invitations…</p>}
      {progress && progress.failures.length > 0 && <Banner tone="danger" inlineWhenQuiet>
        <p>Couldn’t invite {progress.failures.map(f => f.guest.name || f.guest.email).join(", ")}.</p>
        <p>{progress.failures[0].error}</p>
        <Button size="sm" disabled={busy} onClick={() => guarded(() => invitePlannedGuests(sid, progress.scope, progress.failures.map(f => f.guest)))}>Retry invitations</Button>
      </Banner>}
      {message && <p className="ha-feedback" role="status">{message}</p>}
      {error && <Banner tone="danger" inlineWhenQuiet>{error}</Banner>}

      {activeSeats.length > 0 ? <ul className="ha-roster" aria-label="Assistants">
        {activeSeats.map(seat => {
          const watching = isWatching(seat);
          const admitted = seat.status === "admitted";
          return <li key={seat.seat_id} className="ha-member">
            <div className="ha-member-bar">
              <span className="ha-avatar" data-connected={watching} aria-hidden="true">
                {seat.name.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join("").toUpperCase()}
              </span>
              <span className="ha-identity"><strong className="ha-short-name" title={seat.name}>{seat.name}</strong>
                <span className="ha-status">{watching ? "Connected" : STATUS_TEXT[seat.status]}</span>
              </span>
              {seat.status === "accepted" && <Button size="sm" aria-label={"Let in " + seat.name} disabled={busy}
                onClick={() => forSeat(seat.seat_id, () => rest.admitGuest(sid, seat.seat_id))}>Let in</Button>}
              {admitted && media.screen
                ? <AssistantAccessMenu seat={seat} direct={directSeats.includes(seat.seat_id)} busy={busy} onRemove={() => void removeSeat(seat)}
                    onAccess={access => void forSeat(seat.seat_id, async () => {
                      const updated = await rest.setGuestCapabilities(sid, seat.seat_id, withScreenAccess(seat.capabilities, access), seat.capabilities, access === "control");
                      setDirectSeats(ids => [...ids.filter(id => id !== seat.seat_id), ...(updated?.control_on_share ? [seat.seat_id] : [])]);
                    })} />
                : (!admitted || mediaReady || mediaError) && <button type="button" className="ha-cancel" disabled={busy}
                    aria-label={(admitted ? "Remove " : "Cancel invite for ") + seat.name}
                    title={(admitted ? "Remove " : "Cancel invite for ") + seat.name} onClick={() => void removeSeat(seat)}>
                    <Icon name={admitted ? "trash" : "close"} size={15} />
                    {seat.status !== "accepted" && <span>{admitted ? "Remove" : "Cancel invite"}</span>}
                  </button>}
            </div>
            {seatErrors[seat.seat_id] && <Banner tone="danger" inlineWhenQuiet title={"Could not update access for " + seat.name}>{seatErrors[seat.seat_id]}</Banner>}
          </li>;
        })}
      </ul> : !showInvite && <p className="ha-empty">No assistants yet</p>}
      {pastSeats.length > 0 && <details className="ha-past">
        <summary>Past invitations <span>{pastSeats.length}</span></summary>
        <ul>{pastSeats.map(seat => <li key={seat.seat_id}><span className="ha-short-name" title={seat.name}>{seat.name}</span><span>{STATUS_TEXT[seat.status]}</span></li>)}</ul>
      </details>}

      <div className="ha-sharing">
        <HostScreenSection s={s} />
        {media.screenReturn && <HostReturnControls s={s} />}
        {activeSeats.some(seat => seat.status === "admitted") && <div className="ha-session-sharing">
          <Icon name="document" size={17} />
          <Switch label="Share transcript and answers" checked={s.sharing} disabled={busy}
            onChange={on => guarded(() => api.setSharing(on))} />
        </div>}
      </div>
      <HostVoice s={s} />
    </section>
  );
}

// --- The guest -----------------------------------------------------------------------------

/** Always shown while watching: whose call this is, and that it is private. */
export function GuestNotice({ s }: { s: SessionView }) {
  if (!s.seat || !s.running) return null;
  return <div className="ov-guest" role="note">You are assisting {s.seat.hostName} with their session. Only {s.seat.hostName} sees your notes.</div>;
}

export function GuestLeaveButton({ s, compact = false }: { s: SessionView; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seatId = s.seat?.seatId;
  if (!seatId || !s.running) return null;
  const leave = async () => {
    setBusy(true); setError(null);
    try { await api.seatLeave(seatId); }
    catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  };
  return <span className="guest-leave">{compact
    ? <IconButton size="sm" label="Leave assistance" icon={<Icon name="signOut" size={16} />} disabled={busy} onClick={leave} />
    : <button type="button" className="ov-ask-btn" disabled={busy} onClick={leave}>{busy ? "Leaving…" : "Leave assistance"}</button>}
    {error && <Banner tone="danger" inlineWhenQuiet>{error}</Banner>}</span>;
}
/** The guest's notes to the host, when the host allows them. */
export function GuestNoteBox({ s, dispatch, multiline = false }: { s: SessionView; dispatch: Dispatcher; multiline?: boolean }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  if (!s.seat || !s.running || !s.seat.capabilities.includes("note")) return null;
  const live = s.connection?.state === "live";
  const last = s.sentNotes[s.sentNotes.length - 1];
  const Field = multiline ? "textarea" : "input";
  const send = () => {
    const value = text.trim();
    if (!value) return;
    setError(null);
    api.seatNote(value).then(
      (id) => {
        dispatch({ type: "note_sent", id, text: value });
        setText("");
      },
      (e) => setError(String(e)),
    );
  };
  return (
    <form
      className="ov-ask"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <Field
        className="ov-ask-input"
        rows={multiline ? 1 : undefined}
        onKeyDown={event => {
          if (multiline && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        aria-label={`Note to ${s.seat.hostName}`}
        value={text}
        maxLength={1000}
        disabled={!live}
        onChange={(e) => setText(e.target.value)}
        placeholder={live ? `A note only ${s.seat.hostName} sees` : "Reconnecting"}
      />
      <button type="submit" className="ov-ask-btn" disabled={!live || !text.trim()}>
        Send note
      </button>
      {last && (
        <span className="ov-note-result" role="status">
          {last.result ? NOTE_RESULT[last.result] : "Sending"}
        </span>
      )}
      {error && (
        <Banner tone="danger" inlineWhenQuiet>
          {error}
        </Banner>
      )}
    </form>
  );
}

/** The Call screen while watching someone else's call. */
export function Watching({ s, dispatch }: { s: SessionView; dispatch: Dispatcher }) {
  if (!s.seat) return null;
  const seat = s.seat;
  return <div className="assistant-workspace">
    <header className="assistant-workspace-head"><div><div className="assistant-eyebrow"><span className="assistant-live-dot" />Assisting live</div><h1>{seat.hostName}’s session</h1><p>{MODE_LABEL[seat.mode] ?? seat.mode}{seat.title ? ` · ${seat.title}` : ""}</p></div><div className="assistant-workspace-actions"><Button size="sm" onClick={() => api.showOverlay(true)}>Conversation overlay</Button><GuestLeaveButton s={s} /></div></header>
    {!seat.hostConnected && <Banner tone="warning">{seat.hostName} is reconnecting.</Banner>}
    {!seat.sharing && <Banner tone="warning">{seat.hostName} paused the session transcript and answers.</Banner>}
    <GuestScreenView s={s} window="main" />
    <HelperReturnControls host={seat.hostName} />
    <section className="assistant-communication" aria-label={`Private communication with ${seat.hostName}`}><div className="assistant-communication-head"><span><Icon name="shield" size={14} />Only {seat.hostName} hears you and sees your notes</span><GuestTalk s={s} /></div><GuestNoteBox s={s} dispatch={dispatch} /></section>
  </div>;
}

/** The Call menu keeps available invitations accessible after their notices are dismissed. */
export function GuestInvites({ running, disabled, onJoined, open: controlledOpen, onOpenChange, onCountChange, onBusyChange }: {
  running: boolean; disabled?: boolean; onJoined?: () => void; open?: boolean; onOpenChange?: (open: boolean) => void; onCountChange?: (count: number) => void; onBusyChange?: (busy: boolean) => void;
}) {
  const invitations = useGuestInvitations();
  const shown = invitations?.seats ?? [];
  const joining = invitations?.joining ?? null;
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlledOpen ?? ownOpen;
  const setOpen = useCallback((value: boolean) => { setOwnOpen(value); onOpenChange?.(value); }, [onOpenChange]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const position = useOverlayPopover(open, close, button, panel);
  useEffect(() => { onCountChange?.(running ? 0 : shown.length); if (running || !shown.length) setOpen(false); }, [shown.length, running, onCountChange, setOpen]);
  useEffect(() => { onBusyChange?.(joining !== null); }, [joining, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  if (!invitations || running || shown.length === 0) return null;
  const rejoin = shown.length === 1 && shown[0].seat_id === invitations.previousSeat ? shown[0] : null;
  const select = async (seat: typeof shown[number]) => {
    if (await invitations.join(seat)) { setOpen(false); onJoined?.(); }
  };
  if (rejoin && !open) return <span className="call-join">
    <Button size="sm" icon={<Icon name="users" size={15} />} loading={joining === rejoin.seat_id}
      disabled={disabled || joining !== null} onClick={() => void select(rejoin)}>Rejoin {rejoin.host_name}</Button>
    {invitations.error && <Banner tone="danger" inlineWhenQuiet>{invitations.error.message}</Banner>}
  </span>;
  return <span className="call-join">
    <Button ref={button} size="sm" disabled={disabled || joining !== null} aria-haspopup="dialog" aria-expanded={open} title="Invitations to assist" onClick={() => setOpen(!open)}>Assist a session<span className="call-count">{shown.length}</span><Icon name="chevronDown" size={14} /></Button>
    {open && createPortal(<div ref={panel} className="call-popover call-join-menu" role="dialog" aria-label="Invitations to assist" style={position}>
      {shown.map(seat => <section key={seat.seat_id} className="call-invitation"><strong>{seat.host_name}</strong><p>{seat.title || MODE_LABEL[seat.mode] || seat.mode}</p><div className="ui-row-inline"><Button size="sm" variant="primary" loading={joining === seat.seat_id} disabled={disabled || joining !== null} onClick={() => void select(seat)}>{seat.seat_id === invitations.previousSeat ? "Rejoin" : "Assist"}</Button><Button size="sm" variant="ghost" disabled={joining !== null} onClick={() => invitations.hide(seat.seat_id)}>Not now</Button></div></section>)}
      {invitations.error && <Banner tone="danger" inlineWhenQuiet>{invitations.error.message}</Banner>}
    </div>, document.body)}
  </span>;
}
// --- Voice ---------------------------------------------------------------------------------

/** The seats whose voice may play: admitted, holding `voice` (their LiveKit identities). */
export function voiceIdentities(seats: SeatInfo[]): string[] {
  return seats.filter((x) => x.status === "admitted" && x.capabilities.includes("voice")).map((x) => `seat:${x.seat_id}`);
}

/** A seat's capabilities with one turned on or off. Control goes with the screen: it needs
 * `device.view`, and goes when that does. */
export function withCapability(caps: string[], cap: string, on: boolean): string[] {
  const gone = on ? [cap] : cap === "device.view" ? [cap, "device.control"] : [cap];
  const rest = caps.filter((c) => !gone.includes(c));
  return on ? [...rest, ...(cap === "device.control" && !rest.includes("device.view") ? ["device.view"] : []), cap] : rest;
}

/** The main window's voice (voice.ts), as it reports it. */
export function useVoice(active: boolean): VoiceStatus {
  const [status, setStatus] = useState<VoiceStatus>(VOICE_OFF);
  useEffect(() => {
    if (!active || !inTauri) { setStatus(VOICE_OFF); return; }
    let disposed = false;
    let off: (() => void) | undefined;
    onVoiceStatus((v) => { if (!disposed) setStatus(v); }).then((f) => {
      if (disposed) f();
      else { off = f; void voiceCommand({ cmd: "status" }); }
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [active]);
  return status;
}

/** Guests' voice on by itself using the call's output, off when none may talk,
 * and who is heard kept in step. Tried once a call: after
 * an error, Try again in the panel. */
export function useGuestVoice(s: SessionView) {
  const hosting = s.running && !s.seat && s.sessionId !== null;
  const status = useVoice(hosting);
  const key = hosting ? voiceIdentities(s.seats).join(",") : "";
  const tried = useRef<string | null>(null);
  useEffect(() => {
    const sid = s.sessionId;
    if (!inTauri || !hosting || !sid || !key || !status.waitingForIsolation || status.host !== "off") return;
    let active = true;
    const retry = async () => {
      const capture = await api.liveAudioStatus(sid).catch(() => null);
      if (active && capture?.isolated) {
        active = false;
        void voiceCommand({ cmd: "host_on", sessionId: sid, allowed: key.split(",") });
      }
    };
    const off = onLiveAudioChanged(retry);
    void off.then(retry);
    return () => { active = false; void off.then(f => f()); };
  }, [hosting, s.sessionId, key, status.waitingForIsolation, status.host]);
  useEffect(() => {
    if (!inTauri || !hosting || !s.sessionId) return;
    const ids = key ? key.split(",") : [];
    if (status.host === "on" || status.host === "checking") {
      void voiceCommand(ids.length > 0 ? { cmd: "host_allowed", identities: ids } : { cmd: "host_off" });
      return;
    }
    if (ids.length === 0) {
      tried.current = null;
      return;
    }
    if (status.host !== "off" || tried.current === s.sessionId) return;
    tried.current = s.sessionId;
    void voiceCommand({ cmd: "host_on", sessionId: s.sessionId, allowed: ids });
  }, [hosting, key, status.host, s.sessionId]);
}

/** Only show connection progress or an actionable error. Output follows the call. */
export function HostVoice({ s }: { s: SessionView }) {
  const wanted = voiceIdentities(s.seats);
  const status = useVoice(s.running);
  const shown = wanted.length > 0 || status.host !== "off";
  if (!shown || !s.sessionId) return null;
  if (status.host !== "checking" && !(status.host === "off" && status.error)) return null;
  const sid = s.sessionId;
  return (
    <section className="seat-section seat-voice" aria-label="Assistants' voice">
      {status.host === "checking" && <span className="seat-hint">Connecting assistant audio…</span>}
      {status.host === "off" && status.error && (
        <Banner tone="danger" inlineWhenQuiet>
          {status.error}{" "}
          <Button size="sm" variant="ghost" onClick={() => void voiceCommand({ cmd: "host_on", sessionId: sid, allowed: wanted })}>
            Try again
          </Button>
        </Banner>
      )}
    </section>
  );
}

/** The overlay header's mute for guests' voice, while it is on. */
export function VoiceMute({ s }: { s: SessionView }) {
  const status = useVoice(s.running && !s.seat);
  if (status.host !== "on") return null;
  const muted = status.hostMuted;
  return <div className="assistant-audio-toggle"><Switch label="Hear assistants" hint={muted ? "Muted on this device" : "Plays through your session audio output"} checked={!muted} onChange={on => void voiceCommand({ cmd: "host_mute", on: !on })} /></div>;
}

/** The guest's Talk: held (or kept on), their microphone goes to the host alone. */
export function GuestTalk({ s }: { s: SessionView }) {
  const seatId = s.seat && s.running && s.seat.capabilities.includes("voice") ? s.seat.seatId : null;
  const status = useVoice(seatId !== null);
  const [keep, setKeep] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    if (seatId) void voiceCommand({ cmd: "guest_on", seatId });
    else void voiceCommand({ cmd: "guest_off" });
  }, [seatId]);
  if (!seatId || !s.seat) return null;
  const talk = (on: boolean) => void voiceCommand({ cmd: "guest_talk", on });
  const host = s.seat.hostName;
  const ready = status.guest === "on";
  return (
    <div className="ov-talk">
      <button
        type="button"
        className={cx("ov-talk-btn", status.talking && "is-talking")}
        disabled={!ready || keep}
        onPointerDown={() => talk(true)}
        onPointerUp={() => talk(false)}
        onPointerLeave={() => !keep && status.talking && talk(false)}
      >
        {status.talking ? `Talking to ${host}…` : `Hold to talk to ${host}`}
      </button>
      <label className="ov-talk-keep">
        <input
          type="checkbox"
          checked={keep}
          disabled={!ready}
          onChange={(e) => {
            setKeep(e.target.checked);
            talk(e.target.checked);
          }}
        />
        Keep talking
      </label>
      {status.guest === "connecting" && <span className="ov-note-result">Connecting voice…</span>}
      {status.error && (
        <Banner tone="danger" inlineWhenQuiet>
          {status.error}
        </Banner>
      )}
    </div>
  );
}
