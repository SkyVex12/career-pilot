import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AgentsWorkspace } from "../src/AgentsWorkspace";
import agentArtwork from "../src/brand-assets/agent-icons.svg?raw";
import catalogSnapshot from "../src-tauri/src/agent_hub/catalog.json";
import { ipc } from "./ipc";

const builtin = {
  id: "codex",
  name: "Codex",
  provider: "codex",
  available: true,
  program: "C:/apps/codex.exe",
  args: [],
  catalog_id: null,
};
const custom = {
  id: "my-agent",
  name: "Team agent",
  provider: "acp",
  available: true,
  program: "C:/apps/team.exe",
  args: ["acp"],
  catalog_id: null,
};
const state = { profiles: [builtin, custom], default_id: "codex", behavior: "" };
function mount(initialTab: "agents" | "mcp" = "agents") {
  ipc.handle("agent_hub_state", () => state);
  ipc.handle("agent_mcp_list", () => []);
  const pair = vi.fn();
  render(<AgentsWorkspace onPair={pair} mcp={<p>Connected AI clients</p>} initialTab={initialTab} />);
  return pair;
}
it("manages profiles, chooses the setup default, and keeps MCP reachable inside Agents", async () => {
  const user = userEvent.setup();
  const pair = mount();
  ipc.handle("agent_hub_default", ({ id }) => ({ ...state, default_id: id }));
  await user.click(await screen.findByRole("button", { name: "Set Team agent as default" }));
  expect(await screen.findByRole("button", { name: "Set Codex as default" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Choose project folder" }));
  expect(pair).toHaveBeenCalledWith("local-project");
  await user.click(screen.getByRole("button", { name: "Connect a work laptop" }));
  expect(pair).toHaveBeenLastCalledWith("work-laptop");
  await user.click(screen.getByRole("tab", { name: "MCP" }));
  expect(await screen.findByText("Connected AI clients")).toBeVisible();
});
it("filters the catalog and installs the user-confirmed agent by its published ID", async () => {
  const user = userEvent.setup();
  mount();
  ipc.handle("agent_hub_catalog", () => [
    { id: "goose", name: "goose", version: "1.0.0", method: "binary", source: "https://example.test" },
    { id: "other", name: "Other agent", version: "2.0.0", method: "manual", source: "https://example.test" },
  ]);
  let firstAttempt = true;
  ipc.handle("agent_hub_install", ({ id }) => {
    if (firstAttempt) {
      firstAttempt = false;
      throw new Error("Could not download the published agent.");
    }
    return {
      ...state,
      profiles: [...state.profiles, { ...custom, id: "catalog-goose", name: "goose", catalog_id: id }],
    };
  });
  await user.click(screen.getByRole("tab", { name: "Catalog" }));
  await user.type(await screen.findByRole("searchbox", { name: "Find an agent" }), "goose");
  expect(screen.queryByText("Other agent")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Install goose" }));
  expect(ipc.calls.some((c) => c.cmd === "agent_hub_install")).toBe(false);
  const dialog = within(await screen.findByRole("alertdialog"));
  await user.click(dialog.getByRole("button", { name: "Install agent" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Could not download the published agent.");
  await user.click(dialog.getByRole("button", { name: "Install agent" }));
  expect(await screen.findByText("Configured")).toBeVisible();
  expect(ipc.calls.find((c) => c.cmd === "agent_hub_install")?.args).toEqual({ id: "goose" });
});
it("saves instructions and registers a locally chosen executable with separate arguments", async () => {
  const user = userEvent.setup();
  mount();
  ipc.handle("agent_hub_behavior", ({ instructions }) => ({ ...state, behavior: instructions }));
  await user.click(screen.getByRole("tab", { name: "Behavior" }));
  await user.type(
    await screen.findByRole("textbox", { name: "Instructions for project answers" }),
    "Start with the decision.",
  );
  await user.click(screen.getByRole("button", { name: "Save instructions" }));
  expect(await screen.findByText("Meeting instructions saved.")).toBeVisible();
  ipc.handle("agent_hub_choose", () => custom.program);
  ipc.handle("agent_hub_save", () => state);
  await user.click(screen.getByRole("tab", { name: "My agents" }));
  await user.click(screen.getByRole("button", { name: "Add custom agent" }));
  const editor = within(await screen.findByRole("dialog", { name: "Add custom agent" }));
  await user.type(editor.getByRole("textbox", { name: "Agent name" }), "Project helper");
  expect(editor.getByRole("button", { name: "Save agent" })).toBeDisabled();
  await user.click(editor.getByRole("button", { name: "Choose executable" }));
  await user.type(editor.getByRole("textbox", { name: "Launch arguments" }), "acp{Enter}--quiet");
  await user.click(editor.getByRole("button", { name: "Save agent" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(ipc.calls.find((c) => c.cmd === "agent_hub_save")?.args).toEqual({
    id: null,
    name: "Project helper",
    program: custom.program,
    args: ["acp", "--quiet"],
  });
});

it("uses the registry artwork offline for built-ins, catalog profiles, and every catalog row", async () => {
  const user = userEvent.setup();
  const entries = catalogSnapshot.map(({ id, name, version }) => ({ id, name, version, method: "manual" }));
  ipc.handle("agent_hub_catalog", () => entries);
  ipc.handle("agent_hub_state", () => ({
    ...state,
    profiles: [...state.profiles,
      { ...builtin, id: "claude", provider: "claude", name: "Claude Code", available: false },
      { ...custom, id: "catalog-cursor", catalog_id: "cursor", name: "Renamed Cursor" },
    ],
  }));
  render(<AgentsWorkspace mcp={null} onPair={() => {}} />);
  const sheet = new DOMParser().parseFromString(agentArtwork, "image/svg+xml");
  function expectMark(row: Element, id: string) {
    const use = row.querySelector(".agent-mark use");
    expect(use?.getAttribute("href")).toMatch(new RegExp("agent-icons.*#" + id + "$"));
    expect(sheet.getElementById(id)?.localName).toBe("symbol");
    expect(use?.closest("svg")).toHaveAttribute("aria-hidden", "true");
  }
  const localList = await screen.findByRole("list");
  const [codex, team, claude, cursor] = within(localList).getAllByRole("listitem");
  expectMark(codex, "codex-acp");
  expectMark(claude, "claude-acp");
  expectMark(cursor, "cursor");
  expect(team.querySelector(".agent-mark svg")).toBeInTheDocument();
  expect(team.querySelector(".agent-mark use")).toBeNull();

  await user.click(screen.getByRole("tab", { name: "Catalog" }));
  const rows = await screen.findAllByRole("listitem");
  expect(rows).toHaveLength(entries.length);
  rows.forEach((row, i) => {
    const id = entries[i].id;
    expectMark(row, id === "opencode-v2" ? "opencode" : id);
  });
});

it("keeps the provider mark when a catalog agent is added from an existing executable", async () => {
  const user = userEvent.setup();
  mount();
  ipc.handle("agent_hub_catalog", () => [
    { id: "auggie", name: "Auggie CLI", version: "0.37", method: "manual" },
  ]);
  ipc.handle("agent_hub_choose", () => custom.program);
  ipc.handle("agent_hub_save", ({ name, catalogId }) => ({
    ...state,
    profiles: [...state.profiles, { ...custom, id: "my-auggie", name, catalog_id: catalogId }],
  }));
  await user.click(screen.getByRole("tab", { name: "Catalog" }));
  await user.click(await screen.findByRole("button", { name: "Add installed agent" }));
  const editor = within(await screen.findByRole("dialog", { name: "Add custom agent" }));
  expect(editor.getByRole("textbox", { name: "Agent name" })).toHaveValue("Auggie CLI");
  await user.click(editor.getByRole("button", { name: "Choose executable" }));
  await user.click(editor.getByRole("button", { name: "Save agent" }));
  await user.click(await screen.findByRole("tab", { name: "My agents" }));
  const row = (await screen.findByText("Auggie CLI")).closest("li");
  expect(row?.querySelector("use")?.getAttribute("href")).toMatch(/#auggie$/);
});
