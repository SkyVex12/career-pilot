// The workspace keeps the active profile with its navigation. Only an explicit
// Small or Medium action changes native bounds.
import { useCardWindow } from "./cardWindow";
import { api, inTauri, type SettingsView } from "./api";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CoRubyWordmark, RubyMark } from "./ui/RubyMark";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Menu, MenuList, Select, Tooltip, useToast, type MenuItem } from "./ui";
import type { ProfileState } from "./profiles";
import type { SessionView } from "./session";
import { AccountUsageProvider } from "./Usage";
import { WalletBadge, WalletProvider } from "./Wallet";
import { Icon, type IconName } from "./ui/Icon";

import { SoftwareUpdates, type SoftwareUpdateControls } from "./SoftwareUpdates";
import { WorkspaceQuickSettings } from "./WorkspaceQuickSettings";
import { useHoverMenu, WORKSPACE_MENU_OPEN } from "./ui/useHoverMenu";
import { PageHeadingHost } from "./ui/Layout";

export interface WorkspaceWindowActions {
  compact: (mode?: "toolbar" | "dot") => void;
  expand: () => Promise<boolean>;
}
const CompactWindowRegistration = createContext<((actions: WorkspaceWindowActions | null) => void) | null>(null);
export function useWorkspaceCompactWindow(enabled: boolean, compact: (mode?: "toolbar" | "dot") => void, expand: () => Promise<boolean>) {
  const register = useContext(CompactWindowRegistration);
  const latest = useRef({ compact, expand });
  latest.current = { compact, expand };
  useEffect(() => {
    if (!enabled) return;
    register?.({ compact: mode => latest.current.compact(mode), expand: () => latest.current.expand() });
    return () => register?.(null);
  }, [enabled, register]);
}

const WorkspaceQuickSettingsContext = createContext<(() => void) | null>(null);
export const useWorkspaceOpenQuickSettings = () => useContext(WorkspaceQuickSettingsContext);

const CallBusyContext = createContext<((busy: boolean) => void) | null>(null);
export function useWorkspaceCallBusy(busy: boolean) {
  const report = useContext(CallBusyContext);
  useEffect(() => { report?.(busy); return () => report?.(false); }, [busy, report]);
}

