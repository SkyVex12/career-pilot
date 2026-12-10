import { rest, type SupportChatMessage, type SupportHistory, type WorkspaceRequestScope } from "./api";
import { type DraftImage } from "./supportImages";

export type SupportDelivery = {
  id: string;
  text: string;
  image: DraftImage | null;
  replyTo: string;
  error?: string;
};
const emptyHistory: SupportHistory = { conversationId: null, messages: [], tickets: [], nextCursor: null };

export function supportFailure(error: unknown, fallback: string) {
  const message = String(error);
  if (/401|not signed in/i.test(message)) return "Sign in again to continue chatting.";
  if (/429|rate limit/i.test(message)) return "Please wait a moment before trying again.";
  if (/\b50[234]\b|Ask XRuby is temporarily unavailable/i.test(message)) return "Ask XRuby is temporarily unavailable.";
  return fallback;
}

function mergeById<T extends { id: string }>(earlier: T[], later: T[]) {
  return [...new Map([...earlier, ...later].map(item => [item.id, item])).values()];
}

export function displaySupportText(text: string, previous?: SupportChatMessage) {
  const codes = /(?<![\w@])\d(?:[ -]?\d){5}(?![\w@])/g;
  if (/^(?:\d[ -]?){5}\d$/.test(text.trim()) || /\b(?:code|otp|one.time password|verification pin)\b/i.test(text) ||
      /\b(?:verification|six-digit) code\b/i.test(previous?.text ?? "")) return text.replace(codes, "[verification code hidden]");
  return text;
}

// Each open thread owns its outbox so a tab switch cannot redirect a queued message.
export class SupportThread {
  private listeners = new Set<() => void>();
  private sending = false;
  private reading = false;
  private revision = 0;
  private disposed = false;
  private imageRevision = 0;
  private state = {
    history: emptyHistory, ready: false, older: false, problem: "", reconnecting: false,
    staffTyping: "", draft: "", image: null as DraftImage | null, preparing: false,
    queue: [] as SupportDelivery[], partial: "", activity: "", composingError: "",
  };

