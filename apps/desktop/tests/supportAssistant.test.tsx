import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { SupportPanel } from "../src/SupportPanel";
import type { SupportChatTurn, SupportChatMessage, SupportHistory, WorkspaceRequestScope } from "../src/api";
import { ipc } from "./ipc";

const scope: WorkspaceRequestScope = { accountScope: "17", profile: null };
const question = "How do credits work?";
const threadId = "20000000-0000-4000-8000-000000000001";
const messagesRoute = /^\/support\/messages$/;
const sessionRoute = /^\/support\/session$/;
const threadsRoute = /^\/support\/conversations$/;
const history = (messages: SupportChatMessage[] = [], id: string | null = null): SupportHistory =>
  ({ conversationId: id, messages, handoff: "bot", tickets: [], nextCursor: null });

function panel(selected = scope) {
  return <SupportPanel accountScope={selected.accountScope} accountId="test-account" chatScope={selected} />;
}
function open() {
  fireEvent.click(screen.getByRole("button", { name: "Open Support" }));
}
const input = () => screen.getByRole("textbox", { name: "Your question" });
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const enter = () => fireEvent.keyDown(input(), { key: "Enter" });
const turns = () => ipc.apiCalls("POST").filter(req => req.path === "/support/messages")
  .map(req => req.body as SupportChatTurn);

function answered(turn: SupportChatTurn, answer: string, id = threadId) {
  return { conversationId: id, handoff: "bot" as const, messages: [
    { id: turn.requestId + "-user", role: "user" as const, text: turn.text },
    { id: turn.requestId + "-assistant", role: "assistant" as const, text: answer,
      sources: [{ id: "credits", title: "Credits and interview time" }] },
  ] };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

it("hydrates on open and preserves a draft and focus across dismissal", async () => {
  const user = userEvent.setup();
  ipc.api("GET", sessionRoute, () => history());
  render(<><button>Workspace action</button>{panel()}</>);
  expect(ipc.apiCalls()).toHaveLength(0);
  open();
  await screen.findByRole("button", { name: question });
  expect(input()).toHaveAttribute("maxlength", "2000");
  type("Where are my recordings?");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Open Support" })).toHaveFocus();
  open();
  expect(input()).toHaveValue("Where are my recordings?");
  const outside = screen.getByRole("button", { name: "Workspace action" });
  await user.click(outside);
  expect(outside).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(turns()).toHaveLength(0);
});

it("sends a scoped visitor turn, displays both actor icons, and reloads the saved transcript", async () => {
  let saved = history();
  ipc.api("GET", sessionRoute, () => saved);
  ipc.api("POST", messagesRoute, (_path, data) => {
    const answer = answered(data as SupportChatTurn, "Open Usage.");
    saved = history(answer.messages, answer.conversationId);
    return answer;
  });
  const first = render(panel());
  open();
  fireEvent.click(await screen.findByRole("button", { name: question }));
  await screen.findByText("Open Usage.");
  expect(screen.getByText("Credits and interview time")).toBeVisible();
  expect(turns()).toEqual([{ requestId: expect.any(String), text: question, replyTo: "initial" }]);
  expect(ipc.calls.find(call => call.args.path === "/support/messages")?.args.workspaceScope).toEqual(scope);
  const log = screen.getByRole("log");
  expect(within(log).getByText("You").closest("[data-sender=user]")?.querySelector(".xruby-avatar svg")).toBeTruthy();
  const mark = within(log).getByText("XRuby").closest("[data-sender=assistant]")?.querySelector(".xruby-avatar img");
  expect(mark).toHaveAttribute("src", screen.getByRole("tab", { name: "Ask XRuby" }).querySelector("img")?.getAttribute("src"));
  first.unmount();
  render(panel());
  open();
  expect(await screen.findByText("Open Usage.")).toBeVisible();
  expect(turns()).toHaveLength(1);
});

it("retries the same id after a lost connection and sends queued messages to that conversation in order", async () => {
  let saved = history();
  const first = deferred<ReturnType<typeof answered>>();
  ipc.api("GET", sessionRoute, () => saved);
  ipc.api("POST", messagesRoute, (_path, data) => {
    const turn = data as SupportChatTurn;
    if (turns().length === 1) return first.promise;
    const answer = answered(turn, turn.text === question ? "Open Usage." : "Look under History.");
    saved = history([...saved.messages, ...answer.messages], threadId);
    return answer;
  });
  render(panel());
  open();
  fireEvent.click(await screen.findByRole("button", { name: question }));
  type("Where are recordings?");
  fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
  expect(input()).toHaveValue("Where are recordings?");
  enter();
  expect(await screen.findByText("Queued")).toBeVisible();
  type("Unsent draft");
  expect(turns()).toHaveLength(1);
  await act(async () => first.reject(new Error("Connection lost")));
  const retry = await screen.findByRole("button", { name: "Retry message" });
  fireEvent.click(retry);
  expect(await screen.findByText("Look under History.")).toBeVisible();
  const [original, retried, queued] = turns();
  expect(turns()).toHaveLength(3);
  expect(retried).toEqual(original);
  // Both questions were submitted before the first reply became visible.
  expect(queued).toMatchObject({ text: "Where are recordings?", conversationId: threadId, replyTo: "initial" });
  expect(queued.requestId).not.toBe(original.requestId);
  expect(input()).toHaveValue("Unsent draft");
  expect(within(screen.getByRole("log")).getAllByText(question)).toHaveLength(1);
});

it("recovers a committed message after a lost acknowledgement without posting it again", async () => {
  let saved = history();
  ipc.api("GET", sessionRoute, () => saved);
  ipc.api("POST", messagesRoute, (_path, data) => {
    const reply = answered(data as SupportChatTurn, "Already saved.");
    saved = history(reply.messages, threadId);
    throw new Error("Connection closed after commit");
  });
  render(panel()); open();
  fireEvent.click(await screen.findByRole("button", { name: question }));
  expect(await screen.findByText("Already saved.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry message" })).toBeNull();
  expect(turns()).toHaveLength(1);
});

