import { RESPONSE_LENGTHS, saveSessionAnswers, useAnswerStyle, useResponseLength, type SessionAnswers } from "./viewPreferences";
import { holdSessionNotifications } from "./sessionNotificationQuiet";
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
import languages from "./callLanguages.json";
import { MotionDisclosure } from "./ui/MotionDisclosure";
import { CalendarSetupLayout } from "./CalendarSetupLayout";
import type { SessionMcpContext } from "./PersonalAI";
import { InterviewDocuments } from "./InterviewDocuments";
import { CallTypePicker } from "./CallTypePicker";
import { canAskProject, useProjectSidebar } from "./useProjectSidebar";
import { WorkLaptopPanel } from "./WorkLaptopPanel";
import { LiveCallLanguage } from "./LiveCallLanguage";
import { LiveUsage } from "./Usage";
import { InterviewFundingLabel, useInterviewMinutesExhausted } from "./Wallet";
import { SignIn, signInWays } from "./SignIn";
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AnswerStyle, Mode, ResponseLength } from "@copilot/protocol";
import { api, rest, POLL_READ, type ApplicationDetail, type ApplicationItem, type CareerOsConnection, type Employer, type LiveSession, type PackState, type ResumeVersion, type Settings, type StartRequest, type WorkspaceRequestScope } from "./api";
import { useDataActivity, usePolling } from "./usePolling";
import { parseTarget, upcoming } from "./catalog";
import { AddApplication, useCatalog } from "./Applications";
import { isTextFile } from "./pairing";
import { displayApplicationResume } from "./resumeLabels";
import { usePrepareSessionApplication } from "./usePrepareSessionApplication";
import { DevicePickers } from "./AudioDevices";
import { audioPermissionDetails, AudioFailureBanner, MacAudioAccessHint } from "./MacAudioPermissions";
import { useWindowMode } from "./windowMode";
import { Icon } from "./ui/Icon";
import { WorkspaceQuickSettings } from "./WorkspaceQuickSettings";
import { RubyLauncher } from "./RubyLauncher";
import { useWorkspaceCallBusy, useWorkspaceCompactWindow } from "./Shell";
import { CareerOsConnect } from "./CareerOs";
import { LiveNow, MODE_LABEL } from "./calls";
import { GuestInvites, GuestPanel, Watching } from "./seats";
import { useGuestInvitations } from "./GuestInvitations";
import { STOPPED, stopMessage, stopTitle, postCallFor, type SessionView } from "./session";
import { clock } from "./postcall";
import { defaultEmployer, packLabel } from "./workday";
import { useShowCount } from "./shared";
import { Badge, Banner, Button, Card, Checkbox, ConfirmDialog, Dialog, Field, HelpTip, Input, PageHeader, SegmentedControl, Select, SkeletonList, Spinner, Textarea, useToast, type Tone } from "./ui";

import { GuestPicker } from "./GuestPicker";
import { guestScope, invitePlannedGuests, type PlannedGuest } from "./guestStorage";
import "./callDesign.css";

// The post-call view (with the call's replay) loads when a call ends.
const SessionDetail = lazy(() => import("./SessionDetail").then((m) => ({ default: m.SessionDetail })));

const ANSWER_STYLES = [
  ["bullets", "Bullets"],
  ["paragraph", "Paragraphs"],
] as const;

function calendarEditorSource(event: CalendarEditTarget) {
  if (event.provider === "coruby") return "CoRuby Calendar";
  const provider = event.provider === "google" ? "Google Calendar" : "Outlook Calendar";
  if (event.scope === "series") return `${provider} · Entire series`;
  const when = event.start && new Date(event.all_day ? event.start.slice(0, 10) + "T00:00:00" : event.start);
  const time = when && Number.isFinite(when.getTime()) ? when.toLocaleString(undefined, {
    weekday: "short", month: "short", day: "numeric",
    ...(event.all_day ? {} : { hour: "numeric", minute: "2-digit" } as const),
  }) : null;
  return [provider, time, "This event"].filter(Boolean).join(" · ");
}

const LAST_COMPANY = "copilot.lastCompany";
const NO_DOCUMENT_IDS: string[] = [];

function SetupGroup({ title, summary, children }: {
  title: string;
  summary: string;
  children: React.ReactNode;
}) {
  return <details className="rd-context-group">
    <summary><strong>{title}</strong><small>{summary}</small><Icon name="chevronDown" size={15} /></summary>
    <div className="rd-context-group-body">{children}</div>
  </details>;
}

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
const NEW_APPLICATION = "new-application";

export type CallPreset = { target: string; n: number; preparedApplication?: ApplicationItem; preparedOwner?: string; meetingTitle?: string; mode?: Mode; calendarContext?: CalendarCallContext; calendarEdit?: CalendarEditTarget };

