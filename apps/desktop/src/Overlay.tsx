import { Notification, QuitNotification } from "./AppNotifications";
import { ASSIST_INVITATION_CHANNEL, type AssistInvitationMessage, type AssistInvitationNotice } from "./assistInvitationChannel";
import { ActiveNotificationOutlet } from "./ui/NotificationScope";
import { ToastProvider } from "./ui/Overlays";
import { useSessionNotificationQuiet } from "./sessionNotificationQuiet";
// The always-on-top overlay (docs/design/ui-proposal.md, "Overlay rules"). It is read
// mid-sentence, so:
// - the newest question ("Now") is always in the same place: the top of the answers pane (split
//   and compact), or pinned under the conversation (one column); earlier questions follow in
//   full, newest first. The answers pane never scrolls by itself, so text that streams in grows
//   below what is being read; scrolled down, a new question offers "New answer ↑".
// - each pass says its state in words and an icon (thinking, writing with a caret, done,
//   stopped, failed), and space is held for it, so the first words push nothing.
// - the opacity setting fades the window's background only; all text stays opaque, and the
//   answers keep a backing, so they stay readable over whatever is behind.
// The transcript pane (split) keeps following its newest line. Text size steps with A-/A+ or
// Ctrl+plus/minus/0; compact shows the answers only. Window comfort settings are shared with
// the main workspace; Ask and Answer remain available below the conversation.
import { Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, inTauri, onOverlayPrefs, rest, type OverlayPrefs, type SessionDetail } from "./api";
import { Icon } from "./ui/Icon";
import { CodingBar, useScreenshotTray } from "./CodingBar";
import { ConversationView } from "./ConversationView";
import { PaneDivider } from "./PaneDivider";
import { prettyKey } from "./hotkeys";
import { GuestLeaveButton, GuestNoteBox, GuestNotice, GuestTalk, GuestsButton, NotesLane } from "./seats";
import { startScreenHost } from "./screen";
import { GuestScreenView, ScreenChip } from "./screenui";
import { badge, useSession, type SessionView } from "./session";
import { useTextScaleKeys, useViewPrefs } from "./viewPreferences";
export { ConversationView, ViewControls, passState } from "./ConversationView";
export { textKeyStep, useViewPrefs, type ViewPrefs } from "./viewPreferences";
import { Banner, Button, ConfirmDialog, IconButton, Kbd, MenuList, cx } from "./ui";
import { RubyMark } from "./ui/RubyMark";
import { LiveCallLanguage } from "./LiveCallLanguage";
import { useProjectSidebar } from "./useProjectSidebar";
import { WorkLaptopPanel } from "./WorkLaptopPanel";
import type { MeetingAutoSendControl } from "./WorkConnectorAsk";
import { OverlayNotes } from "./OverlayNotes";
import { createWorkspaceSettings } from "./workspaceSettings";
import { LiveAnswerReading } from "./LiveAnswerReading";
import { OverlayAudio } from "./OverlayAudio";
import { LiveUsage } from "./Usage";
import { OverlayQuickSettings } from "./OverlayQuickSettings";
import { isMac } from "./platform";
import { RecordingControl } from "./RecordingControl";
import { startWindowResize } from "./windowDrag";
import { ensureWindowFitsWorkArea } from "./windowMotion";

import { MockInterviewOverlay } from "./MockInterviewOverlay";
import type { MockInterviewCommand, MockInterviewSnapshot } from "./mockInterview";
import { usePracticeOverlayClient } from "./practiceOverlayBridge";

const COMPACT_KEY = "overlay.compact";

function loadCompact(): boolean {
  try {
    return window.localStorage.getItem(COMPACT_KEY) === "1";
  } catch {
    return false;
  }
}

function saveCompact(on: boolean) {
  try {
    window.localStorage.setItem(COMPACT_KEY, on ? "1" : "0");
  } catch {
    // Per-window convenience only.
  }
}

const NO_HOTKEYS: OverlayPrefs["hotkeys"] = {
  toggle_overlay: "",
  click_through: "",
  click_through_off: "",
  opacity_up: "",
  opacity_down: "",
};

/** The overlay's comfort prefs, kept by the Rust core: shared appearance and a per-monitor compact view. The core pushes changes (a hotkey, a move to another monitor); the overlay
 * asks once on mount. `compact` keeps a localStorage copy so the first paint matches. */
