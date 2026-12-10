import guides from "../../../apps/api/src/copilot_api/support_articles.json";

type Image = { data: string; mimeType: string };
type Message = {
  id: string; role: "user" | "assistant" | "system"; text: string;
  image?: { id: string; mimeType: string; width: number; height: number };
};
type Thread = { id: string; updatedAt: string; messages: Message[]; waiting: boolean };
type Input = { conversationId?: string; text?: string; requestId?: string; image?: Image };
type State = { threads: Thread[]; images: Record<string, string> };

function history(thread?: Thread) {
  return { conversationId: thread?.id ?? null, messages: thread?.messages ?? [], tickets: [],
    handoff: thread?.waiting ? "waiting" : "bot", nextCursor: null };
}

export function fixtureChat(method: string, path: string, body: unknown, scope: string) {
  const key = "harness.supportChat.v1." + scope;
  const state: State = JSON.parse(sessionStorage.getItem(key) || '{"threads":[],"images":{}}');
  const url = new URL(path, location.origin);
  const input = (body ?? {}) as Input;
  const id = url.searchParams.get("conversationId") ?? input.conversationId;
  let thread = id ? state.threads.find(row => row.id === id) : state.threads[0];
  const save = () => sessionStorage.setItem(key, JSON.stringify(state));
  if (url.pathname === "/support/greeting") return { hasChatted: state.threads.some(t => t.messages.length) };
  if (url.pathname === "/support/image") return { dataUrl: state.images[url.searchParams.get("id") ?? ""] };
  if (url.pathname === "/support/typing") return method === "GET"
    ? { staffTyping: null, updatedAt: thread?.updatedAt ?? null, handoff: thread?.waiting ? "waiting" : "bot" } : { ok: true };
  if (url.pathname === "/support/session") return history(thread);
  if (url.pathname === "/support/conversations" && method === "GET") {
    return { conversations: state.threads.map(t => ({ id: t.id, updatedAt: t.updatedAt,
      title: t.messages[0]?.text || "New chat", preview: t.messages.at(-1)?.text || "" })), nextCursor: null };
  }
  if (!thread) {
    thread = { id: id || crypto.randomUUID(), updatedAt: new Date().toISOString(), messages: [], waiting: false };
    state.threads.unshift(thread);
  }
  if (url.pathname === "/support/conversations") {
    save();
    return history(thread);
  }
  const requestId = input.requestId ?? crypto.randomUUID();
  const existing = thread.messages.findIndex(message => message.id === requestId);
  if (existing >= 0) return { ...history(thread), messages: thread.messages.slice(existing, existing + 2) };
  const question = (input.text ?? "").trim();
  const user: Message = { id: requestId, role: "user", text: question };
  if (input.image) {
    const imageId = crypto.randomUUID();
    state.images[imageId] = "data:" + input.image.mimeType + ";base64," + input.image.data;
    user.image = { id: imageId, mimeType: input.image.mimeType, width: 1, height: 1 };
  }
  const topics = question.toLowerCase();
  const guide = guides.find(g => g.slug === (/credit/.test(topics) ? "credits" : /type|mode/.test(topics) ? "session-types" : "start-session"));
  const waiting = /(?:speak|talk|connect).*?(?:person|human|agent)|(?:human|live) support/i.test(question);
  const messages: Message[] = [user];
  if (waiting && !thread.waiting) {
    messages.push({ id: crypto.randomUUID(), role: "system", text: "You asked to speak to XRuby support." });
    thread.waiting = true;
  } else if (!thread.waiting) {
    messages.push({ id: crypto.randomUUID(), role: "assistant", text: guide?.body ?? "Choose a CoRuby help topic." });
  }
  thread.messages.push(...messages);
  thread.updatedAt = new Date().toISOString();
  save();
  return { ...history(thread), messages };
}
