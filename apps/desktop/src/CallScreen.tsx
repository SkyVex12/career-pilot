import { RESPONSE_LENGTHS, saveSessionAnswers, useAnswerStyle, useResponseLength, type SessionAnswers } from "./viewPreferences";
import { NotificationVisibility } from "./ui/NotificationScope";
import { CompanionDevices } from "./CompanionDevices";
import { prepareForRealCall } from "./practiceAudio";
import { saveEventCallContext, type CalendarCallContext, type CalendarEditTarget } from "./CalendarEventActions";
import { AppointmentFields, appointmentForm, appointmentValues, type AppointmentForm } from "./AppointmentFields";
// The Call screen (docs/design/ui-proposal.md, "Call"): one screen in four states.
// - setup: what a new user still needs (sign in, the Career-OS link when the stage requires it,
//   a resume, an audio check), each step with its own action;
// - ready: the next interview (or the company, for a standup or meeting) and Start call;
// - live: the call running, its last question and levels, mode and answer style, End call;
// - just ended: the call's summary as it is written (SessionDetail).
import { CallLanguage } from "./CallLanguage";
import { InterviewDocuments } from "./InterviewDocuments";
import { CallTypePicker } from "./CallTypePicker";
import { LiveCallLanguage } from "./LiveCallLanguage";
import { LiveUsage } from "./Usage";
import { SignIn, signInWays } from "./SignIn";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { AnswerStyle, Mode, ResponseLength } from "@copilot/protocol";
import { api, rest, POLL_READ, type ApplicationDetail, type CareerOsConnection, type CompanyDocument, type DeviceInfo, type Employer, type LiveSession, type PackState, type ResumeVersion, type Settings, type WorkspaceRequestScope } from "./api";
import { useDataActivity, usePolling } from "./usePolling";
import { parseTarget, upcoming } from "./catalog";
import { AddApplication, useCatalog } from "./Applications";
import { isTextFile, resumeStatusLabel } from "./pairing";
import { DevicePickers, useDevices } from "./AudioDevices";
import { useWindowMode } from "./windowMode";
import { Icon } from "./ui/Icon";
import { WorkspaceQuickSettings } from "./WorkspaceQuickSettings";
import { RubyLauncher } from "./RubyLauncher";
import { useWorkspaceCallBusy, useWorkspaceCompactWindow } from "./Shell";
import { CareerOsConnect } from "./CareerOs";
import { LiveNow, MODE_LABEL } from "./calls";
import { GuestInvites, GuestPanel, Watching } from "./seats";
import { useGuestInvitations } from "./GuestInvitations";
import { STOPPED, stopMessage, postCallFor, type SessionView } from "./session";
import { clock } from "./postcall";
import { isMac } from "./platform";
import { defaultEmployer, packLabel } from "./workday";
import { plural, useShowCount } from "./shared";
import { Badge, Banner, Button, Card, Checkbox, ConfirmDialog, Dialog, EmptyState, Field, HelpTip, IconButton, Input, PageHeader, SegmentedControl, Select, SkeletonList, Spinner, Textarea, useToast, type Tone } from "./ui";

import { GuestPicker } from "./GuestPicker";
import { guestScope, invitePlannedGuests, type PlannedGuest } from "./guestStorage";
import "./callDesign.css";

// The post-call view (with the call's replay) loads when a call ends.
const SessionDetail = lazy(() => import("./SessionDetail").then((m) => ({ default: m.SessionDetail })));

const MODES = [
  ["interview", "For interviews"],
  ["meeting", "For work"],
] as const;

const ANSWER_STYLES = [
  ["bullets", "Bulleted"],
  ["paragraph", "Paragraph"],
] as const;

const CALENDAR_EDIT_NOTICE = {
  occurrence: "You’re editing this event.",
  series: "You’re editing the entire series.",
};

const LAST_COMPANY = "copilot.lastCompany";
const NO_DOCUMENT_IDS: string[] = [];

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // a convenience only
  }
}

const atWorkMode = (mode: Mode) => mode === "standup" || mode === "meeting";

export type CallPreset = { target: string; n: number; meetingTitle?: string; mode?: Mode; calendarContext?: CalendarCallContext; calendarEdit?: CalendarEditTarget };

export interface CallProps {
  session: SessionView;
  /** The session's reducer: a guest's notes are recorded as sent (seats.tsx). */
  dispatch?: Parameters<typeof Watching>[0]["dispatch"];
  /** Signed in (cloud) or the dev token set (local). */
  tokenSet: boolean;
  environment: string;
  /** An installed release build (it signs in through the browser). */
  release: boolean;
  signedInAs: string | null;
  settings: Settings | null;
  /** The Career-OS link, when the stage has one; `locked` when it is required and missing. */
  careerOs: CareerOsConnection | null;
  locked: boolean;
  onCareerOsChanged: () => void;
  onSettingsSaved: () => void;
  onSettings: () => void;
  onResumes: () => void;
  onApplications?: (applicationId?: string) => void;
  onWork?: () => void;
  onHistory?: () => void;
  onOpenLive: (live: LiveSession) => Promise<void>;
  /** An interview to start a call for, chosen elsewhere (Applications' "Start"). */
  preset?: CallPreset | null;
  claimCalendarStart?: (id: number) => boolean;
  onCalendarEditDone?: (saved: boolean) => void;
  calendarWorkspace?: WorkspaceRequestScope;
  newAppointmentDraft?: AppointmentForm;
  onAppointmentDraft?: (draft: AppointmentForm) => void;
  /** The Call tab is shown. It stays mounted while hidden, so each time it is shown again it
   * reloads what other screens may have changed: applications and packs (a Career-OS pull),
   * resumes, companies and their documents. */
  active?: boolean;
}

