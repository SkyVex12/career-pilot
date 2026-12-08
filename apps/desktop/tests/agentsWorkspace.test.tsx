import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AgentsWorkspace } from "../src/AgentsWorkspace";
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
  await user.click(screen.getByRole("button", { name: "Connect a work laptop" }));
  expect(pair).toHaveBeenCalledOnce();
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