function useOverlayPrefs() {
  const [opacity, setOpacity] = useState(1);
  const [compact, setCompactState] = useState(loadCompact);
  const [clickThrough, setClickThrough] = useState(false);
  const [onTop, setOnTopState] = useState(true);
  const [hotkeys, setHotkeys] = useState<OverlayPrefs["hotkeys"]>(NO_HOTKEYS);

  useEffect(() => {
    if (!inTauri) return;
    let live = false;
    const apply = (p: OverlayPrefs) => {
      setOpacity(p.opacity);
      setCompactState(p.compact);
      saveCompact(p.compact);
      setClickThrough(p.click_through);
      setOnTopState(p.on_top);
      setHotkeys(p.hotkeys);
    };
    const off = onOverlayPrefs((p) => {
      live = true;
      apply(p);
    });
    api
      .overlayPrefs()
      .then((p) => {
        if (!live) apply(p);
      })
      .catch(() => undefined);
    return () => {
      off.then((f) => f());
    };
  }, []);

  const setCompact = (on: boolean) => {
    setCompactState(on);
    saveCompact(on);
    if (inTauri) api.setOverlayView(on).catch(() => undefined);
  };
  const setOpacityLive = async (v: number) => {
    setOpacity(v);
    if (!inTauri) return;
    try { await api.setOverlayOpacity(v); }
    catch (error) {
      await api.overlayPrefs().then(prefs => setOpacity(prefs.opacity)).catch(() => undefined);
      throw error;
    }
  };
  const setOnTop = async (on: boolean) => {
    if (inTauri) await api.setOverlayOnTop(on);
    setOnTopState(on);
  };
  return { opacity, compact, clickThrough, onTop, hotkeys, setCompact, setOpacityLive, setOnTop };
}

const STATUS_ICON: Record<string, string> = { ok: "●", degraded: "▲", reconnecting: "◌", off: "○" };

export function StatusBadge({ s }: { s: SessionView }) {
  const b = badge(s);
  return (
    <span className={`ov-status ov-status-${b.state}`} role="status" title={b.text} data-native-drag-region>
      <span className="ov-status-icon" aria-hidden="true">
        {STATUS_ICON[b.state]}
      </span>
      <span className="ov-status-text">{b.text}</span>
    </span>
  );
}

export default function Overlay() {
  const [session, dispatch] = useSession();
  const quiet = useSessionNotificationQuiet(session.running);
  return <ToastProvider quiet={quiet}>
    <QuitNotification />
    <OverlayContent s={session} dispatch={dispatch} />
    {!quiet && <OverlayInvitationNotices />}
  </ToastProvider>;
}

function OverlayInvitationNotices() {
  const outlet = useContext(ActiveNotificationOutlet);
  const [requests, setRequests] = useState<AssistInvitationNotice[]>([]);
  const [error, setError] = useState<{ seatId: string; message: string } | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (!inTauri || typeof BroadcastChannel === "undefined") return;
    const source = new BroadcastChannel(ASSIST_INVITATION_CHANNEL);
    channel.current = source;
    source.onmessage = ({ data }: MessageEvent<AssistInvitationMessage>) => {
      if (data.type === "snapshot") setRequests(data.requests);
    };
    const request = () => {
      if (!document.hidden) source.postMessage({ type: "request" } satisfies AssistInvitationMessage);
    };
    request();
    document.addEventListener("visibilitychange", request);
    return () => {
      document.removeEventListener("visibilitychange", request);
      channel.current = null;
      source.close();
    };
  }, []);
  return outlet && createPortal(requests.map(({ seatId, hostName }) => (
    <Notification key={seatId} title="Invitation to assist"
      onDismiss={() => channel.current?.postMessage({ type: "dismiss", seatId } satisfies AssistInvitationMessage)}
      actions={<Button size="sm" onClick={() => {
        setError(null);
        void api.openMainCall().catch(err => setError({ seatId, message: String(err) }));
      }}>Open workspace</Button>}>
      <p><strong>{hostName}</strong> invited you to assist.</p>
      {error?.seatId === seatId && <p className="ui-field-error" role="alert">{error.message}</p>}
    </Notification>
  )), outlet);
}

