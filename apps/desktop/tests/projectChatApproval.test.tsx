import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectChatApproval } from "../src/ProjectChatApproval";
import { createProjectChat, type ProjectChatStore } from "../src/projectChatSession";
import type { WorkApproval, WorkConnector } from "../src/workConnector";
import { ipc } from "./ipc";

const project: WorkConnector = {
  id: "office", label: "MacBook", agent: "claude", project_label: "Orders", online: true,
};
const read: WorkApproval = { approval_id: "read-1", server: "tracker", tool: "get_issue" };
const remoteDecision = /^\/work-connectors\/office\/questions\/q1\/approval\/decision$/;
const account = "account-a";

function turnFor(store: ProjectChatStore, connector = project) {
  const key = store.add({ jobId: "q1", question: "Check the tracker", connector, source: "meeting" });
  return store.getSnapshot().turns.find(turn => turn.key === key)!;
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  { local: true, button: "Allow once", decision: "allow" },
  { local: true, button: "Deny", decision: "deny" },
  { local: false, button: "Allow once", decision: "allow" },
  { local: false, button: "Deny", decision: "deny" },
])("routes $button to the exact question and device (local=$local)", async ({ local, button, decision }) => {
  const store = createProjectChat(account, "meeting-1");
  const turn = turnFor(store, { ...project, local });
  const onAttention = vi.fn();
  ipc.api("POST", remoteDecision, (_, body) => body);
  render(<ProjectChatApproval turn={turn} read={read} store={store} accountScope={account}
    meeting onAttention={onAttention} />);
  expect(screen.getByText("Claude Code wants to read from tracker")).toBeVisible();
  expect(screen.getByText(read.tool)).toBeVisible();
  expect(onAttention).toHaveBeenCalledOnce();
  expect(ipc.calls).toHaveLength(0);
  const action = screen.getByRole("button", { name: button });
  await act(async () => { fireEvent.click(action); fireEvent.click(action); });
  expect(ipc.calls).toEqual([local ? {
    cmd: "work_connector_local_decide",
    args: { accountScope: account, connectorId: project.id, questionId: turn.jobId, approvalId: read.approval_id, decision },
  } : {
    cmd: "api_call",
    args: { accountScope: account, method: "POST", path: "/work-connectors/office/questions/q1/approval/decision",
      body: { approval_id: read.approval_id, decision } },
  }]);
  expect(store.allowsMeetingRead(turn.connector, read)).toBe(false);
});

it("remembers an acknowledged read for that agent, project, route, server and tool", async () => {
  const store = createProjectChat(account, "meeting-1");
  const turn = turnFor(store);
  let acknowledge!: () => void;
  ipc.api("POST", remoteDecision, (_, body) => new Promise(resolve => { acknowledge = () => resolve(body); }));
  const page = render(<ProjectChatApproval turn={turn} read={read} store={store} accountScope={account} meeting />);
  fireEvent.click(screen.getByRole("button", { name: "Allow for this meeting" }));
  expect(store.allowsMeetingRead(project, read)).toBe(false);
  await act(async () => acknowledge());
  expect(store.allowsMeetingRead(project, { ...read, approval_id: "read-2" })).toBe(true);
  for (const connector of [{ ...project, id: "elsewhere" }, { ...project, local: true }, { ...project, agent: "codex" as const }]) {
    expect(store.allowsMeetingRead(connector, read)).toBe(false);
  }
  expect(store.allowsMeetingRead(project, { ...read, server: "wiki" })).toBe(false);
  expect(store.allowsMeetingRead(project, { ...read, tool: "list_issues" })).toBe(false);

  page.unmount();
  ipc.api("POST", remoteDecision, (_, body) => body);
  const onAttention = vi.fn();
  const laterRead = { ...read, approval_id: "read-2" };
  const props = { turn, read: laterRead, store, accountScope: account, meeting: true, onAttention };
  const next = render(<ProjectChatApproval {...props} turn={{ ...turn, owner: "different-window" }} />);
  expect(ipc.apiCalls("POST")).toHaveLength(1);
  next.rerender(<ProjectChatApproval {...props} />);
  await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(2));
  expect(ipc.apiCalls("POST")[1].body).toEqual({ approval_id: "read-2", decision: "allow" });
  expect(onAttention).not.toHaveBeenCalled();
});

