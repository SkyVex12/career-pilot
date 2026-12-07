import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { McpWorkspace, PersonalAI } from "../src/PersonalAI";
import { ipc } from "./ipc";

const setup = { available: true, endpoint: "https://coruby.example/v1/personal-ai/mcp", client_ids: ["claude", "chatgpt"] };
const connectionsPath = /^\/personal-ai\/oauth\/connections$/;
const grant = { id: "grant", client_id: "claude", scope: "work:read work:write work:documents", expires_at: 1790000000 };
const brief = {
  title: "Progress", prepared_at: "2026-11-19T12:00:00Z",
  items: [{ id: "i1", text: "Shipped queue", provenance: "user_report", source_ids: [] }],
  sources: [], coverage_gaps: ["No tracker access"],
};
const request = () => ({
  id: "r1", scope: { title: "Standup", questions: ["What shipped?"], date_from: "2026-11-18", date_to: "2026-11-19" },
  request_revision: 1, expected_brief_format: { type: "object", required: ["items", "sources"] },
  active_version_id: "v1", active_brief: { id: "v1", brief, origin: "paste" },
});

async function enterSavedBriefs() {
  ipc.api("GET", connectionsPath, () => ({ connections: [], setup }));
  render(<McpWorkspace />);
  await userEvent.click(screen.getByRole("button", { name: "Saved briefs" }));
}

it("shows the sync request for the selected company in Work", async () => {
  ipc.api("GET", connectionsPath, () => ({ connections: [grant], setup }));
  render(<PersonalAI companyId="company-1" companyName="Acme" />);
  await userEvent.click(screen.getByRole("button", { name: "Sync company context" }));
  const panel = within(screen.getByRole("dialog", { name: "Sync company context" }));
  const requestField = await panel.findByRole<HTMLTextAreaElement>("textbox", { name: "Company sync request" });
  expect(requestField.value).toContain("Sync my latest work to Acme");
  expect(requestField.value).toContain("CoRuby company ID: company-1");
});

it("shows the deployed MCP endpoint and granted work permissions inside the connected client", async () => {
  ipc.api("GET", connectionsPath, () => ({ connections: [grant], setup }));
  render(<McpWorkspace />);
  const client = await screen.findByRole("button", { name: "Claude connections" });
  expect(client).toHaveAccessibleDescription("Connected");
  await userEvent.click(client);
  const panel = within(screen.getByRole("region", { name: "Claude permissions" }));
  expect(panel.getByText("Read company context · Add and update company facts · Upload company documents")).toBeVisible();
  await userEvent.click(panel.getByText("Setup instructions"));
  expect(panel.getByRole("textbox", { name: "MCP server URL" })).toHaveValue(setup.endpoint);
  expect(panel.getByRole("textbox", { name: "Client ID" })).toHaveValue(grant.client_id);
});

it("includes scope and schema in the fallback and preserves retry identity", async () => {
  const r = request();
  const keys: string[] = [];
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: [r] }));
  ipc.api("GET", /^\/personal-ai\/requests\/r1$/, () => r);
  ipc.api("POST", /^\/personal-ai\/requests\/r1\/publish$/, (_path, body) => {
    keys.push((body as { idempotency_key: string }).idempotency_key);
    throw new Error("Offline");
  });
  await enterSavedBriefs();
  await userEvent.click(await screen.findByRole("button", { name: "View" }));
  await userEvent.click(await screen.findByRole("button", { name: "Show AI request" }));
  const handoff = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Request to run in your AI" });
  expect(handoff.value).toContain("What shipped?");
  expect(handoff.value).toContain("expected_brief_format");
  await userEvent.click(screen.getByText("Paste a brief from your AI"));
  const json = screen.getByLabelText("Brief JSON");
  fireEvent.change(json, { target: { value: JSON.stringify(brief) } });
  const publish = screen.getByRole("button", { name: "Import pasted brief" });
  await userEvent.click(publish);
  await waitFor(() => expect(keys).toHaveLength(1));
  expect(await screen.findByText(/Offline/)).toBeVisible();
  await waitFor(() => expect(publish).toBeEnabled());
  await userEvent.click(publish);
  await waitFor(() => expect(keys).toHaveLength(2));
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(json).toHaveValue(JSON.stringify(brief));
});

