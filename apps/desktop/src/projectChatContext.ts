import type { ChatDestination } from "./ProjectChatStorage";
import type { ChatTurn } from "./projectChatSession";
import type { WorkQuestionOptions } from "./workConnector";

type Exchange = NonNullable<WorkQuestionOptions["history"]>[number];
type ConversationContext = Pick<WorkQuestionOptions, "parent_id" | "history" | "context_summary">;

const recentTurns = 3;
const summaryLimit = 2400;

// These paths belong to the project on the agent's computer.
export function fileReferences(answer: string) {
  return [...new Set(answer.match(/(?:[\w@.+-]+\/)*[\w@+-]+(?:\.[\w-]+)+(?:#L|:)\d+(?:-(?:L)?\d+)?\b/g) ?? [])];
}

function excerpt(text: string, limit: number) {
  const normalized = text.trim().replace(/\s+/gu, " ");
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  const prefix = chars.slice(0, limit - 1).join("");
  const lastSpace = prefix.lastIndexOf(" ");
  return (lastSpace > prefix.length * 0.75 ? prefix.slice(0, lastSpace) : prefix) + "…";
}

function compactExchange({ question, answer }: Exchange) {
  const lead = excerpt(answer, 260);
  const source = fileReferences(answer).find(ref => !lead.includes(ref) && Array.from(ref).length <= 120);
  return "Asked: " + excerpt(question, 120) + " | Answer: " + lead + (source ? " | Source: " + source : "");
}

// Keep the original topic and the most recent older exchanges. Each note is a
// single line of quotations. Never re-summarize an earlier note or split it.
function appendToSummary(previous: string | undefined, evicted: Exchange[]) {
  const notes = previous ? previous.split("\n").filter(Boolean) : [];
  notes.push(...evicted.map(compactExchange));
  let size = notes.reduce((total, note) => total + Array.from(note).length + 1, -1);
  while (size > summaryLimit && notes.length > 1) {
    const [removed] = notes.splice(1, 1);
    size -= Array.from(removed).length + 1;
  }
  return notes.join("\n");
}

// Walk only this branch. A long answer can cite its source beyond the transport's
// 1,500-character recent-answer limit. Compact the original when it is available.
function oldestRecentExchange(parent: ChatTurn, project: readonly ChatTurn[], destination: ChatDestination) {
  let turn: ChatTurn | undefined = parent;
  for (let i = 0; i < recentTurns; i++) {
    const id: string | undefined = turn.options?.parent_id;
    turn = id ? project.find(candidate => candidate.jobId === id
      && candidate.connector.id === parent.connector.id && !!candidate.connector.local === !!parent.connector.local) : undefined;
    if (!turn || turn.response?.status !== "completed" || (destination === "server" && turn.destination !== "server")) return;
  }
  if (turn.response?.answer) return { question: turn.question, answer: turn.response.answer };
}

export function followupContext(parent: ChatTurn, destination: ChatDestination, project: readonly ChatTurn[] = []): ConversationContext {
  const answer = parent.response?.answer;
  if (parent.error || parent.response?.status !== "completed" || !answer?.trim()
      || (destination === "server" && parent.destination !== "server")) return {};

  const exchanges = [...(parent.options?.history ?? []), {
    question: Array.from(parent.question).slice(0, 500).join(""),
    answer: Array.from(answer).slice(0, 1500).join(""),
  }];
  const evicted = exchanges.length > recentTurns ? [oldestRecentExchange(parent, project, destination) ?? exchanges[0]] : [];
  const summary = appendToSummary(parent.options?.context_summary, evicted);
  return {
    parent_id: parent.jobId,
    history: exchanges.slice(-recentTurns),
    ...(summary && { context_summary: summary }),
  };
}