it("scopes a meeting grant to the actual agent profile even when two profiles use the same provider", async () => {
  const store = createProjectChat(account, "meeting-1");
  const connector = { ...project, agent: "acp" as const };
  const turn = { ...turnFor(store, connector), options: { agent_id: "requested" }, response: {
    id: "q1", status: "running" as const, answer: null, error: null, agent_id: "reviewer",
  } };
  ipc.api("POST", remoteDecision, (_, body) => body);
  const registeredRead = { ...read, grant_scope: "a".repeat(64) };
  render(<ProjectChatApproval turn={turn} read={registeredRead} store={store} accountScope={account} meeting />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Allow for this meeting" })));
  expect(store.allowsMeetingRead(connector, registeredRead, "reviewer")).toBe(true);
  expect(store.allowsMeetingRead(connector, registeredRead, "requested")).toBe(false);
  expect(store.allowsMeetingRead(connector, registeredRead)).toBe(false);
  expect(store.allowsMeetingRead(connector, { ...read, grant_scope: "b".repeat(64) }, "reviewer")).toBe(false);
  expect(store.allowsMeetingRead(connector, read, "reviewer")).toBe(false);
});

it("applies a grant from another card after this card has requested attention", async () => {
  const store = createProjectChat(account, "meeting-1"), turn = turnFor(store);
  ipc.api("POST", remoteDecision, (_, body) => body);
  const onAttention = vi.fn();
  const props = { turn, read, store, accountScope: account, meeting: true, onAttention };
  const page = render(<ProjectChatApproval {...props} />);
  expect(onAttention).toHaveBeenCalledOnce();
  store.rememberMeetingRead(project, { ...read, approval_id: "another-read" });
  page.rerender(<ProjectChatApproval {...props} />);
  await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
  expect(ipc.apiCalls("POST")[0].body).toEqual({ approval_id: read.approval_id, decision: "allow" });
  expect(onAttention).toHaveBeenCalledOnce();
});

it("keeps a failed or stale decision out of meeting grants and offers a retry", async () => {
  const store = createProjectChat(account, "meeting-1"), turn = turnFor(store);
  ipc.api("POST", remoteDecision, () => ({ approval_id: "old", decision: "allow" }));
  render(<ProjectChatApproval turn={turn} read={read} store={store} accountScope={account} meeting />);
  fireEvent.click(screen.getByRole("button", { name: "Allow for this meeting" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The access request changed");
  expect(store.allowsMeetingRead(project, read)).toBe(false);
  ipc.api("POST", remoteDecision, (_, body) => body);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deny" })));
  expect(ipc.apiCalls("POST")[1].body).toEqual({ approval_id: read.approval_id, decision: "deny" });
  expect(store.allowsMeetingRead(project, read)).toBe(false);
});

it("shows one-time choices in standalone Project AI", async () => {
  const store = createProjectChat(account);
  const turn = turnFor(store);
  store.rememberMeetingRead(project, read);
  expect(store.allowsMeetingRead(project, read)).toBe(false);
  ipc.api("POST", remoteDecision, (_, body) => body);
  render(<ProjectChatApproval turn={turn} read={read} store={store} accountScope={account} meeting={false} />);
  expect(screen.queryByRole("button", { name: "Allow for this meeting" })).toBeNull();
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Allow once" })));
  expect(ipc.apiCalls("POST")[0].body).toEqual({ approval_id: read.approval_id, decision: "allow" });
});

it("shares grants with the same meeting windows only and discards them when the meeting closes", async () => {
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  const first = createProjectChat(account, "meeting-1");
  const alreadyOpen = createProjectChat(account, "meeting-1");
  const joining = createProjectChat(account, "meeting-1");
  const separate = [
    createProjectChat(account, "meeting-2"), createProjectChat("account-b", "meeting-1"),
    createProjectChat(account, "meeting-1", "other-profile"), createProjectChat(undefined, "meeting-1"),
    createProjectChat(account),
  ];
  const disconnect = [first, alreadyOpen, ...separate].map(room => room.connect());
  try {
    first.rememberMeetingRead(project, read);
    await waitFor(() => expect(alreadyOpen.allowsMeetingRead(project, read)).toBe(true));
    disconnect.push(joining.connect());
    await waitFor(() => expect(joining.allowsMeetingRead(project, read)).toBe(true));
    for (const room of separate) expect(room.allowsMeetingRead(project, read)).toBe(false);
  } finally {
    for (const leave of disconnect) leave?.();
  }
  const returnedToAccount = createProjectChat(account, "meeting-1");
  const leave = returnedToAccount.connect();
  try {
    expect(returnedToAccount.allowsMeetingRead(project, read)).toBe(false);
  } finally {
    leave?.();
  }
});
