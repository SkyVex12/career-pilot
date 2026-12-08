import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkConnectorAsk } from "../src/WorkConnectorAsk";
import { WorkConnectorSettings } from "../src/WorkConnectorSettings";
import * as transport from "../src/workConnector";

vi.mock("../src/workConnector", async importOriginal => ({
  ...await importOriginal<typeof import("../src/workConnector")>(),
  listWorkConnectors: vi.fn(),
  removeWorkConnector: vi.fn(),
  createWorkQuestion: vi.fn(),
  getWorkQuestion: vi.fn(),
  getWorkConnectorStatus: vi.fn(),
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
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("work laptop connection", () => {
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
    expect(transport.enableWorkConnector).toHaveBeenCalledWith({ projectPath: "/work/orders", provider: "claude", label: "Work laptop", model: "haiku", effort: "low" });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect this project" }));
    await screen.findByRole("button", { name: "Connect this project" });
    expect(transport.disableWorkConnector).toHaveBeenCalledOnce();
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
    expect(screen.getAllByText("Waiting for the work laptop…")).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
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
