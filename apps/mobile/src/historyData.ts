import { speakerNumber } from "../shared/speaker.ts";
import { parsePracticeSession, type PracticeSession } from "./practiceState.ts";

export type Call = {
  id: string;
  title: string;
  history_title?: string | null;
  job_title?: string;
  company?: string;
  resume_kind?: "base" | "tailored";
  can_edit_interview_identity?: boolean;
  mode: string;
  status: string;
  started_at: string;
  practice_status?: string;
  elapsed_seconds?: number;
  billed_seconds?: number;
  ended_at?: string | null;
  revision?: string | number;
  outputs?: Record<string, string>;
  notes?: string;
};
export type HistorySelection = Pick<
  Call,
  | "id"
  | "mode"
  | "history_title"
  | "job_title"
  | "company"
  | "resume_kind"
  | "can_edit_interview_identity"
>;
export type SavedSession = Call & { interview?: PracticeSession };

const historyTypes = {
  interview: {
    badge: "Live",
    label: "Live job interview",
    fallback: "General interview",
    tone: "success",
  },
  mock_interview: {
    badge: "Mock",
    label: "Mock interview",
    fallback: "Mock interview",
    tone: "info",
  },
  meeting: {
    badge: "Work",
    label: "Work",
    fallback: "Work session",
    tone: "neutral",
  },
  standup: {
    badge: "Standup",
    label: "Standup",
    fallback: "Standup session",
    tone: "neutral",
  },
} as const;

export function historyType(mode: string) {
  return Object.hasOwn(historyTypes, mode)
    ? historyTypes[mode as keyof typeof historyTypes]
    : ({
        badge: "Session",
        label: "Session",
        fallback: "Saved session",
        tone: "neutral",
      } as const);
}

export function sessionModeLabel(mode: string): string {
  return historyType(mode).label;
}

export function historyLabels(row: Call) {
  const type = historyType(row.mode);
  const savedRole = row.job_title?.trim(),
    company = row.company?.trim();
  const saved = row.title.trim();
  const generic =
    row.mode === "interview"
      ? /^(live job interview|live interview|job interview|general interview|interview)$/i
      : row.mode === "meeting"
        ? /^(work|meeting)$/i
        : row.mode === "standup"
          ? /^standup$/i
          : null;
  const name = generic?.test(saved) ? "" : saved;
  const role =
    row.mode === "interview" && generic?.test(savedRole ?? "") ? "" : savedRole;
  const [primary, secondary] =
    row.mode === "interview" ? [role, name] : [name, role];
  const title =
    row.history_title?.trim() || primary || secondary || type.fallback;
  let companyLine = "";
  if (row.mode === "interview") {
    companyLine = company || (row.resume_kind === "base" ? "Base resume" : "");
    if (!companyLine && (role || name)) companyLine = "Company not recorded";
  }
  const context = [...new Set([companyLine ? "" : company, primary, secondary])]
    .filter((value) => value && value !== title && value !== companyLine)
    .join(" · ");
  return {
    title,
    companyLine,
    role: role ?? "",
    company: company ?? "",
    context,
    type,
  };
}

export type InterviewIdentity = { role: string; company: string };

export function canEditInterviewIdentity(row: Call): boolean {
  return (
    row.mode === "interview" &&
    row.can_edit_interview_identity !== false &&
    (Boolean(row.ended_at) ||
      row.status === "ready" ||
      row.status === "processing")
  );
}

export function interviewIdentityPatch(
  before: InterviewIdentity,
  draft: InterviewIdentity,
) {
  const changes: { role?: string | null; company?: string | null } = {};
  for (const field of ["role", "company"] as const) {
    const value = draft[field].trim();
    if ([...value].length > 200)
      throw new Error("Use up to 200 characters for each field.");
    if (value !== before[field].trim()) changes[field] = value || null;
  }
  return changes;
}

export function parseInterviewIdentity(
  value: unknown,
): Pick<Call, "job_title" | "company"> {
  const response = object(value);
  if (
    !Object.hasOwn(response, "job_title") ||
    !Object.hasOwn(response, "company")
  )
    throw new Error("The server did not confirm the saved role and company.");
  return {
    job_title: nullable(response.job_title) ?? undefined,
    company: nullable(response.company) ?? undefined,
  };
}

export function sessionStatusLabel(row: Call): string {
  const status = row.practice_status || row.status;
  const labels: Record<string, string> = {
    answering: "In progress",
    failed: "Needs attention",
    finished: "Completed",
    live: "In progress",
    paused: "Paused",
    preparing: "Preparing",
    processing: "Processing",
    ready: "Ready",
  };
  return labels[status] ?? status;
}

