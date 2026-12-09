import { featureRest } from "./features";
import { fixtureChat } from "./supportChatFixture";
import supportGuides from "../../../apps/api/src/copilot_api/support_articles.json";
import { supportResources } from "../../../apps/desktop/src/supportReports";
import { productionCommand } from "./production";
import { previewProjectsRequest, projectAccessCommand } from "./projectAccess";
import { projectChatFixture, projectChatRequest } from "./projectChatFixture";
import type { SavedProjectTurn } from "../../../apps/desktop/src/localProjectChat";
// The Rust core's commands and events, faked for the design harness (README.md). The URL picks
// the state, for example /?data=empty, /?call=midcall&compact=1#overlay:
//
//   hubruby  user (individual link) | offline (local applications remain) | empty (connected without remote rows)
//   data     full (default) | empty | loading | error | long | locked | signedout
//   call     none (default) | midcall | stream | ended | degraded | reconnecting | session_active
//   update   none (default) | downloading | ready
//   preview=support sends submitted questions to the local API; add support=fixture for offline tests.
//   wallet   legacy (default) | paid
//   opacity  shared window opacity, 0.1 to 1        compact=1   click-through: ct=1
//   layout   split (default) | stacked              scale       text size, e.g. 1.3
//   dev=1    a development build (shows the environment and dev token settings)
//
// window.__harness.play() streams a new question's answers into a running call (call=stream).
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import type { ApplicationDetail, TrackerLayout, TrackerPanel, AudioPreference, Numbered, ServerState, SettingsView, UiEvent, UpdateState } from "../../../apps/desktop/src/api";
import type { ServerMessage } from "../../../packages/protocol/src/generated";
import * as fx from "./fixtures";

mockWindows(...(location.hash === "#overlay" ? ["overlay", "main"] : ["main", "overlay"]));
const q = new URLSearchParams(location.search);
const data = q.get("data") ?? "full";
const call = q.get("call") ?? "none";
const usageStartedAt = Date.now();
const long = data === "long";
const empty = data === "empty";

const fixtureAccounts = {
  alex: { id: "7b5d7049-1a3b-45ce-bb95-adfa06049844", email: "alex@example.com" },
  sam: { id: "afcf9e19-e0ef-48f3-9940-9c2f3793cb62", email: "sam@example.com" },
};
let signedIn: keyof typeof fixtureAccounts | null = data === "signedout" ? null : "alex";
let accountRevision = 0;

const profileKey = () => "harness.profile." + signedIn;
const individualHubLink = q.get("hubruby") === "user";
const currentProfile = () => individualHubLink ? null : sessionStorage.getItem(profileKey());
const projectChatStore = () => ({ account: signedIn, profile: currentProfile(), scenario: data });
const applicationKey = (profile: string) => ["harness.applications", data, signedIn, profile].join(".");
function savedApplications(profile: string): ApplicationDetail[] {
  return JSON.parse(sessionStorage.getItem(applicationKey(profile)) ?? "[]");
}

function saveApplication(profile: string, app: ApplicationDetail) {
  const previous = savedApplications(profile).filter(row => row.id !== app.id);
  sessionStorage.setItem(applicationKey(profile), JSON.stringify([...previous, app]));
}

function localApplications(profile: string) {
  const saved = savedApplications(profile);
  const baseline = !empty && data !== "skewed" && profile === "me" ? fx.applications(long) : [];
  return [...baseline.filter(row => !saved.some(entry => entry.id === row.id)), ...saved];
}

function applicationDetail(profile: string, id: string) {
  const saved = savedApplications(profile).find(row => row.id === id);
  if (saved) return saved;
  if (profile === "me" && !empty && fx.applications(long).some(row => row.id === id)) return fx.applicationDetail(id, long);
  throw "Application not found (HTTP 404)";
}

function hubRubyApplications() {
  if (q.get("hubruby") === "offline") throw "HubRuby could not be reached (HTTP 502)";
  if (empty || q.get("hubruby") === "empty") return [];
  const profile = individualHubLink ? "me" : currentProfile();
  const base = fx.careerOsItems(long);
  const candidates = data === "skewed" ? [
    ...(["applied", "interview", "offer", "rejected"] as const).flatMap((stage, index) =>
      Array.from({ length: [6560, 1, 2, 40][index] }, (_, i) => ({ ...base[0],
        id: stage + "-" + i, stage, company: stage + " company " + (i + 1), role: "Engineer", pulled: null,
        profile_id: "p2", user: { id: "u2", name: "Jordan Lee" } }))),
    { ...base[0], id: "other-profile", company: "Another profile", pulled: null },
  ] : base;
  const savedByProfile = new Map<string, Map<string, ApplicationDetail>>();
  return candidates.filter(item => !profile || item.profile_id === profile).map(item => {
    const owner = item.profile_id ?? "me";
    if (!savedByProfile.has(owner))
      savedByProfile.set(owner, new Map(savedApplications(owner).map(row => [row.career_os?.application_id ?? "", row])));
    const local = savedByProfile.get(owner)?.get(item.id);
    if (!local?.career_os) return item;
    return { ...item, pulled: { application_id: local.id, pulled_at: local.career_os.pulled_at, changed: false,
      tracker: { company: local.company, role: local.role, stage: local.stage, tracker_placement: local.tracker_placement } } };
  });
}

