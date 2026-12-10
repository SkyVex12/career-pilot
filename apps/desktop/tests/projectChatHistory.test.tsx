import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AgentsWorkspace } from "../src/AgentsWorkspace";
import { History } from "../src/History";
import { Work } from "../src/Work";
import { useStandaloneProjectChat } from "../src/WorkConnectorAsk";
import { SessionDetail } from "../src/SessionDetail";
import { createProjectChatWriter, type SavedProjectTurn } from "../src/localProjectChat";
import { createProjectChat } from "../src/projectChatSession";
import { ToastProvider } from "../src/ui";
import { ipc } from "./ipc";

const scope = { accountScope: "19", profile: "sales" };
const connector = { id: crypto.randomUUID(), label: "Office", project_label: "Ledger", agent: "codex" as const, online: true, model: "gpt-6.2-sol", effort: "low" as const };
const recording = crypto.randomUUID();
const job = crypto.randomUUID();
const saved: SavedProjectTurn = {
  turnId: job, jobId: job, connectorId: connector.id, revision: 4, writer: crypto.randomUUID(), attempt: 0, startedAt: Date.now(),
  source: "meeting", agent: "Codex", project: "Ledger", question: "What changed in Ledger?", status: "completed", answer: "The archive is local.",
};
const group = { sessionId: recording, standalone: true, project: saved.project, question: saved.question, startedAt: saved.startedAt, updatedAt: saved.startedAt, count: 1 };
const last = <T,>(items: T[]) => items[items.length - 1];
async function chooseType(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("combobox", { name: "Session type" }));
  await user.click(await screen.findByRole("option", { name }));
}