export function CallScreen(props: CallProps) {
  const { session, tokenSet, locked, active = true } = props;
  const toast = useToast();
  const noticeScope = guestScope(props.settings, props.signedInAs, props.environment);
  const terminalKey = session.running || !session.stopped ? null : `${session.sessionId ?? ""}/${session.seat?.seatId ?? ""}/${session.stopped}`;
  // A restored stopped snapshot is history, not a new event. Keeping the receipt in
  // the mounted screen also prevents tab changes from replaying dismissed notices.
  const terminalNotice = useRef({ scope: noticeScope, key: terminalKey });
  useEffect(() => {
    const previous = terminalNotice.current;
    terminalNotice.current = { scope: noticeScope, key: terminalKey };
    if (previous.scope !== noticeScope || !terminalKey || previous.key === terminalKey) return;
    const reason = session.stopped;
    if (reason === "ended" && session.seat) toast({ tone: "info", text: `${session.seat.hostName}'s session ended` });
    else if (reason && ["left", "seat_removed", "seat_closed", "replaced", "outdated"].includes(reason)) toast({ tone: "info", text: STOPPED[reason] });
  }, [noticeScope, terminalKey, session.stopped, session.seat?.hostName, toast]);
  const [postCall, setPostCall] = useState<string | null>(null);
  // Only a call observed live in this workspace may open its review automatically.
  // Restored event history is useful to History, but must not become the startup page.
  const activeCall = useRef<string | null>(session.running && !session.seat ? session.sessionId : null);
  useEffect(() => {
    if (session.running) {
      activeCall.current = session.seat ? null : session.sessionId;
      setPostCall(null);
    } else {
      const ended = postCallFor(session);
      if (active && ended && activeCall.current === ended) setPostCall(ended);
      // Native stop emits connection.stopped before the separate stopped event.
      // Keep this live call eligible until its final reason reaches the reducer.
      const awaitingStoppedEvent = session.stopped === null
        && session.connection?.state === "stopped"
        && session.connection.reason === "ended"
        && !session.seat
        && activeCall.current === session.sessionId;
      if (!awaitingStoppedEvent) activeCall.current = null;
    }
    if (!active) setPostCall(null);
  }, [session, active]);
  if (!tokenSet || locked) return <Setup {...props} />;
  if (postCall && !session.running) {
    return (
      <Suspense fallback={<SkeletonList rows={3} label="Loading the session" />}>
        <SessionDetail sessionId={postCall} justEnded onNewCall={() => setPostCall(null)} />
      </Suspense>
    );
  }
  return <Ready {...props} />;
}

// --- Setup ---------------------------------------------------------------------------------

function Setup({ tokenSet, environment, release, signedInAs, settings, careerOs, locked, onCareerOsChanged, onSettingsSaved, onSettings, onResumes, active = true }: CallProps) {
  const hasResume = useHasResume(tokenSet, useShowCount(active));
  const browserSignIn = release || environment === "cloud";
  const linkNeeded = careerOs?.available && (careerOs.required || !careerOs.connected);
  const showLink = Boolean(linkNeeded || locked || careerOs?.connected);
  // Steps are numbered as shown: the Career-OS step only when the stage has Career-OS.
  const num = (step: "resume" | "audio") => (step === "resume" ? 2 : 3) + (showLink ? 1 : 0);
  return (
    <>
      <PageHeader title="Get ready for your first session" meta="A few steps, once. Settings has all of them later." />
      <ol className="setup">
        <Step n={1} done={tokenSet} title="Sign in" doneText={signedInAs ?? (browserSignIn ? "Signed in" : "Dev token set")}>
          {browserSignIn ? (
            <>
              <p className="ui-text-2">{signInWays(settings?.email_sign_in ?? null, settings?.career_os_sign_in ?? null, undefined, settings?.hubruby_accounts ?? null)}</p>
              <SignIn
                key={settings?.cloud_api_url}
                browserName={settings?.oauth?.provider === "cognito" ? null : "Google"}
                emailOffered={settings?.email_sign_in ?? null}
                careerOsOffered={settings?.career_os_sign_in ?? null}
                hubrubyAccounts={settings?.hubruby_accounts ?? null}
                disabled={!release && !settings?.cloud_api_url}
                disabledHint={
                  <Button variant="link" onClick={onSettings}>
                    Set the cloud URLs first (Settings, Advanced)
                  </Button>
                }
                onSignedIn={onSettingsSaved}
              />
            </>
          ) : (
            <div className="ui-row-inline">
              <p className="ui-text-2">A development build signs in with the dev token.</p>
              <Button onClick={onSettings}>Set it in Settings</Button>
            </div>
          )}
        </Step>
        {showLink && (
          <Step
            n={2}
            done={Boolean(careerOs?.connected)}
            title={
              <>
                Link HubRuby {careerOs?.required ? <Badge tone="warning">Required</Badge> : <Badge tone="neutral">Optional</Badge>}
              </>
            }
            doneText={careerOs?.user ? `Linked as ${careerOs.user.name || careerOs.user.id}` : "Linked"}
            disabled={!tokenSet}
          >
            {careerOs && tokenSet ? <CareerOsConnect conn={careerOs} onConnected={onCareerOsChanged} /> : <p className="ui-text-2">After you sign in.</p>}
          </Step>
        )}
        <Step n={num("resume")} done={hasResume === true} title={<>Add your resume <Badge tone="neutral">Recommended</Badge></>} doneText="Resume added" disabled={!tokenSet || locked}>
          <div className="ui-row-inline">
            <p className="ui-text-2">Answers draw on it. Without one they stay general.</p>
            <Button onClick={onResumes} disabled={!tokenSet || locked}>
              Add resume
            </Button>
          </div>
        </Step>
        <Step n={num("audio")} done={false} title="Check your audio" doneText="">
          {settings ? <DevicePickers settings={settings} onSaved={onSettingsSaved} /> : <Spinner label="Loading devices" />}
        </Step>
      </ol>
      <div className="setup-start">
        <Button variant="primary" size="lg" disabled>
          Start session
        </Button>
        <span className="ui-field-hint">{!tokenSet ? "Sign in first." : "Link HubRuby first."}</span>
      </div>
    </>
  );
}

function Step({ n, done, title, doneText, disabled, children }: { n: number; done: boolean; title: React.ReactNode; doneText: string; disabled?: boolean; children: React.ReactNode }) {
  return (
    <li className={`setup-step${done ? " is-done" : ""}${disabled ? " is-disabled" : ""}`}>
      <span className="setup-mark" aria-hidden="true">
        {done ? "✓" : n}
      </span>
      <div className="setup-body">
        <h2 className="setup-title">
          {title}
          {done && <span className="ui-visually-hidden"> (done)</span>}
        </h2>
        {done ? <p className="ui-text-2">{doneText}</p> : children}
      </div>
    </li>
  );
}

// --- Ready and live -----------------------------------------------------------------------------