function fixtureTrackerBoard(): TrackerLayout {
  const list = (id: string, title: string, color: string, stage: TrackerPanel["on_enter_stage"], isDefault = false) => ({
    id, title, color, on_enter_stage: stage, default_for_stages: isDefault && stage ? [stage] : [], locked: id === "applied",
  });
  const custom = q.get("board") === "custom";
  const lists = [
    list("applied", "Applied", "indigo", "applied", true),
    list("interview", custom ? "Phone screen" : "Interview", "amber", "interview", true),
    ...(custom ? [list("technical", "Technical interview", "teal", "interview"), list("review", "Hiring review", "violet", null),
      list("references", "References", "cyan", null)] : []),
    list("offer", "Offer", "emerald", "offer", true), list("rejected", "Rejected", "slate", "rejected", true),
  ];
  return { id: "demo-board", version: 1, lists: lists.map((panel, position) => ({ ...panel, position })) };
}

function hubRubyPage(path: string) {
  const params = new URL(path, location.origin).searchParams;
  const query = (params.get("q") ?? "").trim().toLowerCase();
  const matches = hubRubyApplications().filter(item =>
    (!params.get("user_id") || item.user?.id === params.get("user_id"))
    && (!params.get("stage") || item.stage === params.get("stage"))
    && (item.company + " " + item.role).toLowerCase().includes(query));
  if (params.get("view") === "board" && q.get("trackerApi") !== "legacy") {
    const board = fixtureTrackerBoard();
    const limit = Number(params.get("limit") ?? 25);
    const native = localApplications(currentProfile() ?? "me");
    const linked = new Set(matches.map(item => item.pulled?.application_id).filter(Boolean));
    const listOf = (stage: string, placement?: {board_id: string; list_id: string} | null) =>
      placement?.board_id === board.id ? placement.list_id : stage;
    const decorated = matches.map(item => ({ ...item,
      board_list_id: q.get("board") === "custom" && item.id === "co-2" ? "technical" : item.stage }));
    const panels = Object.fromEntries(board.lists.filter(panel => !params.has("list_id") || params.get("list_id") === panel.id).map(panel => {
      const rows = decorated.filter(item => {
        const tracker = item.pulled?.tracker;
        return (tracker ? listOf(tracker.stage === item.stage ? item.board_list_id : tracker.stage, tracker.tracker_placement) : item.board_list_id) === panel.id;
      });
      const localCount = native.filter(item => !linked.has(item.id) && (item.company + " " + item.role).toLowerCase().includes(query)
        && listOf(item.stage, item.tracker_placement) === panel.id).length;
      const start = params.has("cursor") ? rows.findIndex(item => item.id === params.get("cursor")) + 1 : 0;
      const items = rows.slice(start, start + limit);
      return [panel.id, { items, total: rows.length + localCount, next_cursor: start + items.length < rows.length ? items.at(-1)?.id : null }];
    }));
    return { board, panels, linked_local_ids: native.filter(item => linked.has(item.id)).map(item => item.id) };
  }
  const start = params.has("cursor") ? matches.findIndex(item => item.id === params.get("cursor")) + 1 : 0;
  const items = matches.slice(start, start + Number(params.get("limit") ?? 25));
  const next_cursor = start + items.length < matches.length ? items[items.length - 1]?.id ?? null : null;
  if (params.get("include_board") !== "true") return { items, next_cursor };
  const board = fixtureTrackerBoard();
  return { board, next_cursor, items: items.map(item => ({ ...item,
    board_list_id: q.get("board") === "custom" && item.id === "co-2" ? "technical" : item.stage,
  })) };
}

// The overlay's view prefs live in localStorage; set them before the app reads them.
try {
  localStorage.setItem("overlay.layout", q.get("layout") ?? "split");
  localStorage.setItem("overlay.textScale", q.get("scale") ?? "1");
  localStorage.setItem("overlay.compact", q.get("compact") === "1" ? "1" : "0");
} catch {
  // a private window: defaults
}

// Simulate the shared native preference broadcasts across two browser windows.
let windowPrefs = {
  opacity: Number(q.get("opacity") ?? 1), compact: q.get("compact") === "1",
  click_through: q.get("ct") === "1", on_top: true,
  hotkeys: { toggle_overlay: "CommandOrControl+Shift+O", click_through: "CommandOrControl+Shift+T", click_through_off: "CommandOrControl+Shift+G", opacity_up: "CommandOrControl+Shift+Up", opacity_down: "CommandOrControl+Shift+Down" },
};
const preferenceChannel = new BroadcastChannel("coruby-harness-window-settings");
const broadcastWindowPrefs = async () => {
  await emit("copilot://workspace-window", windowPrefs);
  await emit("copilot://overlay", windowPrefs);
};
preferenceChannel.onmessage = event => {
  windowPrefs = { ...windowPrefs, ...event.data };
  void broadcastWindowPrefs();
};
async function updateWindowPrefs(next: Partial<typeof windowPrefs>) {
  windowPrefs = { ...windowPrefs, ...next };
  preferenceChannel.postMessage(next);
  await broadcastWindowPrefs();
}
// --- The session's event stream --------------------------------------------------------------

let n = 0;
let spokenLanguage = "en";
const ev = (event: UiEvent): Numbered => ({ n: n++, event });
const srv = (message: Omit<ServerMessage, "seq">) => ev({ kind: "server", message: { seq: n, ...message } as ServerMessage });
const final = (channel: "them" | "me", seg: number, text: string, at: number) =>
  srv({ type: "transcript.final", channel, seg_id: seg, text, start_ms: at, end_ms: at + 4000 } as never);
const detected = (id: string, text: string, type: string) =>
  srv({ type: "question.detected", question_id: id, text, question_type: type, confidence: 0.92, speculative: false } as never);