const NavigationContext = createContext<ReactNode>(null);
const sidebarQuery = "(min-width: 720px)";
function useSidebarLayout() {
  const [wide, setWide] = useState(() => window.matchMedia?.(sidebarQuery).matches ?? window.innerWidth >= 720);
  useEffect(() => {
    const query = window.matchMedia?.(sidebarQuery);
    if (!query) return;
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}

type ProfileSwitchProps = {
  state: ProfileState;
  signedInAs?: string | null;
  running: boolean;
  onSwitch: (id: string | null) => void;
  error: string | null;
};
const ProfileSwitchContext = createContext<ProfileSwitchProps | null>(null);
export function WorkspaceProfileSwitch({ busy = false }: { busy?: boolean }) {
  const props = useContext(ProfileSwitchContext);
  return props && <ProfileSwitch {...props} running={props.running || busy} inline />;
}
export function WorkspaceMenu({ currentPage, children }: { currentPage?: string; children?: ReactNode } = {}) {
  const navigation = useContext(NavigationContext);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const id = useId();
  const openedByHover = useRef(false);
  const fitMenu = () => {
    const panel = menuRef.current?.querySelector<HTMLElement>(".workspace-menu-panel");
    if (!panel || !menuRef.current?.open) return;
    const cardBottom = menuRef.current.closest(".workspace-card")?.getBoundingClientRect().bottom ?? window.innerHeight;
    const available = Math.min(window.innerHeight - 16, cardBottom - 12) - panel.getBoundingClientRect().top;
    panel.style.setProperty("--menu-available-height", `${Math.max(0, available)}px`);
  };
  const contains = (target: Node | null) => {
    if (!target) return false;
    if (menuRef.current?.contains(target)) return true;
    // The account popup is portaled outside this navigation panel.
    return [...(menuRef.current?.querySelectorAll('[aria-controls]') ?? [])].some(control => {
      const popup = document.getElementById(control.getAttribute("aria-controls") ?? "");
      return popup?.contains(target);
    });
  };
  const changeOpen = (next: boolean, fromHover = false) => {
    if (!menuRef.current) return;
    if (next && !menuRef.current.open) document.dispatchEvent(new CustomEvent(WORKSPACE_MENU_OPEN, { detail: { id } }));
    openedByHover.current = next && fromHover;
    menuRef.current.open = next;
  };
  const hover = useHoverMenu({
    onOpen: () => { if (!menuRef.current?.open) changeOpen(true, true); },
    onClose: () => { if (openedByHover.current) changeOpen(false); },
    keepOpen: () => contains(document.activeElement) && document.activeElement !== menuRef.current?.querySelector("summary"),
  });
  useEffect(() => {
    window.addEventListener("resize", fitMenu);
    const dismiss = (event: Event) => {
      if (menuRef.current?.open && !contains(event.target as Node)) { hover.cancel(); changeOpen(false); }
    };
    const otherOpened = (event: Event) => {
      if ((event as CustomEvent<{ id: string }>).detail.id !== id) { hover.cancel(); changeOpen(false); }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !menuRef.current?.open) return;
      const returnFocus = contains(document.activeElement);
      hover.cancel(); changeOpen(false);
      if (returnFocus) menuRef.current.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    document.addEventListener(WORKSPACE_MENU_OPEN, otherOpened);
    return () => {
      window.removeEventListener("resize", fitMenu);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
      document.removeEventListener(WORKSPACE_MENU_OPEN, otherOpened);
    };
  }, [id]);
  return <details ref={menuRef} onToggle={fitMenu} className={currentPage ? "workspace-menu rd-page-jump" : "workspace-menu"}>
    <summary data-tour={currentPage ? "workspace-navigation" : undefined} aria-label={currentPage ? `Workspace navigation, current page: ${currentPage}` : "App menu"} title="Workspace navigation" onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave} onClick={event => {
      event.preventDefault(); hover.cancel();
      if (openedByHover.current) openedByHover.current = false;
      else changeOpen(!menuRef.current?.open);
    }}>{currentPage ? <><span>{currentPage}</span><Icon name="chevronDown" size={15} /></> : <Icon name="menu" size={20} />}</summary>
    <div className="workspace-menu-panel" onPointerEnter={hover.onPointerEnter} onPointerLeave={hover.onPointerLeave} onClick={event => {
      if ((event.target as HTMLElement).closest("button.shell-link")) {
        hover.cancel();
        changeOpen(false);
        menuRef.current?.querySelector("summary")?.focus();
      }
    }}>{navigation}{children}</div>
  </details>;
}

export type Tab = "start" | "calendar" | "applications" | "work" | "agents" | "history" | "credits" | "settings" | "debug";

interface NavItem {
  tab: Tab;
  label: string;
  icon: IconName;
  badge?: ReactNode;
  live?: boolean;
}

export function Shell({
  tab,
  onTab,
  onTrackerIntent,
  session,
  profiles,
  onSwitchProfile,
  profileError,
  usageAccount,
  walletScope,
  lastKnownCredits,
  signedInAs,
  onSignOut,
  version,
  softwareUpdates,
  support,
  showDebug,
  pending,
  onWindowActionsChanged,
  children,
}: {
  tab: Tab;
  onTab: (t: Tab) => void;
  onTrackerIntent?: () => void;
  session: SessionView;
  profiles: ProfileState;
  onSwitchProfile: (id: string | null) => void;
  profileError: string | null;
  usageAccount?: string;
  walletScope?: string | null;
  lastKnownCredits?: SettingsView["last_known_credits"];
  signedInAs?: string | null;
  onSignOut?: () => Promise<void>;
  version: string | null;
  softwareUpdates?: SoftwareUpdateControls;
  support?: ReactNode;
  showDebug: boolean;
  /** Facts waiting for review across companies (Work's count). */
  pending?: number;
  /** Native page navigation restores compact bounds through the mounted call screen. */
  onWindowActionsChanged?: (actions: WorkspaceWindowActions | null) => void;
  children: ReactNode;
}) {
  useCardWindow();
  const showSidebar = useSidebarLayout();
  const profileAlertId = useId();
  const toast = useToast();
  const signingOut = useRef(false);
  const [signOutPending, setSignOutPending] = useState(false);
  const signOut = async () => {
    if (!onSignOut || signingOut.current) return;
    signingOut.current = true;
    setSignOutPending(true);
    try {
      await onSignOut();
    } catch (error) {
      toast({ tone: "error", text: String(error) });
    } finally {
      signingOut.current = false;
      setSignOutPending(false);
    }
  };
  const [callBusy, setCallBusy] = useState(false);
  const [quickSettingsOpen, setQuickSettingsOpen] = useState(false);
  const [updateAnchor, setUpdateAnchor] = useState<HTMLButtonElement | null>(null);
  const closeUpdatePreferences = useCallback(() => setUpdateAnchor(null), []);
  const updatesEnabled = softwareUpdates?.view?.updates.enabled;
  const updater = updatesEnabled ? softwareUpdates : null;
  useEffect(() => { if (!updatesEnabled || !version) setUpdateAnchor(null); }, [updatesEnabled, version]);
  const openQuickSettings = useCallback(() => setQuickSettingsOpen(true), []);
  const [windowError, setWindowError] = useState<string | null>(null);
  const [windowActions, setWindowActions] = useState<WorkspaceWindowActions | null>(null);
  const registerCompactWindow = useCallback((actions: WorkspaceWindowActions | null) => {
    setWindowActions(actions);
    onWindowActionsChanged?.(actions);
  }, [onWindowActionsChanged]);
  const live = session.running;
  const windowAction = async (action: "minimize" | "maximize" | "close") => {
    if (!inTauri) return;
    setWindowError(null);
    try {
      const win = getCurrentWindow();
      if (action === "minimize") await win.minimize();
      else if (action === "maximize") { if (await win.isMaximized()) await win.unmaximize(); else await win.maximize(); }
      else await win.close();
    } catch (error) { setWindowError(String(error)); }
  };
  const windowControls: { label: string; icon: IconName; disabled?: boolean; onSelect: () => void }[] = [
    { label: "Medium window", icon: "chevronUp", disabled: !windowActions || live || callBusy,
      onSelect: () => { onTab("start"); windowActions?.compact("toolbar"); } },
    { label: "Minimize window", icon: "minus", onSelect: () => void windowAction("minimize") },
    { label: "Maximize or restore window", icon: "square", onSelect: () => void windowAction("maximize") },
  ];
  const groups: [string, NavItem[]][] = [
    ["Workspace", [
      { tab: "start", label: "Session", icon: "call", live },
      { tab: "calendar", label: "Calendar", icon: "calendar" },
    ]],
    [
      "Preparation",
      [
        { tab: "applications", label: "Tracker", icon: "briefcase" },
        { tab: "work", label: "Work", icon: "work", badge: pending ? <span className="shell-count">{pending}</span> : undefined },
        { tab: "agents", label: "Agents", icon: "bot" },
      ],
    ],
    ["History and account", [
      { tab: "history", label: "History", icon: "history" },
      { tab: "credits", label: "Usage", icon: "clock" },
      { tab: "settings", label: "Settings", icon: "settings" },
    ]],
  ];
  if (showDebug) groups.push(["Developer", [{ tab: "debug", label: "Debug", icon: "code" }]]);
  const currentPage = groups.flatMap(([, items]) => items).find(item => item.tab === tab)?.label ?? "Workspace";

  const link = (it: NavItem) => (
    <li key={it.tab}>
      <button type="button" className="shell-link" data-destination={it.tab} data-tour={`nav-${it.tab}`} aria-label={it.label} aria-description={it.live ? "Session is live" : undefined} aria-current={tab === it.tab ? "page" : undefined}
        onPointerEnter={it.tab === "applications" ? onTrackerIntent : undefined} onFocus={it.tab === "applications" ? onTrackerIntent : undefined}
        onClick={() => onTab(it.tab)} title={it.label}>
        <span className="shell-link-icon" aria-hidden="true">
          <Icon name={it.icon} />
          {it.live && <span className="session-live-dot" />}
        </span>
        <span className="shell-link-text">{it.label}</span>
        {it.badge}
      </button>
    </li>
  );
  const navigationLinks = groups.map(([group, items]) =>
    <ul className="shell-nav" key={group} aria-label={group}>{items.map(link)}</ul>);
  const navigation = <nav className="shell-side" aria-label="Main">
    {showSidebar ? <div className="shell-page-links" data-tour="workspace-navigation">{navigationLinks}</div> : navigationLinks}
  </nav>;
  const account = <AccountMenu state={profiles} signedInAs={signedInAs} running={live || callBusy}
    onSwitch={onSwitchProfile} onSignOut={onSignOut ? signOut : undefined} pending={signOutPending}
    onOpenAccount={support => {
      setWindowError(null);
      void api.openXRubyAccount(support)
        .catch(() => setWindowError("Couldn’t open XRuby. Go to xruby.tech/account in your browser."));
    }} describedBy={profileError ? profileAlertId : undefined} />;
  return (
    <AccountUsageProvider account={usageAccount} lastKnown={lastKnownCredits} running={live && !session.seat}>
    <WalletProvider accountScope={walletScope} refreshKey={`${tab === "start" || tab === "credits" ? tab : "workspace"}/${live}`}>
    <NavigationContext.Provider value={navigation}>
    <div className="shell">
      <main className="shell-main" id="main">
        <div className="workspace-card desktop-workspace" data-design="workspace" data-page={tab}>
          <div className="workspace-card-header" data-native-drag-region="header">
            <div className="desktop-titlebar" data-native-drag-region="header" onDoubleClick={e => { if (!(e.target as Element).closest("button, summary, input, select, a, [role=combobox]")) void windowAction("maximize"); }}>
              <span className="desktop-brand" title={version ? `CoRuby ${version}` : "CoRuby"}><RubyMark /><CoRubyWordmark /></span>
              {!showSidebar && <WorkspaceMenu key={onSignOut ? "authenticated" : "other"} currentPage={currentPage}>{account}</WorkspaceMenu>}
              {usageAccount && <WalletBadge onOpen={() => onTab("credits")} current={tab === "credits"} />}
              <div className="desktop-title-actions">
                <div className="desktop-command-tools">
                  {updater && <SoftwareUpdates {...updater} running={live || callBusy} manualAnchor={updateAnchor} onManualClose={closeUpdatePreferences} />}
                  <WorkspaceQuickSettings running={live} sessionId={session.sessionId} guest={Boolean(session.seat)}
                    open={quickSettingsOpen} onOpenChange={setQuickSettingsOpen} />
                </div>
                <div className="rd-window-options">
                  <Menu label="Window controls" trigger={<Icon name="menu" size={18} />} items={windowControls.map(control => ({
                    label: <span className="rd-window-option"><Icon name={control.icon} size={15} />{control.label}</span>,
                    disabled: control.disabled,
                    onSelect: control.onSelect,
                  }))} />
                </div>
                <div className="desktop-window-actions">
                  {windowControls.map(control => <button key={control.label} type="button" aria-label={control.label} title={control.label}
                    disabled={control.disabled} onClick={control.onSelect}><Icon name={control.icon} size={control.icon === "square" ? 13 : 16} /></button>)}
                  <button type="button" className="desktop-close" aria-label="Close window" onClick={() => void windowAction("close")}><Icon name="close" size={15} /></button>
                </div>
              </div>
            </div>
          </div>
          {showSidebar && <aside className="rd-sidebar" aria-label="Workspace navigation">{navigation}{account}</aside>}
          <div className="workspace-card-body" data-tour={`page-${tab}`} role="region" aria-label={`${currentPage} workspace`} tabIndex={tab === "start" ? undefined : 0}>
            {(windowError || profileError) && <div className="workspace-notices">
              {windowError && <p className="ui-field-error" role="alert">{windowError}</p>}
              {profileError && <p className="ui-field-error" id={profileAlertId} role="alert">{profileError}</p>}
            </div>}
            <ProfileSwitchContext.Provider value={{ state: profiles, signedInAs, running: live, onSwitch: onSwitchProfile, error: profileError }}>
              <CompactWindowRegistration.Provider value={registerCompactWindow}>
                <CallBusyContext.Provider value={setCallBusy}>
                <WorkspaceQuickSettingsContext.Provider value={openQuickSettings}>
                  <PageHeadingHost.Provider value={null}>
                    {children}
                  </PageHeadingHost.Provider>
                </WorkspaceQuickSettingsContext.Provider>
                </CallBusyContext.Provider>
              </CompactWindowRegistration.Provider>
            </ProfileSwitchContext.Provider>
          </div>
          <footer className="workspace-version">
            {version && <span className="workspace-version-number">
              {updater && <button type="button" className="workspace-update-check" aria-label="Check for updates"
                title="Check for updates" aria-haspopup="dialog" aria-expanded={Boolean(updateAnchor)} data-checking={updater.check.busy}
                onClick={event => { setUpdateAnchor(event.currentTarget); updater.check.start(); }}>
                <Icon name="refresh" size={14} />
              </button>}
              <span aria-label={`App version ${version}`}>v{version}</span>
            </span>}
            <span className="workspace-powered-by">
              Powered by <a href="https://xruby.tech/" target="_blank" rel="noopener noreferrer" onClick={event => {
                if (!inTauri) return;
                event.preventDefault();
                setWindowError(null);
                void invoke<void>("open_xruby_website").catch(error => setWindowError(String(error)));
              }}>xruby</a>
            </span>
            {!signOutPending && support}
          </footer>
        </div>
      </main>
    </div>
    </NavigationContext.Provider>
    </WalletProvider>
    </AccountUsageProvider>
  );
}

function profileLabel(profile: ProfileState["profiles"][number], owner?: string | null) {
  if (!profile.me) return profile.name;
  const name = profile.name?.trim() || owner?.trim();
  return name ? `Me (${name})` : "Me";
}

function AccountMenu({ state, signedInAs, running, onSwitch, onSignOut, onOpenAccount, pending, describedBy }: {
  onOpenAccount: (support: boolean) => void;
  state: ProfileState;
  signedInAs?: string | null;
  running: boolean;
  onSwitch: (id: string | null) => void;
  onSignOut?: () => Promise<void>;
  pending: boolean;
  describedBy?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const current = state.profiles.find(p => state.here ? p.id === state.here : p.me);
  const owner = state.signedInAs || signedInAs?.trim();
  const name = current?.name?.trim() || owner;
  const showingOwner = !current?.name?.trim() && !!owner && state.current !== null;
  const label = showingOwner ? `Signed in as ${owner}` : name || "Account";
  const words = name?.split("@")[0]?.trim().split(/\s+/).filter(Boolean) ?? [];
  const initials = words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0]?.slice(0, 2);
  const items: (MenuItem | "separator")[] = state.profiles.map(profile => ({
    label: <span className="rd-account-item"><span>{profileLabel(profile, owner)}</span>
      {profile.id === current?.id && <><Icon name="check" size={15} /><span className="ui-visually-hidden">Current profile</span></>}
    </span>,
    disabled: running || !!state.loading || !!state.switching || pending,
    onSelect: () => { trigger.current?.focus(); if (profile.id !== current?.id) onSwitch(profile.id); },
  }));
  if (!items.length && (state.loading || state.retry || owner)) {
    if (owner) items.push({ label: `Signed in as ${owner}`, disabled: true, onSelect: () => {} });
    items.push({ label: state.loading ? "Loading profiles…" : "Profiles unavailable", disabled: true, onSelect: () => {} });
  }
  if (state.retry) items.push({ label: "Retry loading profiles", disabled: pending || !!state.switching, onSelect: state.retry });
  if (onSignOut) {
    if (items.length) items.push("separator");
    for (const [text, support] of [["My account", false], ["Support requests", true]] as const) {
      items.push({
        label: <span className="rd-account-item"><span>{text}</span><span aria-hidden="true">↗</span></span>,
        disabled: pending || !!state.switching || !!state.loading,
        onSelect: () => { trigger.current?.focus(); onOpenAccount(support); },
      });
    }
    items.push("separator");
    items.push({
      label: <span className="rd-account-signout">
        <Icon name="signOut" size={16} />Sign out</span>,
      disabled: pending || !!state.switching,
      onSelect: () => { trigger.current?.focus(); void onSignOut(); },
    });
  }
  const blocked = pending || !items.some(item => item !== "separator" && !item.disabled);
  return <div className="rd-account">
    <button ref={trigger} type="button" className="rd-account-trigger" aria-label={showingOwner ? `Account: signed in as ${owner}` : name ? `Account: ${name}` : "Account"}
      aria-haspopup="menu" aria-expanded={open && !blocked} aria-controls={open && !blocked ? id : undefined}
      aria-describedby={describedBy} disabled={blocked} title={running ? "End the session to switch profiles" : state.loading ? "Loading profiles…" : label}
      onClick={() => setOpen(value => !value)} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); }
      }}>
      <span className="rd-account-identity"><span className="desktop-profile-initials" aria-hidden="true">{initials?.toUpperCase() || <Icon name="user" size={17} />}</span>
        <span className="rd-account-name">{label}</span><span className="rd-account-caption">Account</span>
        <Icon name="chevronUp" size={14} />
      </span>
    </button>
    {!blocked && <MenuList open={open} floating align="start" label="Account" id={id} items={items} button={trigger} close={() => setOpen(false)} />}
  </div>;
}

