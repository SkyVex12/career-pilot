import type { LocalChatGroup, SavedProjectTurn } from "../../../apps/desktop/src/localProjectChat";

type Destination = "local" | "server";
type Chat = { sessionId: string; standalone: boolean; turns: SavedProjectTurn[] };
type Storage = { account: string | null; profile: string | null; scenario: string };

function exampleChat(id: string, project: string, question: string, answer: string, agent: string, date: string): Chat {
  return { sessionId: id, standalone: true, turns: [{ connectorId: "demo-" + project, turnId: id + "-question",
    jobId: id + "-job", attempt: 1, revision: 1, writer: "preview", startedAt: Date.parse(date),
    source: "user", agent, project, question, status: "completed", answer }] };
}

function initialChats(destination: Destination): Chat[] {
  if (destination === "server") return [exampleChat("studio-release", "Release dashboard", "How do we verify a release?",
    "Use the smoke checks listed in release-checks.md before promoting the build.", "OpenCode", "2026-12-08T14:00:00Z")];
  return [
    exampleChat("inventory-count", "Inventory service", "Which file lists the sample stock levels?",
      "stock.json contains the example stock levels for the inventory service.", "Codex", "2026-12-07T16:30:00Z"),
    exampleChat("billing-invoice", "Billing portal", "Where are the example invoices?",
      "The Billing portal keeps its example invoices in invoices.json.", "OpenCode", "2026-12-08T17:00:00Z"),
  ];
}

export function projectChatFixture(store: Storage, destination: Destination, action: "groups" | "list" | "delete" | "save",
  sessionId = "", turn?: SavedProjectTurn, standalone = true) {
  if (!store.account) throw new Error("Sign in to access project chats.");
  const key = "harness.projectChats." + JSON.stringify([store.account, store.profile, store.scenario, destination]);
  const saved = sessionStorage.getItem(key);
  let chats: Chat[] = saved !== null ? JSON.parse(saved) :
    store.account === "alex" && !store.profile && store.scenario !== "empty" ? initialChats(destination) : [];
  if (action === "groups") return chats.filter(chat => chat.turns.length).map(({ sessionId, standalone, turns }): LocalChatGroup => {
    const [first] = turns;
    return { sessionId, standalone, project: first.project, question: first.question, startedAt: first.startedAt,
      updatedAt: turns[turns.length - 1].startedAt, count: turns.length };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
  const chat = chats.find(item => item.sessionId === sessionId);
  if (action === "list") return chat?.turns ?? [];
  if (action === "delete") chats = chats.filter(item => item.sessionId !== sessionId);
  else if (turn && sessionId) {
    const current: Chat = chat ?? { sessionId, standalone, turns: [] };
    const index = current.turns.findIndex(item => item.connectorId === turn.connectorId && item.turnId === turn.turnId);
    const previous = current.turns[index];
    if (previous && (previous.attempt > turn.attempt || previous.attempt === turn.attempt && previous.revision > turn.revision)) return null;
    if (index < 0) current.turns.push(turn); else current.turns[index] = turn;
    current.turns.sort((a, b) => a.startedAt - b.startedAt);
    if (!chat) chats.push(current);
  }
  sessionStorage.setItem(key, JSON.stringify(chats));
  return null;
}

export function projectChatRequest(store: Storage, method: string, path: string, body: unknown) {
  const [, route, id, subroute] = path.split("/");
  if (route !== "project-chat-history") return undefined;
  if (method === "GET" && !id) return { groups: projectChatFixture(store, "server", "groups") };
  const sessionId = decodeURIComponent(id ?? "");
  if (method === "GET" && !subroute) return { turns: projectChatFixture(store, "server", "list", sessionId) };
  if (method === "DELETE" && !subroute) return projectChatFixture(store, "server", "delete", sessionId);
  if (method === "PUT" && subroute === "turns") {
    const value = body as { turn: SavedProjectTurn; standalone: boolean };
    return projectChatFixture(store, "server", "save", sessionId, value.turn, value.standalone);
  }
  return undefined;
}
