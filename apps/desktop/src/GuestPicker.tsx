import { useMotionPresence } from "./ui/MotionDisclosure";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useOverlayPopover } from "./overlayPopover";
import { GUESTS_CHANGED, normalizeGuestEmail, recentGuests, validGuestEmail, type GuestPerson, type PlannedGuest } from "./guestStorage";
import { Button, Checkbox, HelpTip, Input } from "./ui";
import { Icon } from "./ui/Icon";

export function GuestPicker({ scope, selected, onChange, disabled }: { scope: string; selected: PlannedGuest[]; onChange: (guests: PlannedGuest[]) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const present = useMotionPresence(open);
  const [search, setSearch] = useState("");
  const [recents, setRecents] = useState(() => recentGuests(scope));
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const position = useOverlayPopover(open, close, button, panel, "start");
  useEffect(() => {
    const update = () => setRecents(recentGuests(scope));
    update(); window.addEventListener("storage", update); window.addEventListener(GUESTS_CHANGED, update);
    return () => { window.removeEventListener("storage", update); window.removeEventListener(GUESTS_CHANGED, update); };
  }, [scope]);
  useEffect(() => { if (open) input.current?.focus({ preventScroll: true }); }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const query = search.trim().toLowerCase();
  const people: GuestPerson[] = recents.filter(p => `${p.name ?? ""} ${p.email}`.toLowerCase().includes(query));
  for (const guest of selected) if (!people.some(p => p.email === guest.email) && `${guest.name ?? ""} ${guest.email}`.toLowerCase().includes(query)) people.push(guest);
  if (validGuestEmail(query) && !people.some(p => p.email === query)) people.push({ email: normalizeGuestEmail(query) });
  const toggle = (person: GuestPerson, checked: boolean) => onChange(checked ? [...selected, { ...person, screen: false, control: false }].slice(0, 2) : selected.filter(p => p.email !== person.email));
  const permission = (email: string, kind: "screen" | "control", checked: boolean) => {
    onChange(selected.map(guest => {
      if (guest.email !== email) return guest;
      if (kind === "control") {
        return { ...guest, control: checked, control_on_share: checked, screen: checked || guest.screen };
      }
      return checked ? { ...guest, screen: true } : { ...guest, screen: false, control: false, control_on_share: false };
    }));
  };
  return <div className="call-guests">
    <div className="call-row"><span className="call-row-label">Assistants<HelpTip label="Assistants">Invite up to two assistants to send notes and talk to you. Invitations are sent when your session starts.</HelpTip></span><div className="call-guest-selection">
      <Button ref={button} size="sm" disabled={disabled} aria-expanded={open} aria-haspopup="dialog" aria-label={selected.length ? `Change assistants, ${selected.length} selected` : undefined} title={selected.length ? selected.map(p => p.name || p.email).join(", ") : undefined} onClick={() => setOpen(o => !o)}>{selected.length ? `${selected.length} assistant${selected.length === 1 ? "" : "s"}` : "Add assistants"}<Icon name="chevronDown" size={16} /></Button>
    </div></div>
    {present && createPortal(<div ref={panel} className="call-popover guest-picker" data-rd-open={open} inert={!open || undefined} aria-hidden={!open || undefined} role="dialog" aria-label="Add assistants" style={position}>
      <div className="guest-picker-search"><Input ref={input} aria-label="Find assistant by name or email" placeholder="Name or email" value={search} onChange={e => setSearch(e.target.value)} /><span className="guest-picker-count" aria-label={`${selected.length} of 2 assistants selected`}>{selected.length}/2</span></div>
      <div className="guest-picker-people">{people.length ? people.map(p => {
        const chosen = selected.find(g => g.email === p.email);
        return <div className="guest-picker-person" key={p.email}><Checkbox checked={!!chosen} disabled={!chosen && selected.length >= 2} onChange={on => toggle(p, on)} label={<span className="guest-person-name" title={p.name ? p.name + " · " + p.email : p.email}><strong>{p.name || p.email}</strong>{p.name && <small>{p.email}</small>}</span>} />
          {chosen && <div className="guest-permissions">
            <Checkbox checked={chosen.screen} onChange={on => permission(p.email, "screen", on)}
              label={<span className="ha-menu-label"><Icon name="monitor" size={16} />View my shared screen</span>} />
            <Checkbox checked={chosen.control && chosen.control_on_share === true} onChange={on => permission(p.email, "control", on)}
              label={<span className="ha-menu-label"><Icon name="mouse" size={16} />Control my mouse and keyboard while I share a display this session</span>} />
            {chosen.control && !chosen.control_on_share && <small className="ui-muted">This saved invitation allows control after you approve a request.</small>}
          </div>}
        </div>;
      }) : query ? <p className="ui-muted">Enter a complete email address.</p> : null}</div>
    </div>, document.body)}
  </div>;
}