const delta = (id: string, pass: "fast" | "deep", text: string) => srv({ type: "answer.delta", question_id: id, pass, text } as never);
const done = (id: string, pass: "fast" | "deep", refs = fx.REFS) =>
  srv({ type: "answer.done", question_id: id, pass, memory_refs: refs, usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 }, source: "model" } as never);

function midcall(): Numbered[] {
  const out = [
    ev({ kind: "connection", state: { state: "live", session_id: "live-1", resumed: false } }),
    srv({ type: "session.ready", session_id: "live-1", server_time: new Date().toISOString(), limits: { max_minutes: 90 }, me_audio: true, spoken_language: spokenLanguage, language_switching: true } as never),
    final("them", 1, "Thanks for joining. So, tell me about a time you handled a production incident", 2000),
    final("them", 2, "under pressure. What happened and what did you do?", 6000),
    detected("q1", "Tell me about a time you handled a production incident under pressure.", "behavioral"),
    delta("q1", "fast", fx.FAST1),
    done("q1", "fast"),
    delta("q1", "deep", fx.DEEP1),
    done("q1", "deep", []),
    final("me", 1, "Sure. Last spring our routing API started timing out during the evening peak.", 12000),
    final("them", 3, "Okay. How did you decide what to roll back first?", 60000),
    detected("q2", "How did you decide what to roll back first?", "technical"),
    delta("q2", "fast", fx.FAST2),
    done("q2", "fast", []),
  ];
  if (q.get("assistants") === "1") out.push(srv({ type: "seats.update", seats: [
    { seat_id: "seat-fixture", name: "Thomas Hill", email: "thomas@example.com", status: "admitted", capabilities: ["view", "voice", "note", "device.view", "device.control"] },
    { seat_id: "seat-invited", name: "Maya Chen", email: "maya@example.com", status: "invited", capabilities: ["view", "voice", "note"] },
  ] } as never));
  out.push(delta("q2", "deep", fx.DEEP2_PARTIAL));
  if (call === "stream") {
    out.push(done("q2", "deep", []));
    return out;
  }
  out.push(
    final("them", 4, "Makes sense. And how would you design the alerting so that does not happen again?", 95000),
    detected("q3", "How would you design the alerting so that does not happen again?", "system_design"),
    delta("q3", "fast", fx.FAST3_PARTIAL),
    srv({ type: "transcript.partial", channel: "them", seg_id: 5, text: "And keep in mind we have about forty services" } as never),
    ev({ kind: "vad", channel: "them", speaking: true, edge_ms: 0 }),
  );
  if (call === "degraded") out.push(srv({ type: "status", component: "llm", state: "degraded", message: "Answers are slow" } as never));
  if (call === "reconnecting") out.push(ev({ kind: "connection", state: { state: "reconnecting", attempt: 1, in_ms: 2000, close_code: 1006 } }));
  return out;
}

function snapshot(): [Numbered[], boolean, number] {
  n = 0;
  if (["midcall", "stream", "degraded", "reconnecting"].includes(call)) {
    const events = midcall();
    return [events, true, n];
  }
  if (call === "assisting" || call === "assistance-left") {
    const events = midcall();
    events.push(srv({ type: "seat.ready", session_id: "live-1", seat_id: "seat-fixture", host_name: "James Porter", mode: "interview", title: "Product engineer", capabilities: q.get("screen") === "denied" ? ["session.view", "voice", "note"] : ["session.view", "voice", "note", "device.view", "device.control"], host_connected: true, sharing: true } as never));
    if (call === "assistance-left") {
      events.push(ev({ kind: "stopped", reason: "left" }));
      return [events, false, n];
    }
    return [events, true, n];
  }
  if (call === "ended") {
    const events = [ev({ kind: "connection", state: { state: "live", session_id: "s1", resumed: false } }), ev({ kind: "stopped", reason: "ended" })];
    return [events, false, n];
  }
  if (call === "session_active") return [[ev({ kind: "stopped", reason: "session_active" })], false, n];
  return [[], false, 0];
}

/** Streams q4's fast answer word by word, then its deep answer, as the gateway does. */
async function play(wordMs = 45): Promise<void> {
  const send = (e: Numbered) => emit("copilot://event", e);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await send(final("them", 9, "Last one. How would you design the alerting so that does not happen again?", 120000));
  await send(detected("q4", "How would you design the alerting so that does not happen again?", "system_design"));
  for (const w of fx.FAST1.split(/(?<= )/)) {
    await send(delta("q4", "fast", w));
    await sleep(wordMs);
  }
  await send(done("q4", "fast"));
  for (const w of fx.DEEP1.split(/(?<= )/)) {
    await send(delta("q4", "deep", w));
    await sleep(wordMs / 2);
  }
  await send(done("q4", "deep", []));
}
(window as unknown as { __harness: unknown }).__harness = {
  play,
  switchAccount: async (account: keyof typeof fixtureAccounts | null) => {
    signedIn = account;
    accountRevision++;
    await emit("copilot://settings", String(accountRevision));
  },
  end: () => emit("copilot://event", ev({ kind: "stopped", reason: "ended" })),
  server: (state: ServerState) => emit("copilot://server", state),
  update: (state: UpdateState) => setPreviewUpdate(state),
};

// --- Settings and the REST API -----------------------------------------------------------------

const audioSettings: Pick<SettingsView["settings"], AudioPreference["key"]> = {
  mic_device: null, output_device: null, echo_cancellation: true,
};