// Closing the native mock should leave the shared window available for the next call.
// Keep it visible while a pause is pending so the user can recover from a failed save.
function useMockWindowClose(practice: MockInterviewSnapshot | null, onCommand: (command: MockInterviewCommand) => void) {
  const latest = useRef({ practice, onCommand });
  const minimizeAfterPause = useRef(false);
  useLayoutEffect(() => {
    latest.current = { practice, onCommand };
    if (!practice || practice.error) minimizeAfterPause.current = false;
    if (practice?.status === "paused" && minimizeAfterPause.current) {
      minimizeAfterPause.current = false;
      void api.minimizeOverlay().catch(() => undefined);
    }
  }, [practice, onCommand]);
  const sessionId = practice?.sessionId;
  useEffect(() => {
    if (!inTauri || !sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow().onCloseRequested(event => {
      if (!latest.current.practice) return;
      event.preventDefault();
      if (disposed) return;
      const current = latest.current.practice;
      if (["paused", "finished", "failed"].includes(current.status)) {
        void api.minimizeOverlay().catch(() => undefined);
      } else if (!current.busy) {
        minimizeAfterPause.current = true;
        latest.current.onCommand({ type: "pause" });
      }
    }).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(() => undefined);
    return () => {
      disposed = true;
      minimizeAfterPause.current = false;
      unlisten?.();
    };
  }, [sessionId]);
}

/** Mounted on the first Notes click. Only a verified local sign-in may open the account's editor. */
function AccountNotes({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [settings] = useState(createWorkspaceSettings);
  const { view, failed } = useSyncExternalStore(settings.subscribe, settings.getReadState);
  useEffect(() => {
    settings.start();
    return settings.stop;
  }, [settings]);
  if (!failed && view?.ready && view.account_scope != null) return <OverlayNotes accountScope={view.account_scope} open={open} onClose={onClose} />;
  if (!open) return null;
  const unavailable = failed || (view?.ready && view.account_scope == null);
  return <section id="overlay-notes" className="ov-notes-account" aria-label="Notes">
    <strong>Notes</strong>
    <span role="status">{unavailable ? "Couldn’t load your account." : view ? "Sign in to save notes." : "Loading account…"}</span>
    {unavailable && <button type="button" className="ui-btn ui-btn-secondary ui-btn-sm" onClick={settings.reload}>Retry</button>}
    <IconButton size="sm" label="Close notes" icon={<Icon name="close" size={15} />} onClick={onClose} />
  </section>;
}

function OverlayContent({ s, dispatch }: { s: SessionView; dispatch: ReturnType<typeof useSession>[1] }) {
  const mock = usePracticeOverlayClient();
  const activeSessionId = s.running ? s.sessionId : null;
  const [composer, setComposer] = useState({ sessionId: activeSessionId, generation: 0 });
  if (composer.sessionId !== activeSessionId) {
    // Keep the same input while the initial snapshot loads. Once a call owns a draft,
    // leaving it also retires its pending chooser, upload callbacks and local controls.
    setComposer({ sessionId: activeSessionId, generation: composer.sessionId ? composer.generation + 1 : composer.generation });
  }
  const requestExpansion = useCallback((id: string) => dispatch({ type: "deep_requested", id }), [dispatch]);
  const { opacity, compact, clickThrough, onTop, hotkeys, setCompact, setOpacityLive, setOnTop } = useOverlayPrefs();
  const view = useViewPrefs();
  const stepText = view.stepText;
  const [tab, setTab] = useState<"conversation" | "screen">("conversation");
  const [notesView, setNotesView] = useState<"unused" | "open" | "closed">("unused");
  const notesTrigger = useRef<HTMLButtonElement>(null);
  const closeNotes = useCallback(() => {
    setNotesView("closed");
    notesTrigger.current?.focus();
  }, []);
  const notesOpen = notesView === "open";
  // Sharing the screen runs in the window where the host clicked (screen.ts).
  useEffect(() => (inTauri ? startScreenHost() : undefined), []);

  useTextScaleKeys(stepText);

  const offKey = prettyKey(hotkeys.click_through_off || "CommandOrControl+Shift+G");
  // Watching someone else's call (a guest seat): read only, nothing acts on the call.
  const guest = s.seat !== null;
  const project = useProjectSidebar(s.running && !guest ? s.sessionId : null);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  const [meetingAutoSend, setMeetingAutoSend] = useState<MeetingAutoSendControl | null>(null);
  const autoSend = meetingAutoSend?.sessionId === activeSessionId ? meetingAutoSend : null;
  const host = s.seat?.hostName ?? "";
  const canViewScreen = !guest || s.seat?.capabilities.includes("device.view");
  useEffect(() => { setTab("conversation"); }, [s.sessionId, guest]);
  useEffect(() => { if (!canViewScreen) setTab("conversation"); }, [canViewScreen]);
  const screenOpen = tab === "screen" && canViewScreen && !compact;
  const practice = !s.running ? mock.snapshot : null;
  useMockWindowClose(practice, mock.onCommand);
  const notesPanel = notesView !== "unused" && <AccountNotes open={notesOpen} onClose={closeNotes} />;
  const windowControls = <>
    <IconButton ref={notesTrigger} label="Notes" icon={<Icon name="notebook" size={16} />} size="sm"
      aria-controls={notesOpen ? "overlay-notes" : undefined} aria-expanded={notesOpen}
      onClick={() => setNotesView(current => current === "open" ? "closed" : "open")} />
    <IconButton label={compact ? "Expand overlay" : practice ? "Compact interview" : "Compact: answers only"} icon={<Icon name={compact ? "expand" : "compact"} size={15} />} size="sm" pressed={compact} onClick={() => setCompact(!compact)} />
    <OverlayQuickSettings opacity={opacity} onOpacity={setOpacityLive} onTop={onTop} onToggleOnTop={setOnTop} clickThrough={clickThrough} hotkeys={hotkeys} running={s.running} guest={guest} sessionId={s.sessionId} view={view} compact={compact} onCompact={setCompact}
      meetingAutoSend={autoSend} onProjectSettingsOpen={!guest && activeSessionId ? setProjectSettingsOpen : undefined} />
  </>;
  const minimize = <IconButton label="Minimize overlay" icon={<Icon name="minus" size={16} />} size="sm" onClick={() => inTauri && void api.minimizeOverlay().catch(() => undefined)} />;
  const clickThroughNotice = clickThrough && <div className="ov-clickthrough" role="status">Click-through on · <Kbd>{offKey}</Kbd> turns it off</div>;
  const grip = <span className="ov-grip" aria-hidden="true" onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.stopPropagation(); void startWindowResize("SouthEast").catch(error => console.warn("Could not resize overlay:", error)); }} />;
  if (practice) return <div className="mock-overlay-window">
    {clickThroughNotice}
    <MockInterviewOverlay key={practice.sessionId} snapshot={practice} onCommand={mock.onCommand}
      style={{ "--ov-alpha": opacity, "--ov-scale": view.textScale } as CSSProperties} compact={compact}
      windowControls={<>{windowControls}{minimize}</>} notesPanel={notesPanel} />
    {grip}
  </div>;
  return (
    <div className={cx("ov", compact && "is-compact", guest && "is-guest")} style={{ "--ov-alpha": opacity } as CSSProperties}>
      <header className="ov-head ov-call-head" data-native-drag-region="header">
        <div className="ov-head-status" data-native-drag-region="header">
          <span className="ov-brand" role="img" title="CoRuby" aria-label="CoRuby" data-native-drag-region><RubyMark /></span>
          {guest ? <span className="ov-host-name" data-native-drag-region>{host}’s session <span>Assisting</span></span> : <StatusBadge s={s} />}
          {!guest && <LiveUsage session={s} compact />}
        </div>
        {!guest && <div className="ov-call-tools">
          {s.running && <Fragment key={s.sessionId}>
            {s.sessionId && <button type="button" className="ov-project-toggle" aria-expanded={project.open}
              aria-controls="overlay-project-chat" onClick={event => project.toggle(event.currentTarget)}>
              <Icon name="split" size={15} /><span>Project AI</span>
            </button>}
            <LiveCallLanguage session={s} compact />
            <OverlayAudio sessionId={s.sessionId} />
            <LiveAnswerReading session={s} hotkeys={hotkeys} />
          </Fragment>}
          <GuestsButton s={s} />
        </div>}
        <div className="ov-window-actions">
          {windowControls}
          {guest
            ? <><IconButton label="Hide overlay" icon={<Icon name="minus" size={16} />} size="sm" onClick={() => inTauri && getCurrentWindow().hide()} /><GuestLeaveButton s={s} compact /></>
            : <>{minimize}<OverlayPower running={s.running} sessionId={s.sessionId} /></>}
        </div>
      </header>
      {clickThroughNotice}
      {notesPanel}
      <GuestNotice s={s} />
      {!guest && <div className="ov-sharing-status">
        {s.running && s.microphoneOnly && <span className="ui-row-inline"><Icon name="mic" size={14} />Microphone only · Call audio off</span>}
        <ScreenChip s={s} />
      </div>}
      {guest && !compact && <div className="ov-toolbar">
        <div className="ov-work-tabs" role="tablist" aria-label="Session tools">
          <button type="button" role="tab" id="ov-conversation-tab" aria-controls="ov-conversation-panel" aria-selected={!screenOpen} onClick={() => setTab("conversation")}>Conversation</button>
          {canViewScreen && <button type="button" role="tab" id="ov-screen-tab" aria-controls="ov-screen-panel" aria-selected={screenOpen} onClick={() => setTab("screen")}><Icon name="monitor" size={14} />{guest ? "Shared screen" : "Screen tools"}</button>}
        </div>
      </div>}
      {guest && canViewScreen && <div id="ov-screen-panel" className="ov-shared-screen-panel" role="tabpanel" aria-labelledby="ov-screen-tab" hidden={!screenOpen}><GuestScreenView s={s} active={screenOpen} window="overlay" /></div>}
      <div id="ov-conversation-panel" className={cx("ov-conversation-workarea", project.open && "has-project-chat")} role={guest ? "tabpanel" : undefined} aria-labelledby={guest && !compact ? "ov-conversation-tab" : undefined} hidden={guest && screenOpen}>
        <ConversationView
          s={s}
          compact={compact}
          layout={view.layout}
          textScale={view.textScale}
          live
          readOnly={guest}
          meLabel={guest ? host : undefined}
          onExpand={requestExpansion}
          onAskProject={!guest && s.running && s.sessionId ? project.ask : undefined}
          emptyAnswers={
            guest
              ? `Watching ${host}'s session. Answers appear here as ${host} gets them.`
              : s.running
                ? "Listening"
                : "No session running. Start one in the main window."
          }
          emptyTranscript={s.running ? "Nothing heard yet." : "No session."}
          showMe={guest}
        />
        {!guest && s.running && s.sessionId && project.open && <PaneDivider pane="project" label="Resize Project AI" />}
        {!guest && s.running && s.sessionId && <div className="ov-project-dock" id="overlay-project-chat" hidden={!project.open}>
          <WorkLaptopPanel key={s.sessionId} sessionId={s.sessionId} questions={s.questions} overlay onApprovalPending={project.showApproval}
            prepareAutoSend={projectSettingsOpen} onMeetingAutoSendChange={setMeetingAutoSend}
            open={project.open} onClose={project.close} requestedQuestion={project.request} />
        </div>}
      </div>
      {guest ? (
        s.running && s.seat?.capabilities.some(capability => capability === "note" || capability === "voice") && <>
          <PaneDivider pane="composer" label="Resize assistant input" />
          <footer className="ov-guest-footer">
            <GuestTalk s={s} />
            <GuestNoteBox s={s} dispatch={dispatch} multiline />
          </footer>
        </>
      ) : (
        <>
          {s.notes.length > 0 && <PaneDivider pane="messages" label="Resize notes from assistants" />}
          <NotesLane s={s} dispatch={dispatch} />
          <PaneDivider pane="composer" label="Resize question input" />
          <AskBox key={composer.generation} disabled={!s.running} connected={s.connection?.state === "live" && !s.socketClosed} sessionId={activeSessionId} />
        </>
      )}
      {grip}
    </div>
  );
}

