import { useTextScaleKeys, useViewPrefs } from "./viewPreferences";
import { SessionNoteDrafts } from "./SessionNoteDrafts";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
// The main window: the app shell (Shell.tsx) around the Call screen, Interview prep, Work,
// History, Settings, and the debug panel (hidden unless turned on in the settings, or with
// Ctrl+Shift+D). Signing in and the Career-OS link, when the stage requires one, come first:
// the Call screen walks through them, and the other screens wait.
import { Activity, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { accessRejected, api, inTauri, onOpenCall, onOpenSettings, onUpdate, onWorkspaceWindowPrefs, rest, type CareerOsConnection, type LiveSession, type UpdateState } from "./api";
import { createWorkspaceSettings } from "./workspaceSettings";
import { QuitNotification, ServerNotification, UpdateNotification } from "./AppNotifications";
import { Applications, CatalogProvider, type LinkedTrackerSelection } from "./Applications";
import { TrackerOpeningContext, useTrackerOpening } from "./trackerBoardInventory";
import { SessionResumeEditor } from "./Resumes";
import { DataActivity, useDataActivity, usePolling } from "./usePolling";
import { MeetingPreparation } from "./MeetingPreparation";
import { useInterviewReminders } from "./useInterviewReminders";
import { CalendarEventActions, loadCalendarEditTarget, type CalendarCallContext, type CalendarEditReference, type CalendarEditTarget } from "./CalendarEventActions";
import { useCalendarReminderAction, type ReminderMeeting } from "./useCalendarReminderAction";
import { calendarReminderAction } from "./interviewReminders";
import { appointmentForm, type AppointmentForm } from "./AppointmentFields";
import type { CalendarSlot } from "./calendarEvents";
import { CallScreen, type CallPreset } from "./CallScreen";
import { WorkspaceTour, type WorkspaceTourHandle } from "./WorkspaceTour";
import { GuestInvitationProvider } from "./GuestInvitations";
import { prepareForRealCall } from "./practiceAudio";
import { holdSessionNotifications, useSessionNotificationQuiet } from "./sessionNotificationQuiet";
import { useSession } from "./session";
import { startVoice } from "./voice";
import { startScreenHost } from "./screen";
import { HostControlRequests } from "./screenui";
import { HelperReturnProvider } from "./returnScreenUI";
import { Shell, type Tab, type WorkspaceWindowActions } from "./Shell";
import { SupportPanel } from "./SupportPanel";
import { ProfileContext, accountOf, isLocked, useProfiles } from "./profiles";
import { Button, Dialog, EmptyState, SkeletonList, ToastProvider } from "./ui";
import { PageHeadingActive } from "./ui/Layout";
import { CoRubyWordmark } from "./ui/RubyMark";
import { Icon } from "./ui/Icon";
import { type AskEntry, type AskScope } from "./Ask";
import { type PracticeEntry } from "./Practice";
import { Work } from "./Work";
import { McpWorkspace, type SessionMcpContext } from "./PersonalAI";
import { AgentsWorkspace } from "./AgentsWorkspace";
import type { ProjectSetupRequest } from "./MyAgentList";

// Screens not needed at startup load when first opened: History (with the call replay, which
// brings the overlay's components), Settings and the debug panel.
const History = lazy(() => import("./History").then((m) => ({ default: m.History })));
const Credits = lazy(() => import("./Credits").then(m => ({ default: m.Credits })));
const SettingsScreen = lazy(() => import("./SettingsScreen").then((m) => ({ default: m.SettingsScreen })));
const DebugPanel = lazy(() => import("./Debug").then((m) => ({ default: m.DebugPanel })));

export function useWorkspaceWindowOpacity() {
  useEffect(() => {
    if (!inTauri) return;
    let disposed = false;
    let revision = 0;
    let unlisten: (() => void) | undefined;
    const apply = (opacity: number) => {
      if (disposed || !Number.isFinite(opacity)) return;
      const value = Math.max(0.1, Math.min(1, opacity));
      document.documentElement.style.setProperty("--window-opacity", String(value));
      document.documentElement.toggleAttribute("data-window-translucent", value < 1);
    };
    const load = async () => {
      try {
        unlisten = await onWorkspaceWindowPrefs(prefs => { revision++; apply(prefs.opacity); });
      } catch { /* The initial preferences can still be loaded if events are unavailable. */ }
      if (disposed) { unlisten?.(); return; }
      const initialRevision = revision;
      try {
        const prefs = await api.windowPrefs();
        if (revision === initialRevision) apply(prefs?.opacity);
      } catch { /* Keep the readable default until the next preference change. */ }
    };
    void load();
    return () => {
      disposed = true;
      unlisten?.();
      document.documentElement.style.removeProperty("--window-opacity");
      document.documentElement.removeAttribute("data-window-translucent");
    };
  }, []);
}

export default function App({ settingsStore }: { settingsStore?: ReturnType<typeof createWorkspaceSettings> } = {}) {
  useWorkspaceWindowOpacity();
  const { textScale, stepText } = useViewPrefs();
  useTextScaleKeys(stepText);
  useEffect(() => {
    document.documentElement.style.setProperty("--app-text-scale", String(textScale));
    return () => { document.documentElement.style.removeProperty("--app-text-scale"); };
  }, [textScale]);
  const [session, dispatch, sessionReady] = useSession();
  const notificationQuiet = useSessionNotificationQuiet(session.running);
  // Guest seats' voice lives in this window alone (voice.ts); the overlay drives it by events.
  useEffect(() => (inTauri ? startVoice() : undefined), []);
  // Sharing the screen runs in the window where the host clicked (screen.ts).
  useEffect(() => (inTauri ? startScreenHost() : undefined), []);
  const [tab, setTab] = useState<Tab>("start");
  const beforeCredits = useRef<Tab>("start");
  const contextKey = useRef("");
  const [projectSetup, setProjectSetup] = useState<(ProjectSetupRequest & { owner: string })>();
  const openProjectSetup = useCallback((destination: ProjectSetupRequest["destination"]) => {
    const owner = contextKey.current;
    setProjectSetup(previous => ({ owner, destination, id: (previous?.id ?? 0) + 1 }));
    setTab("agents");
  }, []);
  const openWorkLaptop = () => openProjectSetup("work-laptop");
  useEffect(() => {
    if (tab !== "agents") setProjectSetup(undefined);
  }, [tab]);
  const sessionMcpDraft = useRef<{ owner: string; context: SessionMcpContext } | null>(null);
  const [mcpFromWork, setMcpFromWork] = useState<{
    owner: string; context: SessionMcpContext; trigger: HTMLButtonElement;
  } | null>(null);
  const [practiceEntry, setPracticeEntry] = useState<(PracticeEntry & { owner: string }) | null>(null);
  const [historyFocus, setHistoryFocus] = useState<{ id: string; n: number; owner: string } | null>(null);
  useEffect(() => { const open = (event: Event) => { setPracticeEntry({ ...(event as CustomEvent).detail, n: Date.now(), owner: contextKey.current }); setTab("applications"); }; window.addEventListener("copilot:open-practice", open); return () => window.removeEventListener("copilot:open-practice", open); }, []);
  const [askEntry, setAskEntry] = useState<(AskEntry & { owner: string }) | null>(null);
  useEffect(() => { const open = (event: Event) => { setAskEntry({ scope: (event as CustomEvent<AskScope>).detail, n: Date.now(), owner: contextKey.current }); setTab("work"); }; window.addEventListener("copilot:open-ask", open); return () => window.removeEventListener("copilot:open-ask", open); }, []);
  useEffect(() => {
    if (!inTauri) return;
    let disposed = false;
    const accept = async () => {
      const kind = await invoke<"start" | "end" | null>("background_take_accepted").catch(() => null);
      if (disposed || !kind) return;
      await windowActions.current?.expand();
      setTab("start");
      if (kind === "end") window.dispatchEvent(new Event("copilot:review-end-call"));
    };
    const off = listen("copilot://call-accepted", () => void accept());
    void off.then(() => { if (!disposed) void accept(); });
    return () => { disposed = true; void off.then(stop => stop()); };
  }, []);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const windowActions = useRef<WorkspaceWindowActions | null>(null);
  const registerWindowActions = useCallback((actions: WorkspaceWindowActions | null) => { windowActions.current = actions; }, []);
  // Tabs opened once stay open (hidden), so coming back shows what they had at once and they
  // refresh in the background (useOnShow) instead of starting from nothing.
  const [opened, setOpened] = useState<Set<Tab>>(() => new Set(["start"]));
  useEffect(() => {
    setOpened((o) => (o.has(tab) ? o : new Set(o).add(tab)));
  }, [tab]);
  const keep = (t: Tab) => tab === t || opened.has(t);
  const [settings] = useState(() => settingsStore ?? createWorkspaceSettings());
  const view = useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const [showDebug, setShowDebug] = useState(view?.settings.show_debug ?? false);
  useEffect(() => { if (view) setShowDebug(view.settings.show_debug); }, [view]);
  const [profileError, setProfileError] = useState<string | null>(null);
  // Interview context and the application or shared resume to open in Interview prep.
  const [preset, setPreset] = useState<CallPreset | null>(null);
  const [calendarEditor, setCalendarEditor] = useState<CalendarEditorSession | null>(null);
  const [reminderStart, setReminderStart] = useState<{ owner: string; n: number; event: ReminderMeeting } | null>(null);
  const [calendarSaveRevision, setCalendarSaveRevision] = useState(0);
  const calendarSequence = useRef(0);
  const pendingCalendarStart = useRef<{ id: number; owner: string } | null>(null);
  const calendarOwner = useRef<string | null>(null);
  const claimCalendarStart = useCallback((id: number) => {
    const pending = pendingCalendarStart.current;
    if (!pending || pending.id !== id || pending.owner !== calendarOwner.current || tabRef.current !== "start") return false;
    pendingCalendarStart.current = null;
    return true;
  }, []);
  const [resumeEditorOwner, setResumeEditorOwner] = useState<string | null>(null);
  const [resumeRevision, setResumeRevision] = useState(0);
  const [focusApp, setFocusApp] = useState<{ id: string; n: number; sourceId?: string; action?: "interview" } | null>(null);
  const [linkedSelection, setLinkedSelection] = useState<{
    account: string; profileId: string; entry: LinkedTrackerSelection;
  } | null>(null);
  // The current environment can make calls: the dev token is set (local) or signed in (cloud).
  const tokenSet = view?.ready ?? false;
  const environment = view?.settings.environment ?? "local";
  // Whose data the screens show: everything loaded is dropped when this changes.
  const account = accountOf(view);
  const clearProfileContext = useCallback(() => {
    if (!session.running) dispatch({ type: "reset", running: false });
    pendingCalendarStart.current = null;
    setReminderStart(null);
    setPreset(null);
    // Keep the account's event and scope, and discard the former profile's saved setup.
    setCalendarEditor(current => current?.initial ? { ...current, initial: null } : current);
    setCalendarSaveRevision(0);
    setAskEntry(null);
    setProjectSetup(undefined);
    sessionMcpDraft.current = null;
    setMcpFromWork(null);
    setPracticeEntry(null);
    setHistoryFocus(null);
    setFocusApp(null);
    setResumeEditorOwner(null);
    setResumeRevision(0);
  }, [session.running, dispatch]);
  const signedInAs = tokenSet && environment === "cloud" ? view?.signed_in_as?.trim() : undefined;
  const profiles = useProfiles(tokenSet, view?.settings.profile ?? null, account, clearProfileContext, {
    scope: view?.account_scope, signedInAs,
  });
  // The authenticated account's own profile remains stable across sign-ins and delegated profiles.
  const primaryId = profiles.state.profiles.find(profile => profile.me)?.id;
  const tutorialOrigin = environment === "cloud" ? view?.settings.cloud_api_url : view?.settings.api_url;
  const tourScope = tokenSet && primaryId
    ? JSON.stringify([environment, tutorialOrigin?.trim().replace(/\/+$/, ""), primaryId]) : null;
  const tourRef = useRef<WorkspaceTourHandle>(null);
  const calendarWorkspace = useMemo(() => view?.account_scope == null ? undefined : {
    accountScope: view.account_scope, profile: profiles.state.current,
  }, [view?.account_scope, profiles.state.current]);
  const owner = `${account}/${profiles.state.current ?? "me"}`;
  const calendarAccount = profiles.state.profiles.find(profile => profile.me)?.id;
  const calendarOrigin = environment === "cloud" ? view?.settings.cloud_api_url : view?.settings.api_url;
  const colorOwner = view?.ready && !view.account_changing && !profiles.state.switching && calendarAccount
    ? JSON.stringify([environment, calendarOrigin?.trim().replace(/\/+$/, "") ?? "", calendarAccount, profiles.state.current])
    : undefined;
  contextKey.current = owner;
  // A profile switch remounts Tracker. Deliver the selection only to its owning workspace.
  useEffect(() => {
    if (!linkedSelection) return;
    if (profiles.state.switching && linkedSelection.account === account && tab === "applications") return;
    setLinkedSelection(null);
    if (!tokenSet || session.running || linkedSelection.account !== account || tab !== "applications"
      || linkedSelection.profileId !== profiles.state.here) return;
    const { entry } = linkedSelection;
    if (entry.action === "mock") {
      setPracticeEntry({ owner, n: Date.now(), launch: true, application_id: entry.id, topic: `Interview for ${entry.role}` });
    } else if (entry.action === "ask") {
      setAskEntry({ owner, n: Date.now(), scope: { kind: "application", id: entry.id } });
      setTab("work");
    } else {
      setFocusApp({ id: entry.id, n: Date.now(), sourceId: entry.sourceId, ...(entry.action === "interview" && { action: "interview" as const }) });
    }
  }, [linkedSelection, account, owner, tab, tokenSet, session.running, profiles.state.here, profiles.state.switching]);

  const rememberMcpDraft = useCallback((context: SessionMcpContext) => {
    if (owner === contextKey.current) sessionMcpDraft.current = { owner, context };
  }, [owner]);
  const workMcp = mcpFromWork?.owner === owner ? mcpFromWork : null;
  const openWorkMcp = (context: SessionMcpContext, trigger: HTMLButtonElement) => {
    if (owner !== contextKey.current || profiles.state.switching) return;
    setProjectSetup(undefined);
    setMcpFromWork({ owner, context, trigger });
    setTab("agents");
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.desktop-workspace[data-page="agents"] .workspace-card-body')?.focus());
  };
  const returnToWork = () => {
    if (!workMcp || workMcp.owner !== contextKey.current) return;
    setMcpFromWork(null);
    setTab("work");
    requestAnimationFrame(() => { if (workMcp.trigger.isConnected) workMcp.trigger.focus(); });
  };
  calendarOwner.current = tokenSet && !profiles.state.switching ? owner : null;
  const link = useLinkRequired(tokenSet, account);
  const trackerOpening = useTrackerOpening(
    tokenSet && !view?.account_changing && !profiles.state.switching ? calendarWorkspace : undefined, link.conn,
    tab === "start" && !session.running,
  );
  const reminderError = useInterviewReminders(tokenSet && !link.locked ? view?.account_scope ?? null : null);
  const reminderGuard = useRef({ account, available: false });
  reminderGuard.current = { account, available: tokenSet && !link.locked && !notificationQuiet };
  const reminderSequence = useRef(0);
  const reminderFailed = () => setProfileError("Couldn’t open the calendar reminder. Open the meeting from Calendar to try again.");
  useCalendarReminderAction(tokenSet && !link.locked ? view?.account_scope ?? null : null,
    sessionReady && !notificationQuiet && !profiles.state.loading && !profiles.state.switching, (event, action) => {
      if (!reminderGuard.current.available) return;
      const sequence = ++reminderSequence.current;
      const current = () => reminderGuard.current.account === account && reminderGuard.current.available
        && reminderSequence.current === sequence && Date.parse(event.end) > Date.now();
      const open = async () => {
        if (!(await (windowActions.current?.expand() ?? true)) || !current()) return;
        const configured = calendarReminderAction(event) === "start";
        const savedProfile = configured ? profiles.state.profiles.find(profile => profile.id === event.setup_profile_id) : null;
        if (configured && !savedProfile) { reminderFailed(); return; }
        const profile = savedProfile ? (savedProfile.me ? null : savedProfile.id) : profiles.state.current;
        if (profile !== profiles.state.current) await profiles.switchTo(profile);
        if (!current()) return;
        setProfileError(null);
        setTab("calendar");
        if (action === "start" && configured) {
          setCalendarEditor(null);
          setReminderStart({ owner: `${account}/${profile ?? "me"}`, n: ++calendarSequence.current, event });
        } else {
          setReminderStart(null);
          setCalendarEditor({ account, n: ++calendarSequence.current, initial: null, reference: { ...event, scope: "occurrence" } });
        }
      };
      void open().catch(() => { if (current()) reminderFailed(); });
    }, reminderFailed);
  useEffect(() => {
    if (tab !== "calendar" || !reminderGuard.current.available || (reminderStart && reminderStart.owner !== owner)) setReminderStart(null);
    if (notificationQuiet) ++reminderSequence.current;
  }, [tab, tokenSet, link.locked, notificationQuiet, owner, reminderStart]);
  useEffect(() => {
    if (tab !== "start" || !tokenSet || link.locked || session.running) pendingCalendarStart.current = null;
  }, [tab, tokenSet, link.locked, session.running]);
  const canKeepEditor = tab === "credits" || tab === "calendar" || tab === "work" || tab === "applications" || tab === "agents" || tab === "settings";
  const editor = canKeepEditor && tokenSet && !link.locked && !session.running
    && calendarEditor?.account === account ? calendarEditor : null;
  useEffect(() => {
    if (!canKeepEditor || !tokenSet || link.locked || session.running || calendarEditor?.account !== account) setCalendarEditor(null);
  }, [canKeepEditor, tokenSet, link.locked, session.running, calendarEditor?.account, account]);
  const showingEditor = !!editor && tab === "calendar";
  const editCalendarEvent = (event: CalendarEditTarget) => {
    if (calendarOwner.current !== owner || tabRef.current !== "calendar" || session.running) return;
    setReminderStart(null);
    const { provider, connection_id, calendar_id, instance_id, title, scope, start, end, all_day, creating } = event;
    setCalendarEditor({ account, reference: { provider, connection_id, calendar_id, instance_id, title, scope, start, end, all_day, creating },
      ...(creating && { draft: appointmentForm(event) }),
      n: ++calendarSequence.current, initial: { owner, event } });
  };
  const startCalendarEvent = (title: string, context: CalendarCallContext) => {
    if (calendarOwner.current !== owner || tabRef.current !== "calendar" || session.running || pendingCalendarStart.current) return;
    const id = ++calendarSequence.current;
    pendingCalendarStart.current = { id, owner };
    setReminderStart(null);
    setPreset({ target: context.mode === "interview" && context.application_id ? "job:" + context.application_id : "", mode: context.mode,
      calendarContext: context, meetingTitle: title, n: id });
    setTab("start");
  };
  const createCalendarEvent = (slot: CalendarSlot) => editCalendarEvent({
    provider: "coruby", connection_id: "", calendar_id: "local", instance_id: crypto.randomUUID(),
    title: "", start: slot.start, end: slot.end, all_day: false, context: null, creating: true,
  });
  const finishCalendarEdit = (saved: boolean) => {
    if (!editor || calendarOwner.current !== owner || tabRef.current !== "calendar") return;
    if (saved) setCalendarSaveRevision(n => n + 1);
    setCalendarEditor(current => current?.n === editor.n ? null : current);
  };
  const update = useUpdate();
  const check = useCheckNow(update);
  // Back from Settings (a Career-OS link made or removed): the profiles and the lock may have changed.
  const { reload: reloadProfiles } = profiles;
  const { reload: reloadLink } = link;
  const previousTab = useRef(tab);
  useEffect(() => {
    const leftSettings = previousTab.current === "settings" && tab !== "settings";
    previousTab.current = tab;
    if (leftSettings) {
      reloadProfiles();
      reloadLink();
    }
  }, [tab, reloadProfiles, reloadLink]);

  const reload = settings.reload;
  useEffect(() => {
    if (!inTauri) return;
    settings.start();
    let disposed = false;
    let navigating = false;
    let destination: Tab | "local-project" = "start";
    const navigate = async (next: Tab | "local-project" | ((current: Tab) => Tab)) => {
      const activeTab = navigating ? destination : tabRef.current;
      destination = typeof next === "function" ? next(activeTab === "local-project" ? "agents" : activeTab) : next;
      if (navigating) return;
      navigating = true;
      try {
        // Keep compact content mounted until its native bounds and input region are restored.
        // A second request during expansion updates the destination without racing the resize.
        const expanded = await (windowActions.current?.expand() ?? true);
        if (expanded && !disposed) {
          if (destination === "local-project") openProjectSetup("local-project");
          else setTab(destination);
        }
      } catch { /* A failed expansion keeps the current usable page and its recovery controls. */ }
      finally { navigating = false; }
    };
    const offOpen = onOpenSettings(target => { void navigate(target ?? "settings"); });
    const offCall = onOpenCall(() => { void navigate("start"); });
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setShowDebug((v) => !v);
        void navigate((current) => current === "debug" ? "start" : "debug");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      disposed = true;
      window.removeEventListener("keydown", onKey);
      settings.stop();
      offOpen.then((f) => f());
      offCall.then((f) => f());
    };
  }, []);

  if (!inTauri) {
    return (
      <main className="shell-content">
        <h1><CoRubyWordmark /></h1>
        <p>This UI needs the Rust core: run <code>pnpm --filter @copilot/desktop tauri dev</code>.</p>
      </main>
    );
  }

  // "Open" on the profile's running call (Call and History, "Live now"): take it over here.
  const openLive = async (live: LiveSession, microphoneOnly = false) => {
    const release = holdSessionNotifications();
    try {
      await prepareForRealCall(async () => {
        if (contextKey.current !== owner) return;
        await api.openSession(live, microphoneOnly);
        if (contextKey.current === owner) setTab("start");
      });
    } finally { release(); }
  };
  const switchProfile = (id: string | null) => {
    setProfileError(null);
    profiles.switchTo(id).catch((err) => setProfileError(String(err)));
  };
  const locked = link.locked;
  const tourEnabled = sessionReady && !session.running && !locked && !view?.account_changing && !profiles.state.switching;
  const tourPaused = !!(editor || reminderStart || pendingCalendarStart.current || (tab === "start" && preset?.calendarContext));
  // A screen that needs the account: before sign-in, or while the Career-OS link is missing,
  // it says what to do first and points at the Call screen's setup.
  const gate = (body: ReactNode) => {
    if (!tokenSet) {
      return (
        <EmptyState icon={<Icon name="arrow" size={28} />} title={environment === "cloud" || view?.release ? "Sign in first" : "Set the dev token first"} action={<Button variant="primary" onClick={() => setTab("start")}>Go to setup</Button>}>
          This screen shows your data once you are signed in.
        </EmptyState>
      );
    }
    if (locked) {
      return (
        <EmptyState icon={<Icon name="arrow" size={28} />} title="Link HubRuby first" action={<Button variant="primary" onClick={() => setTab("start")}>Go to setup</Button>}>
          This stage needs your HubRuby account linked before the app can work for you.
        </EmptyState>
      );
    }
    return body;
  };
  const page = (t: Tab, body: ReactNode, wide = false, visible = tab === t) =>
    keep(t) && (
      <div hidden={!visible} inert={profiles.state.switching || undefined} className={wide ? "shell-content shell-content-wide" : "shell-content"}>
        <DataActivity.Provider value={visible && !profiles.state.switching}><PageHeadingActive.Provider value={visible && t !== "start"}><Suspense fallback={<SkeletonList rows={3} />}>{body}</Suspense></PageHeadingActive.Provider></DataActivity.Provider>
      </div>
    );

  const callScreen = (callPreset: CallPreset | null, visible: boolean) => (
    <CallScreen key={callPreset?.calendarEdit ? callPreset.n : "ordinary"}
      session={session}
      dispatch={dispatch}
      tokenSet={tokenSet}
      environment={environment}
      release={Boolean(view?.release)}
      signedInAs={view?.signed_in_as ?? null}
      settings={view?.settings ?? null}
      workspaceScope={calendarWorkspace}
      careerOs={link.conn}
      locked={locked}
      onCareerOsChanged={() => {
        reloadLink();
        reloadProfiles();
      }}
      onSettingsSaved={reload}
      onSettings={() => setTab("settings")}
      onResumes={() => setResumeEditorOwner(owner)}
      resumeRevision={resumeRevision}
      onApplications={(id) => { if (id) setFocusApp({ id, n: Date.now() }); setTab("applications"); }}
      onWork={() => setTab("work")}
      onMcpContextChange={rememberMcpDraft}
      onHistory={() => setTab("history")}
      onOpenLive={openLive}
      preset={callPreset}
      claimCalendarStart={claimCalendarStart}
      calendarWorkspace={calendarWorkspace}
      newAppointmentDraft={callPreset?.calendarEdit?.creating ? editor?.draft : undefined}
      onAppointmentDraft={draft => setCalendarEditor(current => current?.n === callPreset?.n && current?.reference.creating ? { ...current, draft } : current)}
      onCalendarEditDone={finishCalendarEdit}
      active={visible && !(profiles.state.switching && (callPreset?.calendarEdit || callPreset?.calendarContext))}
    />
  );

  return (
    <HelperReturnProvider s={session}>
    <ToastProvider quiet={notificationQuiet} persistent={<><ServerNotification /><UpdateNotification update={update} check={check} /></>}>
      <QuitNotification />
      <HostControlRequests s={session} />
      <Shell
        tab={tab}
        onTrackerIntent={() => trackerOpening?.prepare()}
        onTab={next => {
          if (next === "credits" && tab !== "credits") beforeCredits.current = tab;
          if (next === "agents" && tab !== "agents") setMcpFromWork(null);
          setTab(next);
        }}
        onWindowActionsChanged={registerWindowActions}
        session={session}
        profiles={profiles.state}
        onSwitchProfile={switchProfile}
        profileError={profileError}
        usageAccount={tokenSet ? account : undefined}
        walletScope={tokenSet ? view?.account_scope : null}
        lastKnownCredits={tokenSet ? view?.last_known_credits : null}
        onSignOut={view && (view.release || environment === "cloud") && view.signed_in_as !== null ? async () => {
          await api.signOut();
          reload();
          setTab("start");
        } : undefined}
        signedInAs={signedInAs}
        support={<SupportPanel
          accountScope={tokenSet && !view?.account_changing ? view?.account_scope : null}
          accountId={tokenSet && !view?.account_changing ? primaryId : null}
          chatScope={tokenSet && !view?.account_changing && !profiles.state.switching ? calendarWorkspace : undefined}
          onSignIn={!tokenSet ? () => setTab("start") : undefined}
          onGuide={tourScope && tourEnabled && !tourPaused ? () => tourRef.current?.replay() : undefined}
        />}
        version={view?.version ?? null}
        softwareUpdates={{ update, view, check, onSettingsSaved: reload }}
        showDebug={showDebug}
      >
        <GuestInvitationProvider key={account} account={account} enabled={tokenSet && !locked} running={session.running}
          suppressNotices={notificationQuiet} currentSeat={session.running ? session.seat?.seatId : undefined}
          leftSeat={session.stopped === "left" ? session.seat?.seatId : undefined} onJoined={() => setTab("start")}>
        {/* A profile switch or another account remounts every screen, so each one loads its data. */}
        <ProfileContext.Provider value={profiles.state} key={owner}>
          <SessionNoteDrafts>
          <CatalogProvider enabled={tokenSet && !locked && (tab === "start" || tab === "applications" || showingEditor)}>
          {page(
            "start",
            <>
              <Activity mode={editor ? "hidden" : "visible"}>{callScreen(preset?.preparedOwner && preset.preparedOwner !== owner ? null : preset, tab === "start")}</Activity>
              {editor && <ProfileCalendarEditor key={editor.n} event={editor.reference} n={editor.n}
                initial={editor.initial?.owner === owner ? editor.initial.event : null}
                accountScope={view?.account_scope} profile={profiles.state.current} switching={!!profiles.state.switching}
                onBack={() => finishCalendarEdit(false)} render={callPreset => callScreen(callPreset, showingEditor)} />}
            </>, false, tab === "start" || showingEditor,
          )}
          {page("calendar", gate(<MeetingPreparation standalone colorOwner={colorOwner} reminderError={reminderError} onEdit={session.running ? undefined : editCalendarEvent}
            onCreate={session.running ? undefined : createCalendarEvent}
            workspaceScope={calendarWorkspace}
            savedRevision={calendarSaveRevision} onStart={session.running ? undefined : startCalendarEvent} onChoose={(title, applicationId) => {
            if (calendarOwner.current !== owner || tabRef.current !== "calendar") return;
            setPreset({ target: applicationId ? `job:${applicationId}` : "", meetingTitle: title, mode: applicationId ? "interview" : "meeting", n: Date.now() });
            setTab("start");
          }} />), true, tab === "calendar" && !editor)}
          {reminderStart?.owner === owner && tab === "calendar" && reminderGuard.current.available &&
            <Dialog open title={reminderStart.event.title || "Calendar meeting"} onOpenChange={open => { if (!open) setReminderStart(null); }}>
              <CalendarEventActions key={reminderStart.n} startFromReminder showLabels event={reminderStart.event}
                workspaceScope={calendarWorkspace} onStart={startCalendarEvent} onEdit={editCalendarEvent} />
            </Dialog>}
          {page(
            "applications",
            gate(
              <TrackerOpeningContext.Provider value={trackerOpening}><Applications
                active={tab === "applications"}
                practiceEntry={practiceEntry?.owner === contextKey.current ? practiceEntry : null}
                workspaceScope={calendarWorkspace}
                hubRubyConnection={link.conn}
                hubRubyLinkError={link.conn ? null : link.error}
                trackerPreferenceScope={tourScope ? JSON.stringify([tourScope, profiles.state.current, link.conn?.user?.id ?? null]) : undefined}
                onRetryHubRubyLink={reloadLink}
                onStartInterview={application => {
                  if (owner !== contextKey.current || session.running || profiles.state.switching || tabRef.current !== "applications") return;
                  pendingCalendarStart.current = null;
                  setFocusApp(null);
                  setPracticeEntry(null);
                  setCalendarEditor(null);
                  setPreset({ mode: "interview", target: `job:${application.id}`, preparedApplication: application, preparedOwner: owner, n: Date.now() });
                  setTab("start");
                }}
                onHubRubyOpen={(profileId, entry) => {
                  if (owner !== contextKey.current || session.running || profiles.state.switching || tabRef.current !== "applications") return;
                  const selection = { account, profileId, entry };
                  setLinkedSelection(selection);
                  setProfileError(null);
                  void profiles.switchTo(profileId).catch(error => {
                    if (owner !== contextKey.current || tabRef.current !== "applications") return;
                    setLinkedSelection(current => current === selection ? null : current);
                    setProfileError(`Couldn’t open this application’s workspace. ${String(error)}`);
                  });
                }}
                onReviewMock={id => {
                  if (owner !== contextKey.current) return;
                  setHistoryFocus(previous => ({ id, n: (previous?.n ?? 0) + 1, owner }));
                  setTab("history");
                }}
                running={session.running}
                focus={focusApp}
              /></TrackerOpeningContext.Provider>,
            ),
            true,
          )}
          {page("work", gate(<Work active={tab === "work"} askEntry={askEntry?.owner === contextKey.current ? askEntry : null} onOpenMcp={openWorkMcp} onOpenWorkLaptop={openWorkLaptop} />), true)}
          {tab === "agents" && page("agents", <AgentsWorkspace key={owner}
            workspaceScope={tokenSet && !view?.account_changing && !profiles.state.switching ? calendarWorkspace : undefined}
            accountLabel={view?.signed_in_as} projectRequest={projectSetup?.owner === owner ? projectSetup : undefined}
            initialTab={workMcp ? "mcp" : "agents"} mcp={gate(<McpWorkspace
            context={workMcp?.context ?? (sessionMcpDraft.current?.owner === owner ? sessionMcpDraft.current.context : undefined)}
            onBackToWork={workMcp ? returnToWork : undefined} onOpenWorkLaptop={openWorkLaptop} />)} />, true)}
          {page(
            "history",
            locked ? (
              gate(null)
            ) : (
              <History
                workspaceScope={calendarWorkspace}
                active={tab === "history"}
                focusMock={historyFocus?.owner === owner ? historyFocus : null}
                ready={tokenSet}
                running={session.running}
                liveId={session.running ? session.sessionId : null}
                onOpenLive={openLive}
                onSignIn={() => setTab("start")}
              />
            ),
          )}
          </CatalogProvider>
          {resumeEditorOwner === owner && tokenSet && !locked && !session.running && (tab === "start" || showingEditor) && (
            <SessionResumeEditor onClose={() => setResumeEditorOwner(null)} onChanged={() => setResumeRevision(n => n + 1)} />
          )}
          </SessionNoteDrafts>
        </ProfileContext.Provider>
        {tab === "credits" && <div className="shell-content">
          <Suspense fallback={<SkeletonList rows={3} />}>
            {tokenSet && view?.account_scope != null
              ? <Credits key={account} accountScope={view.account_scope} onBack={() => {
                setTab(beforeCredits.current);
                document.getElementById("workspace-credits")?.focus();
              }} />
              : <EmptyState title="Sign in to view credits" action={<Button onClick={() => setTab("start")}>Go to setup</Button>} />}
          </Suspense>
        </div>}
        {tab === "settings" && view && (
          <div className="shell-content">
            <Suspense fallback={<SkeletonList rows={3} />}>
              <SettingsScreen view={view} running={session.running} onSaved={reload} section={locked ? "account" : undefined}
                onReplayTour={tourScope && tourEnabled && !tourPaused ? () => tourRef.current?.replay() : undefined} />
            </Suspense>
          </div>
        )}
        {tab === "debug" && (
          <div className="shell-content shell-content-wide">
            <Suspense fallback={<SkeletonList rows={3} />}>
              <DebugPanel session={session} />
            </Suspense>
          </div>
        )}
        </GuestInvitationProvider>
      </Shell>
      {tourScope && <WorkspaceTour key={tourScope} ref={tourRef} scope={tourScope} enabled={tourEnabled} paused={tourPaused}
        tab={tab} navigate={setTab} hasUsage={view?.account_scope != null} showDebug={showDebug} />}
    </ToastProvider>
    </HelperReturnProvider>
  );
}