function settingsView(): SettingsView {
  const ready = signedIn !== null;
  const dev = q.get("dev") === "1";
  return {
    settings: {
      environment: dev ? "local" : "cloud",
      gateway_url: "ws://127.0.0.1:8081/v1/session",
      api_url: "http://127.0.0.1:8080/v1",
      cloud_gateway_url: "ws://stage.example.com/v1/session",
      cloud_api_url: "http://stage.example.com/v1",
      oauth: null,
      ...audioSettings,
      hotkey: "CommandOrControl+Shift+Space",
      toggle_overlay_hotkey: "CommandOrControl+Shift+O",
  toggle_stealth_hotkey: "CommandOrControl+Shift+S",
      click_through_hotkey: "CommandOrControl+Shift+T",
      click_through_off_hotkey: "CommandOrControl+Shift+G",
      opacity_up_hotkey: "CommandOrControl+Shift+Up",
      opacity_down_hotkey: "CommandOrControl+Shift+Down",
      layouts: {},
      overlay_monitor: null,
      overlay_on_top: true,
      stealth: false,
      display_name: "Copilot",
      show_debug: false,
      last_session_id: null,
      profile: currentProfile(),
      update_mode: previewUpdateMode,
      last_version: null,
      pending_update: null,
    },
    version: previewVersion,
    release: dev ? null : { stage: "stage0", api_url: "http://stage.example.com/v1" },
    dev_token_set: dev,
    account_scope: String(accountRevision),
    signed_in_as: signedIn ? fixtureAccounts[signedIn].email : null,
    signed_in_with: signedIn ? "email" : null,
    ready,
    warnings: [],
    updates: { enabled: !dev, checked_at: Date.now() - 3_600_000 },
    hotkey_review: { invalid: [], conflicts: [] },
  };
}

const never = () => new Promise<never>(() => {});

const savedNotes = new Map<string, string>();

type FixtureNote = { id: string; title: string; body: string; revision: number; updated_at: string };

// The fictional server survives a harness reload, within this browser tab.
function overlayNotes(method: string, path: string, body: unknown) {
  const url = new URL(path, location.origin);
  if (!signedIn) throw "Sign in to access notes (HTTP 401)";
  const accountId = fixtureAccounts[signedIn].id;
  const input = (body ?? {}) as Partial<FixtureNote> & { account_id?: string };
  const expected = input.account_id ?? url.searchParams.get("account_id");
  if (expected && expected !== accountId) throw "Account changed (HTTP 409)";
  const key = `harness.overlayNotes.${accountId}`;
  const notes: FixtureNote[] = JSON.parse(sessionStorage.getItem(key) ?? "[]");
  const id = url.pathname.split("/")[3];
  if (method === "GET") return { account_id: accountId, limit: 30, notes };
  const current = notes.find(note => note.id === (id ?? input.id));
  if (method === "POST" && current) {
    if (input.title === current.title && input.body === current.body) return current;
    throw "Note already exists (HTTP 409)";
  }
  if (method === "POST" && notes.length >= 30) throw "Note limit reached (HTTP 409)";
  if (method !== "POST" && !current) throw "Note not found (HTTP 404)";
  if (current && current.revision !== Number(input.revision ?? url.searchParams.get("revision"))) {
    throw "Note changed (HTTP 409)";
  }
  const others = notes.filter(note => note !== current);
  if (method === "DELETE") {
    sessionStorage.setItem(key, JSON.stringify(others));
    return { deleted: true };
  }
  const note = {
    id: id ?? input.id, title: input.title ?? "", body: input.body ?? "",
    revision: (current?.revision ?? 0) + 1, updated_at: new Date().toISOString(),
  };
  sessionStorage.setItem(key, JSON.stringify([note, ...others]));
  return note;
}

function sessionHistory(path: string) {
  const params = new URL(path, location.origin).searchParams;
  const sessions = empty ? [] : fx.sessions(long);
  if (sessions.length && ["midcall", "stream", "degraded", "reconnecting"].includes(call)) {
    sessions.unshift({ ...sessions[0], id: "live-1", started_at: new Date(usageStartedAt - 90_000).toISOString(), ended_at: null, billed_seconds: 0, status: "live" });
  }
  const active = sessions.filter(s => !s.ended_at).length;
  const counts = { total: sessions.length, active, completed: sessions.length - active };
  const state = params.get("state");
  const kind = params.get("kind");
  const oldest = params.get("order") === "oldest";
  const ordered = sessions
    .filter(s => state === "active" ? !s.ended_at : state === "completed" ? !!s.ended_at : true)
    .filter(s => kind === "work" ? s.mode !== "interview" : kind === "interview" ? s.mode === "interview" : true)
    .sort((a, b) => {
      const byDate = (a.started_at ?? "").localeCompare(b.started_at ?? "") || a.id.localeCompare(b.id);
      return oldest ? byDate : -byDate;
    });
  const cursor = params.get("cursor");
  const before = params.get("before");
  const remaining = cursor ? ordered.slice(ordered.findIndex(s => s.id === cursor) + 1)
    : before ? ordered.filter(s => s.started_at && (oldest ? s.started_at > before : s.started_at < before)) : ordered;
  const page = remaining.slice(0, Number(params.get("limit") ?? 20));
  const next = page.length < remaining.length ? page[page.length - 1] : undefined;
  const applications = fx.applications(long);
  const employers = fx.employers(long);
  return {
    sessions: page.map(s => {
      const job = applications.find(a => a.id === s.job_id);
      const employer = employers.find(e => e.id === s.employer_id);
      return { ...s, job_title: job?.role ?? employer?.title ?? null, company: job?.company ?? employer?.name ?? null };
    }),
    next_before: next?.started_at ?? null,
    next_cursor: next?.id ?? null,
    ...(params.get("include_counts") === "true" && !cursor && !before ? { counts } : {}),
  };
}