/** Whom the app works for: "Me" or a Career-OS user an admin link reads. Its place is kept while
 * profiles load, so nothing shifts; locked during a call, with the reason said. */
function ProfileSwitch({
  state,
  signedInAs,
  running,
  onSwitch,
  error,
  inline = false,
}: ProfileSwitchProps & { inline?: boolean }) {
  const localErrorId = useId();
  if (!inline && !state.profiles.some((p) => !p.me)) return null;
  const unavailable = state.profiles.length === 0;
  const current = state.profiles.find(p => state.here ? p.id === state.here : p.me);
  const name = current?.name || (state.current === null ? state.signedInAs || signedInAs : null);
  const profileStatus = state.loading ? "Loading profiles…" : "Profiles unavailable — check your server connection";
  const select = (
    <Select aria-label="Profile" aria-describedby={error ? localErrorId : undefined} title={unavailable ? [name, profileStatus].filter(Boolean).join(" · ") : running ? "Switch profiles when the session is stopped" : name ?? "Profile"} value={state.here ?? current?.id ?? ""} disabled={running || unavailable || state.switching} onChange={(e) => onSwitch(e.target.value || null)}>
      {unavailable && <option value={state.here ?? ""}>{name ?? profileStatus}</option>}
      {state.profiles.map((p) => (
        <option key={p.id} value={p.id}>
          {profileLabel(p, state.signedInAs || signedInAs)}
        </option>
      ))}
    </Select>
  );
  return (
    <div className={inline ? "call-profile" : "shell-profile shell-hide-narrow"}>
      {running ? <Tooltip content="End the session to switch profiles">{select}</Tooltip> : select}
      {error && (
        <p className="ui-field-error" id={localErrorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
