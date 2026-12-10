import { recordUiFailure } from "./diagnosticEvents";
import { followupContext } from "./projectChatContext";
import type { ChatDestination } from "./ProjectChatStorage";
import type { ProjectAIOptions, WorkApproval, WorkConnector, WorkQuestion, WorkQuestionOptions } from "./workConnector";

interface Version {
  revision: number;
  writer: string;
}

export interface ChatTurn extends Version {
  key: string;
  threadId?: string;
  sourceQuestionId?: string;
  jobId: string;
  question: string;
  connector: WorkConnector;
  source: "meeting" | "user";
  destination?: ChatDestination;
  options?: WorkQuestionOptions;
  waitingForTurn?: string;
  hasMeetingContext?: true;
  owner: string;
  started: number;
  attempt: number;
  response?: WorkQuestion;
  rateLimitsObservedAt?: number;
  error?: string;
}

interface Preferences extends Version {
  project: string;
  agents?: Record<string, string>;
  projectLocal?: boolean;
  automatic: boolean;
  automaticOwner: string;
  options: ProjectAIOptions | null;
}

interface Snapshot {
  preferences: Preferences;
  turns: ChatTurn[];
  threads: Record<string, Version & { id: string }>;
  meetingReads: string[];
}

type Update = Partial<Snapshot> & { meetingContexts?: Record<string, string> };
type Message =
  | { kind: "hello" | "present" | "leaving"; sender: string }
  | { kind: "update"; sender: string; value: Update; recipient?: string };

const newer = (a: Version, b: Version) =>
  a.revision > b.revision || (a.revision === b.revision && a.writer > b.writer);

export const projectChatRoute = (id: string, local: boolean) => JSON.stringify([id, local]);

const workToolKey = (connector: WorkConnector, read: WorkApproval, agentId?: string) =>
  JSON.stringify([connector.id, !!connector.local, connector.agent, agentId ?? null, read.grant_scope ?? null, read.server, read.tool]);

export const pendingTurn = (t: ChatTurn) =>
  !t.error && (!t.response || t.response.status === "queued" || t.response.status === "running");

/** Meeting windows exchange in-memory snapshots. The relay's question UUID stays
 * stable across an uncertain POST or a handoff when the sending window closes. */