type ChatProgress = { onmessage: (event: { type: "status" | "delta"; text: string }) => void };

async function readPreviewTurn(response: Response, progress?: ChatProgress) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("application/x-ndjson")) {
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "Local support is unavailable.");
    return result;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (buffer + (value ?? "")).split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        if (frame.type === "done") return frame;
        if (frame.type === "error") throw new Error(frame.error || "The reply was interrupted.");
        if ((frame.type === "status" || frame.type === "delta") && typeof frame.text === "string") {
          progress?.onmessage({ type: frame.type, text: frame.text });
        }
      }
      if (done) throw new Error("The reply was interrupted.");
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function rest(method: string, path: string, body?: unknown, progress?: ChatProgress): unknown {
  if (/^\/support\/(?:session|greeting|conversations|messages|typing|image)(?:\?|$)/.test(path)) {
    if (q.get("preview") === "support" && q.get("support") !== "fixture") {
      return fetch("/__preview/support/chat", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: progress ? "application/x-ndjson" : "application/json" },
        body: JSON.stringify({ method, path, body }),
      }).then(response => readPreviewTurn(response, progress));
    }
    if (data === "loading") return never();
    if (data === "error") throw new Error("Support is unavailable");
    return fixtureChat(method, path, body, [signedIn, currentProfile()].join("."));
  }
  if (method === "POST" && path === "/support/ask" && q.get("preview") === "support" && q.get("support") !== "fixture") {
    return fetch("/__preview/support/ask", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(`Local support preview (HTTP ${response.status}). ${result.detail}`);
      return result;
    });
  }
  if (data === "loading") return never();
  if (data === "error" && method === "GET" && !path.startsWith("/career-os/connection") && !path.startsWith("/profiles")) {
    throw "The API did not answer: connection refused (HTTP 502)";
  }
  if (method === "POST" && path === "/support/ask") {
    if (data === "error") throw new Error("Support is unavailable");
    const question = String((body as { question: string }).question).trim().toLowerCase();
    const starters: Record<string, string> = {
      "how do i start a session?": "start-session",
      "which session mode should i use?": "session-types",
      "how do credits work?": "credits",
    };
    // The design harness can show real help articles without calling a model.
    const topic = supportGuides.find(g => g.slug === starters[question])
      ?? supportGuides.find(g => g.title.toLowerCase().split(/\W+/).some(term => term.length > 4 && question.includes(term)));
    return topic ? { answer: topic.body, sources: [topic.title] }
      : { answer: "Choose a starter question to try a CoRuby guide in this local preview.", sources: [] };
  }
  const feature = featureRest(method, path, body);
  if (feature !== undefined) return feature;
  const [p] = path.split("?");
  const chatHistory = projectChatRequest(projectChatStore(), method, p, body);
  if (chatHistory !== undefined) return chatHistory;
  if (p === "/personal-ai/oauth/connections" && method === "GET") return { connections: [] };
  const projects = previewProjectsRequest(method, p, body, signedIn);
  if (projects !== undefined) return projects;
  if (p === "/seats" && (call === "assisting" || call === "assistance-left")) {
    return { seats: q.get("seat") === "ended" ? [] : [{ seat_id: "seat-fixture", session_id: "live-1",
      host_name: "James Porter", title: "Product engineer", mode: "interview", status: "admitted",
      capabilities: ["session.view", "note", "voice", "device.view", "device.control"], expires_at: null }] };
  }
  const m = (re: RegExp) => re.exec(p);
  if (p === "/seats" || m(/^\/sessions\/[^/]+\/seats$/)) return { seats: q.get("assistants") === "1" ? [{ seat_id: "seat-fixture", name: "Thomas Hill", email: "thomas@example.com", status: "invited", capabilities: ["session.view", "voice", "note", "device.view", "device.control"] }] : [], voice: false, screen: true };
  if (method === "PUT" && m(/^\/sessions\/([^/]+)\/notes$/)) {
    const id = m(/^\/sessions\/([^/]+)\/notes$/)![1];
    const notes = String((body as { text: string }).text);
    savedNotes.set(id, notes);
    return { notes };
  }
  const profile = currentProfile() ?? "me";
  const remoteOpen = m(/^\/career-os\/applications\/([^/]+)\/open$/);
  if (method === "POST" && remoteOpen) {
    const owner = (body as { user_id?: string | null } | undefined)?.user_id;
    const item = hubRubyApplications().find(row => row.id === decodeURIComponent(remoteOpen[1]) && row.user?.id === owner);
    if (!item?.profile_id) throw "HubRuby application not found (HTTP 404)";
    const app = item.pulled ? applicationDetail(item.profile_id, item.pulled.application_id) : fx.openCareerOsItem(item);
    saveApplication(item.profile_id, app);
    return { ...app, profile_id: item.profile_id };
  }
  if (method === "POST" && p === "/applications") {
    const fields = body as Pick<ApplicationDetail, "company" | "role" | "url" | "source_site" | "stage" | "note" | "jd_text" | "tracker_placement">;
    const now = new Date().toISOString();
    const app: ApplicationDetail = { ...fields, id: crypto.randomUUID(), created_at: now, updated_at: now,
      career_os: null, pack: null, resume: null, versions: [] };
    saveApplication(profile, app);
    return app;
  }
  const localId = m(/^\/applications\/([^/]+)$/)?.[1];
  if (method === "PATCH" && localId) {
    const app = { ...applicationDetail(profile, localId), ...body as Partial<ApplicationDetail>, updated_at: new Date().toISOString() };
    saveApplication(profile, app);
    return app;
  }
  if (method !== "GET") {
    if (m(/^\/employers\/[^/]+\/packs\/\w+$/)) return { mode: "standup", status: "ready", built_at: new Date().toISOString() };
    return {};
  }
  if (p === "/me") return { id: "u1", email: "alex@example.com", display_name: "Alex Rivera", plan: "beta" };
  if (p === "/usage/history") {
    if (!signedIn) throw "Sign in to access credit activity (HTTP 401)";
    const items = [
      { id: "ledger-4", kind: "live_usage", occurred_at: "2026-12-01T16:30:00Z", delta_seconds: -90, mode: "interview" },
      { id: "ledger-3", kind: "live_usage", occurred_at: "2026-11-30T17:00:00Z", delta_seconds: -3600, mode: "meeting" },
      { id: "ledger-2", kind: "live_usage", occurred_at: "2026-11-29T15:30:00Z", delta_seconds: -5400, mode: "standup" },
      { id: "ledger-1", kind: "allocation", occurred_at: "2026-11-28T16:00:00Z", delta_seconds: 18_000, mode: null },
    ];
    return { items: empty ? [] : items, next_cursor: null };
  }
  if (p === "/usage/totals" || p === "/usage/wallet") {
    const sessionId = new URLSearchParams(path.split("?")[1]).get("session_id");
    const seconds = 90 + (["midcall", "stream", "degraded"].includes(call) ? Math.floor((Date.now() - usageStartedAt) / 1000) : 0);
    const totalMinutes = (9000 + seconds) / 60;
    const assignedMinutes = empty ? 0 : 300;
    const remainingMinutes = Math.max(0, assignedMinutes - totalMinutes);
    if (p === "/usage/wallet") {
      if (!signedIn) throw "Sign in to view your wallet (HTTP 401)";
      if (q.get("wallet") !== "paid") return { mode: "legacy", estimated_minutes: remainingMinutes };
      const rubies = empty ? 0 : 30;
      return { mode: "paid", available_rubies: rubies, rubies_per_hour: 20, estimated_minutes: rubies * 60 / 20 };
    }
    return { tracking_only: true, measurement: "connected-v1", as_of: new Date().toISOString(), total_seconds: 9000 + seconds, total_minutes: totalMinutes, assigned_minutes: assignedMinutes, remaining_minutes: remainingMinutes, total_sessions: 4, session_id: sessionId, session_seconds: sessionId ? seconds : null, session_minutes: sessionId ? seconds / 60 : null, last_connected_at: new Date().toISOString() };
  }
  if (p === "/usage") return { period: "October", live_seconds: 9000, live_minutes: empty ? 0 : 150, sessions: empty ? 0 : 4 };
  if (p === "/profiles") {
    if (individualHubLink) return { items: [{ id: "me", name: "Alex Rivera", career_os_user_id: "u1", me: true }], career_os: "user" };
    return empty
      ? { items: [{ id: "me", name: "Alex Rivera", career_os_user_id: null, me: true }], career_os: null }
      : { items: [{ id: "me", name: "Alex Rivera", career_os_user_id: "u1", me: true }, { id: "p2", name: "Jordan Lee", career_os_user_id: "u2", me: false }], career_os: "admin" };
  }
  if (p === "/career-os/connection") {
    if (data === "locked") return { connected: false, available: true, required: true };
    if (empty) return { connected: false, available: true, required: false };
    return { connected: true, available: true, status: "active", user: { id: "u1", name: "Alex Rivera" }, account_type: individualHubLink ? "user" : "admin", connected_at: new Date(Date.now() - 864e6).toISOString() };
  }
  if (p === "/career-os/applications") return hubRubyPage(path);
  if (p === "/applications") return { applications: localApplications(profile) };
  if (p === "/applications/status") return {
    applications: localApplications(profile).map(row => ({ id: row.id, resume_status: row.resume?.status ?? null, pack: row.pack })),
    interviews: !empty && profile === "me" ? fx.interviews(long) : [], resumes: [], documents: [],
  };
  if (localId) return applicationDetail(profile, localId);
  if (p === "/interviews") return { interviews: !empty && profile === "me" ? fx.interviews(long) : [] };
  if (p === "/resumes") return !empty && profile === "me" ? fx.resumes(long) : { base: null, versions: [] };
  if (p === "/sessions") return sessionHistory(path);
  if (p === "/sessions/live") return { sessions: [] };
  if (m(/^\/sessions\/([^/]+)\/replay$/)) return fx.replay(m(/^\/sessions\/([^/]+)\/replay$/)![1]);
  if (m(/^\/sessions\/([^/]+)\/transcript$/)) return { stored: true, segments: fx.replay("x").segments };
  if (m(/^\/sessions\/([^/]+)$/)) return { ...fx.sessionDetail(m(/^\/sessions\/([^/]+)$/)![1]), ...(q.get("summary") === "empty" ? { outputs: { summary: "Interview of about 1 minutes. No questions detected.\n\nThe transcript was not stored for this session, so there is no written summary." }, store_transcript: false } : {}), notes: savedNotes.get(m(/^\/sessions\/([^/]+)$/)![1]) ?? "" };
  if (p === "/employers") return { employers: empty ? [] : fx.employers(long) };
  if (m(/^\/employers\/[^/]+\/logs$/)) return { logs: fx.logs(long), next_before: null };
  if (m(/^\/employers\/[^/]+\/documents$/)) return { documents: fx.companyDocuments() };
  if (m(/^\/employers\/[^/]+\/memory$/)) return { memory: fx.memory(long) };
  if (m(/^\/employers\/[^/]+\/packs$/)) return { packs: [{ mode: "standup", status: "ready" }] };
  if (p === "/proposals") return { proposals: fx.proposals() };
  if (p === "/documents") return { documents: [], digest: null };
  if (p === "/jobs") return { jobs: [] };
  return {};
}