function Ready({ session, dispatch, tokenSet, environment, signedInAs, settings, onSettingsSaved, onSettings, onResumes, onWork, onOpenLive, preset, claimCalendarStart, onCalendarEditDone, calendarWorkspace, newAppointmentDraft, onAppointmentDraft, active = true }: CallProps) {
  const editor = preset?.calendarEdit;
  const local = editor?.provider === "coruby";
  const [localDraft, setLocalDraft] = useState(() => appointmentForm(editor ?? { title: "" }));
  const appointment = newAppointmentDraft ?? localDraft;
  const slot = local ? appointmentValues(editor, appointment) : null;
  const fieldId = (name: string) => `${editor ? "calendar-call" : "call"}-${name}`;
  const initialContext = editor?.context;
  const setupScope = editor?.scope ?? "occurrence";
  const dataActive = useDataActivity(active);
  const mini = useWindowMode(false, active && !session.running && !editor);
  useWorkspaceCompactWindow(!editor, mode => { void mini.change(mode ?? "toolbar"); }, () => mini.change("full"));
  const running = session.running;
  const [mode, setMode] = useState<Mode>(initialContext?.mode ?? "interview");
  const [meetingTitle, setMeetingTitle] = useState<string | null>(null);
  const [spokenLanguage, setSpokenLanguage] = useState(initialContext?.spoken_language ?? "en");
  const [languageReady, setLanguageReady] = useState(false);
  const [checkedCalendarStart, setCheckedCalendarStart] = useState<number>();
  const calendarRequestId = preset?.calendarContext ? preset.n : undefined;
  const starting = useRef(false), mounted = useRef(true);
  const canLaunch = useRef(false);
  canLaunch.current = active && !session.running && !editor;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [preferredStyle, setAnswerStyle] = useAnswerStyle(running, session.sessionId);
  const [preferredLength, setResponseLength] = useResponseLength(running, session.sessionId);
  const [eventStyle, setEventStyle] = useState(initialContext?.answer_style ?? preferredStyle);
  const [eventLength, setEventLength] = useState(initialContext?.response_length ?? preferredLength);
  const answerStyle = editor ? eventStyle : preferredStyle;
  const responseLength = editor ? eventLength : preferredLength;
  const shown = useShowCount(active);
  const catalog = useCatalog(tokenSet && active);
  const reloadCatalog = catalog.reload;
  const [target, setTarget] = useState(initialContext?.mode === "interview" && initialContext.application_id ? `job:${initialContext.application_id}` : "");
  const targetInitialized = useRef(Boolean(initialContext));
  const [interviewRole, setInterviewRole] = useState("");
  const [interviewCompany, setInterviewCompany] = useState("");
  const appliedPreset = useRef<CallPreset | null>(null);
  const [addingApplication, setAddingApplication] = useState(false);
  const [consent, setConsent] = useState(initialContext?.store_transcript ?? true);
  const [busy, setBusy] = useState(false);
  const setStarting = useGuestInvitations()?.setStarting;
  useEffect(() => { setStarting?.(busy); return () => setStarting?.(false); }, [setStarting, busy]);
  const [joining, setJoining] = useState(false);
  useWorkspaceCallBusy(busy || joining);
  const [joinOpen, setJoinOpen] = useState(false);
  const [inviteCount, setInviteCount] = useState(0);
  const toast = useToast();
  const [message, setMessage] = useState<string | null>(null);
  const scope = guestScope(settings, signedInAs, environment);
  const [guests, setGuests] = useState<PlannedGuest[]>(initialContext?.guests ?? []);
  const guestOwner = useRef(scope);
  const [pendingCall, setPendingCall] = useState<{ beforeId: string | null; scope: string; guests: PlannedGuest[]; answers?: SessionAnswers } | null>(null);
  useEffect(() => {
    if (guestOwner.current !== scope) { guestOwner.current = scope; setGuests([]); setPendingCall(null); }
  }, [scope]);
  useEffect(() => {
    if (!pendingCall || !running || session.seat || !session.sessionId || session.sessionId === pendingCall.beforeId || pendingCall.scope !== scope) return;
    setPendingCall(null);
    if (pendingCall.answers) saveSessionAnswers(session.sessionId, pendingCall.answers);
    if (pendingCall.guests.length) void invitePlannedGuests(session.sessionId, pendingCall.scope, pendingCall.guests);
  }, [pendingCall, running, session.sessionId, session.seat, scope]);

  const work = useCompanies(tokenSet && dataActive, shown);
  const [employerId, setEmployerId] = useState(initialContext && initialContext.mode !== "interview" ? initialContext.employer_id ?? "" : "");
  const [agenda, setAgenda] = useState(initialContext?.agenda ?? "");
  const setupMode = atWorkMode(mode) ? "meeting" : "interview";
  const atWork = setupMode === "meeting";
  const materials = useMaterials(atWork && tokenSet && dataActive ? employerId : "", shown);
  const [materialIds, setMaterialIds] = useState<string[]>(initialContext?.material_ids ?? []);
  const baseResume = useBaseResume(tokenSet && dataActive, shown);
  useEffect(() => {
    if (materials.documents) setMaterialIds(ids => ids.filter(id => materials.documents!.some(d => d.id === id)));
  }, [materials.documents]);
  const companyChosen = useRef(Boolean(initialContext));
  useEffect(() => {
    if (!employerId && work.employers && !companyChosen.current) setEmployerId(defaultEmployer(work.employers, read(LAST_COMPANY)));
  }, [work.employers]); // eslint-disable-line react-hooks/exhaustive-deps
  const pack = usePackFor(!editor && atWork && !running && active ? employerId : "", setupMode);
  const interviews = upcoming(catalog.interviews ?? []);
  useEffect(() => {
    if (!target || !catalog.applications || !catalog.interviews) return;
    if (target.startsWith("job:") && !catalog.applications.some(app => `job:${app.id}` === target)) setTarget("");
    if (target.startsWith("interview:") && !catalog.interviews.some(item => `interview:${item.id}` === target)) setTarget("");
  }, [catalog.applications, catalog.interviews]); // Validate only when the catalog refreshes, not before a new preset has loaded.
  useEffect(() => {
    if (targetInitialized.current || !catalog.applications || !catalog.interviews) return;
    targetInitialized.current = true;
    if (target) return;
    if (interviews.length) setTarget(`job:${interviews[0].job_id}`);
    else if (catalog.applications?.length) setTarget(`job:${catalog.applications[0].id}`);
  }, [catalog.applications, catalog.interviews]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!preset || preset.calendarEdit || appliedPreset.current === preset) return;
    appliedPreset.current = preset;
    setInterviewRole("");
    setInterviewCompany("");
    setMode(preset.mode ?? "interview"); setMeetingTitle(preset.meetingTitle ?? null); setTarget(preset.target);
    if (preset.calendarContext) {
      const context = preset.calendarContext;
      if (context.mode !== "interview") setEmployerId(context.employer_id ?? "");
      setMaterialIds(context.material_ids ?? []); setAgenda(context.agenda ?? ""); setGuests(context.guests ?? []);
      if (context.store_transcript !== undefined) setConsent(context.store_transcript);
    }
  }, [preset]);
  const interview = target.startsWith("interview:") ? catalog.interviews?.find(i => `interview:${i.id}` === target) : undefined;
  const application = target.startsWith("job:") ? catalog.applications?.find(a => `job:${a.id}` === target) : interview ? catalog.applications?.find(a => a.id === interview.job_id) : undefined;
  const documentScope = JSON.stringify([scope, application?.id ?? null]);
  const [interviewSelection, setInterviewSelection] = useState({ scope: documentScope, ids: NO_DOCUMENT_IDS });
  const interviewDocumentIds = interviewSelection.scope === documentScope ? interviewSelection.ids : NO_DOCUMENT_IDS;
  const selectInterviewDocuments = useCallback((ids: string[]) => setInterviewSelection({ scope: documentScope, ids }), [documentScope]);
  const [busyDocumentScope, setBusyDocumentScope] = useState<string | null>(null);
  const onDocumentBusy = useCallback((pending: boolean) => {
    setBusyDocumentScope(current => pending ? documentScope : current === documentScope ? null : current);
  }, [documentScope]);
  const documentsPending = !atWork && busyDocumentScope === documentScope;
  const [detail, setDetail] = useState<ApplicationDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [editingJd, setEditingJd] = useState(false);
  const detailedApplication = useRef<string | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    if (detailedApplication.current !== application?.id) {
      detailedApplication.current = application?.id;
      setDetail(null); setEditingJd(false);
    }
    setDetailError(null);
    if (application) rest.application(application.id).then(value => { if (!cancelled) setDetail(value); }, error => { if (!cancelled) setDetailError(String(error)); });
    return () => { cancelled = true; };
  }, [application?.id, shown]);
  const savedDetail = (value: ApplicationDetail) => { setDetail(value); catalog.includeApplication(value); };
  const changeMode = (value: Mode) => { setMode(value); if (running) api.setMode(value).catch(() => undefined); };
  const changeStyle = (value: AnswerStyle) => { if (editor) setEventStyle(value); else void setAnswerStyle(value).catch(error => setMessage(String(error))); };
  const changeLength = (value: ResponseLength) => { if (editor) setEventLength(value); else void setResponseLength(value).catch(error => setMessage(String(error))); };
  const start = async (calendar?: CalendarCallContext) => {
    if (editor || starting.current || busy || joining || running || (!calendar && documentsPending)) return;
    if (!languageReady || (calendar?.spoken_language && calendar.spoken_language !== spokenLanguage)) { toast({ tone: "error", text: "Choose an available language in Customize before starting." }); return; }
    starting.current = true; setBusy(true); setMessage(null); setPendingCall(null);
    const planned = (calendar ? calendar.guests ?? [] : guests).map(guest => ({ ...guest }));
    const beforeId = session.sessionId;
    try {
      const launchMode = calendar?.mode ?? (mode === "standup" ? "standup" : setupMode);
      const picked = calendar?.mode === "interview" ? { job_id: calendar.application_id, interview_id: null }
        : launchMode === "interview" ? parseTarget(target, catalog.interviews ?? []) : { job_id: null, interview_id: null };
      const company = calendar ? (calendar.mode === "interview" ? null : calendar.employer_id) : atWork && employerId ? employerId : null;
      if (company) write(LAST_COMPANY, company);
      if (mini.mode !== "full" && !await mini.change("full")) return;
      await prepareForRealCall();
      if (!mounted.current || (calendar && !canLaunch.current)) return;
      const answers = { style: calendar?.answer_style ?? answerStyle, length: calendar?.response_length ?? responseLength };
      const workAgenda = calendar ? calendar.agenda : launchMode === "meeting" ? agenda : null;
      const focusDocuments = calendar ? calendar.material_ids ?? [] : materialIds;
      const launchDocuments = !calendar && launchMode === "interview" ? interviewDocumentIds : company ? focusDocuments : [];
      const generalInterview = !calendar && launchMode === "interview" && !target;
      await api.startSession({ mode: launchMode, ...picked, meeting_title: calendar ? preset?.meetingTitle ?? null : meetingTitle,
        ...(generalInterview && interviewRole.trim() && { interview_role: interviewRole.trim() }),
        ...(generalInterview && interviewCompany.trim() && { interview_company: interviewCompany.trim() }),
        ...(calendar?.calendar_material_id && { calendar_material_id: calendar.calendar_material_id }),
        employer_id: company, agenda: launchMode === "interview" ? null : workAgenda?.trim() || null, material_ids: launchDocuments,
        platform: "other", store_transcript: calendar?.store_transcript ?? consent, answer_style: answers.style,
        response_length: answers.length, spoken_language: spokenLanguage, no_call: false });
      if (generalInterview) {
        setInterviewRole("");
        setInterviewCompany("");
      }
      const eventAnswers = calendar?.answer_style || calendar?.response_length ? answers : undefined;
      if (planned.length || eventAnswers) setPendingCall({ beforeId, scope, guests: planned, answers: eventAnswers });
      if (calendar) setGuests([]);
    } catch (error) { setMessage(String(error)); }
    finally { starting.current = false; if (mounted.current) setBusy(false); }
  };
  const saveCalendar = async (remove = false) => {
    if (!editor || !active || running || joining || starting.current || (!remove && (!languageReady || (local && !slot)))) return;
    starting.current = true; setBusy(true); setMessage(null);
    const options = { answer_style: eventStyle, response_length: eventLength, spoken_language: spokenLanguage,
      store_transcript: consent, guests };
    const context: CalendarCallContext = mode === "interview"
      ? { mode, application_id: application?.id ?? null, ...options }
      : { mode: mode === "standup" ? "standup" : "meeting", employer_id: employerId || null, agenda: agenda.trim() || null,
          material_ids: employerId ? materialIds : [], ...options };
    try {
      await saveEventCallContext(!remove && slot ? { ...editor, ...slot } : editor, remove ? null : context, setupScope, calendarWorkspace);
      if (mounted.current) onCalendarEditDone?.(true);
    } catch (error) {
      if (mounted.current) setMessage(String(error).includes("HTTP 409")
        ? "The session setup changed. Reopen this event to review the latest setup before saving."
        : "Couldn’t save this event’s session context. Try again.");
    } finally {
      starting.current = false; if (mounted.current) setBusy(false);
    }
  };
  const startFromButton = () => {
    if (editor || (preset?.calendarContext && checkedCalendarStart !== preset.n)) return;
    const context = preset?.calendarContext && claimCalendarStart?.(preset.n) ? preset.calendarContext : undefined;
    void start(context);
  };
  useEffect(() => {
    if (editor || !active || !preset?.calendarContext || checkedCalendarStart !== preset.n) return;
    if (claimCalendarStart?.(preset.n)) void start(preset.calendarContext);
  }, [active, preset, claimCalendarStart, checkedCalendarStart]);
  const endOther = async () => { setMessage(null); try { setMessage(`${await api.endOtherSession()}. You can start now.`); } catch (error) { setMessage(String(error)); } };
  const employer = work.employers?.find(e => e.id === employerId);
  const forWhat = atWork ? employer?.name ?? "No company" : application ? `${application.company} · ${application.role}` : "Base resume";
  const stopped = session.stopped && ["unauthorized", "session_active", "no_minutes", "retention_failed", "end_unconfirmed"].includes(session.stopped) && !running ? session.stopped : null;
  if (session.seat && running) return <Watching s={session} dispatch={dispatch ?? (() => undefined)} />;
  if (running) return <Live session={session} settings={settings} onSettingsSaved={onSettingsSaved} mode={mode} onMode={changeMode} answerStyle={answerStyle} onAnswerStyle={changeStyle} responseLength={responseLength} onResponseLength={changeLength} forWhat={forWhat} consent={consent} message={message} onMessage={setMessage} />;
  const disabled = busy || joining;
  const selectedResume = application ? (detail?.id === application.id ? detail : application).resume : baseResume.resume;
  const resumeSummary = selectedResume ? `Resume · ${selectedResume.label} · ${resumeStatusLabel(selectedResume.status)}`
    : application || baseResume.resume === null ? "No resume attached" : baseResume.error ? "Resume unavailable" : "Loading resume…";
  const full = Boolean(editor) || mini.mode === "full";
  const canSave = languageReady && (!local || !!slot) && (!atWork ? !target || Boolean(application) : !employerId || Boolean(employer));
  return <div className="session-window" data-mini={editor ? "full" : mini.mode} data-menu-open={mini.menuOpen || undefined} onPointerEnter={mini.onPointerEnter} onPointerLeave={mini.onPointerLeave} onPointerDownCapture={mini.cancelHover}>
    <header ref={mini.compactRef} className="session-commandbar" data-shape={mini.mode === "dot" ? "dot" : "toolbar"} data-morphing={mini.busy || undefined} inert={Boolean(editor) || mini.busy || undefined} hidden={full} data-native-drag-region="header">
      <span className="session-compact-outline" aria-hidden="true" />
            {mini.mode === "toolbar" && inviteCount > 0 ? <Button className="window-mode-toggle" variant="ghost" aria-label={`Assist a session · ${inviteCount} invitation${inviteCount === 1 ? "" : "s"}`} title="Invitations to assist" onClick={async () => { if (await mini.change("full")) setJoinOpen(true); }} icon={<Icon name="users" size={16} />} /> : <Button className="window-mode-toggle" variant="ghost" disabled={mini.mode === "dot"} aria-label="Expand setup" title="Expand window" onClick={() => void mini.change("full")} icon={<Icon name="chevronDown" size={16} />} />}
      <RubyLauncher className="session-compact-ruby" label={mini.mode === "dot" ? "Expand compact toolbar" : "Keep medium window open"} title={mini.mode === "dot" ? "Hover to open · Drag to move" : "Click to keep open · Drag to move"} onOpen={() => void mini.change("toolbar")} onDrag={mini.drag} />
      {inviteCount > 0 && <span className="call-compact-invites" aria-label={`${inviteCount} invitations`}>{inviteCount}</span>}
      {mini.mode === "toolbar" && <><Button className="session-start" variant="primary" loading={busy} disabled={joining || documentsPending} onClick={startFromButton}>Start session<Icon name="arrow" size={16} /></Button>
        <WorkspaceQuickSettings running={running} sessionId={session.sessionId} compact open={mini.menuOpen} onOpenChange={open => { void mini.setMenuOpen(open); }} /></>}
    </header>
    <NotificationVisibility.Provider value={full && !mini.busy}><section className="call-design" hidden={!full}>
      {editingJd && detail ? <CallJdEditor app={detail} onBack={() => setEditingJd(false)} onSaved={savedDetail} /> : <>
        <div className="call-setup-scroll">
          <header className="call-design-heading call-setup-heading">
            {editor ? <div className="calendar-editor-heading">
              <h1>{editor.creating ? "New calendar session" : editor.title || "Calendar event"}</h1>
              {editor.creating ? <p>CoRuby Calendar</p> : <p>{CALENDAR_EDIT_NOTICE[setupScope]}</p>}
            </div> : <>
              <h1>Start a session</h1>
              <div className="call-heading-actions"><GuestInvites running={running} disabled={busy} open={joinOpen} onOpenChange={setJoinOpen} onCountChange={setInviteCount} onBusyChange={setJoining} /></div>
            </>}
          </header>
          <div className="call-design-body">
            <div className="call-notices" hidden={!full || mini.busy}>
              {mini.error && <Banner tone="danger">{mini.error}</Banner>}
              {!editor && tokenSet && <LiveNow running={running} liveId={null} onOpen={onOpenLive} />}
              {!editor && stopped && <Banner tone="warning" title={STOPPED[stopped]} action={stopped === "session_active" ? <Button size="sm" onClick={endOther}>End the other session</Button> : stopped === "unauthorized" ? <Button size="sm" onClick={onSettings}>Open settings</Button> : undefined}>{(stopped === "no_minutes" && session.allowanceMessage) || stopMessage(stopped)}</Banner>}
              {message && <Banner tone="danger">{message}</Banner>}
            </div>
            <div className="call-setup-grid">
              <section className={`call-setup-fields${atWork ? "" : " call-interview-context"}`} aria-label="Session context">
                {local && <AppointmentFields value={appointment} event={editor} disabled={disabled}
                  onChange={editor.creating && onAppointmentDraft ? onAppointmentDraft : setLocalDraft} />}
                <div className="call-context-top">
                  <CallTypePicker value={setupMode} onChange={changeMode} disabled={disabled} />
                  <div className="call-context-selection">
                    {atWork ? <>
                      <div className="call-row call-company-row">
                        <label className="call-row-label" htmlFor={fieldId("company")}>Company</label>
                        <div className="call-application-field">
                          <Select id={fieldId("company")} aria-describedby={employerId ? fieldId("company-context") : undefined} value={employerId} disabled={disabled} onChange={e => { companyChosen.current = true; setEmployerId(e.target.value); setMaterialIds([]); }}>
                            <option value="">Choose a company</option>
                            {work.employers?.filter(e => e.status === "active").map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
                          </Select>
                          {employerId && <span className="call-application-resume" id={fieldId("company-context")}>Work log · {materials.documents ? plural(materials.documents.length, "document") : "Company documents"}</span>}
                        </div>
                        <Button className="call-row-action" size="sm" disabled={!onWork || disabled} onClick={onWork}>Manage</Button>
                      </div>
                      {work.error && <ContextLoadError label="Company context" detail={work.error} onSettings={onSettings} />}
                      {pack && pack.status !== "ready" && <div className="call-row-hint"><PackStateBadge state={pack} /></div>}
                    </> : <>
                      <div className="call-row call-application-row">
                        <label className="call-row-label" htmlFor={fieldId("application")}>Application</label>
                        <div className="call-application-field">
                          <Select id={fieldId("application")} aria-describedby={fieldId("application-resume")} value={application?.id ?? ""} disabled={disabled} onChange={e => setTarget(e.target.value ? `job:${e.target.value}` : "")}><option value="">General interview · Base resume</option>{catalog.applications?.map(a => <option key={a.id} value={a.id}>{a.company} · {a.role}</option>)}</Select>
                          <div className="call-application-resume" id={fieldId("application-resume")}><span>{resumeSummary}</span>{!application && baseResume.resume === null && <Button variant="link" size="sm" disabled={disabled} onClick={onResumes}>Add resume</Button>}</div>
                        </div>
                        <Button className="call-row-action" size="sm" disabled={disabled} onClick={() => setAddingApplication(true)}>Add</Button>
                      </div>
                      {catalog.error && <ContextLoadError label="Applications" detail={catalog.error} onSettings={onSettings} />}
                    </>}
                  </div>
                </div>
                {atWork ? <>
                  <div className="call-row call-agenda-row"><label className="call-row-label" htmlFor={fieldId("agenda")}>Agenda</label><Textarea id={fieldId("agenda")} rows={3} maxLength={2000} placeholder="What are you discussing?" value={agenda} disabled={disabled} onChange={e => setAgenda(e.target.value)} /></div>
                  {employerId && <details className="call-focus"><summary>Focus on documents{materialIds.length ? ` · ${materialIds.length}` : ""}</summary><MaterialPicker materials={materials} selected={materialIds} onChange={setMaterialIds} disabled={disabled} /></details>}
                </> : <>
                  {!editor && !target && <fieldset className="call-interview-identity" disabled={disabled}>
                    <legend>Interview details (optional)</legend>
                    <Field label="Role"><Input maxLength={200} value={interviewRole} onChange={e => setInterviewRole(e.target.value)} /></Field>
                    <Field label="Company"><Input maxLength={200} value={interviewCompany} onChange={e => setInterviewCompany(e.target.value)} /></Field>
                  </fieldset>}
                  {application && <>
                    <div className="call-jd-row">
                      <div className="call-jd-heading">
                        <span className="call-row-label">Job description</span>
                        <Button variant="ghost" size="sm" disabled={disabled || !detail} onClick={() => setEditingJd(true)}>{detail?.jd_text ? "Edit" : "Add"}</Button>
                      </div>
                      <div className={`call-jd-preview${detail?.jd_text.trim() ? "" : " is-empty"}`} role="region" aria-label="Job description preview" tabIndex={0}>
                        {detail?.jd_text.trim() || (detail ? "Add the responsibilities and requirements." : detailError ? "Job description unavailable" : "Loading job description…")}
                      </div>
                    </div>
                    {detailError && <ContextLoadError label="Job description" detail={detailError} onSettings={onSettings} />}
                  </>}
                  {!editor && <InterviewDocuments key={documentScope} applicationId={application?.id ?? null}
                    selectedIds={interviewDocumentIds} onSelectionChange={selectInterviewDocuments}
                    onBusyChange={onDocumentBusy} active={active && tokenSet} disabled={disabled} />}
                </>}
              </section>
              <div className="call-optional-settings">
                <CallLanguage onReady={setLanguageReady} savedLanguage={initialContext?.spoken_language ?? preset?.calendarContext?.spoken_language} requestKey={calendarRequestId} onSettled={() => setCheckedCalendarStart(calendarRequestId)} value={spokenLanguage} onChange={setSpokenLanguage} disabled={disabled}
                  answerFormat={<><div className="customize-row"><span className="customize-label">Answers<HelpTip label="Answer format">Choose bullets or paragraphs for suggested answers.</HelpTip></span><div className="customize-control"><SegmentedControl label="Answer format" value={answerStyle} options={[["bullets", "Bullets"], ["paragraph", "Paragraphs"]] as const} disabled={disabled} onChange={changeStyle} /></div></div><div className="customize-row"><span className="customize-label">Response length<HelpTip label="Response length">Default adapts to the question. Concise keeps it brief; Detailed includes more explanation.</HelpTip></span><div className="customize-control"><SegmentedControl label="Response length" value={responseLength} options={RESPONSE_LENGTHS} disabled={disabled} onChange={changeLength} /></div></div></>}
                >
                  <GuestPicker scope={scope} selected={guests} onChange={setGuests} disabled={disabled} />
                </CallLanguage>
              </div>
            </div>
            {settings && <AudioSummary settings={settings} onSaved={onSettingsSaved} />}
          </div>
          <TranscriptConsent saving={consent} onChange={setConsent} disabled={disabled} />
        </div>
        <footer className={`call-design-footer ${editor ? "calendar-editor-footer" : "call-start-footer"}`}>
          {editor ? <>
            {editor.context && <IconButton label="Remove context" className="calendar-remove-context" icon={<Icon name="trash" size={17} />}
              disabled={disabled} onClick={() => void saveCalendar(true)} />}
            <span className="ui-spacer" />
            <IconButton label="Cancel" variant="subtle" icon={<Icon name="close" size={17} />}
              disabled={disabled} onClick={() => onCalendarEditDone?.(false)} />
            <IconButton label={local ? "Save calendar session" : "Save context"} className="calendar-save-context"
              icon={busy ? <Spinner size="sm" label={null} /> : <Icon name="save" size={17} />}
              aria-busy={busy || undefined} disabled={!canSave || disabled} onClick={() => void saveCalendar()} />
          </> : <Button className="session-start" variant="primary" loading={busy} disabled={joining || documentsPending} onClick={startFromButton}>Start session<Icon name="arrow" size={16} /></Button>}
        </footer>
      </>}
      <AddApplication open={addingApplication} onOpenChange={setAddingApplication} onAdded={app => { catalog.includeApplication(app); setTarget(`job:${app.id}`); void reloadCatalog(); }} />
    </section></NotificationVisibility.Provider>
  </div>;
}

