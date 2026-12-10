import { useEffect, useState } from "react";
import { activeReset, limitTime } from "./ProjectChatUsage";
import type { ChatTurn } from "./projectChatSession";
import { Icon, type IconName } from "./ui/Icon";
import { projectAIAgentLabel, type WorkRateLimit } from "./workConnector";

interface ChatFailure {
  summary: string;
  title: string;
  detail: string;
  icon: IconName;
  usage?: boolean;
  action?: "edit" | "refresh";
}

function relayFailure(message: string): ChatFailure {
  const detail = message.replace(/ \(HTTP \d{3}\)$/, "");
  switch (detail) {
    case "Choose a model available for this project's AI provider.":
    case "Choose an available reasoning effort.":
    case "This agent uses its own model and reasoning settings.":
      return { summary: detail, title: "Model setting unavailable",
        detail: "Adjust the settings in the composer and send the question again.", icon: "sliders", action: "edit" };
    case "Update CoRuby on the work laptop to choose a model or effort.":
    case "Update CoRuby on the work laptop to continue a conversation.":
      return { summary: detail, title: "Work laptop update needed",
        detail: "Install the update on that computer, then retry this question.", icon: "monitor" };
    case "This computer already has eight questions waiting.":
      return { summary: detail, title: "Queue full",
        detail: "Retry after one of the pending questions finishes.", icon: "clock" };
    case "This project connection changed. Open the current project and try again.":
      return { summary: detail, title: "Project selection changed",
        detail: "Refresh your projects and choose the folder for this account.", icon: "monitor", action: "refresh" };
    case "The previous answer is no longer available on this computer.":
    case "This question ID is already in use on this computer.":
    case "This local project question is no longer available.":
      return { summary: detail, title: "Start a new question",
        detail: "Open the question in the composer and send it again.", icon: "restore", action: "edit" };
    case "The previous answer is unavailable for this follow-up.":
      return { summary: detail, title: "Follow-up paused",
        detail: "Retry the previous answer, then retry this follow-up.", icon: "restore" };
    case "this work connector already has eight pending questions":
      return { summary: "The work laptop already has eight questions in its queue.", title: "Queue full",
        detail: "Retry after one of the pending questions finishes.", icon: "clock" };
    case "work connector not found":
      return { summary: "This paired work laptop is no longer available.", title: "Connection unavailable",
        detail: "Refresh your connections to choose an available project.", icon: "monitor", action: "refresh" };
    case "previous completed question not found":
    case "question not found":
    case "this question ID is already in use":
      return { summary: "This question can no longer be continued.", title: "Start a new question",
        detail: "Open the question in the composer and send it again.", icon: "restore", action: "edit" };
    case "the API rejected the token; check it in Settings":
      return { summary: "CoRuby needs you to sign in again.", title: "CoRuby sign-in required",
        detail: "Sign in on this computer, then retry this question.", icon: "user" };
    default:
      return { summary: message, title: "Question interrupted", detail: "Retry this question when you’re ready.", icon: "activity" };
  }
}