let previewVersion = "0.1.16";
let previewUpdateMode: SettingsView["settings"]["update_mode"] = "auto";
let previewUpdate: UpdateState = q.get("update") === "ready"
  ? { state: "ready", version: "0.1.17", notes: null, auto: true, install_in_s: 110 }
  : q.get("update") === "downloading" ? { state: "downloading", version: "0.1.17", percent: 42 } : { state: "none" };
function setPreviewUpdate(state: UpdateState) {
  previewUpdate = state;
  return emit("copilot://update", state);
}

mockIPC(
  (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (cmd.startsWith("work_connector_")) return projectAccessCommand(cmd, a, signedIn, String(accountRevision));
    const production = productionCommand(cmd, a);
    if (production !== undefined) return production;
    switch (cmd) {
      case "project_chat_groups":
      case "project_chat_list":
      case "project_chat_delete":
      case "project_chat_save": {
        const scope = a.workspaceScope as { accountScope: string; profile: string | null } | undefined;
        if (!scope || scope.accountScope !== String(accountRevision) || scope.profile !== currentProfile()) throw new Error("Workspace changed");
        const action = cmd.slice("project_chat_".length) as "groups" | "list" | "delete" | "save";
        const sessionId = String(a.sessionId ?? "");
        const result = projectChatFixture(projectChatStore(), "local", action, sessionId, a.turn as SavedProjectTurn, Boolean(a.standalone));
        if (action === "save" || action === "delete") void emit("local-project-chat-changed", sessionId);
        return result;
      }
      case "plugin:opener|open_url":
        if (!Object.values(supportResources).some(url => url === a.url)) throw new Error("Unknown support link.");
        window.open(String(a.url), "_blank", "noopener,noreferrer");
        return null;
      case "send_support_report":
        throw new Error("Open the CoRuby desktop app to send error logs from this device.");
      case "plugin:window|inner_size": return { width: 1080, height: 780 };
      case "plugin:window|is_decorated": return true;
      case "plugin:window|set_size":
      case "plugin:window|set_min_size":
      case "plugin:window|set_decorations": return null;
      case "open_main_settings":
        return emit("copilot://open-settings", a.destination === "local-project" ? a.destination : null);
      case "set_profile":
        if (typeof a.profile === "string") sessionStorage.setItem(profileKey(), a.profile);
        else sessionStorage.removeItem(profileKey());
        return null;
      case "get_settings":
        return settingsView();
      case "seat_leave":
      case "seat_join": {
        if (call !== "assisting" && call !== "assistance-left") return null;
        const address = new URL(location.href);
        address.searchParams.set("call", cmd === "seat_leave" ? "assistance-left" : "assisting");
        address.hash = cmd === "seat_leave" ? "" : "overlay";
        location.assign(address.href);
        return null;
      }
      case "set_audio_preference": {
        const preference = a.preference as AudioPreference;
        if (preference.key === "echo_cancellation") audioSettings.echo_cancellation = preference.value;
        else audioSettings[preference.key] = preference.value;
        return emit("copilot://settings");
      }
      case "update_status": return previewUpdate;
      case "check_updates":
        if (["downloading", "ready", "installing"].includes(previewUpdate.state)) return setPreviewUpdate(previewUpdate);
        void setPreviewUpdate({ state: "checking" });
        setTimeout(() => { if (previewUpdate.state === "checking") void setPreviewUpdate({ state: "up_to_date", version: previewVersion, checked_at: Date.now() }); }, 400);
        return null;
      case "install_update": {
        if (previewUpdate.state !== "ready") return null;
        const version = previewUpdate.version;
        void setPreviewUpdate({ state: "installing", version });
        setTimeout(() => {
          previewVersion = version;
          void setPreviewUpdate({ state: "updated", version });
          void emit("copilot://settings");
        }, 900);
        return null;
      }
      case "save_settings": {
        const mode = (a.settings as SettingsView["settings"]).update_mode;
        if (mode === "auto" || mode === "ask") {
          previewUpdateMode = mode;
          if (previewUpdate.state === "ready") void setPreviewUpdate({ ...previewUpdate, auto: mode === "auto", install_in_s: mode === "auto" ? 110 : null });
        }
        return emit("copilot://settings");
      }
      case "native_screen_sources": return [{ id: 1, kind: "monitor", title: "Main display · 1920 × 1080", monitor_id: "\\\\.\\DISPLAY1" }, { id: 2, kind: "window", title: "Project plan — Notepad" }];
      case "list_devices":
        return {
          inputs: [{ id: "mic1", name: "Microphone (Jabra Evolve2 65)", is_default: true }, { id: "mic2", name: "Microphone Array (Realtek Audio)", is_default: false }],
          outputs: [{ id: "out1", name: "Headset Earphone (Jabra Evolve2 65)", is_default: true }, { id: "out2", name: "Speakers (Realtek Audio)", is_default: false }],
        };
      case "snapshot":
        return snapshot();
      case "set_spoken_language":
        setTimeout(() => {
          spokenLanguage = String(a.language);
          void emit("copilot://event", srv({ type: "session.language", spoken_language: spokenLanguage, request_id: String(a.requestId) } as never));
        }, 250);
        return null;
      case "live_status":
        return { running: call !== "none" && call !== "ended", captures_audio: ["midcall", "stream", "degraded", "reconnecting"].includes(call), session_id: "live-1", levels: { them_rms: 0.08, me_rms: 0.02, them_speech: 0.9, me_speech: 0.1, them_underruns: 0, me_underruns: 0 }, stats: null };
      case "window_prefs":
      case "overlay_prefs": return { ...windowPrefs };
      case "set_window_opacity":
      case "set_overlay_opacity": return updateWindowPrefs({ opacity: Number(a.value) });
      case "set_window_on_top":
      case "set_overlay_on_top": return updateWindowPrefs({ on_top: Boolean(a.on) });
      case "set_window_click_through":
      case "set_click_through": return updateWindowPrefs({ click_through: Boolean(a.on) });
      case "api_call": {
        const scope = a.workspaceScope as { accountScope: string; profile: string | null } | undefined;
        if (scope && (scope.accountScope !== String(accountRevision) || scope.profile !== currentProfile())) throw "Workspace changed (HTTP 409)";
        if (String(a.path).startsWith("/work-connectors") && a.accountScope !== undefined && a.accountScope !== String(accountRevision)) throw "Account changed (HTTP 409)";
        if (/^\/me\/overlay-notes(?:[/?]|$)/.test(String(a.path))) {
          if (a.accountScope !== String(accountRevision)) throw "Account changed";
          if (data === "loading") return never();
          if (data === "error") throw "The API did not answer (HTTP 502)";
          return overlayNotes(String(a.method), String(a.path), a.body);
        }
        return rest(String(a.method), String(a.path), a.body, a.supportProgress as ChatProgress | undefined);
      }
      default:
        // Every other command (start, end, hotkeys, feedback…) succeeds and does nothing.
        return null;
    }
  },
  { shouldMockEvents: true },
);