type CalendarEditorSession = {
  account: string; reference: CalendarEditReference; n: number;
  draft?: AppointmentForm;
  initial: { owner: string; event: CalendarEditTarget } | null;
};

// Mounted inside the keyed ProfileContext. Initial Edit uses the calendar's snapshot immediately;
// every subsequent profile gets its own saved context, version and newly mounted CallScreen.
function ProfileCalendarEditor({ event, n, initial, accountScope, profile, switching, render, onBack }: {
  event: CalendarEditReference; n: number; initial: CalendarEditTarget | null; accountScope?: string | null;
  profile: string | null; switching: boolean; render: (preset: CallPreset) => ReactNode; onBack: () => void;
}) {
  const [setup, setSetup] = useState<{ state: "loading" } | { state: "error"; message: string } | { state: "ready"; event: CalendarEditTarget }>(
    () => initial ? { state: "ready", event: initial } : { state: "loading" },
  );
  useEffect(() => {
    if (setup.state !== "loading" || switching) return;
    let current = true;
    const workspace = accountScope != null ? { accountScope, profile } : undefined;
    void loadCalendarEditTarget(event, workspace).then(
      fresh => { if (current) setSetup({ state: "ready", event: fresh }); },
      error => { if (current) setSetup({ state: "error", message: error instanceof Error
        ? error.message : "Couldn’t load session setup for this profile." }); },
    );
    return () => { current = false; };
  }, [setup.state, event, accountScope, profile, switching]);
  const context = setup.state === "ready" ? setup.event.context : null;
  return <>
    {setup.state === "ready" && <Activity mode={switching ? "hidden" : "visible"}>
      {render({ target: context?.mode === "interview" && context.application_id ? "job:" + context.application_id : "",
        n, meetingTitle: event.title, mode: context?.mode, calendarEdit: setup.event })}
    </Activity>}
    {(switching || setup.state !== "ready") && <section className="call-design">
      <header className="call-design-heading call-setup-heading"><h1>{event.title || "Calendar event"}</h1></header>
      <div className="call-design-body">
        {setup.state === "error" && !switching
          ? <><p role="alert">{setup.message}</p><Button onClick={() => setSetup({ state: "loading" })}>Retry</Button></>
          : <p role="status">Loading session setup for this profile…</p>}
        <Button variant="ghost" onClick={onBack}>Back to calendar</Button>
      </div>
    </section>}
  </>;
}