function TranscriptConsent({ saving, onChange, disabled }: { saving: boolean; onChange: (saving: boolean) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return <div className="call-transcript-consent">
    <Icon name="shield" size={14} />
    <span>{saving ? "Transcript saving on" : "Transcript saving off"} · Get everyone’s consent</span>
    <Button variant="link" size="sm" disabled={disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-label="Change transcript settings" onClick={() => setOpen(true)}>Change</Button>
    <Dialog open={open} onOpenChange={setOpen} title="Transcript" size="sm" description="Get everyone’s consent before transcribing the session.">
      <Checkbox checked={saving} onChange={onChange} disabled={disabled} label="Save transcript" />
      <p className="ui-muted">Save a copy to review after the session.</p>
    </Dialog>
  </div>;
}

function ContextLoadError({ label, detail, onSettings }: { label: string; detail: string; onSettings: () => void }) {
  return <Banner tone="danger" title={label + " unavailable"} action={<Button variant="ghost" size="sm" onClick={onSettings}>Settings</Button>}>{detail}</Banner>;
}

function CallJdEditor({ app, onBack, onSaved }: { app: ApplicationDetail; onBack: () => void; onSaved: (app: ApplicationDetail) => void }) {
  const [text, setText] = useState(app.jd_text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  useWorkspaceCallBusy(busy);
  const save = async () => {
    if (!text.trim()) { setError("Add a job description first."); return; }
    setBusy(true); setError(null);
    try { onSaved(await rest.updateApplication(app.id, { jd_text: text })); onBack(); }
    catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  };
  const upload = async (selected: File) => {
    setBusy(true); setError(null);
    try {
      if (isTextFile(selected.name)) setText(await selected.text());
      else { await api.uploadDocument("job_description", selected, { application_id: app.id }); const value = await rest.application(app.id); onSaved(value); setText(value.jd_text); }
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  };
  return <><header className="call-design-heading"><Button size="sm" disabled={busy} onClick={onBack}>Back</Button><h1>Job description</h1></header><div className="call-design-body call-jd-editor"><p className="ui-muted">{app.company} · {app.role}</p><Field label="Job description" hideLabel error={error}><Textarea rows={14} value={text} disabled={busy} onChange={e => setText(e.target.value)} /></Field></div><footer className="call-design-footer"><input ref={file} type="file" hidden accept=".pdf,.txt,.md,.markdown" onChange={e => { const value = e.target.files?.[0]; e.target.value = ""; if (value) void upload(value); }} /><Button disabled={busy} onClick={() => file.current?.click()}>Upload file</Button><span className="ui-spacer" /><Button variant="primary" loading={busy} onClick={save}>Save</Button></footer></>;
}
function Live({
  session,
  settings,
  onSettingsSaved,
  mode,
  onMode,
  answerStyle,
  onAnswerStyle,
  responseLength,
  onResponseLength,
  forWhat,
  consent,
  message,
  onMessage,
}: {
  session: SessionView;
  settings: Settings | null;
  onSettingsSaved: () => void;
  mode: Mode;
  onMode: (m: Mode) => void;
  answerStyle: AnswerStyle;
  onAnswerStyle: (s: AnswerStyle) => void;
  responseLength: ResponseLength;
  onResponseLength: (length: ResponseLength) => void;
  forWhat: string;
  consent: boolean;
  message: string | null;
  onMessage: (m: string | null) => void;
}) {
  const [ending, setEnding] = useState(false);
  const [editingAudio, setEditingAudio] = useState(false);
  useEffect(() => { const review = () => setEnding(true); window.addEventListener("copilot:review-end-call", review); return () => window.removeEventListener("copilot:review-end-call", review); }, []);
  const elapsed = useElapsed(session);
  const last = [...session.questions].reverse().find((q) => !q.cancelled);
  const levels = useLevels();
  const b = liveBadge(session);
  const endNow = async (summarize: boolean) => {
    try {
      await api.endSession(summarize);
    } catch (e) {
      onMessage(String(e));
      throw e;
    }
  };
  return (
    <>
      <PageHeader
        title={
          <span className="ui-row-inline">
            <Badge tone="success" icon="●">
              Live
            </Badge>
            {MODE_LABEL[mode]} <span className="ui-num ui-text-2">{elapsed}</span>
          </span>
        }
        actions={
          <>
            <Button onClick={() => api.showOverlay(true)}>Show overlay</Button>
            <Button variant="danger" onClick={() => setEnding(true)}>
              End session…
            </Button>
          </>
        }
        meta={<LiveUsage session={session} />}
      />
      <CompanionDevices sessionId={session.sessionId} />
      <Card>
        <div className="ui-stack">
          <div className="live-row">
            <span className="ui-muted">For</span>
            <span className="ui-truncate">{forWhat}</span>
          </div>
          <div className="live-row">
            <span className="ui-muted">Last question</span>
            <span className="ui-clamp ui-clamp-2">{last ? `"${last.text}"` : "None yet. Press the hotkey to answer the last thing said."}</span>
          </div>
          <div className="live-row">
            <div className="ui-stack">
              <span className="ui-muted">Levels</span>
              {settings && <Button size="sm" aria-expanded={editingAudio} onClick={() => setEditingAudio(open => !open)}>{editingAudio ? "Done" : "Change audio"}</Button>}
            </div>
            <div className="live-levels">
              <Level label="Them" value={levels?.them_rms ?? 0} speaking={session.speaking.them} />
              <Level label="You" value={levels?.me_rms ?? 0} speaking={session.speaking.me} />
            </div>
          </div>
          {editingAudio && settings && <DevicePickers settings={settings} onSaved={onSettingsSaved} running showEcho />}
          <div className="live-row">
            <span className="ui-muted">Status</span>
            <Badge tone={b.tone}>{b.text}</Badge>
          </div>
        </div>
      </Card>
      <Card>
        <div className="form-2">
          <Field label="Mode">
            <SegmentedControl label="Mode" value={atWorkMode(mode) ? "meeting" : "interview"} options={MODES} onChange={onMode} />
          </Field>
          <Field label="Answer format" hint="Changes apply to the next answers.">
            <SegmentedControl label="Answer format" value={answerStyle} options={ANSWER_STYLES} onChange={onAnswerStyle} />
          </Field>
          <Field label="Response length" hint="Changes apply to the next answers.">
            <SegmentedControl label="Response length" value={responseLength} options={RESPONSE_LENGTHS} onChange={onResponseLength} />
          </Field>
        </div>
        <LiveCallLanguage key={session.sessionId} session={session} />
      </Card>
      <Card title="Assistants">
        <GuestPanel s={session} />
      </Card>
      {message && <Banner tone="danger">{message}</Banner>}
      <ConfirmDialog
        open={ending}
        onOpenChange={setEnding}
        title="End this session?"
        danger={false}
        cancelLabel="Keep going"
        confirmLabel="Summarize and end"
        onConfirm={() => endNow(true)}
        secondaryAction={{
          label: consent ? "End, transcript only" : "End without a summary",
          onConfirm: () => endNow(false),
        }}
      >
        {mode === "standup"
          ? "Summarize if you will need this later: the standup report and your commitments feed the next standup."
          : "Summarize if you will need this context later, as with standups and recurring meetings. Otherwise keep the transcript only."}
        {!consent && " The transcript is not being stored for this session, so without a summary only its length is kept."}
      </ConfirmDialog>
    </>
  );
}

function liveBadge(s: SessionView): { tone: Tone; text: string } {
  const c = s.connection;
  if (c?.state === "connecting") return { tone: "warning", text: "Connecting" };
  if (c?.state === "reconnecting") return { tone: "warning", text: "Reconnecting" };
  const bad = Object.entries(s.status).find(([, v]) => v.state !== "ok");
  if (bad) return { tone: "warning", text: bad[1].message || `${bad[0]} ${bad[1].state}` };
  return { tone: "success", text: "Listening" };
}

function Level({ label, value, speaking }: { label: string; value: number; speaking: boolean }) {
  const fill = value > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(value) + 60) / 60)) : 0;
  return (
    <div className="level">
      <span className="level-label">
        {label}
        {speaking && <span className="ui-visually-hidden"> speaking</span>}
      </span>
      <span className="level-bar" role="meter" aria-label={`${label} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill * 100)}>
        <span className="level-fill" style={{ width: `${Math.round(fill * 100)}%` }} />
      </span>
    </div>
  );
}

/** The call's audio levels, while it runs. */
function useLevels() {
  const [levels, setLevels] = useState<{ them_rms: number; me_rms: number } | null>(null);
  useEffect(() => {
    const t = setInterval(() => {
      api.liveStatus().then((s) => setLevels(s.levels), () => undefined);
    }, 300);
    return () => clearInterval(t);
  }, []);
  return levels;
}

/** Time since the call started: from the server's start time when it says, else from when this
 * window saw it go live. */
function useElapsed(s: SessionView): string {
  const [since, setSince] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!s.sessionId) return;
    rest.liveSessions().then(
      (r) => {
        const live = r.sessions.find((l) => l.id === s.sessionId);
        if (live?.started_at) setSince(Date.parse(live.started_at));
      },
      () => undefined,
    );
  }, [s.sessionId]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return clock(now - since);
}

// --- Audio ------------------------------------------------------------------------------------

/** One line about the devices, with Test and Change; Change shows the pickers. */
function AudioSummary({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const devices = useDevices();
  const name = (list: DeviceInfo[] | undefined, id: string | null) => (id ? (list?.find((d) => d.id === id)?.name ?? "Unknown device") : "System default");
  return (
    <div className="audio-summary" role="group" aria-label="Audio devices">
      <div className={`ui-row-inline audio-line${open ? " is-editing" : ""}`}>
        {open ? <DevicePickers settings={settings} onSaved={onSaved} layout="inline" /> : <div className="audio-devices">
          <div className="audio-device"><span>Microphone</span><strong>{name(devices?.inputs, settings.mic_device)}</strong></div>
          <div className="audio-device"><span>{isMac() ? "System audio" : "Session audio from"}</span><strong>{isMac() ? "All apps" : name(devices?.outputs, settings.output_device)}</strong></div>
        </div>}
        <Button size="sm" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? "Done" : "Change or test"}</Button>
      </div>
    </div>
  );
}

// --- Companies and their material (standups and meetings) -------------------------------------

/** Whether the user has any resume yet; asked again each time `shown` changes. */
function useHasResume(ready: boolean, shown: number): boolean | null {
  const [hasResume, setHasResume] = useState<boolean | null>(null);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    rest.resumes().then(
      (r) => !cancelled && setHasResume(Boolean(r.base) || r.versions.length > 0),
      () => !cancelled && setHasResume(null),
    );
    return () => {
      cancelled = true;
    };
  }, [ready, shown]);
  return hasResume;
}

/** The general interview uses the base resume, never another application's tailored version. */
function useBaseResume(ready: boolean, shown: number) {
  const [state, setState] = useState<{ resume: ResumeVersion | null | undefined; error: boolean }>({ resume: undefined, error: false });
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    rest.resumes().then(
      ({ base }) => { if (!cancelled) setState({ resume: base, error: false }); },
      () => { if (!cancelled) setState({ resume: undefined, error: true }); },
    );
    return () => { cancelled = true; };
  }, [ready, shown]);
  return state;
}

/** The user's companies; asked again each time `shown` changes (one added under Work). */
function useCompanies(ready: boolean, shown: number): { employers: Employer[] | null; error: string | null } {
  const [employers, setEmployers] = useState<Employer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    rest.employers().then(
      (r) => {
        if (cancelled) return;
        setEmployers(r.employers);
        setError(null);
      },
      (e) => !cancelled && setError(String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [ready, shown]);
  return { employers, error };
}

/** A company's documents that have given facts: the ones a call can focus on. Asked again each
 * time `shown` changes; the list empties only when the company changes, so a refresh does not flicker. */
function useMaterials(employerId: string, shown: number): { documents: CompanyDocument[] | null; error: string | null } {
  const [documents, setDocuments] = useState<CompanyDocument[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDocuments(null);
    setError(null);
  }, [employerId]);
  useEffect(() => {
    if (!employerId) return;
    let cancelled = false;
    rest.companyDocuments(employerId).then(
      (out) => !cancelled && setDocuments(out.documents.filter((d) => d.status === "ingested" && (d.approved_proposals ?? 0) > 0)),
      (e) => !cancelled && setError(String(e)),
    );
    return () => {
      cancelled = true;
    };
  }, [employerId, shown]);
  return { documents, error };
}

function MaterialPicker({ materials, selected, onChange, disabled }: { materials: { documents: CompanyDocument[] | null; error: string | null }; selected: string[]; onChange: (ids: string[]) => void; disabled: boolean }) {
  const { documents, error } = materials;
  const toggle = useCallback((id: string, on: boolean) => onChange(on ? [...selected, id] : selected.filter((s) => s !== id)), [onChange, selected]);
  return (
    <fieldset className="material-pick" disabled={disabled}>
      <legend className="ui-field-label">
        Focus on <span className="ui-field-optional">(optional)</span>
      </legend>
      {error && <Banner tone="danger">{error}</Banner>}
      {documents === null && !error && <Spinner size="sm" label="Loading the company's material" />}
      {documents?.length === 0 && <EmptyState icon={<Icon name="document" size={28} />} title="No documents read yet">Upload or paste some under Work, Engineering context.</EmptyState>}
      {documents?.map((d) => (
        <Checkbox key={d.id} checked={selected.includes(d.id)} disabled={!selected.includes(d.id) && selected.length >= 20} onChange={(on) => toggle(d.id, on)} label={`${d.name} (${plural(d.approved_proposals ?? 0, "fact")})`} />
      ))}
      {selected.length >= 20 && <p className="ui-field-hint">You can focus on up to 20 documents.</p>}
      <p className="ui-field-hint">Answers read the chosen documents' facts first; everything else the company has is still loaded and searched for each question.</p>
    </fieldset>
  );
}

function PackStateBadge({ state }: { state: PackState | null }) {
  const p = packLabel(state);
  return <Badge tone={p.tone === "ok" ? "success" : p.tone === "busy" ? "warning" : "neutral"}>{p.text}</Badge>;
}

/// Picking a company asks for its pack, so the call starts on a pack built from the latest
/// notes; a call never waits for it (the gateway renders one itself if needed).
function usePackFor(employerId: string, mode: Mode): PackState | null {
  const [state, setState] = useState<PackState | null>(null);
  const active = useDataActivity();
  const generation = useRef(0);
  useEffect(() => {
    const ticket = ++generation.current;
    setState(null);
    if (!active || !employerId || !atWorkMode(mode)) return;
    void rest.ensurePack(employerId, mode as "standup" | "meeting").then(asked => {
      if (generation.current === ticket) setState(asked);
    }, () => { if (generation.current === ticket) setState(null); });
    return () => { ++generation.current; };
  }, [employerId, mode, active]);
  usePolling(async () => {
    const ticket = generation.current;
    const current = (await rest.packs(employerId, POLL_READ)).packs.find(p => p.mode === mode) ?? null;
    if (generation.current === ticket) setState(current);
  }, 3000, active && state?.status === "building", { key: `${employerId}/${mode}`, timeoutMs: 60_000 });
  return state;
}