if (call === "assisting") {
  const { installAssistanceFixture } = await import("./assistance");
  await installAssistanceFixture(q.get("screen") ?? "waiting");
}
// Open a local design review directly on the requested production screen.
const preview = q.get("preview");
const destinations = { support: "start", agents: "agents", catalog: "agents", appearance: "settings", tracker: "applications", calendar: "calendar", history: "history", summary: "history" } as const;
if ((signedIn || preview === "support" || preview === "agents") && preview && Object.hasOwn(destinations, preview)) {
  const destination = destinations[preview as keyof typeof destinations];
  const theme = q.get("theme");
  if (theme === "light" || theme === "dark") {
    localStorage.setItem("copilot.theme", theme);
    const address = new URL(location.href);
    address.searchParams.delete("theme");
    history.replaceState(null, "", address);
  }
  const { settings } = settingsView();
  const origin = settings.environment === "cloud" ? settings.cloud_api_url : settings.api_url;
  const scope = JSON.stringify([settings.environment, origin?.replace(/\/+$/, ""), "me"]);
  localStorage.setItem("coruby.sessionTutorial.v1." + scope, "skipped");
  const pageTitles = { start: "Ask XRuby", agents: "Agent catalog", settings: "Appearance", applications: "Tracker", calendar: "Calendar", history: "Session history" };
  document.title = "CoRuby · " + (preview === "agents" ? "My agents" : preview === "summary" ? "Session summary" : pageTitles[destination]);
  let reachedDestination = false;
  const openPreview = new MutationObserver(() => {
    const link = document.querySelector<HTMLButtonElement>(`button[data-destination="${destination}"]`);
    if (!link) return;
    if (link.getAttribute("aria-current") !== "page") {
      if (reachedDestination) openPreview.disconnect();
      else link.click();
      return;
    }
    reachedDestination = true;
    if (preview === "support") {
      const panel = document.querySelector(".support-panel");
      if (panel) {
        if (!signedIn || panel.querySelector(".xruby-composer")) openPreview.disconnect();
        return;
      }
      const footer = document.querySelector(".workspace-version");
      const launcher = footer?.querySelector<HTMLButtonElement>(".support-launcher");
      if (!launcher || !footer?.querySelector(".workspace-version-number")) return;
      if (signedIn && individualHubLink && !document.querySelector(".shell-content:not([hidden]) .rd-setup")) return;
      if (launcher.getAttribute("aria-expanded") === "true") return;
      launcher.click();
      return;
    }
    if (preview === "summary") {
      const review = document.querySelector<HTMLButtonElement>('.history-open-review[aria-label*="Northwind technical"]');
      if (!review) return;
      openPreview.disconnect();
      review.click();
      return;
    }
    if (preview === "catalog") {
      const catalog = [...document.querySelectorAll<HTMLButtonElement>('.agents-workspace [role="tab"]')]
        .find(tab => tab.textContent?.trim() === "Catalog");
      if (!catalog) return;
      catalog.focus();
      catalog.blur();
    }
    openPreview.disconnect();
  });
  if (preview === "support") {
    // Support is portalled to the body and can remount as the authenticated workspace resolves.
    openPreview.observe(document.body, { childList: true, subtree: true, attributeFilter: ["aria-current", "data-state", "hidden"] });
  } else {
    openPreview.observe(document.getElementById("root")!, { childList: true, subtree: true });
  }
}

// The app's own entry, once the fake IPC is in place.
await import("../../../apps/desktop/src/main.tsx");