function OverlayPower({ running, sessionId }: { running: boolean; sessionId: string | null }) {
  const [ending, setEnding] = useState(false);
  const [summary, setSummary] = useState(true);
  const [finishing, setFinishing] = useState(false);
  const [context, setContext] = useState<Pick<SessionDetail, "mode" | "store_transcript"> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setEnding(false);
    setError(null);
  }, [running, sessionId]);

  useEffect(() => {
    setContext(null);
    if (!ending || !sessionId) return;
    let current = true;
    // The host's transcript choice is kept by the server; it is not part of the overlay feed.
    rest.session(sessionId).then((detail) => {
      if (current) setContext(detail);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [ending, sessionId]);

  const activate = async () => {
    setError(null);
    if (running) {
      setSummary(true);
      setEnding(true);
      // A partially off-screen overlay is fine until its centered confirmation covers the header.
      if (inTauri) void ensureWindowFitsWorkArea().catch(e => console.warn("Could not bring the session confirmation on-screen:", e));
      return;
    }
    try {
      if (inTauri) await api.openMainCall();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <>
      <IconButton
        label={running ? "End session" : "Return to session setup"}
        icon={<Icon name="power" size={16} />}
        size="sm"
        className="ov-power"
        onClick={() => void activate()}
      />
      {error && <span className="ov-power-error" role="alert">{error}</span>}
      <ConfirmDialog
        key={sessionId ?? "inactive"}
        open={ending}
        onOpenChange={setEnding}
        allowWindowDrag
        title="End this session?"
        danger={false}
        cancelLabel="Keep talking"
        confirmLabel="End session"
        onConfirm={async () => { setFinishing(true); try { await api.endSession(summary); } finally { setFinishing(false); } }}
      >
        <label className="ov-summary-choice"><input type="checkbox" checked={summary} disabled={finishing} onChange={e => setSummary(e.target.checked)} />Create a summary</label>
        {context?.mode === "standup" && <p>The summary keeps your standup report and commitments.</p>}
        {context?.store_transcript === false && <p>The transcript is not stored. Any recording you made stays on this device.</p>}
      </ConfirmDialog>
    </>
  );
}

function AskBox({ disabled, connected, sessionId }: { disabled: boolean; connected: boolean; sessionId: string | null }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shots = useScreenshotTray(sessionId);
  const waitingToSendImages = shots.length > 0 && !connected;
  const imagePicker = useRef<HTMLInputElement>(null);
  const attachmentButton = useRef<HTMLButtonElement>(null);
  const attachmentMenuId = useId();
  const [attachmentMenu, setAttachmentMenu] = useState(false);
  const closeAttachments = useCallback(() => setAttachmentMenu(false), []);
  const inFlight = useRef(false);
  const run = async (action: () => Promise<unknown>, clear = false) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { await action(); if (clear) setText(""); }
    catch (e) { setError(String(e)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  function attachImages(files: File[]) {
    if (!files.length || !sessionId || disabled) return;
    void run(async () => {
      if (files.length + shots.length > 6) throw new Error("Attach up to six images to one question.");
      let added = 0;
      for (const file of files) {
        try { await api.codingAttachImage(file, sessionId); }
        catch (error) { throw new Error((added ? `Added ${added} of ${files.length} images. ` : "") + String(error)); }
        added++;
      }
    });
  }

  return <div className="ov-composer">
    <CodingBar shots={shots} disabled={busy} />
    <form className="ov-ask" onSubmit={e => {
      e.preventDefault(); if (disabled || waitingToSendImages) return;
      const value = text.trim();
      void run(() => shots.length ? api.codingSolve(value || null, shots.map(shot => shot.id), sessionId) : value ? api.forceQuestion(value) : api.respond(null), true);
    }}>
      <RecordingControl sessionId={sessionId} />
      <input hidden ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp" multiple aria-label="Choose images"
        onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ""; attachImages(files); }} />
      <textarea className="ov-ask-input" rows={1} aria-label="Question" onKeyDown={event => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
      }} onPaste={event => {
        const files = Array.from(event.clipboardData.files ?? []);
        if (!files.length) {
          for (const item of Array.from(event.clipboardData.items ?? [])) {
            const file = item.kind === "file" ? item.getAsFile() : null;
            if (file) files.push(file);
          }
        }
        if (!files.length) return;
        event.preventDefault();
        const pastedText = event.clipboardData.getData("text/plain");
        if (pastedText) {
          const input = event.currentTarget;
          const start = input.selectionStart ?? text.length, end = input.selectionEnd ?? start;
          setText(text.slice(0, start) + pastedText + text.slice(end));
        }
        attachImages(files);
      }} value={text} disabled={disabled || busy} onChange={e => setText(e.target.value)} placeholder={disabled ? "No session running" : "Ask anything…"} />
      <IconButton ref={attachmentButton} label="Attach images" icon={<Icon name="plus" size={16} />} size="sm" disabled={!sessionId || disabled || busy || shots.length >= 6}
        aria-haspopup="menu" aria-expanded={attachmentMenu} aria-controls={attachmentMenu ? attachmentMenuId : undefined} onClick={() => setAttachmentMenu(open => !open)} />
      <MenuList id={attachmentMenuId} open={attachmentMenu} floating align="end" label="Image attachments" button={attachmentButton} close={closeAttachments} items={[
        { label: "Choose images…", onSelect: () => imagePicker.current?.click() },
        ...(!isMac() ? [{ label: "Capture full display", onSelect: () => void run(() => api.codingAddShot(false, sessionId)) }] : []),
        { label: "Capture window", onSelect: () => void run(() => api.codingAddShot(true, sessionId)) },
      ]} />
      <button type="submit" className="ov-ask-btn" disabled={disabled || busy || waitingToSendImages} title={waitingToSendImages ? "Waiting for the session to reconnect" : !text.trim() && shots.length ? "Answer from screenshots" : undefined}>{text.trim() ? "Ask" : "Answer"}</button>
      {error && <Banner tone="danger" inlineWhenQuiet>{error}</Banner>}
    </form>
  </div>;
}
