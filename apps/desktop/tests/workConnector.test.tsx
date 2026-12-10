import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectAIModelPicker } from "../src/ProjectAIModelPicker";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { WorkLaptopPanel } from "../src/WorkLaptopPanel";
import { settingsView } from "./fixtures";
import { ipc } from "./ipc";
import * as transport from "../src/workConnector";

vi.mock("../src/workConnector", async importOriginal => ({
  ...await importOriginal<typeof import("../src/workConnector")>(),
  listWorkConnectors: vi.fn(),
  removeWorkConnector: vi.fn(),
  createWorkQuestion: vi.fn(),
  createLocalWorkQuestion: vi.fn(),
  getWorkQuestion: vi.fn(),
  getLocalWorkProjects: vi.fn(),
}));

const connector = { id: "laptop", label: "Work laptop", project_label: "Orders", agent: "codex" as const, online: true };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([connector]);
  vi.mocked(transport.getLocalWorkProjects).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("work laptop connection", () => {
  it("hides a rejected meeting payload from the error card and preserves the original error for a plain question", async () => {
    const { createWorkQuestion } = await vi.importActual<typeof transport>("../src/workConnector");
    const discussion = "Participant: Unannounced customer rollout.";
    const plainError = "Invalid question ID (HTTP 422)";
    ipc.api("POST", /^\/work-connectors\/laptop\/questions$/, (_path, body) => {
      if ((body as transport.WorkQuestionOptions).meeting_context) {
        throw "Unexpected meeting_context field: " + discussion + " (HTTP 422)";
      }
      throw plainError;
    });
    const attempt = createWorkQuestion(connector.id, "question", "When is the rollout?", "owner",
      { answer_mode: "meeting", meeting_context: discussion });
    await expect(attempt).rejects.toThrow(/could not accept the meeting discussion/i);
    await expect(attempt).rejects.not.toThrow(discussion);
    expect(ipc.apiCalls("POST")).toHaveLength(1);
    await expect(createWorkQuestion(connector.id, "plain", "What is pending?", "owner")).rejects.toBe(plainError);
  });

  it("keeps the overlay heading and project picker on one row while resizing the editor and preserving the draft", async () => {
    ipc.handle("get_settings", () => settingsView({ account_scope: "19", ready: true }));
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Done", error: null }));
    const props = { open: true, onClose: vi.fn() };
    const page = render(<WorkLaptopPanel {...props} />);
    const selector = await screen.findByLabelText("Work laptop and project");
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.change(selector, { target: { value: connector.id } });
    const field = screen.getByRole("textbox", { name: "Project question" });
    fireEvent.change(field, { target: { value: "Keep this draft" } });

    page.rerender(<WorkLaptopPanel {...props} overlay />);
    const chat = screen.getByRole("region", { name: "Project AI conversation" });
    const history = screen.getByRole("region", { name: "Project conversation" });
    const heading = screen.getByRole("heading", { name: "Project AI" });
    const header = heading.parentElement!;
    const overlayPicker = within(header).getByRole("combobox", { name: "Work laptop and project" });
    expect(heading).toHaveClass("ov-pane-head");
    expect(header).toContainElement(screen.getByRole("button", { name: "Close Project AI" }));
    expect(header.nextElementSibling).toBe(history);
    expect(screen.queryByRole("separator", { name: "Resize Project AI options" })).toBeNull();
    expect(screen.queryByText(/New questions ·|Questions go to/)).toBeNull();
    const input = screen.getByRole("separator", { name: "Resize Project AI message input" });
    expect(input.previousElementSibling).toBe(history);
    expect(input.nextElementSibling).toContainElement(field);

    chat.style.flexDirection = "column";
    const heights = [[chat, 500], [history, 290], [input.nextElementSibling!, 100]] as const;
    for (const [element, height] of heights) vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ height } as DOMRect);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(chat.style.getPropertyValue("--ov-project-input-size")).toBe("25%");
    expect(overlayPicker).toHaveValue(connector.id);
    expect(field).toHaveValue("Keep this draft");
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText("Done");
  });

  it("switches agents and refreshes the selected project from its overlay header", async () => {
    const agents = [{ id: "codex", name: "Codex", provider: "codex" as const },
      { id: "reviewer", name: "Reviewer", provider: "acp" as const }];
    const list = vi.mocked(transport.listWorkConnectors).mockResolvedValue([{ ...connector, agents }]);
    const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Done", error: null }));
    render(<WorkConnectorAsk overlay accountScope="19" accountLabel="owner@example.com" />);
    const picker = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.click(picker);
    const menu = screen.getByRole("listbox", { name: "Work laptop and project" });
    expect(within(menu).getByText("Work laptop")).toBeVisible();
    fireEvent.click(within(menu).getByRole("option", { name: "Orders" }));
    expect(picker).toHaveTextContent("Orders");
    const options = screen.getByRole("combobox", { name: "Project options" });
    expect(options).toHaveValue("codex");
    fireEvent.change(options, { target: { value: "reviewer" } });
    const editor = screen.getByRole("textbox", { name: "Project question" });
    fireEvent.change(editor, { target: { value: "Review this project" } });
    const beforeRefresh = list.mock.calls.length;
    fireEvent.change(options, { target: { value: within(options).getByRole("option", { name: "Refresh projects" }).getAttribute("value") } });
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(beforeRefresh));
    expect(options).toHaveValue("reviewer");
    expect(editor).toHaveValue("Review this project");
    expect(screen.queryByText(/owner@example.com|Questions go to|New questions ·/)).toBeNull();
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith(connector.id, expect.any(String), "Review this project", "19", { answer_mode: "standalone", agent_id: "reviewer" }));
  });

  it("does not automatically send a clicked card to the relay when local access could not be checked", async () => {
    vi.mocked(transport.getLocalWorkProjects).mockRejectedValue(Error("Credential store unavailable"));
    const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Shared", error: null }));
    const request = { id: crypto.randomUUID(), requestKey: "card", question: "Which project?" };
    render(<WorkConnectorAsk accountScope="19" requestedQuestion={request} />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    await screen.findByText(/Couldn’t check this computer’s project access/);
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: connector.id } });
    await waitFor(() => expect(send).toHaveBeenCalledWith(connector.id, request.id, request.question, "19", { answer_mode: "standalone" }));
  });

  it("waits for local permission before a matching relay send, then isolates drafts and follow-ups if direct access disappears", async () => {
    const target = { ...connector, supports_model_settings: true };
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([target]);
    let confirm!: (result: transport.WorkConnector[]) => void;
    vi.mocked(transport.getLocalWorkProjects).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; })).mockResolvedValue([]);
    const askLocal = vi.mocked(transport.createLocalWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Private local answer", error: null }));
    const askRemote = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Shared answer", error: null }));
    const card = { id: crypto.randomUUID(), requestKey: "one", question: "Private local card" };
    const page = render(<WorkConnectorAsk accountScope="19" requestedQuestion={card} />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.change(selector, { target: { value: target.id } });
    expect(screen.getByRole("textbox", { name: "Project question" })).toBeDisabled();
    expect(askRemote).not.toHaveBeenCalled();
    await act(async () => { confirm([{ ...target, local: true }]); });
    expect(await screen.findByText("Private local answer")).toBeVisible();
    expect(askLocal).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("textbox", { name: "Project question" }), { target: { value: "Private unsent draft" } });
    await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: null }); });
    await screen.findByText(/Your local project is unavailable/);
    expect(selector).toHaveValue("");
    expect(askRemote).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: target.id } });
    expect(screen.getByRole("textbox", { name: "Project question" })).toHaveValue("");
    expect(screen.queryByText("Private local answer")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Project question" }), { target: { value: "New shared question" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Project question" }), { key: "Enter" });
    await waitFor(() => expect(askRemote).toHaveBeenCalledWith(target.id, expect.any(String), "New shared question", "19", { answer_mode: "standalone" }));
    page.rerender(<WorkConnectorAsk accountScope="19" requestedQuestion={{ ...card, requestKey: "explicitly resend" }} />);
    await waitFor(() => expect(askRemote).toHaveBeenCalledTimes(2));
    expect(askRemote.mock.calls[1][1]).not.toBe(card.id);
    expect(askRemote.mock.calls[1][4]).toEqual({ answer_mode: "standalone", parent_id: askRemote.mock.calls[0][1],
      history: [{ question: "New shared question", answer: "Shared answer" }] });
  });

  it("offers the native folder before the remote list returns and keeps direct delivery when the relay later reports offline", async () => {
    vi.mocked(transport.getLocalWorkProjects).mockResolvedValue([{ ...connector, local: true }]);
    let finish!: (rows: typeof connector[]) => void;
    vi.mocked(transport.listWorkConnectors).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<WorkConnectorAsk accountScope="19" />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    await waitFor(() => expect(selector).toHaveValue(connector.id));
    expect(screen.getByText("Questions run on this computer.")).toBeVisible();
    await act(async () => { finish([{ ...connector, online: false }]); });
    expect(screen.getAllByRole("option", { name: /Orders/ })).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /offline/ })).toBeNull();
    expect(screen.queryByText(/hasn’t heard from/)).toBeNull();
  });

  it("keeps the selected remote host and draft while opening local setup, then switches only when requested", async () => {
    const mac = { ...connector, id: "remote-mac", label: "Asset Panda laptop", project_label: "pioneer", agent: "claude" as const };
    const local = { ...connector, id: "windows-project", project_label: "Local workspace", local: true };
    let localGrant: transport.WorkConnector | null = null;
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([mac]);
    vi.mocked(transport.getLocalWorkProjects).mockImplementation(async () => localGrant ? [localGrant] : []);
    const remoteSend = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "From the Mac", error: null }));
    const localSend = vi.mocked(transport.createLocalWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "From this computer", error: null }));
    render(<WorkConnectorAsk accountScope="19" />);
    const picker = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.change(picker, { target: { value: mac.id } });
    expect(await screen.findByText("Questions go to Claude Code on Asset Panda laptop.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Choose a project on this computer" })).toBeNull();

    const composer = screen.getByRole("textbox", { name: "Project question" });
    fireEvent.change(composer, { target: { value: "Inspect the remote project" } });
    const setup = screen.getByRole("option", { name: "Set up a project on this computer…" });
    fireEvent.change(picker, { target: { value: setup.getAttribute("value") } });
    await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "open_main_settings", args: { destination: "local-project" } }));
    expect(picker).toHaveValue(mac.id);
    expect(composer).toHaveValue("Inspect the remote project");
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText("From the Mac")).toBeVisible();
    expect(remoteSend).toHaveBeenCalledWith(mac.id, expect.any(String), "Inspect the remote project", "19", { answer_mode: "standalone" });
    expect(localSend).not.toHaveBeenCalled();

    localGrant = local;
    await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: local.id }); });
    const switchToLocal = await screen.findByRole("button", { name: "Use this computer · Local workspace" });
    expect(picker).toHaveValue(mac.id);
    fireEvent.click(switchToLocal);
    expect(picker).toHaveValue(local.id);
    expect(screen.getByText("Questions run on this computer.")).toBeVisible();
    expect(screen.queryByText("From the Mac")).toBeNull();
    const localComposer = screen.getByRole("textbox", { name: "Project question" });
    fireEvent.change(localComposer, { target: { value: "Inspect my local project" } });
    fireEvent.keyDown(localComposer, { key: "Enter" });
    expect(await screen.findByText("From this computer")).toBeVisible();
    expect(localSend).toHaveBeenCalledWith(local.id, expect.any(String), "Inspect my local project", "19", { answer_mode: "standalone" });
    expect(remoteSend).toHaveBeenCalledOnce();
  });

  it("opens local project setup even when the remote list is unreachable", async () => {
    vi.mocked(transport.listWorkConnectors).mockRejectedValue(Error("Network offline"));
    const ask = render(<WorkConnectorAsk accountScope="19" />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose a project on this computer" }));
    await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "open_main_settings", args: { destination: "local-project" } }));
    ask.unmount();
  });

  it("identifies this computer by its account grant, distinguishes identical projects, and keeps a chosen remote until switched", async () => {
    const old = { ...connector, id: "10000000-0000-0000-0000-000000000001", online: false, last_seen_at: "2026-12-07T22:00:00Z" };
    const fresh = { ...connector, id: "10000000-0000-0000-0000-000000000002" };
    let paired: string | null = null;
    vi.mocked(transport.getLocalWorkProjects).mockImplementation(async () => paired ? [{ ...fresh, local: true }] : []);
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([old, fresh]);
    render(<WorkConnectorAsk candidates={[]} accountScope="19" accountLabel="teammate@example.com" />);
    const select = await screen.findByLabelText("Work laptop and project");
    fireEvent.change(select, { target: { value: old.id } });
    expect(screen.getByText(/Last check-in/)).toBeVisible();
    expect(screen.getByText("Projects for teammate@example.com")).toBeVisible();
    paired = fresh.id;
    await act(async () => { await emit("work-connector-paired", { accountScope: "20", connectorId: fresh.id }); });
    expect(screen.queryByRole("option", { name: /Orders.*00000002/ })?.closest("optgroup")).toHaveAttribute("label", "Work laptop");
    await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: fresh.id }); });
    const localOption = await screen.findByRole("option", { name: /Orders.*This computer/ });
    expect(localOption).toHaveValue(fresh.id);
    expect(localOption.closest("optgroup")).toHaveAttribute("label", "This computer");
    expect(select).toHaveValue(old.id);
    expect(screen.getByRole("option", { name: /Orders.*Work laptop.*offline/ })).toHaveValue(old.id);
    fireEvent.click(screen.getByRole("button", { name: "Use this computer · Orders" }));
    expect(select).toHaveValue(fresh.id);
    expect(screen.queryByText(/relay hasn’t heard/)).toBeNull();
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  });

  it("selects an explicitly paired exact ID as soon as it appears even if an old offline row has the same name", async () => {
    const previous = { ...connector, id: "old-grant", online: false };
    const current = { ...connector, id: "new-grant" };
    let paired: string | null = null;
    vi.mocked(transport.getLocalWorkProjects).mockImplementation(async () => paired ? [{ ...current, local: true }] : []);
    vi.mocked(transport.listWorkConnectors).mockImplementation(async () => paired ? [previous, current] : [previous]);
    render(<WorkConnectorAsk accountScope="19" />);
    const select = await screen.findByLabelText("Work laptop and project");
    expect(select).toHaveValue("");
    paired = current.id;
    await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: current.id }); });
    await waitFor(() => expect(select).toHaveValue(current.id));
    fireEvent.change(select, { target: { value: "" } });
    expect(select).toHaveValue("");
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  });

  it("removes the previous account immediately during a switch and ignores its late list response", async () => {
    const old = { ...connector, id: "prior-laptop", label: "Private A" }, current = { ...connector, id: "current-laptop", label: "Private B" };
    let release!: (rows: typeof old[]) => void;
    const pending = new Promise<typeof old[]>(resolve => { release = resolve; });
    let first = true;
    vi.mocked(transport.listWorkConnectors).mockImplementation(async owner => {
      if (owner === "20") return [current];
      if (!first) return pending;
      first = false;
      return [old];
    });
    const view = render(<WorkConnectorAsk accountScope="19" accountLabel="a@example.com" />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: old.id } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh work laptops" }));
    view.rerender(<WorkConnectorAsk accountScope="20" accountLabel="b@example.com" />);
    expect(screen.queryByText(/Private A|a@example.com/)).toBeNull();
    await screen.findByRole("group", { name: "Private B" });
    await act(async () => { release([old]); });
    expect(screen.queryByRole("group", { name: "Private A" })).toBeNull();
    expect(screen.getByLabelText("Work laptop and project")).toHaveValue("");
    expect(transport.getLocalWorkProjects).toHaveBeenLastCalledWith("20");
  });

  it("blocks a detected question captured mid-switch until a fresh card action under the new overlay account", async () => {
    let current = settingsView({ account_scope: "19", ready: true, signed_in_as: "first@example.com" });
    ipc.handle("get_settings", () => current);
    vi.mocked(transport.listWorkConnectors).mockImplementation(async owner => [{ ...connector, id: owner === "19" ? "a" : "b" }]);
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Okay", error: null }));
    const props = { overlay: true, open: true, onClose: vi.fn() };
    const page = render(<WorkLaptopPanel {...props} />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.click(selector);
    fireEvent.click(screen.getByRole("option", { name: /^Orders/ }));
    current = settingsView({ account_scope: null, ready: false, account_changing: true });
    await act(async () => { await emit("copilot://settings", "20"); });
    await waitFor(() => expect(screen.queryByLabelText("Work laptop and project")).toBeNull());
    const oldAction = { requestKey: "old-action", id: "old-question", question: "First account question" };
    page.rerender(<WorkLaptopPanel {...props} requestedQuestion={oldAction} />);
    current = settingsView({ account_scope: "20", ready: true, signed_in_as: "second@example.com" });
    await act(async () => { await emit("copilot://settings", "20"); });
    const nextSelector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.click(nextSelector);
    expect(screen.getByRole("option", { name: /^Orders/ })).toBeVisible();
    fireEvent.keyDown(nextSelector, { key: "Escape" });
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
    page.rerender(<WorkLaptopPanel {...props} requestedQuestion={{ requestKey: "new-action", id: "new-question", question: "Second account question" }} />);
    await waitFor(() => expect(transport.createWorkQuestion).toHaveBeenCalledWith("b", "new-question", "Second account question", "20", { answer_mode: "standalone" }));
  });

  it("removes the named offline project only after confirmation in settings", async () => {
    const offline = { ...connector, online: false };
    const other = { ...connector, id: "other", label: "Second laptop", project_label: "Billing" };
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([offline, other]);
    vi.mocked(transport.removeWorkConnector).mockResolvedValue(null);
    const page = render(<WorkConnectorAsk candidates={[]} accountScope="account-one" />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: "laptop" } });
    expect(screen.queryByRole("button", { name: "Remove from account…" })).toBeNull();
    page.rerender(<WorkConnectorAsk manageConnections accountScope="account-one" />);
    fireEvent.click(screen.getByRole("button", { name: "Remove from account…" }));
    expect(screen.getByText("Remove Orders from this account?")).toBeVisible();
    expect(transport.removeWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(transport.removeWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove from account…" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove project" }));
    await waitFor(() => expect(transport.removeWorkConnector).toHaveBeenCalledWith("laptop", "account-one"));
    expect(screen.queryByRole("option", { name: /Orders/ })).toBeNull();
    expect(within(screen.getByRole("group", { name: "Second laptop" })).getByRole("option", { name: /Billing/ })).toBeInTheDocument();
  });

  it("navigates the live toolbar menus by keyboard and identifies the inherited choice", () => {
    const onChange = vi.fn();
    render(<ProjectAIModelPicker compact inherited provider="claude" value={{ model: "sonnet", effort: "low" }} onChange={onChange} />);
    const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
    expect(effort).toHaveAccessibleDescription(/Using the project defaults/);
    effort.focus();
    fireEvent.keyDown(effort, { key: " " });
    expect(screen.getByRole("option", { name: "Low", selected: true })).toBeVisible();
    fireEvent.keyDown(effort, { key: "ArrowDown" });
    fireEvent.keyDown(effort, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ model: "sonnet", effort: "medium" });
    expect(effort).toHaveFocus();
    const model = screen.getByRole("combobox", { name: "Model" });
    fireEvent.keyDown(model, { key: "Enter" });
    expect(screen.getByRole("option", { name: "Claude Sonnet", selected: true })).toBeVisible();
    fireEvent.keyDown(model, { key: "Escape" });
    expect(model).toHaveAttribute("aria-expanded", "false");
  });

  it("retries with the same question ID after an uncertain submission", async () => {
    const create = vi.mocked(transport.createWorkQuestion);
    create.mockRejectedValueOnce(new Error("Connection interrupted"));
    create.mockImplementation(async (_connectorId, id) => ({ id, status: "completed", answer: "Project answer.", error: null }));
    render(<WorkConnectorAsk />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: "laptop" } });
    fireEvent.change(screen.getByLabelText("Project question"), { target: { value: "What changed?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask work laptop" }));
    await screen.findByText("Connection interrupted");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Project answer.");
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  });

  it("forwards each newly confirmed question once after opt-in, including batched and reordered updates", async () => {
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_connectorId, id) => ({ id, status: "queued", answer: null, error: null }));
    vi.mocked(transport.getWorkQuestion).mockImplementation(async (_connectorId, id) => ({ id, status: "completed", answer: "The migration finished.", error: null }));
    const old = { id: "old", question: "What did we discuss before pairing?" };
    const current = { id: "next", question: "Did the migration finish?", requiresProjectContext: true };
    const queued = { id: "second", question: "When will it ship?", requiresProjectContext: true };
    const page = render(<WorkConnectorAsk candidates={[old]} accountScope="local/account" />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: "laptop" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
    vi.useFakeTimers();
    page.rerender(<WorkConnectorAsk candidates={[old, { ...current, requiresProjectContext: undefined }]} accountScope="local/account" />);
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
    await act(async () => { page.rerender(<WorkConnectorAsk candidates={[{ ...old, requiresProjectContext: true }, current, queued]} accountScope="local/account" />); });
    expect(transport.createWorkQuestion).toHaveBeenCalledTimes(2);
    expect(vi.mocked(transport.createWorkQuestion).mock.calls.map(args => args[2]).sort()).toEqual([current.question, queued.question].sort());
    expect(vi.mocked(transport.createWorkQuestion).mock.calls.every(args => args[3] === "local/account")).toBe(true);
    expect(vi.mocked(transport.createWorkQuestion).mock.calls.map(args => args[1]).sort()).toEqual([current.id, queued.id].sort());
    expect(transport.getWorkQuestion).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText("The migration finished.")).toHaveLength(2);
    page.rerender(<WorkConnectorAsk candidates={[queued, old]} accountScope="local/account" />);
    expect(transport.createWorkQuestion).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("checkbox"));
    page.rerender(<WorkConnectorAsk candidates={[current, { id: "third", question: "Anything else?" }]} accountScope="local/account" />);
    expect(transport.createWorkQuestion).toHaveBeenCalledTimes(2);
  });

  it("allows a question to wait for a disconnected laptop and shows expiry", async () => {
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([{ ...connector, online: false }]);
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_connectorId, id) => ({ id, status: "expired", answer: null, error: null }));
    render(<WorkConnectorAsk candidates={[]} />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: "laptop" } });
    fireEvent.change(screen.getByLabelText("Project question"), { target: { value: "Hello?" } });
    expect(screen.getByText(/wait up to five minutes/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Ask work laptop" }));
    expect(await screen.findByText("The question expired before the work laptop answered.")).toBeVisible();
  });
});
