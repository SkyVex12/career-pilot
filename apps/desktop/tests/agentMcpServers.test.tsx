import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentMcpServers } from "../src/AgentMcpServers";
import * as profiles from "../src/agentMcpProfiles";
import { copyText } from "../src/follow";

vi.mock("../src/agentMcpProfiles", async actual => ({
  ...await actual<typeof import("../src/agentMcpProfiles")>(), listMcpProfiles: vi.fn(), saveMcpProfiles: vi.fn(),
}));
vi.mock("../src/follow", async actual => ({ ...await actual<typeof import("../src/follow")>(), copyText: vi.fn() }));

const docs: profiles.McpProfile = { name: "docs", transport: "http", url: "https://example.test/mcp", token_env: "DOCS_TOKEN" };
function choose(field: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: field }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(profiles.listMcpProfiles).mockResolvedValue([]);
  vi.mocked(profiles.saveMcpProfiles).mockResolvedValue(undefined);
  vi.mocked(copyText).mockResolvedValue(true);
});
afterEach(cleanup);

it("adds a machine-local profile, exports real Claude and Codex configuration, edits transport and removes the saved entry", async () => {
  render(<AgentMcpServers />);
  fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Server name" }), { target: { value: "docs" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Server URL" }), { target: { value: docs.url } });
  fireEvent.change(screen.getByRole("textbox", { name: /Bearer token environment variable/ }), { target: { value: "DOCS_TOKEN" } });
  fireEvent.click(screen.getByRole("button", { name: "Save server" }));
  await screen.findByText("Saved on this computer.");
  expect(profiles.saveMcpProfiles).toHaveBeenCalledWith([], [docs]);
  fireEvent.click(screen.getByRole("button", { name: "Copy configuration" }));
  expect(JSON.parse(vi.mocked(copyText).mock.calls[0][0])).toEqual({ mcpServers: { docs: {
    type: "http", url: docs.url, headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
  } } });
  choose("Configuration for", "Codex");
  fireEvent.click(screen.getByRole("button", { name: "Copy configuration" }));
  expect(vi.mocked(copyText).mock.calls[1][0]).toBe('[mcp_servers."docs"]\nurl = "https://example.test/mcp"\nbearer_token_env_var = "DOCS_TOKEN"');
  fireEvent.click(screen.getByRole("button", { name: "Edit server" }));
  choose("Transport", "Local stdio");
  fireEvent.change(screen.getByRole("textbox", { name: "Executable" }), { target: { value: "docs-tool" } });
  fireEvent.change(screen.getByRole("textbox", { name: /Arguments/ }), { target: { value: '["--file","with spaces"]' } });
  fireEvent.click(screen.getByRole("button", { name: "Save server" }));
  const local = { name: "docs", transport: "stdio", command: "docs-tool", args: ["--file", "with spaces"] };
  await waitFor(() => expect(profiles.saveMcpProfiles).toHaveBeenLastCalledWith([docs], [local]));
  fireEvent.click(await screen.findByRole("button", { name: "Remove…" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove server" }));
  await screen.findByText("No custom servers yet.");
  expect(profiles.saveMcpProfiles).toHaveBeenLastCalledWith([local], []);
});

it("retains the edit when validation or native saving fails", async () => {
  vi.mocked(profiles.listMcpProfiles).mockResolvedValue([docs]);
  vi.mocked(profiles.saveMcpProfiles).mockRejectedValueOnce("MCP profiles changed. Reload them before saving.");
  render(<AgentMcpServers />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit server" }));
  choose("Transport", "Local stdio");
  fireEvent.change(screen.getByRole("textbox", { name: "Executable" }), { target: { value: "tools" } });
  const args = screen.getByRole("textbox", { name: /Arguments/ });
  fireEvent.change(args, { target: { value: '{"key":"invalid"}' } });
  fireEvent.click(screen.getByRole("button", { name: "Save server" }));
  await screen.findByText("Enter arguments as a JSON array of strings.");
  expect(profiles.saveMcpProfiles).not.toHaveBeenCalled();
  fireEvent.change(args, { target: { value: '["server"]' } });
  fireEvent.click(screen.getByRole("button", { name: "Save server" }));
  await screen.findByText(/MCP profiles changed/);
  expect(args).toHaveValue('["server"]');
});