export function createProjectChat(accountScope?: string, sessionId?: string, profile: string | null = null, record?: (turn: ChatTurn) => void) {
  const peer: string = crypto.randomUUID();
  let channel: BroadcastChannel | undefined;
  let clock = 0;
  let snapshot: Snapshot = {
    preferences: { project: "", automatic: false, automaticOwner: "", options: null, revision: 0, writer: "" },
    turns: [],
    threads: {},
    meetingReads: [],
  };
  const listeners = new Set<() => void>();
  const peers = new Map<string, number>();
  // Retain each frozen request for retry or window handoff. Streaming updates and the
  // History writer only receive the small turn, never another copy of the discussion.
  const meetingContexts = new Map<string, string>();
  const stamp = () => ({ revision: ++clock, writer: peer });
  const send = (message: Message) => channel?.postMessage(message);

  function merge(value: Update) {
    let { preferences, turns, threads, meetingReads } = snapshot;
    if (sessionId && value.meetingReads?.some(key => !meetingReads.includes(key))) {
      meetingReads = [...new Set([...meetingReads, ...value.meetingReads])];
    }
    if (value.preferences && newer(value.preferences, preferences)) {
      preferences = value.preferences;
      if (preferences.automaticOwner && preferences.automaticOwner !== peer && !peers.has(preferences.automaticOwner)) peers.set(preferences.automaticOwner, Date.now());
      clock = Math.max(clock, preferences.revision);
    }
    if (value.turns?.length) {
      const merged = new Map(turns.map(t => [t.key, t]));
      let changed = false;
      for (const turn of value.turns) {
        const old = merged.get(turn.key);
        const context = value.meetingContexts?.[turn.key];
        if (context && turn.hasMeetingContext && !meetingContexts.has(turn.key) && old?.response?.status !== "completed") {
          meetingContexts.set(turn.key, context);
        }
        if (old && !newer(turn, old)) continue;
        if (turn.response?.status === "completed") meetingContexts.delete(turn.key);
        clock = Math.max(clock, turn.revision);
        merged.set(turn.key, turn);
        if (turn.owner !== peer && !peers.has(turn.owner)) peers.set(turn.owner, Date.now());
        changed = true;
      }
      if (changed) turns = [...merged.values()].sort((a, b) => a.started - b.started || a.key.localeCompare(b.key));
    }
    for (const [route, next] of Object.entries(value.threads ?? {})) {
      if (threads[route] && !newer(next, threads[route])) continue;
      threads = { ...threads, [route]: next };
      clock = Math.max(clock, next.revision);
    }
    if (preferences !== snapshot.preferences || turns !== snapshot.turns || threads !== snapshot.threads || meetingReads !== snapshot.meetingReads) {
      snapshot = { preferences, turns, threads, meetingReads };
      for (const notify of listeners) notify();
    }
  }

  function publish(value: Update) {
    merge(value);
    send({ kind: "update", sender: peer, value });
    for (const turn of value.turns ?? []) if (turn.owner === peer) record?.(turn);
  }

  function changeTurn(key: string, update: Partial<ChatTurn>) {
    const old = snapshot.turns.find(t => t.key === key);
    if (old) publish({ turns: [{ ...old, ...update, ...stamp() }] });
  }

  function takeOver(departed: string) {
    if (snapshot.preferences.automatic && snapshot.preferences.automaticOwner === departed) {
      publish({ preferences: { ...snapshot.preferences, automaticOwner: peer, ...stamp() } });
    }
    for (const turn of snapshot.turns) {
      if (turn.owner === departed && pendingTurn(turn)) changeTurn(turn.key, { owner: peer });
    }
  }

  function connect() {
    if (!accountScope || !sessionId || typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel("coruby-project-chat:" + JSON.stringify([accountScope, profile, sessionId]));
    channel.onmessage = ({ data }: MessageEvent<Message>) => {
      if (!data || data.sender === peer) return;
      peers.set(data.sender, Date.now());
      if (data.kind === "hello") {
        send({ kind: "update", sender: peer, recipient: data.sender, value: {
          ...snapshot, meetingContexts: Object.fromEntries(meetingContexts),
        } });
      } else if (data.kind === "leaving") {
        peers.delete(data.sender);
        takeOver(data.sender);
      } else if (data.kind === "update" && (!data.recipient || data.recipient === peer)) {
        merge(data.value);
      }
    };
    send({ kind: "hello", sender: peer });
    const heartbeat = setInterval(() => {
      if (!snapshot.preferences.automatic && !snapshot.turns.some(pendingTurn)) return;
      send({ kind: "present", sender: peer });
      for (const [id, lastSeen] of peers) {
        if (Date.now() - lastSeen > 12_000) {
          peers.delete(id);
          takeOver(id);
        }
      }
    }, 4_000);
    const leave = () => send({ kind: "leaving", sender: peer });
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      clearInterval(heartbeat);
      leave();
      channel?.close();
      channel = undefined;
    };
  }

  function add(input: Pick<ChatTurn, "jobId" | "question" | "connector" | "source" | "options" | "destination" | "waitingForTurn">) {
    const prefix = input.connector.id + "/";
    const original = prefix + input.jobId;
    const earlier = snapshot.turns.find(t => t.connector.id === input.connector.id && !!t.connector.local === !!input.connector.local
      && (t.key === original || t.sourceQuestionId === input.jobId));
    if (earlier) return earlier.key;
    // An explicit send over a different connection has its own delivery and History ID.
    const id = snapshot.turns.some(t => t.key === original) ? crypto.randomUUID() : input.jobId;
    const key = prefix + id;
    const route = projectChatRoute(input.connector.id, !!input.connector.local);
    const { meeting_context, ...options } = input.options ?? {};
    publish({
      turns: [{
        ...input, options: input.options && options, hasMeetingContext: meeting_context ? true : undefined,
        key, threadId: snapshot.threads[route]?.id, jobId: id, sourceQuestionId: input.jobId,
        started: Date.now(), owner: peer, attempt: 0, ...stamp(),
      }],
      ...(meeting_context && { meetingContexts: { [key]: meeting_context } }),
    });
    return key;
  }

  return {
    peer, connect, add,
    prepareFollowup(turn: ChatTurn) {
      if (!turn.waitingForTurn || turn.owner !== peer || !pendingTurn(turn)) return;
      const parent = snapshot.turns.find(candidate => candidate.key === turn.waitingForTurn);
      if (parent && pendingTurn(parent)) return;
      const context = parent && followupContext(parent, turn.destination ?? "local", snapshot.turns);
      if (context?.parent_id) {
        changeTurn(turn.key, { waitingForTurn: undefined, options: { ...turn.options, ...context } });
      } else {
        changeTurn(turn.key, { error: "The previous answer is unavailable for this follow-up." });
      }
    },
    deliveryOptions(turn: ChatTurn): WorkQuestionOptions | undefined {
      if (!turn.hasMeetingContext) return turn.options;
      const context = meetingContexts.get(turn.key);
      if (!context) throw new Error("This window lost the meeting discussion for this question. Send it again from the live meeting.");
      return { ...turn.options, meeting_context: context };
    },
    rememberMeetingRead(connector: WorkConnector, read: WorkApproval, agentId?: string) {
      if (sessionId) publish({ meetingReads: [workToolKey(connector, read, agentId)] });
    },
    allowsMeetingRead(connector: WorkConnector, read: WorkApproval, agentId?: string) {
      return !!sessionId && snapshot.meetingReads.includes(workToolKey(connector, read, agentId));
    },
    startNewThread(route: string) {
      publish({ threads: { [route]: { id: crypto.randomUUID(), ...stamp() } } });
    },
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    setPreferences(changes: Partial<Pick<Preferences, "project" | "projectLocal" | "agents" | "options" | "automatic">>) {
      const previous = snapshot.preferences;
      const automaticOwner = changes.automatic === undefined ? previous.automaticOwner : changes.automatic ? peer : "";
      publish({ preferences: { ...previous, ...changes, automaticOwner, ...stamp() } });
    },
    received(key: string, jobId: string, response: WorkQuestion) {
      const turn = snapshot.turns.find(t => t.key === key);
      if (turn?.owner !== peer || turn.jobId !== jobId) return;
      const prev = turn.response;
      // A terminal relay failure carries the error only. Keep text this window
      // already received for the same attempt, including after an owner handoff.
      if (response.status === "failed" && !response.partial_answer && prev?.partial_answer) {
        response = { ...response, partial_answer: prev.partial_answer };
      }
      if (prev && prev.status === response.status && prev.revision === response.revision && prev.partial_answer === response.partial_answer
          && prev.answer === response.answer && prev.error === response.error && prev.model === response.model && prev.effort === response.effort
          && prev.pending_approval?.approval_id === response.pending_approval?.approval_id
          && JSON.stringify(prev.usage) === JSON.stringify(response.usage)) return;
      if (!turn.connector.local && response.status !== prev?.status &&
          (response.status === "failed" || response.status === "expired")) recordUiFailure("agent_error");
      const rateLimitsObservedAt = response.usage?.rate_limits?.length
        && JSON.stringify(prev?.usage?.rate_limits) !== JSON.stringify(response.usage.rate_limits)
        ? Date.now() : turn.rateLimitsObservedAt;
      changeTurn(key, { response, rateLimitsObservedAt, error: undefined });
    },
    failed(key: string, jobId: string, error: string) {
      const turn = snapshot.turns.find(t => t.key === key);
      if (turn?.owner !== peer || turn.jobId !== jobId) return;
      if (!turn.connector.local && !turn.error) recordUiFailure("agent_error");
      changeTurn(key, { error });
    },
    retry(turn: ChatTurn) {
      const terminal = turn.response?.status === "expired" || turn.response?.status === "failed";
      changeTurn(turn.key, {
        jobId: terminal ? crypto.randomUUID() : turn.jobId,
        response: terminal ? undefined : turn.response, error: undefined,
        attempt: turn.attempt + 1, owner: peer,
      });
    },
  };
}

export type ProjectChatStore = ReturnType<typeof createProjectChat>;
