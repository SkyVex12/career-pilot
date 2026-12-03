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
  event_details_granted?: boolean | null; shared_calendars_granted?: boolean | null; outlook_shared_consent_required?: boolean;
  event_files_granted?: boolean | null; mail_threads_granted?: boolean | null;
};

export const accountKey = (c: CalendarConnection) => c.connection_id ?? c.provider;
export const providerName = (provider: CalendarConnection["provider"]) => provider === "google" ? "Google Calendar" : "Outlook Calendar";

function connectionStatus(account: CalendarConnection, waiting: boolean, syncIssue: boolean) {
  if (waiting || account.authorization_pending) return "Waiting for sign-in";
  if (account.status === "reauth_required") return "Reconnect needed";
  if (account.status === "error" || syncIssue || (account.connected && account.last_error)) return "Sync needs attention";
  if (account.connected) return "Connected";
  return account.available ? "Not connected" : "Setup needed";
}

type Props = {
  connections: CalendarConnection[]; active: boolean; busy: boolean; confirming: boolean;
  isWaiting: (account: CalendarConnection) => boolean;
  hasSyncIssue: (account: CalendarConnection) => boolean;
  onAdd: (account: CalendarConnection, additional: boolean) => void;
  controls: (account: CalendarConnection) => ReactNode;
};

export function CalendarConnectionCards({ connections, active, busy, confirming, isWaiting, hasSyncIssue, onAdd, controls }: Props) {
  const titleId = useId();
  const accounts = connections.filter(c => c.connection_id || c.connected || c.last_error ||
    isWaiting(c) || c.authorization_pending || c.status === "reauth_required" || c.status === "error");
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
    let top = 0, bottom = window.innerHeight, left = 0, right = window.innerWidth;
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
        top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);
      }
      if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
        left = Math.max(left, bounds.left); right = Math.min(right, bounds.right);
      }
    }
    const above = rect.top - top, below = bottom - rect.bottom;
    const width = Math.min(208, Math.max(0, right - left - 8));
    anchor.dataset.placement = above > below ? "above" : "below";
    anchor.style.setProperty("--calendar-menu-space", `${Math.max(0, Math.max(above, below) - 8)}px`);
    anchor.style.setProperty("--calendar-menu-width", `${width}px`);
    anchor.style.setProperty("--calendar-menu-left", `${Math.max(left + 4, Math.min(rect.left, right - width - 4)) - rect.left}px`);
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
    <h2 id={titleId} className="calendar-account-heading"><Icon name="calendar" size={16} />Calendar connections</h2>
    <div className="calendar-account-grid" data-empty={accounts.length === 0 || undefined} role="group" aria-label="Calendar accounts">
      {accounts.map(c => {
        const key = accountKey(c), name = providerName(c.provider);
        const status = connectionStatus(c, isWaiting(c), hasSyncIssue(c));
        const descriptionId = `${titleId}-status-${key}`;
        const manageLabel = "Manage " + [name, c.account_label].filter(Boolean).join(" · ");
        const needsSelection = status === "Connected" && c.selected_calendars.length === 0;
        return <button className="calendar-account-tile" key={key} type="button" aria-haspopup="dialog"
          aria-label={manageLabel} title={manageLabel} aria-describedby={descriptionId} onClick={() => setManagedKey(key)}>
          <CalendarProviderIcon provider={c.provider} account />
          <span className="calendar-account-text">
            <span className="calendar-account-label">{c.account_label || name}</span>
            <span id={descriptionId} className="calendar-account-status" data-state={status === "Connected" ? "connected" : "attention"}>
              {needsSelection ? "Choose calendars" : status}
            </span>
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
        <Menu label="Add calendar account" trigger={<><Icon name="plus" size={20} /><span>Add calendar</span></>} items={providerItems} />
      </div>
    </div>
    {active && managed && <Dialog open size="sm" title={`Manage ${providerName(managed.provider)}`} description={managed.account_label || undefined}
      onOpenChange={open => { if (!open) setManagedKey(null); }}>
      <div className="calendar-account-settings">
        <span className="calendar-account-status" role="status" data-state={managedStatus === "Connected" ? "connected" : "attention"}>
          {managedStatus}
        </span>
        {controls(managed)}
      </div>
    </Dialog>}
  </section>;
}