it("records only the destination pinned at submission and flushes the latest partial at handoff", async () => {
  const fail = vi.fn();
  const writer = createProjectChatWriter(scope, recording, fail);
  const close = writer.connect();
  const persisted: SavedProjectTurn[] = [];
  ipc.handle("project_chat_save", args => { expect(args.workspaceScope).toEqual(scope); expect(args.sessionId).toBe(recording); persisted.push(args.turn as SavedProjectTurn); });
  const store = createProjectChat(scope.accountScope, recording, scope.profile, writer.record);
  const key = store.add({ connector: { ...connector, local: true }, jobId: job, question: saved.question, source: "meeting", destination: "local" });
  await waitFor(() => expect(persisted[0].status).toBe("queued"));
  store.received(key, job, { id: job, status: "running", partial_answer: "Partial", answer: null, error: null });
  store.received(key, job, { id: job, status: "running", partial_answer: "Partial update", answer: null, error: null });
  close();
  await waitFor(() => expect(last(persisted)).toMatchObject({status: "running", answer: "Partial update", model: connector.model}));
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
  const shared = crypto.randomUUID();
  ipc.api("PUT", /^\/project-chat-history\//, () => null);
  const serverWriter = createProjectChatWriter(scope, undefined, fail);
  const end = serverWriter.connect();
  const isolated = createProjectChat(scope.accountScope, undefined, scope.profile, serverWriter.record);
  const remote = isolated.add({ connector: { ...connector, local: true }, jobId: shared, question: "Only shared question", source: "user", destination: "server" });
  isolated.received(remote, shared, {id: shared, status: "completed", answer:"Shared answer", error:null});
  await waitFor(() => expect(last(ipc.apiCalls("PUT"))?.body).toMatchObject({destination:"server",standalone:true,localAgent:true,turn:{question:"Only shared question",answer:"Shared answer"}}));
  expect(persisted.every(t => t.jobId === job)).toBe(true);
  expect(ipc.calls.filter(q => q.cmd === "api_call" && q.args.method === "PUT").every(c => (c.args.workspaceScope as typeof scope)?.profile === scope.profile)).toBe(true);
  end();
});

it("reuses the standalone conversation when the same workspace reconnects and isolates other accounts and profiles", () => {
  type Props = { account?: string; profile?: string; session?: string };
  const page = renderHook(({ account, profile, session }: Props) => useStandaloneProjectChat(account, profile, session),
    { initialProps: { account: "19", profile: "sales" } as Props });
  const original = page.result.current;
  expect(original).toEqual(expect.any(String));
  page.rerender({});
  expect(page.result.current).toBeUndefined();
  page.rerender({ account: "19", profile: "engineering" });
  expect(page.result.current).not.toBe(original);
  page.rerender({ account: "20", profile: "sales" });
  expect(page.result.current).not.toBe(original);
  page.rerender({ account: "19", profile: "sales", session: recording });
  expect(page.result.current).toBeUndefined();
  page.rerender({ account: "19", profile: "sales" });
  expect(page.result.current).toBe(original);
});

it("delivers the final opted-in snapshot after a slow meeting registration even after the sidebar closes", async () => {
  vi.useFakeTimers();
  const status = vi.fn();
  const writer = createProjectChatWriter(scope, recording, status);
  const close = writer.connect();
  const started = Date.now();
  const accepted: unknown[] = [];
  ipc.api("PUT", /^\/project-chat-history\//, (_path, body) => {
    if (Date.now() - started < 32_000) throw Error("Meeting is still registering (HTTP 409)");
    accepted.push(body);
  });
  try {
    const chat = createProjectChat(scope.accountScope, recording, scope.profile, writer.record);
    const key = chat.add({ connector, jobId: job, question: saved.question, source: "meeting", destination: "server" });
    await vi.advanceTimersByTimeAsync(0);
    chat.received(key, job, { id: job, status: "completed", answer: "Complete", error: null });
    close();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(accepted).toEqual([{ destination: "server", standalone: false,
      turn: expect.objectContaining({ turnId: job, jobId: job, status: "completed", answer: "Complete" }) }]);
    const writes = ipc.calls.filter(c => c.cmd === "api_call" && c.args.method === "PUT");
    expect(writes.every(c => c.args.path === "/project-chat-history/" + recording + "/turns/" + job)).toBe(true);
    expect(writes.every(c => JSON.stringify(c.args.workspaceScope) === JSON.stringify(scope))).toBe(true);
    expect(ipc.calls.some(c => c.cmd === "project_chat_save")).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("retains failed terminal and partial snapshots across transient failures and retries in place", async () => {
  let first = true;
  ipc.handle("project_chat_save", () => { if (first) { first = false; throw Error("Disk busy"); } });
  const status = vi.fn();
  const writer = createProjectChatWriter(scope, recording, status);
  const close = writer.connect();
  const store = createProjectChat(scope.accountScope, recording, scope.profile, writer.record);
  const key = store.add({ connector, jobId: job, question: saved.question, source:"user" });
  await waitFor(() => expect(status).toHaveBeenCalledWith("local"));
  store.received(key,job,{id:job,status:"running",partial_answer:"Partial text",answer:null,error:null});
  store.received(key,job,{id:job,status:"failed",answer:null,error:"Usage limit reached"});
  await waitFor(() => expect(last(ipc.calls.filter(c=>c.cmd==="project_chat_save"))?.args.turn).toMatchObject({status:"failed",error:"Usage limit reached",answer:"Partial text"}));
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
  close();
});

it("can open a device-only chat when cloud history is unavailable and signed-out History stays private", async () => {
  const user = userEvent.setup();
  ipc.handle("project_chat_groups", () => [group]);
  ipc.handle("project_chat_list", () => [{...saved,status:"failed",answer:"Partial archived text",error:"Provider usage limit"}]);
  ipc.api("GET", /^\/sessions/, () => {throw Error("Server offline");});
  const tree = (ready: boolean) => <ToastProvider><History workspaceScope={scope} ready={ready} running={false} liveId={null} onOpenLive={async()=>{}} /></ToastProvider>;
  const {rerender}=render(tree(true));
  expect(screen.queryByRole("button", { name: "Project AI chats" })).toBeNull();
  expect(ipc.calls.some(call => call.cmd === "project_chat_groups")).toBe(false);
  await chooseType(user, "Project AI chats");
  await user.click(await screen.findByRole("button",{name:/What changed in Ledger/}));
  expect(await screen.findByText("Partial archived text")).toBeVisible();
  expect(screen.getByText("Partial answer · Failed")).toBeVisible();
  expect(screen.getByText("Provider usage limit")).toBeVisible();
  expect(ipc.calls.find(c=>c.cmd==="project_chat_list")?.args).toEqual({workspaceScope:scope,sessionId:recording});
  expect(ipc.apiCalls().some(c=>c.path.includes("project-chat-history"))).toBe(false);
  rerender(tree(false));
  expect(screen.queryByText("Partial archived text")).toBeNull();
  expect(screen.getByText("Sign in to see your sessions")).toBeVisible();
});

it("loads cross-device server exchanges and submits a correction against the selected workplace fact", async () => {
  const user = userEvent.setup();
  ipc.handle("project_chat_groups", () => []);
  ipc.api("GET", /^\/project-chat-history$/,()=>({groups:[group]}));
  ipc.api("GET", /^\/project-chat-history\//,()=>({turns:[saved]}));
  ipc.api("GET", /^\/employers$/,()=>({employers:[{id:"e1",name:"Acme"}]}));
  ipc.api("GET", /^\/employers\/e1\/memory$/,()=>({memory:[{id:"fact",status:"active",title:"Retention policy"}]}));
  ipc.api("POST", /\/knowledge$/,()=>({proposalId:"proposal"}));
  render(<ToastProvider><History ready workspaceScope={scope} running={false} liveId={null} onOpenLive={async()=>{}} /></ToastProvider>);
  await chooseType(user, "Project AI chats");
  await user.click(screen.getByRole("radio",{name:"Server History"}));
  expect(screen.getByRole("radio", { name: "Server History" })).toHaveFocus();
  await user.click(await screen.findByRole("button",{name:/What changed in Ledger/}));
  await user.click(await screen.findByRole("button",{name:"Use as knowledge evidence"}));
  await user.click(screen.getByRole("combobox",{name:"Workplace"}));
  await user.click(await screen.findByRole("option",{name:"Acme"}));
  await user.click(screen.getByRole("combobox",{name:"Knowledge update"}));
  await user.click(await screen.findByRole("option",{name:"Update Retention policy"}));
  await user.click(screen.getByRole("button",{name:"Submit for review"}));
  expect(await screen.findByText("Submitted for knowledge review.")).toBeVisible();
  expect(last(ipc.apiCalls("POST"))?.body).toEqual({connectorId:connector.id,employerId:"e1",targetNodeId:"fact"});
  expect(ipc.calls.filter(c=>c.cmd==="api_call"&&String(c.args.path).includes("project-chat-history")).every(c=>(c.args.workspaceScope as typeof scope)?.accountScope===scope.accountScope)).toBe(true);
});

it("searches and orders chats within History and restores the selected list row on back", async () => {
  const user = userEvent.setup();
  const newer = { ...group, sessionId: crypto.randomUUID(), project: "Beacon", question: "Find the lighthouse", updatedAt: group.updatedAt + 1000, standalone: false };
  ipc.api("GET", /^\/sessions/, () => ({ sessions: [], next_before: null }));
  ipc.handle("project_chat_groups", () => [group, newer]);
  ipc.handle("project_chat_list", () => [saved]);
  ipc.handle("recording_list", args => {
    expect(args.sessionId).toBe(newer.sessionId);
    return [{ id: "clip", mode: "audio", session_id: newer.sessionId, started_at_ms: newer.startedAt, duration_ms: 12000, size_bytes: 10000 }];
  });
  render(<ToastProvider><History workspaceScope={scope} running={false} liveId={null} onOpenLive={async () => {}} /></ToastProvider>);
  await chooseType(user, "Project AI chats");
  const list = within(await screen.findByRole("list", { name: "Saved Project AI chats" }));
  expect(screen.getByRole("combobox", { name: "Session type" })).toHaveFocus();
  const asked = () => list.getAllByRole("button").map(button => button.querySelector("strong")?.textContent);
  expect(asked()).toEqual([newer.question, group.question]);
  expect(screen.queryByRole("radiogroup", { name: "Session status" })).toBeNull();
  expect(ipc.calls.some(call => call.cmd === "project_chat_list")).toBe(false);
  await user.click(screen.getByRole("button", { name: "Sort by date: newest first" }));
  expect(asked()).toEqual([group.question, newer.question]);
  const search = screen.getByRole("searchbox", { name: "Search chats" });
  await user.type(search, "absent");
  expect(await screen.findByText("No matching chats")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  await user.type(search, "Beacon meeting");
  await user.click(await screen.findByRole("button", { name: /Find the lighthouse/ }));
  const back = screen.getByRole("button", { name: "Back to chat list" });
  expect(back).toHaveFocus();
  expect(screen.getByRole("combobox", { name: "Session type" })).toHaveTextContent("Project AI chats");
  const recordings = await screen.findByRole("button", { name: "Show meeting recordings" });
  await user.click(recordings);
  expect(recordings).toHaveAttribute("aria-expanded", "true");
  expect(await screen.findByText("Audio recording")).toBeVisible();
  await user.click(back);
  expect(await screen.findByRole("button", { name: /Find the lighthouse/ })).toHaveFocus();
  expect(screen.getByRole("searchbox", { name: "Search chats" })).toHaveValue("Beacon meeting");
  expect(screen.queryByRole("button", { name: /What changed in Ledger/ })).toBeNull();
  await chooseType(user, "All types");
  expect(screen.getByRole("combobox", { name: "Session type" })).toHaveFocus();
  expect(screen.getByRole("searchbox", { name: "Search sessions" })).toBeVisible();
  expect(ipc.apiCalls("GET").some(call => call.path.includes("project_ai"))).toBe(false);
});

it("retries device reads, deletes the chosen chat and clears results on a profile change", async () => {
  const user = userEvent.setup();
  let failed = true, exists = true;
  const otherScope = { ...scope, profile: "engineering" };
  let finish: ((rows: typeof group[]) => void) | undefined;
  ipc.api("GET", /^\/sessions/, () => ({ sessions: [], next_before: null }));
  ipc.handle("project_chat_groups", args => {
    if ((args.workspaceScope as typeof scope).profile === otherScope.profile) return new Promise<typeof group[]>(resolve => { finish = resolve; });
    if (failed) throw Error("Disk busy");
    return exists ? [group] : [];
  });
  ipc.handle("project_chat_list", () => [saved]);
  ipc.handle("project_chat_delete", args => { expect(args).toEqual({ workspaceScope: scope, sessionId: recording }); exists = false; });
  const tree = (workspaceScope: typeof scope) => <ToastProvider><History workspaceScope={workspaceScope} running={false} liveId={null} onOpenLive={async () => {}} /></ToastProvider>;
  const page = render(tree(scope));
  await chooseType(user, "Project AI chats");
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read these chats");
  failed = false;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await user.click(await screen.findByRole("button", { name: /What changed in Ledger/ }));
  await user.click(await screen.findByRole("button", { name: "Delete chat" }));
  const dialog = within(await screen.findByRole("alertdialog", { name: "Delete this local chat?" }));
  await user.click(dialog.getByRole("button", { name: "Delete chat" }));
  expect(await screen.findByText("No local Project AI chats yet")).toBeVisible();
  expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  exists = true;
  await user.click(screen.getByRole("button", { name: "Refresh chats" }));
  await user.click(await screen.findByRole("button", { name: /What changed in Ledger/ }));
  expect(await screen.findByText(saved.answer!)).toBeVisible();
  page.rerender(tree(otherScope));
  expect(screen.queryByText(saved.answer!)).toBeNull();
  await waitFor(() => expect(finish).toBeDefined());
  finish!([]);
  expect(await screen.findByText("No local Project AI chats yet")).toBeVisible();
});

it("defaults new traffic to device storage and enables server recording only through a scoped choice", async () => {
  const user = userEvent.setup();
  ipc.handle("agent_hub_state",()=>({profiles:[],default_id:"codex",behavior:""}));
  ipc.handle("project_chat_preference",()=>"local");
  ipc.handle("project_chat_set_preference",()=>null);
  render(<AgentsWorkspace workspaceScope={scope} initialTab="behavior" mcp={null} />);
  expect(screen.getByRole("radio",{name:"On this device"})).toBeChecked();
  expect(screen.getByText(/configured post-meeting model.*suggest additions or corrections/)).toBeVisible();
  await user.click(screen.getByRole("radio",{name:"In my server History and knowledge"}));
  expect(await screen.findByRole("radio",{name:"In my server History and knowledge"})).toBeChecked();
  expect(ipc.calls.find(c=>c.cmd==="project_chat_set_preference")?.args).toEqual({workspaceScope:scope,destination:"server"});
  expect(ipc.apiCalls("PUT")).toHaveLength(0);
});

it("reviews the saved meeting chat beside Recordings even when the session document is offline", async () => {
  const user = userEvent.setup();
  ipc.handle("project_chat_list", () => [{ ...saved, answer: "Short answer: " + saved.answer + "\n\n### Evidence\nSee the retention policy." }]);
  ipc.api("GET", /^\/sessions\//, () => { throw Error("Offline"); });
  render(<ToastProvider><SessionDetail sessionId={recording} workspaceScope={scope} /></ToastProvider>);
  expect(screen.getByRole("tab", { name: "Recordings" })).toBeVisible();
  await user.click(screen.getByRole("tab", {name:"Project AI chat"}));
  expect(await screen.findByText(saved.answer!)).toBeVisible();
  const evidence = screen.getByText("Supporting evidence");
  expect(evidence.closest("details")!.open).toBe(false);
  await user.click(evidence);
  expect(screen.getByText("See the retention policy.")).toBeVisible();
  expect(screen.getByRole("radio",{name:"On this device"})).toBeChecked();
  expect(ipc.apiCalls().some(c=>c.path.startsWith("/project-chat-history"))).toBe(false);
});

it("shows automatic corrections in Work Saved facts and applies the user's edited approval", async () => {
  const user = userEvent.setup();
  const employer = {id:"org",name:"Acme",title:"Engineer",team:"",status:"active",current:true};
  const fact = {id:"fact",kind:"decision",title:"Retention",summary:"Old rule",body:{},status:"active",source:{}};
  const proposal = {id:"p",employer_id:"org",company_document_id:null,status:"pending",kind:"decision",title:"Correct retention",summary:"New rule",evidence:"Approved decision",body:{},source:{type:"project_chat",origin:"automatic"},target_node_id:"fact"};
  let approved = false;
  ipc.api("GET",/^\/employers$/,()=>({employers:[employer]}));
  ipc.api("GET",/^\/employers\/org\/memory$/,()=>({memory:[fact]}));
  ipc.api("GET",/^\/employers\/org\/logs$/,()=>({logs:[],next_before:null}));
  ipc.api("GET",/^\/proposals$/,()=>({proposals:approved?[]:[proposal]}));
  ipc.api("POST",/^\/proposals\/p\/approve$/,()=>{approved=true;return {};});
  render(<ToastProvider><Work /></ToastProvider>);
  await user.click(await screen.findByRole("tab",{name:"Saved facts"}));
  const heading = await screen.findByText("Project AI knowledge to review");
  const panel = within(heading.closest("section")!);
  expect(panel.getByText("Suggested correction to Retention · Post-meeting review")).toBeVisible();
  await user.click(panel.getByRole("button",{name:"Edit Correct retention"}));
  await user.type(panel.getByRole("textbox",{name:"Summary of Correct retention"})," for this team.");
  await user.click(panel.getByRole("button",{name:"Approve Correct retention"}));
  await waitFor(()=>expect(screen.queryByText("Project AI knowledge to review")).toBeNull());
  expect(last(ipc.apiCalls("POST"))?.body).toEqual({summary:"New rule for this team."});
});