it("shows staff joining, staff typing and the live reply, and preserves the draft in Help & contact", async () => {
  const user = userEvent.setup();
  let saved: SupportHistory = history([{ id: "u", role: "user", text: "Please connect me." }], threadId);
  ipc.api("GET", sessionRoute, () => saved);
  ipc.api("POST", /^\/support\/typing$/, () => ({ ok: true }));
  render(panel()); open();
  await screen.findByText("Please connect me.");
  saved = { ...saved, handoff: "active", staffTyping: "Casey", messages: [
    ...saved.messages, { id: "join", role: "system", text: "Casey joined the conversation." },
  ] };
  fireEvent(window, new Event("online"));
  expect(await screen.findByText("Casey is typing…")).toBeVisible();
  expect(screen.getByText("Casey joined the conversation.")).toBeVisible();
  saved = { ...saved, staffTyping: null, messages: [...saved.messages,
    { id: "staff", role: "staff", authorName: "Casey", text: "I can help with that." }] };
  fireEvent(window, new Event("focus"));
  expect(await screen.findByText("I can help with that.")).toBeVisible();
  expect(screen.getByText("Casey").closest("[data-sender=staff]")?.querySelector(".xruby-avatar")).toHaveTextContent("C");
  type("A private draft");
  await user.click(screen.getByRole("tab", { name: "Help & contact" }));
  expect(screen.getByRole("link", { name: "Help center" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Send error logs" })).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.keyboard("{ArrowLeft}");
  await waitFor(() => expect(screen.getByRole("tab", { name: "Ask XRuby" })).toHaveAttribute("aria-selected", "true"));
  expect(screen.getByText("I can help with that.")).toBeVisible();
  expect(input()).toHaveValue("A private draft");
  expect(ipc.calls.some(call => call.cmd === "send_support_report")).toBe(false);
});

it("discards private drafts, queued questions and late replies on account or profile change", async () => {
  const inFlight = deferred<ReturnType<typeof answered>>();
  ipc.api("GET", sessionRoute, () => history());
  ipc.api("POST", messagesRoute, () => inFlight.promise);
  const { rerender } = render(panel());
  open(); fireEvent.click(await screen.findByRole("button", { name: question }));
  type("Original profile queued question"); enter();
  type("Original profile draft");
  rerender(panel({ ...scope, profile: "second" }));
  await act(async () => inFlight.resolve(answered(turns()[0], "Original profile private answer")));
  open();
  await screen.findByRole("button", { name: question });
  expect(input()).toHaveValue("");
  expect(screen.getByRole("log")).toBeEmptyDOMElement();
  expect(turns()).toHaveLength(1);
  type("Second profile draft");
  rerender(panel({ accountScope: "18", profile: null })); open();
  await screen.findByRole("button", { name: question });
  expect(input()).toHaveValue("");
  const reads = ipc.calls.filter(c => c.args.path === "/support/session").map(c => c.args.workspaceScope);
  expect(reads).toContainEqual({ accountScope: "18", profile: null });
  expect(reads).toContainEqual({ ...scope, profile: "second" });
});

it("prevents sending to the old conversation while a new chat is being created", async () => {
  const create = deferred<SupportHistory>();
  ipc.api("GET", sessionRoute, path => {
    const id = new URL(path, "https://test.invalid").searchParams.get("conversationId");
    return history([], id ?? threadId);
  });
  ipc.api("POST", threadsRoute, () => create.promise);
  ipc.api("POST", messagesRoute, (_path, body) => {
    const turn = body as SupportChatTurn;
    return answered(turn, "New chat reply.", turn.conversationId);
  });
  render(panel()); open();
  await screen.findByRole("button", { name: question });
  type("Do not send to the wrong chat");
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(input()).toHaveAttribute("readonly");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  expect(screen.getByRole("button", { name: question })).toBeDisabled();
  enter(); fireEvent.submit(input().closest("form")!);
  expect(turns()).toHaveLength(0);
  const newId = (ipc.apiCalls("POST")[0].body as { conversationId: string }).conversationId;
  await act(async () => create.resolve(history([], newId)));
  await waitFor(() => expect(input()).not.toHaveAttribute("readonly"));
  expect(input()).toHaveValue("");
  type("For the new thread"); enter();
  expect(await screen.findByText("New chat reply.")).toBeVisible();
  expect(turns()[0].conversationId).toBe(newId);
});

it("shows one recovery action and retries the operation that failed after a support outage", async () => {
  let online = false;
  const creates: string[] = [];
  const listRequests: string[] = [];
  ipc.api("GET", sessionRoute, () => {
    if (!online) throw new Error("503 Ask XRuby is temporarily unavailable");
    return history([], creates[0]);
  });
  ipc.api("POST", threadsRoute, (_path, body) => {
    const { conversationId } = body as { conversationId: string };
    creates.push(conversationId);
    if (!online) throw new Error("503");
    return history([], conversationId);
  });
  ipc.api("GET", threadsRoute, path => {
    listRequests.push(path);
    if (!online) throw new Error("503");
    return { conversations: [], nextCursor: null };
  });
  render(panel()); open();
  const retry = () => screen.findByRole("button", { name: "Try again" });
  expect(await screen.findByRole("alert")).toHaveTextContent("Ask XRuby is temporarily unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await retry();
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Your chats" }));
  await retry();
  online = true;
  fireEvent.click(await retry());
  await screen.findByText("Your saved conversations will appear here.");
  expect(listRequests).toHaveLength(2);
  expect(creates).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await screen.findByRole("button", { name: question });
  expect(creates).toEqual([creates[0], creates[0]]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("opens another saved chat, loads its earlier messages and restores the original chat's draft", async () => {
  const second = "20000000-0000-4000-8000-000000000002";
  const conversation = (id: string, title: string) => ({
    id, title, updatedAt: "2026-12-09T12:00:00.000Z", isDefault: id === threadId,
  });
  ipc.api("GET", threadsRoute, path => path.includes("cursor=next") ? {
    conversations: [conversation(second, "Audio issue")], nextCursor: null,
  } : { conversations: [conversation(threadId, "Session help")], nextCursor: "next" });
  ipc.api("GET", sessionRoute, path => {
    const query = new URL(path, "https://test.invalid").searchParams;
    if (query.get("conversationId") !== second) return history([], threadId);
    if (query.get("cursor") === "older") return history([
      { id: "earlier-turn", role: "user", text: "I first noticed this yesterday." },
    ], second);
    return { ...history([{ id: "recent-turn", role: "staff", text: "Please test playback." }], second), nextCursor: "older" };
  });
  render(panel()); open();
  await screen.findByRole("button", { name: question });
  type("Draft for Session help");
  fireEvent.click(screen.getByRole("button", { name: "Your chats" }));
  fireEvent.click(await screen.findByRole("button", { name: "Load more chats" }));
  fireEvent.click(await screen.findByRole("button", { name: /Audio issue/ }));
  expect(await screen.findByText("Please test playback.")).toBeVisible();
  expect(input()).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  expect(await screen.findByText("I first noticed this yesterday.")).toBeVisible();
  expect(screen.getByRole("log")).toHaveTextContent(/I first noticed this yesterday.*Please test playback\./);
  fireEvent.click(screen.getByRole("button", { name: "Your chats" }));
  fireEvent.click(await screen.findByRole("button", { name: /Session help/ }));
  expect(input()).toHaveValue("Draft for Session help");
  expect(screen.queryByText("Please test playback.")).toBeNull();
});