/** The updater's state, live: every step the Rust side takes arrives as an event. */
function useUpdate(): UpdateState {
  const [update, setUpdate] = useState<UpdateState>({ state: "none" });
  useEffect(() => {
    if (!inTauri) return;
    let disposed = false;
    let revision = 0;
    const off = onUpdate(next => {
      if (!disposed) { revision++; setUpdate(next); }
    });
    const snapshot = () => {
      if (disposed || document.visibilityState === "hidden") return;
      const ticket = ++revision;
      void api.updateStatus().then(next => {
        if (!disposed && ticket === revision) setUpdate(next);
      }).catch(() => {});
    };
    void off.then(snapshot, snapshot);
    window.addEventListener("focus", snapshot);
    return () => {
      disposed = true;
      window.removeEventListener("focus", snapshot);
      void off.then(stop => stop()).catch(() => {});
    };
  }, []);
  return update;
}

/** A manual check may replay a known download without a separate checking event. */
function useCheckNow(update: UpdateState) {
  const [startedFrom, setStartedFrom] = useState<UpdateState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = update.state === "checking" || startedFrom !== null;
  useEffect(() => {
    if (!startedFrom) return;
    if (update !== startedFrom && update.state !== "checking") {
      setStartedFrom(null);
      return;
    }
    const timeout = setTimeout(() => setStartedFrom(null), 60_000);
    return () => clearTimeout(timeout);
  }, [startedFrom, update]);
  const start = () => {
    if (busy) return;
    setError(null);
    setStartedFrom(update);
    api.checkUpdates().catch(reason => {
      setStartedFrom(null);
      setError(String(reason));
    });
  };
  return { busy, error, start };
}

