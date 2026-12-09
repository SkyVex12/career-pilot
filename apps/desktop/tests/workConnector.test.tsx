import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectAIModelPicker } from "../src/ProjectAIModelPicker";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { WorkConnectorSettings } from "../src/WorkConnectorSettings";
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
  getWorkConnectorStatus: vi.fn(),
  getLocalWorkProject: vi.fn(),
  getWorkAgentHub: vi.fn(),
  chooseWorkProject: vi.fn(),
  enableWorkConnector: vi.fn(),
  updateWorkConnectorSettings: vi.fn(),
  disableWorkConnector: vi.fn(),
}));

const connector = { id: "laptop", label: "Work laptop", project_label: "Orders", agent: "codex" as const, online: true };
const disconnected = { enabled: false, connectorId: null, projectPath: null, provider: null, label: null, lastError: null };
const connected = { enabled: true, connectorId: "laptop", projectPath: "/work/orders", provider: "claude" as const, label: "Work laptop", lastError: null };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(transport.listWorkConnectors).mockResolvedValue([connector]);
  vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue(disconnected);
  vi.mocked(transport.getLocalWorkProject).mockResolvedValue(null);
  vi.mocked(transport.getWorkAgentHub).mockRejectedValue(new Error('Unknown command agent_hub_state'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("work laptop connection", () => {
  it("does not automatically send a clicked card to the relay when local access could not be checked", async () => {
    vi.mocked(transport.getLocalWorkProject).mockRejectedValue(Error("Credential store unavailable"));
    const send = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Shared", error: null }));
    const request = { id: crypto.randomUUID(), requestKey: "card", question: "Which project?" };
    render(<WorkConnectorAsk accountScope="19" requestedQuestion={request} />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    await screen.findByText(/Couldn’t check this computer’s project access/);
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: connector.id } });
    await waitFor(() => expect(send).toHaveBeenCalledWith(connector.id, request.id, request.question, "19", undefined));
  });

  it("waits for local permission before a matching relay send, then isolates drafts and follow-ups if direct access disappears", async () => {
    const target = { ...connector, supports_model_settings: true };
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([target]);
    let confirm!: (result: transport.WorkConnector) => void;
    vi.mocked(transport.getLocalWorkProject).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; })).mockResolvedValue(null);
    const askLocal = vi.mocked(transport.createLocalWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Private local answer", error: null }));
    const askRemote = vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Shared answer", error: null }));
    const card = { id: crypto.randomUUID(), requestKey: "one", question: "Private local card" };
    const page = render(<WorkConnectorAsk accountScope="19" requestedQuestion={card} />);
    const selector = await screen.findByRole("combobox", { name: "Work laptop and project" });
    fireEvent.change(selector, { target: { value: target.id } });
    expect(screen.getByRole("textbox", { name: "Project question" })).toBeDisabled();
    expect(askRemote).not.toHaveBeenCalled();
    await act(async () => { confirm({ ...target, local: true }); });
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
    await waitFor(() => expect(askRemote).toHaveBeenCalledWith(target.id, expect.any(String), "New shared question", "19", undefined));
    page.rerender(<WorkConnectorAsk accountScope="19" requestedQuestion={{ ...card, requestKey: "explicitly resend" }} />);
    await waitFor(() => expect(askRemote).toHaveBeenCalledTimes(2));
    expect(askRemote.mock.calls[1][1]).not.toBe(card.id);
    expect(askRemote.mock.calls[1][4]).toEqual({ parent_id: askRemote.mock.calls[0][1],
      history: [{ question: "New shared question", answer: "Shared answer" }] });
  });

  it("offers the native folder before the remote list returns and keeps direct delivery when the relay later reports offline", async () => {
    vi.mocked(transport.getLocalWorkProject).mockResolvedValue({ ...connector, local: true });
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
    vi.mocked(transport.getLocalWorkProject).mockImplementation(async () => localGrant);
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
    expect(remoteSend).toHaveBeenCalledWith(mac.id, expect.any(String), "Inspect the remote project", "19", undefined);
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
    expect(localSend).toHaveBeenCalledWith(local.id, expect.any(String), "Inspect my local project", "19", undefined);
    expect(remoteSend).toHaveBeenCalledOnce();
  });

  it("opens local-only setup even when the remote list is unreachable and approves the chosen folder without relay sharing", async () => {
    vi.mocked(transport.listWorkConnectors).mockRejectedValue(Error("Network offline"));
    const ask = render(<WorkConnectorAsk accountScope="19" />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose a project on this computer" }));
    await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "open_main_settings", args: { destination: "local-project" } }));
    ask.unmount();
    vi.mocked(transport.listWorkConnectors).mockClear();
    vi.mocked(transport.chooseWorkProject).mockResolvedValue("/work/local");
    vi.mocked(transport.enableWorkConnector).mockResolvedValue({ ...connected, localOnly: true, projectPath: "/work/local" });
    render(<WorkConnectorSettings accountScope="19" initialLocalOnly />);
    expect(await screen.findByRole("checkbox", { name: "Also allow my other computers" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Choose project folder" }));
    await screen.findByText("/work/local");
    fireEvent.click(screen.getByRole("button", { name: "Use this project on this computer" }));
    await waitFor(() => expect(transport.enableWorkConnector).toHaveBeenCalledWith(expect.objectContaining({
      accountScope: "19", projectPath: "/work/local", localOnly: true,
    })));
    expect(await screen.findByText(/Sharing with other computers is off/)).toBeVisible();
    expect(transport.listWorkConnectors).not.toHaveBeenCalled();
  });

  it("identifies this computer by its account grant, distinguishes identical projects, and keeps a chosen remote until switched", async () => {
    const old = { ...connector, id: "10000000-0000-0000-0000-000000000001", online: false, last_seen_at: "2026-12-07T22:00:00Z" };
    const fresh = { ...connector, id: "10000000-0000-0000-0000-000000000002" };
    let paired: string | null = null;
    vi.mocked(transport.getLocalWorkProject).mockImplementation(async () => paired ? { ...fresh, local: true } : null);
    vi.mocked(transport.listWorkConnectors).mockResolvedValue([old, fresh]);
    render(<WorkConnectorAsk candidates={[]} accountScope="19" accountLabel="teammate@example.com" />);
    const select = await screen.findByLabelText("Work laptop and project");
    fireEvent.change(select, { target: { value: old.id } });
    expect(screen.getByText(/Last check-in/)).toBeVisible();
    expect(screen.getByText("Projects for teammate@example.com")).toBeVisible();
    paired = fresh.id;
    await act(async () => { await emit("work-connector-paired", { accountScope: "20", connectorId: fresh.id }); });
    expect(screen.queryByRole("option", { name: /This computer/ })).toBeNull();
    await act(async () => { await emit("work-connector-paired", { accountScope: "19", connectorId: fresh.id }); });
    expect(await screen.findByRole("option", { name: /This computer.*Orders.*00000002/ })).toHaveValue(fresh.id);
    expect(select).toHaveValue(old.id);
    expect(screen.getByRole("option", { name: /Orders.*00000001.*offline/ })).toHaveValue(old.id);
    fireEvent.click(screen.getByRole("button", { name: "Use this computer · Orders" }));
    expect(select).toHaveValue(fresh.id);
    expect(screen.queryByText(/relay hasn’t heard/)).toBeNull();
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
  });

  it("selects an explicitly paired exact ID as soon as it appears even if an old offline row has the same name", async () => {
    const previous = { ...connector, id: "old-grant", online: false };
    const current = { ...connector, id: "new-grant" };
    let paired: string | null = null;
    vi.mocked(transport.getLocalWorkProject).mockImplementation(async () => paired ? { ...current, local: true } : null);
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
    await screen.findByRole("option", { name: /Private B/ });
    await act(async () => { release([old]); });
    expect(screen.queryByRole("option", { name: /Private A/ })).toBeNull();
    expect(screen.getByLabelText("Work laptop and project")).toHaveValue("");
    expect(transport.getLocalWorkProject).toHaveBeenLastCalledWith("20");
  });

  it("blocks a detected question captured mid-switch until a fresh card action under the new overlay account", async () => {
    let current = settingsView({ account_scope: "19", ready: true, signed_in_as: "first@example.com" });
    ipc.handle("get_settings", () => current);
    vi.mocked(transport.listWorkConnectors).mockImplementation(async owner => [{ ...connector, id: owner === "19" ? "a" : "b" }]);
    vi.mocked(transport.createWorkQuestion).mockImplementation(async (_, id) => ({ id, status: "completed", answer: "Okay", error: null }));
    const props = { questions: [], overlay: true, open: true, onClose: vi.fn() };
    const page = render(<WorkLaptopPanel {...props} />);
    const selector = await screen.findByLabelText("Work laptop and project");
    fireEvent.change(selector, { target: { value: "a" } });
    current = settingsView({ account_scope: null, ready: false, account_changing: true });
    await act(async () => { await emit("copilot://settings", "20"); });
    await waitFor(() => expect(screen.queryByLabelText("Work laptop and project")).toBeNull());
    const oldAction = { requestKey: "old-action", id: "old-question", question: "First account question" };
    page.rerender(<WorkLaptopPanel {...props} requestedQuestion={oldAction} />);
    current = settingsView({ account_scope: "20", ready: true, signed_in_as: "second@example.com" });
    await act(async () => { await emit("copilot://settings", "20"); });
    await screen.findByText("Projects for second@example.com");
    await screen.findByLabelText("Work laptop and project");
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
    page.rerender(<WorkLaptopPanel {...props} requestedQuestion={{ requestKey: "new-action", id: "new-question", question: "Second account question" }} />);
    await waitFor(() => expect(transport.createWorkQuestion).toHaveBeenCalledWith("b", "new-question", "Second account question", "20", undefined));
  });

  it("pins configuration and folder selection to the current account and requires a new explicit grant", async () => {
    let finish!: (folder: string) => void;
    vi.mocked(transport.getWorkConnectorStatus).mockImplementation(async owner => owner === "19" ? connected : disconnected);
    vi.mocked(transport.chooseWorkProject).mockImplementation(async owner => owner === "20" ? new Promise(resolve => { finish = resolve; }) : "/private/c");
    vi.mocked(transport.enableWorkConnector).mockResolvedValue({ ...connected, projectPath: "/private/c" });
    const view = render(<WorkConnectorSettings accountScope="19" accountLabel="a@example.com" />);
    expect(await screen.findByText("/work/orders")).toBeVisible();
    view.rerender(<WorkConnectorSettings accountReady={false} />);
    expect(screen.queryByText("/work/orders")).toBeNull();
    view.rerender(<WorkConnectorSettings accountScope="20" accountLabel="b@example.com" />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose project folder" }));
    expect(transport.chooseWorkProject).toHaveBeenCalledWith("20");
    view.rerender(<WorkConnectorSettings accountScope="21" accountLabel="c@example.com" />);
    await act(async () => { finish("/private/b"); });
    expect(screen.queryByText("/private/b")).toBeNull();
    expect(await screen.findByRole("button", { name: "Connect this project" })).toBeDisabled();
    expect(transport.enableWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Choose project folder" }));
    await screen.findByText("/private/c");
    fireEvent.click(screen.getByRole("button", { name: "Connect this project" }));
    await waitFor(() => expect(transport.enableWorkConnector).toHaveBeenCalledWith(expect.objectContaining({ accountScope: "21", projectPath: "/private/c" })));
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
    expect(screen.getByText("Remove Work laptop from this account?")).toBeVisible();
    expect(transport.removeWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(transport.removeWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove from account…" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove work laptop" }));
    await waitFor(() => expect(transport.removeWorkConnector).toHaveBeenCalledWith("laptop", "account-one"));
    expect(screen.queryByRole("option", { name: /Work laptop · Orders/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Second laptop · Billing/ })).toBeInTheDocument();
  });

  it("can clear an unreadable local pairing and displays the native recovery message", async () => {
    vi.mocked(transport.getWorkConnectorStatus).mockRejectedValue(new Error("Could not restore saved pairing."));
    vi.mocked(transport.disableWorkConnector).mockResolvedValue({ ...disconnected, lastError: "Remove the offline laptop from the original CoRuby account." });
    render(<WorkConnectorSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Clear saved connection…" }));
    expect(transport.disableWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear connection" }));
    expect(await screen.findByText("Remove the offline laptop from the original CoRuby account.")).toBeVisible();
    expect(transport.disableWorkConnector).toHaveBeenCalledOnce();
  });

  it("pairs the device's default ACP agent by local profile ID and keeps its own model settings", async () => {
    vi.mocked(transport.getWorkAgentHub).mockResolvedValue({ default_id: "reviewer", profiles: [
      { id: "codex", provider: "codex", name: "Codex", available: true },
      { id: "reviewer", provider: "acp", name: "Project Reviewer", available: true },
      { id: "absent", provider: "acp", name: "Missing tool", available: false },
    ] });
    vi.mocked(transport.chooseWorkProject).mockResolvedValue("/work/orders");
    vi.mocked(transport.enableWorkConnector).mockResolvedValue({
      ...connected, provider: "acp", agentProfileId: "reviewer", agentLabel: "Project Reviewer",
    });
    render(<WorkConnectorSettings />);
    const provider = await screen.findByLabelText("Local AI");
    await waitFor(() => expect(provider).toHaveValue("reviewer"));
    expect(screen.getByRole("option", { name: "Missing tool (unavailable)" })).toBeDisabled();
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();
    fireEvent.change(provider, { target: { value: "codex" } });
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(/Sol/i);
    fireEvent.change(provider, { target: { value: "reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose project folder" }));
    await screen.findByText("/work/orders");
    fireEvent.click(screen.getByRole("button", { name: "Connect this project" }));
    await screen.findByRole("button", { name: "Disconnect this project" });
    expect(transport.enableWorkConnector).toHaveBeenCalledWith({ workContext: true, projectPath: "/work/orders", provider: "acp",
      agentProfileId: "reviewer", label: "Work laptop", model: null, effort: null });
    expect(screen.getByText(/uses the model and reasoning settings/)).toHaveTextContent("Project Reviewer");
    expect(screen.queryByRole("button", { name: "Save defaults" })).toBeNull();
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

  it("pairs the selected folder and agent and allows local disconnection", async () => {
    vi.mocked(transport.chooseWorkProject).mockResolvedValue("/work/orders");
    vi.mocked(transport.enableWorkConnector).mockResolvedValue(connected);
    vi.mocked(transport.disableWorkConnector).mockResolvedValue(disconnected);
    render(<WorkConnectorSettings />);
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveTextContent(/Sol/i);
    expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toHaveTextContent("Low");
    fireEvent.change(await screen.findByLabelText("Local AI"), { target: { value: "claude" } });
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(/Sonnet/i);
    expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toHaveAccessibleDescription(/Older models may require CLI effort default/);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /Haiku/i }));
    fireEvent.click(screen.getByRole("button", { name: "Choose project folder" }));
    await screen.findByText("/work/orders");
    fireEvent.click(screen.getByRole("button", { name: "Connect this project" }));
    await screen.findByRole("button", { name: "Disconnect this project" });
    expect(transport.enableWorkConnector).toHaveBeenCalledWith({ workContext: true, projectPath: "/work/orders", provider: "claude", label: "Work laptop", model: "haiku", effort: "low" });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect this project" }));
    await screen.findByRole("button", { name: "Connect this project" });
    expect(transport.disableWorkConnector).toHaveBeenCalledOnce();
  });

  it("keeps a failed enrollment visible beside Connect through status checks and clears it after a successful retry", async () => {
    vi.useFakeTimers();
    const message = "Could not register this laptop with your account.";
    vi.mocked(transport.chooseWorkProject).mockResolvedValue("/work/orders");
    const enable = vi.mocked(transport.enableWorkConnector)
      .mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(connected);
    await act(async () => { render(<WorkConnectorSettings accountScope="19" />); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Choose project folder" })); });
    const connect = screen.getByRole("button", { name: "Connect this project" });
    await act(async () => { fireEvent.click(connect); });
    expect(connect).toHaveAccessibleDescription(message);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(transport.getWorkConnectorStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(connect).toHaveAccessibleDescription(message);
    await act(async () => { fireEvent.click(connect); });
    expect(enable).toHaveBeenCalledTimes(2);
    expect(transport.chooseWorkProject).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect this project" })).toBeVisible();
  });

  it.each(["explicit refresh", "background check"])("restores an older connection after a failed enrollment via %s", async recovery => {
    vi.useFakeTimers();
    const message = "This account already has a project. Refresh its connection before replacing it.";
    vi.mocked(transport.chooseWorkProject).mockResolvedValue("/work/new");
    vi.mocked(transport.enableWorkConnector).mockRejectedValue(new Error(message));
    await act(async () => { render(<WorkConnectorSettings accountScope="19" />); });
    fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
    fireEvent.click(screen.getByRole("option", { name: "High" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Choose project folder" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Connect this project" })); });
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue({ ...connected, effort: "medium" });
    if (recovery === "explicit refresh") {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh connection" })); });
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    }
    expect(transport.getWorkConnectorStatus).toHaveBeenLastCalledWith("19", recovery === "explicit refresh");
    expect(screen.getByText("/work/orders")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toHaveTextContent("Medium");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(transport.enableWorkConnector).toHaveBeenCalledOnce();
  });

  it("grants and revokes read-only GitHub access on this laptop for the signed-in account's connected project", async () => {
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue({ ...connected, localOnly: true });
    const setAccess = vi.fn(({ enabled }) => ({ ...connected, localOnly: true, githubRepository: enabled ? "example/orders" : null }));
    ipc.handle("work_connector_set_access", setAccess);
    render(<WorkConnectorSettings accountScope="19" />);
    const checkbox = await screen.findByRole("checkbox", { name: "Read GitHub pull requests" });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(/this computer’s GitHub CLI sign-in/);
    fireEvent.click(checkbox);
    expect(await screen.findByText("example/orders")).toBeVisible();
    expect(checkbox).toBeChecked();
    expect(setAccess).toHaveBeenLastCalledWith({ accountScope: "19", connectorId: "laptop", source: "github", enabled: true });
    fireEvent.click(checkbox);
    await waitFor(() => expect(checkbox).not.toBeChecked());
    expect(screen.queryByText("example/orders")).toBeNull();
    expect(setAccess).toHaveBeenLastCalledWith({ accountScope: "19", connectorId: "laptop", source: "github", enabled: false });
    expect(transport.enableWorkConnector).not.toHaveBeenCalled();
  });

  it("retains the GitHub grant state if an update fails and only offers it for a project on this computer", async () => {
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue(connected);
    ipc.handle("work_connector_set_access", () => { throw new Error("Sign in to GitHub CLI on this computer."); });
    const view = render(<WorkConnectorSettings accountScope="19" />);
    const checkbox = await screen.findByRole("checkbox", { name: "Read GitHub pull requests" });
    fireEvent.click(checkbox);
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in to GitHub CLI on this computer.");
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeEnabled();
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue(disconnected);
    view.rerender(<WorkConnectorSettings accountScope="20" />);
    expect(await screen.findByRole("button", { name: "Choose project folder" })).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: "Read GitHub pull requests" })).toBeNull();
  });

  it("lets the owner add work connections and project chats to an existing folder without reconnecting", async () => {
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue(connected);
    const apply = vi.fn(({ enabled }) => ({ ...connected, workContext: enabled }));
    ipc.handle("work_connector_set_access", apply);
    render(<WorkConnectorSettings accountScope="19" />);
    const toggle = await screen.findByRole("checkbox", { name: "Use work agent context" });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(/Jira and Slack/);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(apply).toHaveBeenLastCalledWith({ accountScope: "19", connectorId: "laptop", source: "workContext", enabled: true });
    expect(transport.enableWorkConnector).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
  });

  it("saves an existing connection's model defaults without disconnecting, retaining edits on a failed save", async () => {
    vi.mocked(transport.getWorkConnectorStatus).mockResolvedValue(connected);
    const save = vi.mocked(transport.updateWorkConnectorSettings)
      .mockRejectedValueOnce(new Error("Work laptop is offline"))
      .mockResolvedValueOnce({ ...connected, model: null, effort: "medium" });
    render(<WorkConnectorSettings />);
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveTextContent("CLI model default");
    expect(screen.getByRole("button", { name: "Save defaults" })).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
    fireEvent.click(screen.getByRole("option", { name: "Medium" }));
    fireEvent.click(screen.getByRole("button", { name: "Save defaults" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Work laptop is offline");
    expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toHaveTextContent("Medium");
    fireEvent.click(screen.getByRole("button", { name: "Save defaults" }));
    expect(await screen.findByText("Defaults saved.")).toBeVisible();
    expect(save).toHaveBeenCalledWith({ model: null, effort: "medium" });
    expect(screen.getByRole("button", { name: "Save defaults" })).toBeDisabled();
    expect(transport.disableWorkConnector).not.toHaveBeenCalled();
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
    const current = { id: "next", question: "Did the migration finish?" };
    const queued = { id: "second", question: "When will it ship?" };
    const page = render(<WorkConnectorAsk candidates={[old]} accountScope="local/account" />);
    fireEvent.change(await screen.findByLabelText("Work laptop and project"), { target: { value: "laptop" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(transport.createWorkQuestion).not.toHaveBeenCalled();
    vi.useFakeTimers();
    await act(async () => { page.rerender(<WorkConnectorAsk candidates={[old, current, queued]} accountScope="local/account" />); });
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