interface SessionStartPlan {
  request: StartRequest;
  scope: string;
  guests: PlannedGuest[];
  eventAnswers?: SessionAnswers;
  generalInterview: boolean;
  fromCalendar: boolean;
}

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
  resumeRevision?: number;
  onApplications?: (applicationId?: string) => void;
  onWork?: () => void;
  onMcpContextChange?: (context: SessionMcpContext) => void;
  onHistory?: () => void;
  onOpenLive: (live: LiveSession, microphoneOnly?: boolean) => Promise<void>;
  /** An interview to start a call for, chosen elsewhere (Applications' "Start"). */
  preset?: CallPreset | null;
  claimCalendarStart?: (id: number) => boolean;
  onCalendarEditDone?: (saved: boolean) => void;
  calendarWorkspace?: WorkspaceRequestScope;
  workspaceScope?: WorkspaceRequestScope;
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
    if (reason === "left" && session.seat) return;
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
        <SessionDetail canReadAloud={active && !session.running} sessionId={postCall} workspaceScope={props.workspaceScope} justEnded onNewCall={() => setPostCall(null)} />
      </Suspense>
    );
  }
  return <Ready {...props} />;
}

// --- Setup ---------------------------------------------------------------------------------

function Setup({ tokenSet, environment, release, signedInAs, settings, careerOs, locked, onCareerOsChanged, onSettingsSaved, onSettings, onResumes, resumeRevision = 0, active = true }: CallProps) {
  const hasResume = useHasResume(tokenSet, useShowCount(active), resumeRevision);
  const browserSignIn = release || environment === "cloud";
  const linkNeeded = careerOs?.available && (careerOs.required || !careerOs.connected);
  const showLink = Boolean(linkNeeded || locked || careerOs?.connected);
  // Steps are numbered as shown: the Career-OS step only when the stage has Career-OS.
  const num = (step: "resume" | "audio") => (step === "resume" ? 2 : 3) + (showLink ? 1 : 0);
  return (
    <>
      <PageHeader title="Get ready for your first session" />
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
                Link HubRuby {careerOs?.required ? <Badge tone="warning" icon={false}>Required</Badge> : <Badge tone="neutral" icon={false}>Optional</Badge>}
              </>
            }
            doneText={careerOs?.user ? `Linked as ${careerOs.user.name || careerOs.user.id}` : "Linked"}
            disabled={!tokenSet}
          >
            {careerOs && tokenSet ? <CareerOsConnect conn={careerOs} onConnected={onCareerOsChanged} /> : <p className="ui-text-2">After you sign in.</p>}
          </Step>
        )}
        <Step n={num("resume")} done={hasResume === true} title={<>Add your resume <Badge tone="neutral" icon={false}>Recommended</Badge></>} doneText="Resume added" disabled={!tokenSet || locked}>
          <div className="ui-row-inline">
            <p className="ui-text-2">Answers draw on it. Without one they stay general.</p>
            <Button onClick={onResumes} disabled={!tokenSet || locked}>
              Add resume
            </Button>
          </div>
        </Step>
        <Step n={num("audio")} done={false} title="Check your audio" doneText="">
          {settings ? <DevicePickers settings={settings} onSaved={onSettingsSaved} /> : <Spinner label="Loading devices" />}
          <MacAudioAccessHint active={active} />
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

