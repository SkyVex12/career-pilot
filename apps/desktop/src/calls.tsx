// Calls in words, and the profile's calls still running elsewhere ("Live now"), shared by the
// Call screen and History.
import { useCallback, useContext, useEffect, useState } from "react";
import { api, rest, POLL_READ, type HistorySession, type InterviewIdentity, type LiveSession, type SessionItem } from "./api";
import { useDataActivity, usePolling } from "./usePolling";
import { when } from "./shared";
import { ProfileContext } from "./profiles";
import { Badge, Banner, Button, ConfirmDialog, type Tone } from "./ui";

export const MODE_LABEL: Record<string, string> = { interview: "Interview", standup: "Standup", meeting: "Work", mock_interview: "Mock interview" };

export const SESSION_TYPES = {
  interview: { badge: "Live", name: "Live job interview", fallback: "Job interview", tone: "success" },
  mock_interview: { badge: "Mock", name: "Mock interview", fallback: "Mock interview", tone: "info" },
  meeting: { badge: "Work", name: "Work", fallback: "Work session", tone: "neutral" },
  standup: { badge: "Standup", name: "Standup", fallback: "Standup session", tone: "neutral" },
} as const satisfies Record<HistorySession["mode"], { badge: string; name: string; fallback: string; tone: Tone }>;

export function SessionTypeBadge({ mode }: { mode: HistorySession["mode"] }) {
  const type = SESSION_TYPES[mode];
  if (!type) return null;
  return <Badge tone={type.tone} icon={false} className={`session-type-badge session-type-${mode}`}>
    {type.badge === type.name ? type.badge : <>
      <span aria-hidden="true" title={type.name}>{type.badge}</span><span className="ui-visually-hidden">{type.name}</span>
    </>}
  </Badge>;
}

export function statusBadge(status: SessionItem["status"]): { tone: Tone; text: string } {
  if (status === "ready") return { tone: "success", text: "Ready" };
  if (status === "live") return { tone: "info", text: "In progress" };
  return { tone: "warning", text: "Processing" };
}

function cleanTitle(mode: HistorySession["mode"] | undefined, value?: string | null) {
  const name = value?.trim();
  const lower = name?.toLowerCase();
  if (mode && (lower === SESSION_TYPES[mode]?.badge.toLowerCase() || (mode === "interview" && lower === "interview"))) return null;
  return name || null;
}

export function sessionIdentity(session: Partial<HistorySession>, fallback?: Partial<InterviewIdentity>): InterviewIdentity {
  return {
    job_title: cleanTitle(session.mode, session.job_title === undefined ? fallback?.job_title : session.job_title),
    company: (session.company === undefined ? fallback?.company : session.company)?.trim() || null,
  };
}

export function missingIdentityAction({ job_title, company }: InterviewIdentity) {
  if (!job_title && !company) return "Add role and company";
  if (!job_title) return "Add role";
  if (!company) return "Add company";
  return null;
}

export function canEditInterviewIdentity(session: Partial<HistorySession>) {
  return session.mode === "interview" && (session.status === "ready" || session.status === "processing")
    && session.can_edit_interview_identity !== false;
}

export function InterviewContext({ company, context }: { company?: string | null; context: string }) {
  if (!company || (context !== company && !context.startsWith(company + " · "))) return <>{context}</>;
  return <><strong className="session-company">{company}</strong>{context.slice(company.length)}</>;
}

/** Interviews lead with the role. A session's own title is retained as context. */
export function sessionLabels(session: Partial<HistorySession>, fallback?: Partial<InterviewIdentity>) {
  const type = session.mode && SESSION_TYPES[session.mode];
  const { job_title: role, company } = sessionIdentity(session, fallback);
  const meeting = cleanTitle(session.mode, session.title);
  const interview = session.mode === "interview" || session.mode === "mock_interview";
  const [primary, secondary] = interview ? [role, meeting] : [meeting, role];
  const title = primary || secondary || type?.fallback || "Session";
  const context = [...new Set([company, secondary])].filter(value => value && value !== title).join(" · ");
  return { title, context };
}