export function monthDayTime(value: string, locale?: string): string {
  return new Date(value).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function historyMetadata(row: Call, locale?: string): string {
  const duration =
    row.mode === "mock_interview"
      ? row.elapsed_seconds
      : row.ended_at
        ? row.billed_seconds
        : undefined;
  const durationText =
    duration == null
      ? ""
      : duration < 60
        ? "Under 1 min"
        : `${Math.round(duration / 60)} min`;
  const status = row.practice_status || row.status;
  const progress =
    status === "finished" || status === "ready" ? "" : sessionStatusLabel(row);
  return [monthDayTime(row.started_at, locale), durationText, progress]
    .filter(Boolean)
    .join(" · ");
}

export function historyDetailPath(row: HistorySelection): string {
  const collection =
    row.mode === "mock_interview" ? "/practice/sessions" : "/sessions";
  return `${collection}/${encodeURIComponent(row.id)}`;
}

export function parseHistoryDetail(
  row: HistorySelection,
  value: unknown,
): SavedSession {
  const response = object(value);
  if (row.mode === "mock_interview") {
    const interview = parsePracticeSession(value);
    if (interview.id !== row.id)
      throw new Error(
        "The server returned a different saved interview. Please retry.",
      );
    return {
      ...row,
      ...(Object.hasOwn(response, "history_title")
        ? { history_title: nullable(response.history_title) }
        : {}),
      title: interview.setup.topic,
      started_at: date(response.created_at),
      status: interview.status === "finished" ? "ready" : "live",
      practice_status: interview.status,
      elapsed_seconds: interview.elapsed_seconds,
      interview,
    };
  }
  const session = parseCall(value);
  if (session.id !== row.id || session.mode !== row.mode)
    throw new Error(
      "The server returned a different saved session. Please retry.",
    );
  // Older detail endpoints may omit names already present in their history rows.
  if (!Object.hasOwn(response, "history_title"))
    session.history_title = row.history_title;
  if (!Object.hasOwn(response, "job_title")) session.job_title = row.job_title;
  if (!Object.hasOwn(response, "company")) session.company = row.company;
  if (!Object.hasOwn(response, "resume_kind"))
    session.resume_kind = row.resume_kind;
  if (!Object.hasOwn(response, "can_edit_interview_identity"))
    session.can_edit_interview_identity = row.can_edit_interview_identity;
  return session;
}
export type Segment = {
  seg_id: number;
  channel: "me" | "them";
  speaker_id?: number;
  text: string;
  start_ms: number;
};
export type Application = {
  application_id: string;
  company: string;
  job_title: string;
};
export type PreparationItem = {
  meeting: {
    account_id: string;
    calendar_id: string;
    instance_id: string;
    title: string;
    start: string;
    end: string;
  };
  candidates: Application[];
  selected_application_id: string | null;
  linked_session_id: string | null;
  requires_confirmation: boolean;
  overlaps: boolean;
  unfinished_actions: string[];
  previous: { notes: string; unfinished_actions: string[] }[];
};
export type PreparationData = {
  items: PreparationItem[];
  connections: {
    connection_id: string;
    provider: string;
    status: string;
    last_sync_at?: string | null;
    last_error?: string | null;
  }[];
  applications: Application[];
  saved_sessions: { id: string; title: string; started_at: string }[];
};
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new Error(
      "The server returned an invalid response. Refresh to try again.",
    );
  return v as Record<string, unknown>;
}
function text(v: unknown): string {
  if (typeof v !== "string")
    throw new Error("The server returned invalid text. Refresh to try again.");
  return v;
}
function array(v: unknown): unknown[] {
  if (!Array.isArray(v))
    throw new Error(
      "The server returned an invalid list. Refresh to try again.",
    );
  return v;
}
function bool(v: unknown): boolean {
  if (typeof v !== "boolean")
    throw new Error("The server returned an invalid status.");
  return v;
}
function nullable(v: unknown): string | null {
  return v == null ? null : text(v);
}
function date(v: unknown): string {
  const s = text(v);
  if (!Number.isFinite(Date.parse(s)))
    throw new Error("The server returned an invalid date.");
  return s;
}
export function parseCall(value: unknown): Call {
  const v = object(value);
  const outputs: Record<string, string> = {};
  if (v.outputs != null) {
    for (const [key, content] of Object.entries(object(v.outputs))) {
      if (key !== "follow_up_email") outputs[key] = text(content);
    }
  }
  return {
    id: text(v.id),
    title: v.title == null ? "" : text(v.title),
    ...(Object.hasOwn(v, "history_title")
      ? { history_title: nullable(v.history_title) }
      : {}),
    ...(v.job_title != null ? { job_title: text(v.job_title) } : {}),
    ...(v.company != null ? { company: text(v.company) } : {}),
    ...(v.resume_kind === "base" || v.resume_kind === "tailored"
      ? { resume_kind: v.resume_kind }
      : {}),
    ...(v.can_edit_interview_identity != null
      ? { can_edit_interview_identity: bool(v.can_edit_interview_identity) }
      : {}),
    mode: text(v.mode),
    status: text(v.status),
    started_at: date(v.started_at),
    ...(v.practice_status != null
      ? { practice_status: text(v.practice_status) }
      : {}),
    ...(typeof v.elapsed_seconds === "number"
      ? { elapsed_seconds: v.elapsed_seconds }
      : {}),
    ...(typeof v.billed_seconds === "number"
      ? { billed_seconds: v.billed_seconds }
      : {}),
    ...(v.ended_at ? { ended_at: date(v.ended_at) } : {}),
    ...(typeof v.revision === "string" || typeof v.revision === "number"
      ? { revision: v.revision }
      : {}),
    outputs,
    notes: v.notes == null ? "" : text(v.notes),
  };
}
export function parseCalls(value: unknown) {
  const v = object(value);
  return {
    sessions: array(v.sessions).map(parseCall),
    next_before: nullable(v.next_before),
    next_cursor: nullable(v.next_cursor),
  };
}
export function parseTranscript(value: unknown): {
  stored: boolean;
  segments: Segment[];
} {
  const v = object(value);
  return {
    stored: bool(v.stored),
    segments: array(v.segments).map((value) => {
      const s = object(value);
      if (
        !["me", "them"].includes(String(s.channel)) ||
        !Number.isSafeInteger(s.seg_id) ||
        typeof s.start_ms !== "number" ||
        !Number.isFinite(s.start_ms) ||
        s.start_ms < 0
      )
        throw new Error("The saved transcript contains an invalid segment.");
      const speaker =
        s.channel === "them" ? speakerNumber(s.speaker_id) : undefined;
      return {
        seg_id: s.seg_id as number,
        channel: s.channel as Segment["channel"],
        ...(speaker !== undefined ? { speaker_id: speaker } : {}),
        text: text(s.text),
        start_ms: s.start_ms,
      };
    }),
  };
}
function application(value: unknown): Application {
  const v = object(value);
  return {
    application_id: text(v.application_id),
    company: text(v.company),
    job_title: text(v.job_title),
  };
}
export function parsePreparation(value: unknown): PreparationData {
  const v = object(value);
  return {
    items: array(v.items).map((value) => {
      const i = object(value),
        m = object(i.meeting);
      return {
        meeting: {
          account_id: text(m.account_id),
          calendar_id: text(m.calendar_id),
          instance_id: text(m.instance_id),
          title: text(m.title),
          start: date(m.start),
          end: date(m.end),
        },
        candidates: array(i.candidates).map(application),
        selected_application_id: nullable(i.selected_application_id),
        linked_session_id: nullable(i.linked_session_id),
        requires_confirmation: bool(i.requires_confirmation),
        overlaps: bool(i.overlaps),
        unfinished_actions: array(i.unfinished_actions).map(text),
        previous: array(i.previous).map((value) => {
          const p = object(value);
          return {
            notes: text(p.notes),
            unfinished_actions: array(p.unfinished_actions).map(text),
          };
        }),
      };
    }),
    connections: array(v.connections).map((value) => {
      const c = object(value);
      return {
        connection_id: text(c.connection_id),
        provider: text(c.provider),
        status: text(c.status),
        last_sync_at: c.last_sync_at == null ? null : date(c.last_sync_at),
        last_error: nullable(c.last_error),
      };
    }),
    applications: array(v.applications).map(application),
    saved_sessions: array(v.saved_sessions).map((value) => {
      const s = object(value);
      return {
        id: text(s.id),
        title: text(s.title),
        started_at: date(s.started_at),
      };
    }),
  };
}
export function parseSources(
  value: unknown,
): { label: string; excerpt: string }[] {
  return array(object(value).sources).map((value) => {
    const s = object(value);
    return { label: text(s.label), excerpt: text(s.excerpt) };
  });
}
export function meetingKey(item: PreparationItem): string {
  return JSON.stringify([
    item.meeting.account_id,
    item.meeting.calendar_id,
    item.meeting.instance_id,
  ]);
}
export function meetingContext(
  item: PreparationItem,
  application: string,
  session: string,
  actions: string,
) {
  const unfinished_actions = [
    ...new Set(
      actions
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (
    unfinished_actions.length > 50 ||
    unfinished_actions.some((s) => s.length > 2000)
  )
    throw new Error("Use up to 50 actions, each under 2,000 characters.");
  return {
    calendar_id: item.meeting.calendar_id,
    instance_id: item.meeting.instance_id,
    application_id: application || null,
    session_id: session || null,
    unfinished_actions,
  };
}