function Ready({ session, dispatch, tokenSet, environment, signedInAs, settings, onSettingsSaved, onSettings, onResumes, resumeRevision = 0, onWork, onMcpContextChange, onOpenLive, preset, claimCalendarStart, onCalendarEditDone, calendarWorkspace, newAppointmentDraft, onAppointmentDraft, active = true }: CallProps) {
  const editor = preset?.calendarEdit;
  const local = editor?.provider === "coruby";
  const creating = Boolean(local && editor?.creating);
  const [localDraft, setLocalDraft] = useState(() => appointmentForm(editor ?? { title: "" }));
  const appointment = creating ? newAppointmentDraft ?? localDraft : localDraft;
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
  const preferencesRef = useRef<HTMLDetailsElement>(null);
  const [checkedCalendarStart, setCheckedCalendarStart] = useState<number>();
  const calendarRequestId = preset?.calendarContext ? preset.n : undefined;
  const starting = useRef(false), mounted = useRef(true);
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
  const [chosenTarget, setChosenTarget] = useState(initialContext ? target : "");
  const targetInitialized = useRef(Boolean(initialContext));
  function chooseTarget(value: string) {
    targetInitialized.current = true;
    setTarget(value);
    setChosenTarget(value);
  }
  const [interviewRole, setInterviewRole] = useState("");
  const [interviewCompany, setInterviewCompany] = useState("");
  const appliedPreset = useRef<CallPreset | null>(null);
  const [addingApplication, setAddingApplication] = useState(false);
  const [savingApplication, setSavingApplication] = useState(false);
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
  const [audioRetry, setAudioRetry] = useState<SessionStartPlan | null>(null);
  const [guests, setGuests] = useState<PlannedGuest[]>(initialContext?.guests ?? []);
  const guestOwner = useRef(scope);
  const [pendingCall, setPendingCall] = useState<{ beforeId: string | null; scope: string; guests: PlannedGuest[]; answers?: SessionAnswers } | null>(null);
  useEffect(() => {
    if (guestOwner.current !== scope) { guestOwner.current = scope; setGuests([]); setPendingCall(null); setAudioRetry(null); setMessage(null); }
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
  const minutesExhausted = useInterviewMinutesExhausted();
  const interviewBlocked = !atWork && minutesExhausted;
  const launchState = useRef({ calendarActive: false, minutesExhausted });
  launchState.current = { calendarActive: active && !running && !editor, minutesExhausted };
  const baseResume = useBaseResume(tokenSet && dataActive, shown, resumeRevision);
  const companyChosen = useRef(Boolean(initialContext));
  useEffect(() => {
    if (!employerId && work.employers && !companyChosen.current) setEmployerId(defaultEmployer(work.employers, read(LAST_COMPANY)));
  }, [work.employers]); // eslint-disable-line react-hooks/exhaustive-deps
  const pack = usePackFor(!editor && atWork && !running && active ? employerId : "", setupMode);
  const interviews = upcoming(catalog.interviews ?? []);
  const calendarContext = initialContext ?? preset?.calendarContext;
  const calendarJob = calendarContext?.mode === "interview" ? calendarContext.application_id : null;
  const prepared = preset?.preparedApplication;
  const setupApplications = useMemo(() => {
    const eligible = catalog.applications?.filter(app =>
      (app.session_setup_eligible ?? !app.career_os) || app.id === calendarJob
    );
    // A late catalog refresh can still predate the successful selection from Tracker.
    if (prepared && target === `job:${prepared.id}` && !eligible?.some(app => app.id === prepared.id)) {
      return [prepared, ...(eligible ?? [])];
    }
    return eligible ?? null;
  }, [catalog.applications, calendarJob, prepared, target]);
  useEffect(() => {
    if (!target || !setupApplications || !catalog.interviews) return;
    if (target.startsWith("job:") && !setupApplications.some(app => `job:${app.id}` === target)) setTarget("");
    if (target.startsWith("interview:") && !catalog.interviews.some(item => `interview:${item.id}` === target)) setTarget("");
  }, [setupApplications, catalog.interviews]); // Validate only when the catalog refreshes, not before a new preset has loaded.
  useEffect(() => {
    if (targetInitialized.current || !setupApplications || !catalog.interviews) return;
    targetInitialized.current = true;
    if (target) return;
    const scheduled = interviews.find(interview => setupApplications.some(app => app.id === interview.job_id));
    const next = scheduled?.job_id ?? setupApplications[0]?.id;
    if (next) setTarget(`job:${next}`);
  }, [setupApplications, catalog.interviews]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!preset || preset.calendarEdit || appliedPreset.current === preset) return;
    appliedPreset.current = preset;
    if (preset.preparedApplication && !setupApplications?.some(app => app.id === preset.preparedApplication?.id)) {
      catalog.includeApplication(preset.preparedApplication);
    }
    setAddingApplication(false);
    setMessage(null);
    setInterviewRole("");
    setInterviewCompany("");
    setMode(preset.mode ?? "interview"); setMeetingTitle(preset.meetingTitle ?? null); chooseTarget(preset.target);
    if (preset.calendarContext) {
      const context = preset.calendarContext;
      if (context.mode !== "interview") setEmployerId(context.employer_id ?? "");
      setAgenda(context.agenda ?? ""); setGuests(context.guests ?? []);
      if (context.store_transcript !== undefined) setConsent(context.store_transcript);
    }
  }, [preset]);
  const interview = target.startsWith("interview:") ? catalog.interviews?.find(i => `interview:${i.id}` === target) : undefined;
  const application = target.startsWith("job:") ? setupApplications?.find(a => `job:${a.id}` === target) : interview ? setupApplications?.find(a => a.id === interview.job_id) : undefined;
  const prepareSessionApplication = usePrepareSessionApplication(dataActive && tokenSet && !running && !atWork && !addingApplication && target === chosenTarget
    ? application?.id : null, calendarWorkspace, "real", preset?.preparedApplication);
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
  const changeMode = (value: Mode) => { setAddingApplication(false); setMode(value); };
  const changeStyle = (value: AnswerStyle) => { if (editor) setEventStyle(value); else void setAnswerStyle(value).catch(error => setMessage(String(error))); };
  const changeLength = (value: ResponseLength) => { if (editor) setEventLength(value); else void setResponseLength(value).catch(error => setMessage(String(error))); };
  const planStart = (launchMode: Mode, calendar?: CalendarCallContext): SessionStartPlan => {
    const picked = calendar?.mode === "interview" ? { job_id: calendar.application_id, interview_id: null }
      : launchMode === "interview" ? parseTarget(target, catalog.interviews ?? []) : { job_id: null, interview_id: null };
    const company = calendar ? (calendar.mode === "interview" ? null : calendar.employer_id) : atWork && employerId ? employerId : null;
    const answers = { style: calendar?.answer_style ?? answerStyle, length: calendar?.response_length ?? responseLength };
    const workAgenda = calendar ? calendar.agenda : launchMode === "meeting" ? agenda : null;
    const generalInterview = !calendar && launchMode === "interview" && !target;
    return {
      scope, generalInterview, fromCalendar: Boolean(calendar),
      guests: (calendar ? calendar.guests ?? [] : guests).map(guest => ({ ...guest })),
      eventAnswers: calendar?.answer_style || calendar?.response_length ? answers : undefined,
      request: {
        mode: launchMode, ...picked, meeting_title: calendar ? preset?.meetingTitle ?? null : meetingTitle,
        ...(generalInterview && interviewRole.trim() && { interview_role: interviewRole.trim() }),
        ...(generalInterview && interviewCompany.trim() && { interview_company: interviewCompany.trim() }),
        ...(calendar?.calendar_material_id && { calendar_material_id: calendar.calendar_material_id }),
        employer_id: company, agenda: launchMode === "interview" ? null : workAgenda?.trim() || null,
        material_ids: !calendar && launchMode === "interview" ? interviewDocumentIds : [],
        platform: "other", store_transcript: calendar?.store_transcript ?? consent, answer_style: answers.style,
        response_length: answers.length, spoken_language: spokenLanguage, no_call: false,
      },
    };
  };
  const start = async (calendar?: CalendarCallContext, microphoneRetry?: SessionStartPlan) => {
    if (editor || starting.current || busy || joining || running || (!calendar && (documentsPending || addingApplication))) return;
    if (microphoneRetry && (microphoneRetry.scope !== scope || !active)) return;
    const launchMode = microphoneRetry?.request.mode ?? calendar?.mode ?? (mode === "standup" ? "standup" : setupMode);
    if (launchMode === "interview" && minutesExhausted) return;
    if (!microphoneRetry && (!languageReady || (calendar?.spoken_language && calendar.spoken_language !== spokenLanguage))) {
      if (preferencesRef.current) {
        preferencesRef.current.open = true;
        preferencesRef.current.querySelector("summary")?.focus();
      }
      toast({ tone: "error", text: "Choose an available language in Preferences before starting." });
      return;
    }
    const releaseNotifications = holdSessionNotifications();
    starting.current = true; setBusy(true); setMessage(null); setPendingCall(null); setAudioRetry(null);
    const beforeId = session.sessionId;
    const attempt: { plan: SessionStartPlan | null } = { plan: null };
    try {
      const plan = microphoneRetry ?? planStart(launchMode, calendar);
      if (plan.request.employer_id) write(LAST_COMPANY, plan.request.employer_id);
      if (mini.mode !== "full" && !await mini.change("full")) return;
      await prepareForRealCall(async () => {
        if (!mounted.current || plan.scope !== guestOwner.current || (plan.fromCalendar && !launchState.current.calendarActive) ||
            (launchMode === "interview" && launchState.current.minutesExhausted)) return;
        if (launchMode === "interview") prepareSessionApplication(plan.request.job_id);
        attempt.plan = plan;
        await api.startSession(microphoneRetry ? { ...plan.request, microphone_only: true } : plan.request);
        if (plan.generalInterview) {
          setInterviewRole(value => value.trim() === (plan.request.interview_role ?? "") ? "" : value);
          setInterviewCompany(value => value.trim() === (plan.request.interview_company ?? "") ? "" : value);
        }
        if (plan.guests.length || plan.eventAnswers) setPendingCall({ beforeId, scope, guests: plan.guests, answers: plan.eventAnswers });
        if (plan.fromCalendar) setGuests([]);
      });
    } catch (error) {
      const attempted = attempt.plan;
      const failure = audioPermissionDetails(String(error));
      if (!mounted.current || (attempted && attempted.scope !== guestOwner.current)) return;
      if (attempted && !attempted.request.no_call && failure.canUseMicrophoneOnly && !microphoneRetry) {
        setAudioRetry(attempted);
      }
      setMessage(String(error));
    } finally { releaseNotifications(); starting.current = false; if (mounted.current) setBusy(false); }
  };
  const saveCalendar = async (remove = false) => {
    if (!editor || !active || running || joining || starting.current || (!remove && (addingApplication || (!creating && !languageReady) || (local && !slot)))) return;
    starting.current = true; setBusy(true); setMessage(null);
    const options = creating ? {} : { answer_style: eventStyle, response_length: eventLength, spoken_language: spokenLanguage,
      store_transcript: consent, guests };
    const context: CalendarCallContext = mode === "interview"
      ? { mode, application_id: application?.id ?? null, ...options }
      : { mode: mode === "standup" ? "standup" : "meeting", employer_id: employerId || null, agenda: agenda.trim() || null,
          material_ids: local && initialContext && initialContext.mode !== "interview" && initialContext.employer_id === (employerId || null)
            ? initialContext.material_ids ?? [] : [], ...options };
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
  const mcpTargetId = atWork ? employer?.id : application?.id;
  const mcpTargetLabel = atWork ? employer?.name : application ? [application.company, application.role].join(" · ") : undefined;
  const mcpContext = useMemo<SessionMcpContext>(() => mcpTargetId
    ? { kind: atWork ? "company" : "application", id: mcpTargetId, label: mcpTargetLabel, work: atWork }
    : { kind: "profile", work: atWork }, [atWork, mcpTargetId, mcpTargetLabel]);
  const targetResolved = !(atWork ? employerId : target) || Boolean(mcpTargetId);
  useEffect(() => {
    if (active && !running && !editor && targetResolved) onMcpContextChange?.(mcpContext);
  }, [active, running, editor, targetResolved, onMcpContextChange, mcpContext]);
  const forWhat = atWork ? employer?.name ?? "No company" : application ? `${application.company} · ${application.role}` : "Base resume";
  const stopped = session.stopped && ["unauthorized", "session_active", "no_minutes", "retention_failed", "end_unconfirmed"].includes(session.stopped) && !running ? session.stopped : null;
  if (session.seat && running) return <Watching s={session} dispatch={dispatch ?? (() => undefined)} />;
  if (running) return <Live session={session} settings={settings} onSettingsSaved={onSettingsSaved} mode={mode} answerStyle={answerStyle} onAnswerStyle={changeStyle} responseLength={responseLength} onResponseLength={changeLength} forWhat={forWhat} consent={consent} message={message} onMessage={setMessage} />;
  const disabled = busy || joining || savingApplication;
  const selectedResume = application ? displayApplicationResume(detail?.id === application.id ? detail : application) : baseResume.resume;
  const resumeSummary = selectedResume ? `Resume · ${selectedResume.label}`
    : application || baseResume.resume === null ? "No resume attached" : baseResume.error ? "Resume unavailable" : "Loading resume…";
  const contextName = atWork ? employer?.name ?? "Choose a company" : application
    ? `${application.company} · ${application.role}` : "General interview";
  const languageName = languages.find(item => item.id === spokenLanguage)?.name ?? spokenLanguage;
  const formatName = answerStyle === "bullets" ? "Bullets" : "Paragraphs";
  const preferenceSummary = [languageName, formatName, guests.length > 0 ? `${guests.length} assistant${guests.length === 1 ? "" : "s"}` : null].filter(Boolean).join(" · ");
  const full = Boolean(editor) || mini.mode === "full";
  const startButton = <Button className="session-start" data-tour="session-start" variant="primary" loading={busy}
    disabled={interviewBlocked || joining || documentsPending || addingApplication} onClick={startFromButton}>
    {interviewBlocked ? "No minutes left" : "Start session"}<Icon name="arrow" size={full ? 17 : 16} />
  </Button>;
  const canSave = !addingApplication && (creating || languageReady) && (!local || !!slot) && (!atWork ? !target || Boolean(application) : !employerId || Boolean(employer));
  const retry = audioRetry?.scope === scope && active ? audioRetry : null;
  const notices = <div className="call-notices" hidden={!full || mini.busy}>
    {mini.error && <Banner tone="danger">{mini.error}</Banner>}
    {!editor && tokenSet && <LiveNow running={running} liveId={null} onOpen={onOpenLive} />}
    {!editor && stopped && <Banner tone="warning" title={stopTitle(stopped, session.allowanceMessage)} action={stopped === "session_active" ? <Button size="sm" onClick={endOther}>End the other session</Button> : stopped === "unauthorized" ? <Button size="sm" onClick={onSettings}>Open settings</Button> : undefined}>{(stopped === "no_minutes" && session.allowanceMessage) || stopMessage(stopped)}</Banner>}
    {message && <AudioFailureBanner message={message} onPermissionCleared={() => { setMessage(null); setAudioRetry(null); }}
      onMicrophoneOnly={retry ? () => void start(undefined, retry) : undefined} />}
  </div>;
  const selection = <div className="call-context-top">
    <CallTypePicker value={setupMode} onChange={changeMode} disabled={disabled} />
    <div className="call-context-selection" data-tour="session-context">
      {atWork ? <>
        <div className="call-row call-company-row">
          <label className="call-row-label" htmlFor={fieldId("company")}>Company</label>
          <div className="call-application-field">
            <Select id={fieldId("company")} value={employerId} disabled={disabled} onChange={e => { companyChosen.current = true; setEmployerId(e.target.value); }}>
              <option value="">Choose a company</option>
              {work.employers?.filter(e => e.status === "active").map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </Select>
          </div>
          <Button className="call-row-action" size="sm" disabled={!onWork || disabled} onClick={onWork}>Manage</Button>
        </div>
        {work.error && <ContextLoadError label="Company context" detail={work.error} onSettings={onSettings} />}
        {(pack?.status === "building" || pack?.status === "stale") && <div className="call-row-hint"><PackStateBadge state={pack} /></div>}
      </> : <>
        <div className="call-row call-application-row">
          <label className="call-row-label" htmlFor={fieldId("application")}>Application</label>
          <div className="call-application-field">
            <Select id={fieldId("application")} aria-describedby={addingApplication ? undefined : fieldId("application-resume")}
              fieldSearchPlaceholder="Search by company or role" pinnedValue={NEW_APPLICATION} popupClassName="rd-application-menu"
              renderOption={(id, label) => <span className="rd-application-option"><Icon name={id === NEW_APPLICATION ? "plus" : id ? "briefcase" : "resume"} size={15} /><span>{label}</span></span>}
              value={addingApplication ? NEW_APPLICATION : application?.id ?? ""} disabled={disabled} onChange={e => {
                const next = e.target.value;
                targetInitialized.current = true;
                setAddingApplication(next === NEW_APPLICATION);
                if (next !== NEW_APPLICATION) chooseTarget(next ? `job:${next}` : "");
              }}>
              <option value={NEW_APPLICATION}>New application…</option>
              <option value="">General interview · Base resume</option>
              {setupApplications?.map(a => <option key={a.id} value={a.id}>{a.company} · {a.role}</option>)}
            </Select>
            {!addingApplication && <div className="call-application-resume" id={fieldId("application-resume")}>
              <Icon name="resume" size={13} /><span>{resumeSummary}</span>
              {!application && (baseResume.resume !== undefined || baseResume.error) && (
                <Button variant="link" size="sm" disabled={disabled} onClick={onResumes}>
                  {baseResume.resume === null ? "Add resume" : "Manage resume"}
                </Button>
              )}
            </div>}
          </div>
        </div>
        <MotionDisclosure open={addingApplication}>
          <AddApplication open={addingApplication} inline forSessionSetup onBusyChange={setSavingApplication}
            onOpenChange={open => {
              setAddingApplication(open);
              if (!open) requestAnimationFrame(() => document.getElementById(fieldId("application"))?.focus());
            }}
            onAdded={app => { catalog.includeApplication(app); chooseTarget(`job:${app.id}`); void reloadCatalog(); }} />
        </MotionDisclosure>
        {catalog.error && <ContextLoadError label="Applications" detail={catalog.error} onSettings={onSettings} />}
      </>}
    </div>
  </div>;
  const materials = addingApplication && !atWork ? null : atWork ?
      <SetupGroup title="Agenda" summary={agenda.trim() ? "Added" : "Optional"}>
        <div className="call-row call-agenda-row">
          <Textarea id={fieldId("agenda")} aria-label="Agenda" rows={3} maxLength={2000}
            placeholder="What are you discussing?" value={agenda} disabled={disabled} onChange={e => setAgenda(e.target.value)} />
        </div>
      </SetupGroup>
    : <>
      {!editor && !target && <SetupGroup title="Interview details" summary={[interviewRole.trim(), interviewCompany.trim()].filter(Boolean).join(" · ") || "Optional"}><fieldset className="call-interview-identity" aria-label="Interview details" disabled={disabled}>
        <Field label="Role"><Input maxLength={200} value={interviewRole} onChange={e => setInterviewRole(e.target.value)} /></Field>
        <Field label="Company"><Input maxLength={200} value={interviewCompany} onChange={e => setInterviewCompany(e.target.value)} /></Field>
      </fieldset></SetupGroup>}
      {application && <SetupGroup title="Job description" summary={detailError ? "Unavailable" : detail ? (detail.jd_text?.trim() ? "Attached" : "Add details") : "Loading…"}>
        <div className="call-jd-row">
          <div className={`call-jd-preview${detail?.jd_text.trim() ? "" : " is-empty"}`} role="region" aria-label="Job description preview" tabIndex={0}>
            {detail?.jd_text.trim() || (detail ? "Add the responsibilities and requirements." : detailError ? "Job description unavailable" : "Loading job description…")}
          </div>
          <Button variant="ghost" size="sm" className="call-jd-action" disabled={disabled || !detail} onClick={() => setEditingJd(true)}>{detail?.jd_text ? "Edit" : "Add"}</Button>
        </div>
        {detailError && <ContextLoadError label="Job description" detail={detailError} onSettings={onSettings} />}
      </SetupGroup>}
      {!editor && <SetupGroup title="Documents" summary={documentsPending ? "Preparing…" : interviewDocumentIds.length ? `${interviewDocumentIds.length} selected` : "Optional"}><InterviewDocuments key={documentScope} applicationId={application?.id ?? null}
        selectedIds={interviewDocumentIds} onSelectionChange={selectInterviewDocuments}
        onBusyChange={onDocumentBusy} active={active && tokenSet} disabled={disabled} /></SetupGroup>}
    </>;
  const preferences = <CallLanguage standalone onReady={setLanguageReady} savedLanguage={initialContext?.spoken_language ?? preset?.calendarContext?.spoken_language} requestKey={calendarRequestId} onSettled={() => setCheckedCalendarStart(calendarRequestId)} value={spokenLanguage} onChange={setSpokenLanguage} disabled={disabled}
    answerFormat={<>
      <div className="customize-row">
        <span className="customize-label">Format<HelpTip label="Answer format">Show suggested answers as bullets or paragraphs.</HelpTip></span>
        <div className="customize-control">
          <SegmentedControl label="Answer format" value={answerStyle} options={ANSWER_STYLES} disabled={disabled} onChange={changeStyle} />
        </div>
      </div>
      <div className="customize-row">
        <span className="customize-label">Length<HelpTip label="Response length">Default adapts to the question. Choose Concise for shorter answers or Detailed for more explanation.</HelpTip></span>
        <div className="customize-control">
          <SegmentedControl label="Response length" value={responseLength} options={RESPONSE_LENGTHS} disabled={disabled} onChange={changeLength} />
        </div>
      </div>
    </>}
  >
    <GuestPicker scope={scope} selected={guests} onChange={setGuests} disabled={disabled} />
  </CallLanguage>;
  const audio = settings ? <div className="ss-devices" role="group" aria-label="Audio devices">
    <DevicePickers settings={settings} onSaved={onSettingsSaved} layout="inline" />
  </div> : <Spinner label="Loading audio settings" />;
  const transcript = <TranscriptConsent saving={consent} disabled={disabled} onChange={value => {
    setConsent(value);
    if (audioRetry) { setAudioRetry(null); setMessage(null); }
  }} />;
  return <div className="session-window" data-mini={editor ? "full" : mini.mode} data-menu-open={mini.menuOpen || undefined} onPointerEnter={mini.onPointerEnter} onPointerLeave={mini.onPointerLeave} onPointerDownCapture={mini.cancelHover}>
    <header ref={mini.compactRef} className="session-commandbar" data-shape={mini.mode === "dot" ? "dot" : "toolbar"} data-morphing={mini.busy || undefined} inert={Boolean(editor) || mini.busy || undefined} hidden={full} data-native-drag-region="header">
      <span className="session-compact-outline" aria-hidden="true" />
            {mini.mode === "toolbar" && inviteCount > 0 ? <Button className="window-mode-toggle" variant="ghost" aria-label={`Assist a session · ${inviteCount} invitation${inviteCount === 1 ? "" : "s"}`} title="Invitations to assist" onClick={async () => { if (await mini.change("full")) setJoinOpen(true); }} icon={<Icon name="users" size={16} />} /> : <Button className="window-mode-toggle" variant="ghost" disabled={mini.mode === "dot"} aria-label="Expand setup" title="Expand window" onClick={() => void mini.change("full")} icon={<Icon name="chevronDown" size={16} />} />}
      <RubyLauncher className="session-compact-ruby" label={mini.mode === "dot" ? "Expand compact toolbar" : "Keep medium window open"} title={mini.mode === "dot" ? "Hover to open · Drag to move" : "Click to keep open · Drag to move"} onOpen={() => void mini.change("toolbar")} onDrag={mini.drag} />
      {inviteCount > 0 && <span className="call-compact-invites" aria-label={`${inviteCount} invitations`}>{inviteCount}</span>}
      {mini.mode === "toolbar" && <>{startButton}
        <WorkspaceQuickSettings running={running} sessionId={session.sessionId} compact open={mini.menuOpen} onOpenChange={open => { void mini.setMenuOpen(open); }} /></>}
    </header>
    <NotificationVisibility.Provider value={full && !mini.busy}><section className={editor ? "call-design ss-calendar" : "call-design rd-setup ss-launcher"} hidden={!full}>
      {editingJd && detail ? <CallJdEditor app={detail} onBack={() => setEditingJd(false)} onSaved={savedDetail} /> : editor ? <CalendarSetupLayout
        title={local ? "Edit scheduled session" : editor.title || "Event setup"}
        source={calendarEditorSource(editor)} isLocal={local} creating={creating}
        contextSummary={contextName} notices={notices}
        durationMinutes={creating ? (Date.parse(appointment.end) - Date.parse(appointment.start)) / 60000 : undefined}
        appointment={local && <AppointmentFields value={appointment} event={editor} disabled={disabled}
          onChange={next => { setLocalDraft(next); if (creating) onAppointmentDraft?.(next); }} />}
        context={<div className="ss-calendar-context">{selection}{materials}</div>}
        preferences={preferences} audio={audio} consent={transcript} busy={busy} disabled={disabled} canSave={canSave}
        onCancel={() => onCalendarEditDone?.(false)} onSave={() => void saveCalendar()}
        onRemove={editor.context ? () => void saveCalendar(true) : undefined}
      /> : <>
        <h1 className="ui-visually-hidden">Session setup</h1>
        <div className="ss-scroll">
          {notices}
          <div className="ss-essentials">
            <section className="ss-selection" aria-label="Session context">
              <h2 className="ss-section-title">Session context</h2>
              {selection}
            </section>
            <section className="ss-audio" aria-label="Audio setup">
              <h2 className="ss-section-title">Audio setup</h2>
              {audio}
              <MacAudioAccessHint active={active && full && !audioPermissionDetails(message ?? "").kinds.length} />
            </section>
          </div>
          <div className="ss-details">
            {materials}
            <details ref={preferencesRef} className="rd-context-group ss-preferences">
              <summary><strong>Session preferences</strong><small>{preferenceSummary}</small><Icon name="chevronDown" size={15} /></summary>
              <div className="rd-context-group-body">{preferences}</div>
            </details>
          </div>
        </div>
        <footer className="ss-footer">
          <div className="session-billing-details">{transcript}{!atWork && <InterviewFundingLabel />}</div>
          <div className="ss-footer-actions">
            <GuestInvites running={running} disabled={busy} open={joinOpen} onOpenChange={setJoinOpen} onCountChange={setInviteCount} onBusyChange={setJoining} />
            {startButton}
          </div>
        </footer>
      </>}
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
  const audioPanelId = useId();
  const project = useProjectSidebar(session.sessionId);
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
    <div className={project.open ? "live-project-workarea has-project-chat" : "live-project-workarea"}>
      <div className="live-session-layout">
        <PageHeader
          title={
            <span className="ui-row-inline">
              <Badge tone="success" icon={false}>
                Live
              </Badge>
              {MODE_LABEL[mode]} <span className="ui-num ui-text-2">{elapsed}</span>
            </span>
          }
          actions={
            <>
              {session.sessionId && <Button aria-expanded={project.open} aria-controls="live-project-chat"
                onClick={event => project.toggle(event.currentTarget)}><Icon name="split" size={15} />Project AI</Button>}
              <Button onClick={() => api.showOverlay(true)}>Show overlay</Button>
              <Button variant="danger" onClick={() => setEnding(true)}>
                End session…
              </Button>
            </>
          }
          meta={<LiveUsage session={session} />}
        />
        <CompanionDevices sessionId={session.sessionId} />
        <Card className="live-overview">
          <div className="live-overview-heading">
            <div className="live-overview-subject">
              <span className="ui-muted">For</span>
              <strong>{forWhat}</strong>
            </div>
            <div className="live-overview-state" role="status"><Badge tone={b.tone}>{b.text}</Badge></div>
          </div>
          <div className="live-overview-question">
            <span className="ui-muted">Last question</span>
            <span className="ui-clamp ui-clamp-2">{last ? `"${last.text}"` : "None yet. Press the hotkey to answer the last thing said."}</span>
          </div>
          {session.sessionId && last && canAskProject(last) && (
            <button type="button" className="project-card-action" onClick={event => project.ask(last, event.currentTarget)}>
              <Icon name="code" size={14} />Ask Project AI
            </button>
          )}
          <div className="live-audio-row">
            <button type="button" className="live-audio-toggle" aria-label="Audio settings" disabled={!settings}
              aria-expanded={editingAudio && !!settings} aria-controls={audioPanelId} onClick={() => setEditingAudio(open => !open)}>
              <span className="live-audio-title">Audio</span>
              <Icon name="chevronDown" size={15} />
            </button>
            <div className="live-audio-meters" data-microphone-only={session.microphoneOnly || undefined}>
              {session.microphoneOnly ? <span className="ui-field-hint">Microphone only · Call audio off</span>
                : <Level label="Them" value={levels?.them_rms ?? 0} speaking={session.speaking.them} />}
              <Level label="You" value={levels?.me_rms ?? 0} speaking={session.speaking.me} />
            </div>
          </div>
          <MotionDisclosure open={editingAudio && !!settings} id={audioPanelId} className="live-audio-disclosure">
            <div className="live-audio-devices">{settings && <DevicePickers settings={settings} onSaved={onSettingsSaved} running microphoneOnly={session.microphoneOnly} showEcho />}</div>
          </MotionDisclosure>
        </Card>
        <section className="live-preferences" data-live-preferences aria-label="Session preferences">
          <div className="live-preference-row live-preferences-format">
            <span className="live-preference-label"><Icon name="textFormat" size={18} />Format</span>
            <SegmentedControl label="Answer format" value={answerStyle} options={ANSWER_STYLES} onChange={onAnswerStyle} />
          </div>
          <div className="live-preference-row live-preferences-length">
            <span className="live-preference-label"><Icon name="textLength" size={18} />Length</span>
            <SegmentedControl equal label="Response length" value={responseLength} options={RESPONSE_LENGTHS} onChange={onResponseLength} />
          </div>
          <div className="live-preference-row live-preferences-language">
            <span className="live-preference-label"><Icon name="globe" size={18} />Language</span>
            <LiveCallLanguage key={session.sessionId} session={session} inPreferences />
          </div>
          <p className="live-preference-timing">Changes apply to future answers. Language also applies to new speech.</p>
        </section>
        <GuestPanel key={session.sessionId} s={session} />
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
      </div>
      {session.sessionId && <div id="live-project-chat" className="live-project-dock" hidden={!project.open}>
        <WorkLaptopPanel key={session.sessionId} meeting={session} onApprovalPending={project.showApproval}
          open={project.open} onClose={project.close} requestedQuestion={project.request} />
      </div>}
    </div>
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
      api.liveStatus().then((s) => setLevels(s?.levels ?? null), () => undefined);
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


// --- Companies and their material (standups and meetings) -------------------------------------

/** Whether the user has any resume yet; asked again each time `shown` changes. */
function useHasResume(ready: boolean, shown: number, revision: number): boolean | null {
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
  }, [ready, shown, revision]);
  return hasResume;
}

/** The general interview uses the base resume, never another application's tailored version. */
function useBaseResume(ready: boolean, shown: number, revision: number) {
  const [state, setState] = useState<{ resume: ResumeVersion | null | undefined; error: boolean }>({ resume: undefined, error: false });
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    rest.resumes().then(
      ({ base }) => { if (!cancelled) setState({ resume: base, error: false }); },
      () => { if (!cancelled) setState({ resume: undefined, error: true }); },
    );
    return () => { cancelled = true; };
  }, [ready, shown, revision]);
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
