// What the applications screens decide, apart from rendering (tested in tests/pairing.test.ts).
import type { ApplicationDetail, ApplicationItem, CareerOsConnection, CareerOsItem, ResumeStatus, Stage, TrackerLayout, TrackerPanel } from "./api";

export const STAGES: [Stage, string][] = [
  ["applied", "Applied"],
  ["interview", "Interviewing"],
  ["offer", "Offer"],
  ["rejected", "Rejected"],
];
export const stageLabel = (s: string) => STAGES.find(([v]) => v === s)?.[1] ?? s;

/** The resume picker's choices: automatic first (and what it resolves to now), then the base
 * and this application's own tailored versions. Never another application's version. */
export function pairingChoices(app: Pick<ApplicationDetail, "versions" | "resume">): { value: string; label: string }[] {
  const auto = app.resume && !app.resume.manual ? ` (now: ${app.resume.label})` : "";
  const out = [{ value: "auto", label: `Automatic: its tailored resume, else the base${auto}` }];
  for (const v of app.versions) {
    out.push({ value: v.id, label: v.kind === "base" ? `Base resume: ${v.label}` : `Tailored: ${v.label}` });
  }
  return out;
}

/** The picker's current value. */
export function pairingValue(app: Pick<ApplicationItem, "resume">): string {
  return app.resume?.manual ? app.resume.version_id : "auto";
}

/** "Which resume" in the applications list. */
export function resumeLabel(app: Pick<ApplicationItem, "resume">): string {
  if (!app.resume) return "No resume yet";
  const kind = app.resume.kind === "base" ? "Base" : "Tailored";
  return `${kind}: ${app.resume.label}${app.resume.manual ? " (chosen)" : ""}`;
}

export function resumeStatusLabel(status: ResumeStatus): string {
  return { saved: "Saved", extracting: "Reading", extracted: "Ready", failed: "Could not read it" }[status];
}

/** The start screen's line for an application. */
export function applicationOption(app: Pick<ApplicationItem, "company" | "role" | "resume">): string {
  return [app.company, app.role, resumeLabel(app)].join(" · ");
}

/** Files read in the app as pasted text; a PDF goes up as a file instead. */
export function isTextFile(name: string): boolean {
  return /\.(txt|md|markdown)$/i.test(name);
}

export interface TrackerItem {
  id: string;
  company: string;
  role: string;
  stage: Stage;
  resumeLabel: string;
  ownerName?: string;
  local?: ApplicationItem;
  remote?: CareerOsItem;
  otherProfile: boolean;
}

export const defaultTrackerPanels: TrackerPanel[] = STAGES.map(([stage, label], position) => ({
  id: stage, title: stage === "interview" ? "Interview" : label,
  color: ({ applied: "indigo", interview: "amber", offer: "emerald", rejected: "slate" })[stage],
  position, locked: stage === "applied", on_enter_stage: stage, default_for_stages: [stage],
}));

export function panelForApplication(row: TrackerItem, board: TrackerLayout | null): string {
  if (!board?.lists.length) return row.stage;
  const remotePlacement = row.remote?.pulled?.tracker?.tracker_placement;
  const saved = remotePlacement === undefined ? row.local?.tracker_placement : remotePlacement;
  if (saved?.board_id === board.id && board.lists.some(list => list.id === saved.list_id)) return saved.list_id;
  const source = row.remote;
  if (source?.board_list_id && row.stage === source.stage && board.lists.some(list => list.id === source.board_list_id)) {
    return source.board_list_id;
  }
  return (board.lists.find(list => list.default_for_stages.includes(row.stage))
    ?? board.lists.find(list => list.on_enter_stage === row.stage)
    ?? board.lists[0]).id;
}

/** Resolve source rows with the same local identities and overrides for both display and counts. */
export function trackerRowMapper(local: ApplicationItem[], here: string | null,
  connection: CareerOsConnection | null | undefined, currentProfile: string | null) {
  const localById = new Map(local.map(app => [app.id, app]));
  const localByExternal = new Map(local.filter(app => app.career_os).map(app => [app.career_os!.application_id, app]));
  const admin = connection?.account_type === "admin" || connection?.account_type === "super_admin";
  return (item: CareerOsItem): TrackerItem => {
    const owner = item.user?.id ?? connection?.user?.id ?? "";
    const otherProfile = !!(item.profile_id ? item.profile_id !== here :
      admin && !currentProfile && owner !== connection?.user?.id);
    const known = otherProfile ? undefined : (item.pulled && localById.get(item.pulled.application_id)) || localByExternal.get(item.id);
    const id = known?.id ?? "hubruby-" + encodeURIComponent(JSON.stringify([owner, item.id]));
    const summary = item.pulled?.tracker ?? known ?? item;
    const stage = STAGES.some(([value]) => value === summary.stage) ? summary.stage as Stage : "applied";
    return { id, company: summary.company, role: summary.role, stage, local: known, remote: item, otherProfile,
      ownerName: admin && !currentProfile && item.user ? item.user.name || owner : undefined,
      resumeLabel: known?.resume?.label ?? (item.resume === "tailored" ? "HubRuby tailored resume" :
        item.resume === "base" ? "HubRuby base resume" : "No resume attached") };
  };
}

export function localTrackerItem(app: ApplicationItem): TrackerItem {
  return { id: app.id, company: app.company, role: app.role, stage: app.stage, local: app,
    resumeLabel: app.resume?.label ?? "No resume attached", otherProfile: false };
}

export function trackerItems(local: ApplicationItem[], remote: CareerOsItem[], here: string | null,
  connection: CareerOsConnection | null | undefined, currentProfile: string | null): TrackerItem[] {
  const rows = new Map(local.map(app => [app.id, localTrackerItem(app)]));
  const map = trackerRowMapper(local, here, connection, currentProfile);
  for (const source of remote) {
    const row = map(source);
    rows.set(row.id, row);
  }
  return Array.from(rows.values());
}

/** The same word-wise company/role filter is used for the list, its panels and legacy counts. */
export function applicationMatches(q: string) {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return (row: Pick<ApplicationItem, "company" | "role">) => {
    const text = (row.company + " " + row.role).toLowerCase();
    return words.every(word => text.includes(word));
  };
}

export function filterApplications<T extends Pick<ApplicationItem, "company" | "role">>(list: T[], q: string): T[] {
  return list.filter(applicationMatches(q));
}
