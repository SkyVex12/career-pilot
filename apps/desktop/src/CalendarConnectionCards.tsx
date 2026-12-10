import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CalendarProviderIcon } from "./CalendarProviderIcon";
import { Dialog } from "./ui";
import { Menu } from "./ui/Controls";
import { Icon } from "./ui/Icon";
import "./calendarConnectionMenu.css";

export type CalendarConnection = {
  provider: "google" | "outlook"; connection_id?: string | null; account_label?: string | null;
  available: boolean; connected: boolean; status: string; calendars: { id: string; name: string; unavailable?: boolean }[];
  selected_calendars: string[]; last_sync_at?: string | null; next_sync_at?: string | null;
  last_error?: string | null; authorization_pending?: boolean; outlook_read_consent_required?: boolean;
  authorization_attempt_id?: string | null; authorization_expires_at?: string | null;
  event_details_granted?: boolean | null; shared_calendars_granted?: boolean | null; outlook_shared_consent_required?: boolean;
  event_files_granted?: boolean | null;
};

export const accountKey = (c: CalendarConnection) => c.connection_id ?? c.provider;
export const providerName = (provider: CalendarConnection["provider"]) => provider === "google" ? "Google Calendar" : "Outlook Calendar";

type AccountStatus = { text: string; state: "connected" | "disconnected" | "attention" };

function connectionStatus(account: CalendarConnection, waiting: boolean, syncIssue: boolean): AccountStatus {
  if (waiting) return { text: "Waiting for sign-in", state: "attention" };
  if (account.status === "reauth_required") return { text: "Reconnect needed", state: "disconnected" };
  if (account.status === "error" || syncIssue || (account.connected && account.last_error && !account.outlook_shared_consent_required)) {
    return { text: "Sync needs attention", state: "attention" };
  }
  if (account.connected) return { text: "Connected", state: "connected" };
  return { text: account.available ? "Not connected" : "Setup needed", state: "disconnected" };
}

type Props = {
  connections: CalendarConnection[]; compact: boolean; active: boolean; busy: boolean; confirming: boolean;
  isWaiting: (account: CalendarConnection) => boolean;
  hasSyncIssue: (account: CalendarConnection) => boolean;
  onAdd: (account: CalendarConnection, additional: boolean) => void;
  controls: (account: CalendarConnection) => ReactNode;
};

export function CalendarConnectionCards({ connections, compact, active, busy, confirming, isWaiting, hasSyncIssue, onAdd, controls }: Props) {
  const titleId = useId();
  const accounts = connections.filter(c => c.connection_id || c.connected || c.last_error ||
    isWaiting(c) || c.status === "reauth_required" || c.status === "error");
  const [managedKey, setManagedKey] = useState<string | null>(null);
  const managed = accounts.find(c => accountKey(c) === managedKey);
  const managedStatus = managed ? connectionStatus(managed, isWaiting(managed), hasSyncIssue(managed)) : null;
  const addTile = useRef<HTMLDivElement>(null);
  const focusAdd = () => addTile.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();

  const returnToAdd = useRef(false);
  useEffect(() => {
    if (managedKey === null) return;
    if (!active) setManagedKey(null);
    else if (!managed) {
      setManagedKey(null);
      // Disconnect removes the opening tile. Return the keyboard to the next available action.
      returnToAdd.current = true;
    }
  }, [active, managed, managedKey]);

  useEffect(() => {
    if (!active || !returnToAdd.current || managedKey !== null || confirming) return;
    // The confirmation dialog restores focus when its portal closes.
    const timer = window.setTimeout(() => {
      returnToAdd.current = false;
      focusAdd();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [active, confirming, managedKey]);

  const fitMenu = useCallback(() => {
    const anchor = addTile.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    let top = 0, bottom = window.innerHeight;
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);
      }
    }
    const above = rect.top - top, below = bottom - rect.bottom;
    anchor.dataset.placement = above > below ? "above" : "below";
    anchor.style.setProperty("--calendar-menu-space", `${Math.max(0, Math.max(above, below) - 8)}px`);
  }, []);
  useEffect(() => {
    if (!active) return;
    const fitOpenMenu = () => { if (addTile.current?.querySelector('[role="menu"]')) fitMenu(); };
    window.addEventListener("resize", fitOpenMenu);
    document.addEventListener("scroll", fitOpenMenu, true);
    return () => {
      window.removeEventListener("resize", fitOpenMenu);
      document.removeEventListener("scroll", fitOpenMenu, true);
    };
  }, [active, fitMenu]);

  const providerItems = (["google", "outlook"] as const).map(provider => {
    const account = connections.find(c => c.provider === provider && c.available);
    return {
      label: <span className="calendar-provider-option"><CalendarProviderIcon provider={provider} />{providerName(provider)}</span>,
      disabled: !account || busy, hint: account ? undefined : "Setup needed",
      onSelect: () => {
        if (!account) return;
        focusAdd();
        onAdd(account, connections.some(c => c.provider === provider && c.connected));
      },
    };
  });

  return <section className="calendar-account-section" aria-labelledby={titleId}>
    <h2 id={titleId} className="calendar-account-heading">Calendars</h2>
    <div className="calendar-account-grid" data-empty={accounts.length === 0 || undefined} role="group" aria-label="Calendar accounts">
      {accounts.map(c => {
        const key = accountKey(c), name = providerName(c.provider);
        const status = connectionStatus(c, isWaiting(c), hasSyncIssue(c));
        const descriptionId = `${titleId}-status-${key}`;
        const manageLabel = "Manage " + [name, c.account_label].filter(Boolean).join(" · ");
        const tileStatus: AccountStatus = status.state === "connected" && c.selected_calendars.length === 0
          ? { text: "Choose calendars", state: "attention" } : status;
        const indicator = compact && tileStatus.state !== "connected" ? tileStatus.state : undefined;
        return <button className="calendar-account-tile" key={key} type="button" aria-haspopup="dialog" data-indicator={indicator}
          aria-label={manageLabel} title={indicator ? `${manageLabel} · ${tileStatus.text}` : manageLabel}
          aria-describedby={descriptionId} onClick={() => setManagedKey(key)}>
          <span className="calendar-account-mark" aria-hidden="true"><CalendarProviderIcon provider={c.provider} account /></span>
          <span className="calendar-account-text">
            <span className="calendar-account-label">{c.account_label || name}</span>
            {compact || tileStatus.state === "connected" ? <span id={descriptionId} hidden>{tileStatus.text}</span> :
              <span id={descriptionId} className="calendar-account-status" data-state="attention">{tileStatus.text}</span>}
          </span>
        </button>;
      })}
      <div className="calendar-add-tile" ref={addTile}
        onClickCapture={fitMenu} onFocusCapture={fitMenu} onKeyDownCapture={fitMenu}
        onKeyDown={event => {
          // With both providers disabled, focus stays on the trigger when the menu opens.
          if (event.key === "Escape" && event.target instanceof HTMLButtonElement && event.target.getAttribute("aria-expanded") === "true") {
            event.preventDefault(); event.target.click();
          }
        }}>
        <Menu label="Add calendar" trigger={<Icon name="plus" size={16} />} items={providerItems} />
      </div>
    </div>
    {active && managed && <Dialog open size="sm" title={`Manage ${providerName(managed.provider)}`} description={managed.account_label || undefined}
      onOpenChange={open => { if (!open) setManagedKey(null); }}>
      <div className="calendar-account-settings">
        <span className="calendar-account-status" role="status" data-state={managedStatus?.state}>
          {managedStatus?.text}
        </span>
        {controls(managed)}
      </div>
    </Dialog>}
  </section>;
}