it("corrects and removes individual items using the current version and deletes the saved request", async () => {
  let r = request();
  let removed = false;
  const patches: unknown[] = [];
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: removed ? [] : [r] }));
  ipc.api("GET", /^\/personal-ai\/requests\/r1$/, () => r);
  ipc.api("PATCH", /^\/personal-ai\/requests\/r1\/items\/i1$/, (_path, body) => {
    const { text } = body as { text: string | null };
    patches.push(body);
    r = { ...r, active_version_id: `v${patches.length + 1}`,
      active_brief: { ...r.active_brief, brief: { ...brief, items: text === null ? [] : [{ ...brief.items[0], text }] } } };
    return {};
  });
  ipc.api("DELETE", /^\/personal-ai\/requests\/r1$/, () => { removed = true; return {}; });
  await enterSavedBriefs();
  await userEvent.click(await screen.findByRole("button", { name: "View" }));
  fireEvent.change(await screen.findByLabelText("Brief item"), { target: { value: "Tested queue" } });
  await userEvent.click(screen.getByRole("button", { name: "Save correction" }));
  await waitFor(() => expect(patches).toHaveLength(1));
  const removeItem = screen.getByRole("button", { name: "Remove item" });
  await waitFor(() => expect(removeItem).toBeEnabled());
  await userEvent.click(removeItem);
  await waitFor(() => expect(screen.queryByLabelText("Brief item")).not.toBeInTheDocument());
  expect(patches).toEqual([{ expected_version_id: "v1", text: "Tested queue" }, { expected_version_id: "v2", text: null }]);
  await userEvent.click(screen.getByRole("button", { name: "Close brief" }));
  const removeRequest = screen.getByRole("button", { name: "Remove" });
  await waitFor(() => expect(removeRequest).toBeEnabled());
  await userEvent.click(removeRequest);
  expect(await screen.findByText("No private briefs yet")).toBeVisible();
  expect(removed).toBe(true);
});

it("keeps the usable brief visible when preparing a refresh fails", async () => {
  const r = request();
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: [r] }));
  ipc.api("POST", /^\/personal-ai\/requests\/r1\/refresh$/, () => { throw new Error("Host unavailable"); });
  await enterSavedBriefs();
  await userEvent.click(await screen.findByRole("button", { name: "Prepare refresh request" }));
  expect(await screen.findByText(/Host unavailable/)).toBeVisible();
  expect(screen.getByLabelText("Brief item")).toHaveValue("Shipped queue");
  expect(screen.getByText(/Pasted from your AI/)).toBeVisible();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/personal-ai/requests/r1/refresh", body: { expected_revision: 1 } }]);
});

it("disconnects only the selected grant and preserves saved briefs", async () => {
  let grants = [grant, { ...grant, id: "other", client_id: "chatgpt" }];
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: [request()] }));
  ipc.api("GET", connectionsPath, () => ({ connections: grants, setup }));
  ipc.api("DELETE", /^\/personal-ai\/oauth\/connections\/grant$/, () => {
    grants = grants.filter(item => item.id !== grant.id);
    return {};
  });
  render(<McpWorkspace />);
  await userEvent.click(await screen.findByRole("button", { name: "Claude connections" }));
  await userEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Set up Claude" })).toHaveAccessibleDescription("Not connected"));
  expect(screen.getByRole("button", { name: "ChatGPT connections" })).toHaveAccessibleDescription("Connected");
  expect(ipc.apiCalls("DELETE").map(call => call.path)).toEqual(["/personal-ai/oauth/connections/grant"]);
  await userEvent.click(screen.getByRole("button", { name: "Saved briefs" }));
  expect(await screen.findByRole("heading", { name: "Standup" })).toBeVisible();
});

it("ignores an initial grant list that finishes after disconnect", async () => {
  let finish!: (value: unknown) => void;
  let reads = 0;
  let connected = true;
  ipc.api("GET", connectionsPath, () => ++reads === 1
    ? new Promise(resolve => { finish = resolve; })
    : { connections: connected ? [grant] : [], setup });
  ipc.api("DELETE", /^\/personal-ai\/oauth\/connections\/grant$/, () => { connected = false; return {}; });
  render(<McpWorkspace />);
  expect(screen.getByText("Loading AI clients…")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Refresh connections" }));
  await userEvent.click(await screen.findByRole("button", { name: "Claude connections" }));
  await userEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Set up Claude" })).toHaveAccessibleDescription("Not connected"));
  await act(async () => finish({ connections: [grant], setup }));
  expect(screen.queryByRole("button", { name: "Claude connections" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Set up Claude" })).toHaveAccessibleDescription("Not connected");
});

it("closing a brief invalidates an in-flight detail refresh", async () => {
  const r = request();
  let finish!: (value: unknown) => void;
  let reads = 0;
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: [r] }));
  ipc.api("GET", /^\/personal-ai\/requests\/r1$/, () => ++reads === 1 ? r : new Promise(resolve => { finish = resolve; }));
  await enterSavedBriefs();
  await userEvent.click(await screen.findByRole("button", { name: "View" }));
  const refresh = await screen.findByRole("button", { name: "Refresh brief" });
  await waitFor(() => expect(refresh).toBeEnabled());
  await userEvent.click(refresh);
  await waitFor(() => expect(reads).toBe(2));
  await userEvent.click(screen.getByRole("button", { name: "Close brief" }));
  await act(async () => finish(r));
  await waitFor(() => expect(screen.getByRole("button", { name: "View" })).toBeEnabled());
  expect(screen.queryByRole("button", { name: "Close brief" })).not.toBeInTheDocument();
});

it("shows a recoverable error when the connection service is unavailable", async () => {
  ipc.api("GET", connectionsPath, () => { throw new Error("Service unavailable"); });
  render(<McpWorkspace />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load MCP connection details.");
  expect(screen.queryByText("Not connected")).not.toBeInTheDocument();
  ipc.api("GET", connectionsPath, () => ({ connections: [grant], setup }));
  await userEvent.click(screen.getByRole("button", { name: "Retry setup" }));
  expect(await screen.findByRole("button", { name: "Claude connections" })).toHaveAccessibleDescription("Connected");
});