/** The Career-OS link and whether the app is locked until one: the server says the stage
 * requires it and the signed-in account has none. Loaded per account; until it answers, nothing
 * is locked (the server refuses the work anyway). */
function useLinkRequired(ready: boolean, account: string) {
  const visible = useDataActivity(ready);
  const [result, setResult] = useState<{ account: string; conn: CareerOsConnection | null; error: string | null } | null>(null);
  const current = ready && result?.account === account ? result : null;
  const generation = useRef(0);
  const reload = useCallback(async () => {
    if (!visible) return false;
    const ticket = ++generation.current;
    try {
      const conn = await rest.careerOs();
      if (ticket === generation.current) setResult({ account, conn, error: null });
      return true;
    } catch (error) {
      if (ticket === generation.current) setResult(previous => ({
        account, conn: previous?.account === account && !accessRejected(error) ? previous.conn : null, error: String(error),
      }));
      return false;
    }
  }, [account, visible]);
  useEffect(() => {
    if (visible) void reload();
    return () => { ++generation.current; };
  }, [visible, reload]);
  usePolling(reload, 2_000, !!current?.error, { key: account, timeoutMs: Infinity });
  const conn = current?.conn ?? null;
  return { conn, error: current?.error ?? null, locked: ready && isLocked(conn), reload };
}