  constructor(readonly scope: WorkspaceRequestScope, id?: string, initial?: SupportHistory) {
    this.state = { ...this.state, history: initial ?? { ...emptyHistory, conversationId: id ?? null }, ready: !!initial };
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private change(update: Partial<typeof this.state>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener();
  }
  dispose() { this.disposed = true; this.listeners.clear(); }
  setDraft = (draft: string) => this.change({ draft });
  async stage(files: File[]) {
    const token = ++this.imageRevision;
    this.change({ composingError: "", preparing: true });
    try {
      if (files.length !== 1) throw new Error("Attach one image per message.");
      const { prepareSupportImage } = await import("./supportImages");
      const image = await prepareSupportImage(files[0]);
      if (token === this.imageRevision) this.change({ image });
    } catch (reason) {
      if (token === this.imageRevision) this.change({ composingError: reason instanceof Error ? reason.message : "Couldn’t open this image." });
    } finally { if (token === this.imageRevision) this.change({ preparing: false }); }
  }
  removeImage() { this.imageRevision++; this.change({ image: null, preparing: false, composingError: "" }); }

  async refresh() {
    if (this.reading || this.disposed) return false;
    const version = this.revision;
    this.reading = true;
    try {
      const current = this.state.history;
      const page = await rest.supportSession(this.scope, current.conversationId ?? undefined);
      if (version !== this.revision || this.disposed) return false;
      if (!page || !Array.isArray(page.messages) || !Array.isArray(page.tickets)) throw new Error("Invalid conversation");
      const overlap = page.messages.length ? current.messages.findIndex(m => m.id === page.messages[0].id) : -1;
      const history = page.nextCursor && overlap >= 0 ? {
        ...page, messages: [...current.messages.slice(0, overlap), ...page.messages],
        nextCursor: current.nextCursor, tickets: mergeById(current.tickets, page.tickets),
      } : page;
      const queue = this.state.queue;
      const recovered = !!queue[0]?.error && history.messages.some(m => m.id === queue[0].id + "-user");
      this.change({ history, ready: true, reconnecting: false, problem: "", staffTyping: history.staffTyping || "",
        ...(recovered && { queue: queue.slice(1) }) });
      if (recovered) void this.deliver();
      return true;
    } catch (error) {
      this.change(this.state.ready ? { reconnecting: true } : { problem: supportFailure(error, "Couldn’t open your conversation.") });
      return false;
    } finally { this.reading = false; }
  }

  async loadOlder() {
    const { history, older } = this.state;
    if (!history.nextCursor || !history.conversationId || older) return;
    this.change({ older: true, problem: "" });
    try {
      const page = await rest.supportSession(this.scope, history.conversationId, history.nextCursor);
      this.revision++;
      const latest = this.state.history;
      this.change({ history: { ...latest, messages: mergeById(page.messages, latest.messages),
        tickets: mergeById(page.tickets, latest.tickets), nextCursor: page.nextCursor } });
    } catch (error) {
      this.change({ problem: supportFailure(error, "Couldn’t load earlier messages. Try again.") });
    } finally { this.change({ older: false }); }
  }

  // Presence is cheap to poll and also detects a staff member joining a bot chat.
  watch() {
    let active = true;
    let busy = false;
    let timer: number | undefined;
    let lastFullRead = 0;
    let lastPresenceUpdate: string | null | undefined;
    let watchedId = this.state.history.conversationId;
    let watchedHandoff = this.state.history.handoff;
    let failures = 0;
    const update = async (full = false) => {
      if (!active || busy || document.hidden) return;
      window.clearTimeout(timer);
      busy = true;
      try {
        const history = this.state.history;
        if (full || !history.conversationId || Date.now() - lastFullRead > 30000) {
          if (await this.refresh()) lastFullRead = Date.now();
        } else {
          const presence = await rest.supportPresence(this.scope, history.conversationId);
          if (!active) return;
          this.change({ staffTyping: presence.staffTyping || "", reconnecting: false });
          if ((presence.handoff ?? "bot") !== (history.handoff ?? "bot") || presence.updatedAt !== lastPresenceUpdate) {
            if (await this.refresh()) {
              lastPresenceUpdate = presence.updatedAt;
              lastFullRead = Date.now();
            }
          }
        }
        failures = 0;
      } catch {
        failures++;
        if (active) this.change({ reconnecting: true, staffTyping: "" });
      } finally {
        busy = false;
        if (active && !document.hidden) {
          const delay = this.state.history.conversationId ? (this.state.history.handoff === "bot" ? 4000 : 1800) : 30000;
          timer = window.setTimeout(() => void update(), Math.min(60000, delay * 2 ** Math.min(3, failures)));
        }
      }
    };
    const resume = () => { if (!document.hidden) void update(true); };
    const unsubscribe = this.subscribe(() => {
      const { conversationId, handoff } = this.state.history;
      if (conversationId === watchedId && handoff === watchedHandoff) return;
      watchedId = conversationId;
      watchedHandoff = handoff;
      // The first send can create the thread while the empty chat has a long polling interval.
      queueMicrotask(() => { if (active && !busy) void update(); });
    });
    void update(true);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      active = false;
      unsubscribe();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }

  send(text: string, attachDraftImage = true) {
    const { ready, preparing, draft, queue } = this.state;
    const image = attachDraftImage ? this.state.image : null;
    const question = text.trim();
    if (!ready || preparing || (!question && !image) || question.length > 2000) return;
    // A queued confirmation applies to the prompt the user actually saw.
    const replyTo = [...this.state.history.messages].reverse().find(m => m.role === "assistant")?.id ?? "initial";
    this.change({ draft: draft.trim() === question ? "" : draft, ...(attachDraftImage && { image: null }), composingError: "",
      queue: [...queue, { id: crypto.randomUUID(), text: question, image, replyTo }] });
    void this.deliver();
  }
  retry() {
    const [first, ...rest] = this.state.queue;
    if (!first?.error) return;
    this.change({ queue: [{ ...first, error: undefined }, ...rest] });
    void this.deliver();
  }
  dismissFailed() {
    if (!this.state.queue[0]?.error) return;
    this.change({ queue: this.state.queue.slice(1) });
    void this.deliver();
  }
  private async deliver() {
    if (this.sending || this.disposed) return;
    this.sending = true;
    try {
      while (!this.disposed) {
        const item = this.state.queue[0];
        if (!item || item.error) return;
        const history = this.state.history;
        try {
          const reply = await rest.sendSupportMessage(this.scope, {
            ...(history.conversationId && { conversationId: history.conversationId }),
            requestId: item.id, text: item.text, replyTo: item.replyTo, ...(item.image && { image: item.image.upload }),
          }, event => {
            if (this.state.queue[0]?.id === item.id) this.change(event.type === "delta"
              ? { partial: this.state.partial + event.text } : { activity: event.text });
          });
          if (!reply?.conversationId || !Array.isArray(reply.messages)) throw new Error("Invalid reply");
          this.revision++;
          const latest = this.state.history;
          const alreadyRead = reply.messages.some(message => latest.messages.some(m => m.id === message.id));
          this.change({ history: { ...latest, conversationId: reply.conversationId,
            handoff: alreadyRead ? latest.handoff : reply.handoff ?? latest.handoff,
            messages: mergeById(latest.messages, reply.messages),
            tickets: mergeById(latest.tickets, [...(reply.tickets ?? []), ...(reply.ticket ? [reply.ticket] : [])]) },
            queue: this.state.queue.slice(1), partial: "", activity: "" });
        } catch (error) {
          this.change({ queue: [{ ...item, error: supportFailure(error, "Delivery couldn’t be confirmed.") }, ...this.state.queue.slice(1)],
            partial: "", activity: "" });
          void this.refresh();
          return;
        }
      }
    } finally { this.sending = false; }
  }
}