export function mockStatusBadge(status: string): { tone: Tone; text: string } {
  switch (status) {
    case "finished": return { tone: "success", text: "Completed" };
    case "paused": return { tone: "neutral", text: "Paused" };
    case "failed": return { tone: "warning", text: "Needs attention" };
    case "preparing": case "processing": return { tone: "warning", text: "Processing" };
    default: return { tone: "info", text: "In progress" };
  }
}

export function minutes(s: Pick<SessionItem, "ended_at" | "billed_seconds"> & { elapsed_seconds?: number }): string {
  if (s.elapsed_seconds !== undefined) return `${Math.round(s.elapsed_seconds / 60)} min`;
  return s.ended_at ? `${Math.max(1, Math.round(s.billed_seconds / 60))} min` : "";
}

/** The profile's call still running on the server: after the app quit or crashed mid-call, or
 * on another computer. Open takes the call over here (this computer's audio from now on); End
 * ends it wherever it runs. Each profile sees its own. */
export function LiveNow({
  running,
  liveId,
  onOpen,
  onEnded,
}: {
  running: boolean;
  liveId: string | null;
  onOpen: (live: LiveSession) => Promise<void>;
  onEnded?: () => void;
}) {
  const { current } = useContext(ProfileContext);
  const active = useDataActivity();
  const [live, setLive] = useState<LiveSession[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [ending, setEnding] = useState<LiveSession | null>(null);

  const load = useCallback(async () => {
    try {
      setLive((await rest.liveSessions(POLL_READ)).sessions);
    } catch {
      setLive([]); // an older server: no list
      return false;
    }
  }, []);
  useEffect(() => {
    if (active) void load();
  }, [load, active]);
  usePolling(load, 10_000, active, { timeoutMs: Infinity });

  if (live.length === 0) return message ? <Banner tone="success">{message}</Banner> : null;

  const open = async (l: LiveSession) => {
    setBusy(l.id);
    setMessage(null);
    try {
      await onOpen(l);
    } catch (e) {
      setMessage(String(e));
      setBusy(null);
    }
  };
  const end = async (l: LiveSession) => {
    await api.endLiveSession(l.id, current);
    setMessage("Ended. Its summary appears in Session history in a minute.");
    await load();
    onEnded?.();
  };

  return (
    <section className="live-now" aria-label="Live now">
      {live.map((l) => {
        const here = l.id === liveId;
        const { title, context } = sessionLabels(l);
        return (
          <Banner
            key={l.id}
            tone="info"
            title={<span className="session-titled-badge"><span>Live now: {title}</span><SessionTypeBadge mode={l.mode} /></span>}
            action={
              <div className="ui-row-inline">
                {!here && (
                  <Button size="sm" disabled={running || busy !== null} loading={busy === l.id} onClick={() => open(l)} title={running ? "End the session running in this app first" : undefined}>
                    Open here
                  </Button>
                )}
                <Button size="sm" variant="danger-ghost" disabled={busy !== null} onClick={() => setEnding(l)}>
                  End…
                </Button>
              </div>
            }
          >
            {context && <div>{context}</div>}
            {here ? "Running in this app." : l.connected ? "Running on another computer." : "Waiting for an app to reconnect."}
            {l.started_at ? ` Started ${when(l.started_at)}.` : ""}
            {running && !here ? " End the session running here to open it." : ""}
          </Banner>
        );
      })}
      {message && <p className="ui-field-hint">{message}</p>}
      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(o) => !o && setEnding(null)}
        title="End this session?"
        confirmLabel="End session"
        onConfirm={() => ending && end(ending)}
      >
        It ends wherever it runs, and its summary is written as usual.
      </ConfirmDialog>
    </section>
  );
}