// The work laptop sends fixed, sanitized descriptions. Match only its known
// first sentences. Unknown messages remain plain text, including older clients'.
export function chatFailure(turn: ChatTurn): ChatFailure | undefined {
  const provider = projectAIAgentLabel(turn.connector);
  const device = turn.connector.local ? "this computer" : "the work laptop";
  const host = turn.connector.local ? device : turn.connector.label.trim() || device;
  if (turn.error) return relayFailure(turn.error);
  const response = turn.response;
  if (response?.status === "expired" && turn.connector.local) return {
    summary: "The local agent did not finish this question.", title: "Local question timed out",
    detail: "Retry the question on this computer.", icon: "clock" };
  if (response?.status === "expired") return { summary: "The question expired before the work laptop answered.",
    title: "Work laptop timed out", detail: "Open CoRuby on the work laptop, then retry.", icon: "monitor" };
  if (response?.status !== "failed") return;
  const message = response.error?.trim() ?? "";
  // Older work laptops sent the apostrophes in several fixed messages with Windows-1252 encoding.
  const first = message.split(". ", 1)[0].replace(/\.$/, "")
    .replace(/\u00c3\u00a2\u00e2\u201a\u00ac\u00e2\u201e\u00a2|\u00e2\u20ac\u2122/g, "\u2019");
  switch (first) {
    case "The work laptop’s AI account has reached its usage limit":
      return { summary: provider + " reached its usage limit.", title: "Usage limit reached",
        detail: "Check the account’s limits on " + device + " before retrying.", icon: "clock", usage: true };
    case "The AI provider temporarily limited requests from the work laptop":
      return { summary: provider + " is receiving too many requests.", title: "Requests temporarily limited",
        detail: "Wait a moment, then retry this question.", icon: "clock", usage: true };
    case "The AI provider reported a billing or spending limit":
      return { summary: provider + " stopped at the account’s spending limit.", title: "Billing needs attention",
        detail: "Check the account’s credits and spending limits on " + device + ".", icon: "activity" };
    case "The AI provider does not support the region it sees for the work laptop":
      return { summary: provider + " is unavailable in " + device + "’s region.", title: "Region restriction",
        detail: "Check " + device + "’s network. If you use a VPN, confirm it uses your supported work location.", icon: "globe" };
    case "The work laptop’s AI sign-in was rejected":
    case "Open and sign in to the registered agent on the work laptop, then retry":
      return { summary: provider + " needs you to sign in again.", title: "Sign-in required",
        detail: "Open " + provider + " on " + device + " and sign in, then retry.", icon: "user" };
    case "The AI provider denied access":
      return { summary: provider + " denied access to this request.", title: "Access denied",
        detail: "Check model permissions and organization settings for " + device + "’s account.", icon: "shield" };
    case "This request exceeded the model’s context limit":
      return { summary: "This question exceeds the model’s context window.", title: "Context window full",
        detail: "Start a new question with a shorter prompt or choose a model with more context.", icon: "textLength", action: "edit" };
    case "The selected model or reasoning effort is unavailable for this AI account":
      return { summary: provider + " could not use the selected model or effort.", title: "Model setting unavailable",
        detail: "Choose a supported model and effort in the composer, then send the question again.", icon: "sliders", action: "edit" };
    case "The AI provider is temporarily unavailable":
      return { summary: provider + " is temporarily unavailable.", title: "Provider unavailable",
        detail: "Wait a moment, then retry this question.", icon: "activity" };
    case "The work laptop could not reach the AI provider":
      return { summary: (turn.connector.local ? "This computer" : "The work laptop") + " could not reach " + provider + ".", title: "Network connection interrupted",
        detail: "Check " + device + "’s network or proxy, then retry.", icon: "globe" };
    case "The installed agent CLI does not recognize a required option": {
      const option = message.match(/ Rejected option (-{1,2}[a-z][a-z-]*?)\.$/)?.[1];
      return { summary: provider + " on " + host + " rejected " + (option ?? "a launch option") + ".",
        title: "Agent launch options incompatible",
        detail: "Open Agents on " + host + " and check the executable CoRuby detected. If it is correct, send error logs from Support.", icon: "monitor" };
    }
    case "The installed agent CLI could not find Node.js":
      return { summary: provider + " could not start on " + host + ".", title: "Node.js unavailable",
        detail: "Install the native CLI or repair its Node.js installation on " + host + ", then reopen CoRuby there.", icon: "monitor" };
    case "Claude Code exited before starting its response":
    case "Claude Code closed the stream before finishing its answer": {
      const exit = message.match(/\. ((?:Exit code -?\d+|Process signal \d+)\.)$/)?.[1];
      return { summary: "Claude Code on " + host + " stopped before sending a final answer.", title: "Claude Code stopped",
        detail: (exit ? exit + " " : "") + "Open Claude Code on " + host + " and try a short prompt there. Once it answers, retry here.", icon: "activity" };
    }
    case "The registered agent returned an invalid ACP message":
    case "The registered agent returned an invalid session":
      return { summary: provider + " returned an invalid protocol response.", title: "Agent setup needs attention",
        detail: "Check that the registered command starts an ACP agent on " + device + ".", icon: "code" };
    default:
      return { summary: message || provider + " stopped before it could answer.", title: "Answer interrupted",
        detail: "Retry this question when the agent is ready.", icon: "activity" };
  }
}

export function useFailureReset(turn: ChatTurn, failure: ChatFailure | undefined, limits: WorkRateLimit[]) {
  const [now, setNow] = useState(Date.now);
  // Attribute a reset only when the failed request and the latest report
  // identify the same exhausted window. The user may already have changed plans.
  const own = turn.response?.usage?.rate_limits ?? [];
  const reset = failure?.usage ? activeReset(own.filter(w => limits.some(latest =>
    latest.status === "limited" && latest.resets_at === w.resets_at && latest.window_minutes === w.window_minutes)), Math.max(now, Date.now())) : 0;
  useEffect(() => {
    if (!reset) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(1, reset * 1000 - Date.now() + 1)));
    return () => clearTimeout(timer);
  }, [reset, now]);
  return reset;
}

interface RecoveryActions {
  hasDraft: boolean;
  onRetry: () => void;
  onEdit: () => void;
  onRefresh: () => void;
}

export function RecoveryAction({ failure, onRetry, onEdit, onRefresh, reset, hasDraft }: RecoveryActions & { failure: ChatFailure; reset: number }) {
  if (failure.action === "edit") return <button type="button" onClick={onEdit}>{hasDraft ? "Continue draft" : "Edit question"}</button>;
  if (failure.action === "refresh") return <button type="button" onClick={onRefresh}>Refresh connections</button>;
  return <button type="button" title={reset ? "Retry now if your available usage has changed" : undefined} onClick={onRetry}><Icon name="refresh" size={12} />Retry</button>;
}

export function ProjectChatRecovery({ turn, failure, limits, onUsage, ...actions }: RecoveryActions & {
  turn: ChatTurn; failure: ChatFailure; limits: WorkRateLimit[]; onUsage: () => void;
}) {
  const reset = useFailureReset(turn, failure, limits);
  return <section className="project-chat-recovery" aria-label="Question recovery">
    <div className="project-chat-recovery-heading"><Icon name={failure.icon} size={16} /><strong>{failure.title}</strong></div>
    <p>{reset ? <>Limit resets <time dateTime={new Date(reset * 1000).toISOString()}>{limitTime(reset)}</time>.</> : failure.detail}</p>
    <div className="project-chat-recovery-actions">
      {failure.usage && <button type="button" onClick={onUsage}>View usage</button>}
      <RecoveryAction failure={failure} reset={reset} {...actions} />
    </div>
  </section>;
}
