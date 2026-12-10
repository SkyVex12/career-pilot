import { act, render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { AgentsWorkspace } from "../src/AgentsWorkspace";
import type { LocalWorkConnector } from "../src/workConnector";
import type { AgentProfile } from "../src/agentProviders";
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
} satisfies AgentProfile;
const custom = {
  id: "my-agent",
  name: "Team agent",
  provider: "acp",
  available: true,
  program: "C:/apps/team.exe",
  args: ["acp"],
  catalog_id: null,
} satisfies AgentProfile;
const missing = { ...builtin, id: "claude", provider: "claude", name: "Claude Code", available: false } satisfies AgentProfile;
const state = { profiles: [builtin, custom], default_id: "codex", behavior: "" };
const workspaceScope = { accountScope: "account-a", profile: null };
function mount(profiles: AgentProfile[] = state.profiles) {
  ipc.handle("agent_hub_state", () => ({ ...state, profiles }));
  ipc.handle("agent_mcp_list", () => []);
  ipc.handle("work_connector_statuses", () => []);
  render(<AgentsWorkspace workspaceScope={workspaceScope} mcp={<p>Connected AI clients</p>} />);
}
it("shows available agents as cards with directly accessible actions and keeps projects in their own list", async () => {
  const user = userEvent.setup();
  mount([builtin, missing, custom]);
  const cards = within(await screen.findByRole("list", { name: "Installed agent cards" }));
  const codex = within(cards.getByRole("listitem", { name: builtin.name }));
  const team = within(cards.getByRole("listitem", { name: custom.name }));
  expect(cards.getAllByRole("listitem")).toHaveLength(2);
  expect(codex.getByRole("heading", { level: 3, name: builtin.name })).toBeVisible();
  expect(team.getByRole("heading", { level: 3, name: custom.name })).toBeVisible();
  expect(codex.getByText("Default")).toBeVisible();
  expect(cards.queryByRole("button", { name: builtin.name })).toBeNull();
  expect(cards.queryByRole("button", { name: custom.name })).toBeNull();
  expect(cards.queryByRole("button", { name: "Add project" })).toBeNull();
  const addAgent = within(screen.getByRole("region", { name: "Installed agents" })).getByRole("button", { name: "Add custom agent" });
  const addProject = within(screen.getByRole("region", { name: "Projects on this computer" })).getByRole("button", { name: "Add project" });
  for (const control of [addAgent, addProject]) {
    expect(control).toBeEnabled();
    expect(control).toHaveTextContent(/^$/);
  }
  await user.hover(addAgent);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Add custom agent");
  await user.unhover(addAgent);
  const guide = codex.getByRole("button", { name: "Open Codex setup guide" });
  const edit = team.getByRole("button", { name: "Edit Team agent" });
  const remove = team.getByRole("button", { name: "Remove Team agent" });
  for (const action of [guide, edit, remove]) {
    expect(action).toBeEnabled();
    expect(action).toHaveTextContent(/^$/);
  }
  ipc.handle("agent_hub_open_guide", () => undefined);
  guide.focus();
  await user.keyboard("{Enter}");
  expect(ipc.calls.find(call => call.cmd === "agent_hub_open_guide")?.args).toEqual({ id: builtin.id });
  edit.focus();
  await user.keyboard("{Enter}");
  const editor = await screen.findByRole("dialog", { name: "Edit agent" });
  await waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(editor).not.toBeInTheDocument();
    expect(getComputedStyle(remove).pointerEvents).not.toBe("none");
  });
  ipc.handle("agent_hub_remove", () => ({ ...state, profiles: [builtin] }));
  await user.click(remove);
  const confirmation = within(await screen.findByRole("alertdialog", { name: "Remove Team agent?" }));
  await user.click(confirmation.getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(ipc.calls.find(call => call.cmd === "agent_hub_remove")?.args).toEqual({ id: custom.id });
  expect(cards.queryByRole("listitem", { name: custom.name })).toBeNull();
  expect(ipc.calls.filter(call => call.cmd.startsWith("work_connector_")).map(call => call.cmd)).toEqual(["work_connector_statuses"]);
  expect(ipc.apiCalls().filter(call => call.path.startsWith("/work-connectors"))).toEqual([]);
  const mcp = screen.getByRole("tab", { name: "MCP" });
  await waitFor(() => expect(getComputedStyle(mcp).pointerEvents).not.toBe("none"));
  await user.click(mcp);
  expect(await screen.findByText("Connected AI clients")).toBeVisible();
});

it("moves the default badge between the installed cards when the user changes the default", async () => {
  const user = userEvent.setup();
  mount();
  ipc.handle("agent_hub_default", ({ id }) => ({ ...state, default_id: id }));
  const team = within(await screen.findByRole("listitem", { name: custom.name }));
  await user.click(team.getByRole("button", { name: "Set Team agent as default" }));
  expect(ipc.calls.find(call => call.cmd === "agent_hub_default")?.args).toEqual({ id: custom.id });
  expect(await team.findByText("Default")).toBeVisible();
  expect(team.queryByRole("button", { name: "Set Team agent as default" })).toBeNull();
  const codex = within(screen.getByRole("listitem", { name: builtin.name }));
  expect(codex.queryByText("Default")).toBeNull();
  expect(codex.getByRole("button", { name: "Set Codex as default" })).toBeEnabled();
});

it("offers the catalog when every detected profile is unavailable", async () => {
  const user = userEvent.setup();
  mount([missing]);
  ipc.handle("agent_hub_catalog", () => [
    { id: "claude-acp", name: "Claude Code", version: "1", method: "npm", source: "https://example.test" },
  ]);
  const agents = within(await screen.findByRole("tabpanel", { name: "My agents" }));
  const browse = await agents.findByRole("button", { name: "Browse catalog" });
  expect(agents.queryByRole("listitem", { name: missing.name })).not.toBeInTheDocument();
  expect(agents.getByRole("button", { name: "Add custom agent" })).toBeEnabled();
  expect(ipc.calls.some(call => call.cmd === "work_connector_choose_project")).toBe(false);
  await user.click(browse);
  expect(await screen.findByRole("button", { name: "Install Claude Code" })).toBeEnabled();
});

it("opens the computer’s project list for a setup request even when every agent is unavailable", async () => {
  ipc.handle("agent_hub_state", () => ({ ...state, profiles: [missing], default_id: missing.id }));
  ipc.handle("work_connector_statuses", () => []);
  render(<AgentsWorkspace initialTab="catalog" workspaceScope={workspaceScope} mcp={null}
    projectRequest={{ id: 1, destination: "local-project" }} />);
  const add = await screen.findByRole("button", { name: "Add project" });
  await waitFor(() => expect(add).toHaveFocus());
  expect(screen.queryByText(missing.name)).toBeNull();
});
it("repairs an unavailable custom profile through the catalog", async () => {
  const user = userEvent.setup();
  mount([builtin, { ...custom, available: false }]);
  ipc.handle("agent_hub_catalog", () => []);
  ipc.handle("agent_hub_choose", () => "/new/team-agent");
  ipc.handle("agent_hub_save", () => ({ ...state, profiles: [builtin, { ...custom, program: "/new/team-agent" }] }));
  await screen.findByRole("listitem", { name: builtin.name });
  expect(screen.queryByRole("listitem", { name: custom.name })).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Catalog" }));
  const unavailable = await screen.findByText("Unavailable custom profiles", { selector: "summary" });
  expect(unavailable.closest("details")).not.toHaveAttribute("open");
  await user.click(unavailable);
  const repair = within(unavailable.closest("details")!);
  expect(repair.getByRole("button", { name: "Remove Team agent" })).toBeEnabled();
  await user.click(repair.getByRole("button", { name: "Edit Team agent" }));
  const editor = within(await screen.findByRole("dialog", { name: "Edit agent" }));
  expect(editor.getByRole("textbox", { name: "Agent name" })).toHaveValue(custom.name);
  await user.click(editor.getByRole("button", { name: "Choose executable" }));
  await user.click(editor.getByRole("button", { name: "Save agent" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(ipc.calls.find(call => call.cmd === "agent_hub_save")?.args).toEqual({
    id: custom.id, name: custom.name, program: "/new/team-agent", args: custom.args,
  });
  await user.click(screen.getByRole("tab", { name: "My agents" }));
  expect(await screen.findByRole("listitem", { name: custom.name })).toBeVisible();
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
  const installed = within(await screen.findByRole("region", { name: "Installed" }));
  const open = installed.getByRole("button", { name: "Open goose" });
  await waitFor(() => expect(open).toHaveFocus());
  await user.click(open);
  expect(await screen.findByRole("dialog", { name: "goose" })).toHaveTextContent("goose");
  expect(screen.queryByRole("button", { name: "Install goose" })).toBeNull();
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
      missing,
      { ...custom, id: "catalog-cursor", catalog_id: "cursor", name: "Renamed Cursor", program: "C:/apps/cursor.exe" },
    ],
  }));
  render(<AgentsWorkspace mcp={null} />);
  const sheet = new DOMParser().parseFromString(agentArtwork, "image/svg+xml");
  function expectMark(row: Element, id: string) {
    const use = row.querySelector(".agent-mark use");
    expect(use?.getAttribute("href")).toMatch(new RegExp("agent-icons.*#" + id + "$"));
    expect(sheet.getElementById(id)?.localName).toBe("symbol");
    expect(use?.closest("svg")).toHaveAttribute("aria-hidden", "true");
  }
  const localList = await screen.findByRole("list", { name: "Installed agent cards" });
  const local = within(localList);
  expect(local.getAllByRole("listitem")).toHaveLength(3);
  const codex = local.getByRole("listitem", { name: builtin.name });
  const team = local.getByRole("listitem", { name: custom.name });
  const cursor = local.getByRole("listitem", { name: "Renamed Cursor" });
  expectMark(codex, "codex-acp");
  expectMark(cursor, "cursor");
  expect(team.querySelector(".agent-mark svg")).toBeInTheDocument();
  expect(team.querySelector(".agent-mark use")).toBeNull();

  await user.click(screen.getByRole("tab", { name: "Catalog" }));
  const rows = await screen.findAllByRole("listitem");
  const ids = rows.map(row => row.getAttribute("data-provider"));
  const distinct = entries.filter(entry => !["opencode-v2", "kimi"].includes(entry.id)).map(entry => entry.id);
  expect(ids.sort()).toEqual([...distinct, "profile:my-agent"].sort());
  rows.forEach(row => {
    const id = row.getAttribute("data-provider")!;
    if (id === "profile:my-agent") expect(row.querySelector(".agent-mark use")).toBeNull();
    else expectMark(row, id);
  });
  const installed = within(screen.getByRole("region", { name: "Installed" }));
  expect(installed.getByRole("button", { name: "Open Codex" })).toBeEnabled();
  expect(installed.getByRole("button", { name: "Open Cursor" })).toBeEnabled();
  const available = within(screen.getByRole("region", { name: "Available to install" }));
  expect(available.getByRole("button", { name: "Install Claude Code" })).toBeEnabled();
  expect(available.queryByRole("button", { name: "Install Codex" })).toBeNull();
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
  ipc.handle("agent_hub_open_guide", () => undefined);
  const install = await screen.findByRole("button", { name: "Install Auggie CLI" });
  expect(install.querySelector("svg")).toHaveAttribute("data-icon", "download");
  await user.click(install);
  const editor = within(await screen.findByRole("dialog", { name: "Install Auggie CLI" }));
  expect(editor.getByRole("button", { name: "Add to My agents" })).toBeDisabled();
  await user.click(editor.getByRole("button", { name: "Open installation guide" }));
  expect(ipc.calls.find(call => call.cmd === "agent_hub_open_guide")?.args).toEqual({ id: "auggie" });
  expect(ipc.calls.some(call => call.cmd === "agent_hub_install")).toBe(false);
  expect(editor.getByRole("textbox", { name: "Agent name" })).toHaveValue("Auggie CLI");
  await user.click(editor.getByRole("button", { name: "Choose executable" }));
  await user.click(editor.getByRole("button", { name: "Add to My agents" }));
  const open = await screen.findByRole("button", { name: "Open Auggie CLI" });
  await waitFor(() => expect(open).toHaveFocus());
  await user.click(await screen.findByRole("tab", { name: "My agents" }));
  const profiles = within(await screen.findByRole("list", { name: "Installed agent cards" }));
  const card = profiles.getByRole("listitem", { name: "Auggie CLI" });
  expect(card.querySelector("use")?.getAttribute("href")).toMatch(/#auggie$/);
});

it("opens existing profiles by provider, treats a legacy ID as one installation, and preserves separate Kimi editions", async () => {
  const user = userEvent.setup();
  const opencode = { ...custom, id: "old-open", name: "Personal coding", catalog_id: "opencode-v2" };
  const renamed = { ...builtin, id: "codex-copy", name: "Codex personal", provider: "acp", program: "c:\\APPS\\codex.exe" };
  ipc.handle("agent_hub_state", () => ({ ...state, profiles: [builtin, renamed, opencode] }));
  ipc.handle("agent_hub_catalog", () => [
    { id: "opencode-v2", name: "OpenCode (legacy ID)", version: "2.4", method: "binary" },
    { id: "opencode", name: "OpenCode", version: "2.4", method: "binary" },
    { id: "codex-acp", name: "Codex", version: "2", method: "npm" },
    { id: "kimi", name: "Kimi CLI (Legacy)", version: "1", method: "binary" },
    { id: "kimi-code", name: "Kimi Code", version: "2", method: "npm" },
  ]);
  render(<AgentsWorkspace initialTab="catalog" mcp={null}/>);
  const installed = within(await screen.findByRole("region", { name: "Installed" }));
  expect(installed.getAllByRole("listitem")).toHaveLength(2);
  await user.click(installed.getByRole("button", { name: "Open Codex" }));
  const codex = within(screen.getByRole("dialog", { name: "Codex" }));
  expect(codex.getByText("Codex personal")).toBeVisible();
  await user.keyboard("{Escape}");
  const find = screen.getByRole("searchbox", { name: "Find an agent" });
  await user.type(find, "legacy id");
  expect(installed.getAllByRole("listitem")).toHaveLength(1);
  await user.click(installed.getByRole("button", { name: "Open OpenCode" }));
  const open = within(screen.getByRole("dialog", { name: "OpenCode" }));
  expect(open.getByText("Personal coding")).toBeVisible();
  expect(open.getByRole("button", { name: "Edit Personal coding" })).toBeEnabled();
  expect(ipc.calls.some(call => call.cmd === "agent_hub_install")).toBe(false);
  await user.keyboard("{Escape}");
  await user.clear(find);
  await user.type(find, "kimi");
  const available = within(screen.getByRole("region", { name: "Available to install" }));
  expect(available.getAllByRole("listitem")).toHaveLength(1);
  expect(available.getByRole("button", { name: "Install Kimi Code" })).toBeEnabled();
  await user.click(available.getByText("Other editions"));
  await user.click(available.getByRole("button", { name: "Install Kimi CLI (Legacy)" }));
  expect(await screen.findByRole("alertdialog", { name: "Install Kimi CLI (Legacy)?" })).toBeVisible();
});

it("waits for local detection before offering installs", async () => {
  let finish!: (result: typeof state) => void;
  ipc.handle("agent_hub_state", () => new Promise<typeof state>(resolve => { finish = resolve; }));
  ipc.handle("agent_hub_catalog", () => [{ id: "codex-acp", name: "Codex", version: "2", method: "npm" }]);
  render(<AgentsWorkspace initialTab="catalog" mcp={null}/>);
  expect(await screen.findByRole("status")).toHaveTextContent("Loading agents");
  expect(screen.queryByRole("button", { name: "Install Codex" })).toBeNull();
  finish(state);
  expect(await screen.findByRole("button", { name: "Open Codex" })).toBeVisible();
});

const project: LocalWorkConnector = {
  enabled: true, connectorId: "this-project", label: "Work laptop", provider: "codex",
  projectPath: "/work/pioneer", lastError: null,
};
const autoApprove = "Automatically approve read-only work tools";
function approvalPage(accountScope?: string) {
  ipc.handle("agent_hub_state", () => state);
  ipc.handle("project_chat_preference", () => "local");
  return <AgentsWorkspace initialTab="behavior" mcp={null}
    workspaceScope={accountScope ? { accountScope, profile: null } : undefined} />;
}

it("automatically approves reads by default and saves changes to the selected project and profile", async () => {
  const user = userEvent.setup();
  ipc.handle("work_connector_statuses", () => [project]);
  ipc.handle("work_connector_set_access", ({ enabled }) => ({ ...project, autoApprove: enabled }));
  render(approvalPage("owner"));
  const setting = await screen.findByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(setting).toBeEnabled());
  expect(setting).toBeChecked();
  expect(setting).toHaveAccessibleDescription(/pioneer/);
  expect(setting).toHaveAccessibleDescription(/review permission requests from external work tools/i);
  await user.click(setting);
  await waitFor(() => expect(setting).not.toBeChecked());
  await user.click(setting);
  await waitFor(() => expect(setting).toBeChecked());
  expect(ipc.calls.filter(({ cmd }) => cmd === "work_connector_set_access").map(call => call.args))
    .toEqual([false, true].map(enabled => ({ accountScope: "owner", connectorId: "this-project", agentId: "codex", source: "autoApprove", enabled })));
});

it("directs an owner without a local project to project setup", async () => {
  const user = userEvent.setup();
  ipc.handle("work_connector_statuses", () => []);
  render(approvalPage("owner"));
  const openProjects = await screen.findByRole("button", { name: "Project settings" });
  const setting = screen.getByRole("checkbox", { name: autoApprove });
  expect(setting).toBeDisabled();
  expect(setting).toBeChecked();
  expect(setting).toHaveAccessibleDescription(/connect a project on this computer/i);
  await user.click(openProjects);
  expect(screen.getByRole("tab", { name: "My agents" })).toHaveAttribute("aria-selected", "true");
  expect(ipc.calls.some(({ cmd }) => cmd === "work_connector_set_access")).toBe(false);
});

it("carries the approval choice from Add project into Behavior before the first question", async () => {
  const user = userEvent.setup();
  const rows: LocalWorkConnector[] = [];
  ipc.handle("work_connector_statuses", () => rows);
  ipc.handle("work_connector_choose_project", () => "/work/pioneer");
  ipc.handle("work_connector_enable", ({ autoApprove }) => {
    expect(autoApprove).toBe(false);
    const connected = { ...project, computerOwned: true, defaultAutoApprove: false };
    rows.push(connected);
    return connected;
  });
  render(approvalPage("owner"));
  await user.click(await screen.findByRole("button", { name: "Project settings" }));
  const add = await screen.findByRole("button", { name: "Add project" });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  const initial = await screen.findByRole("checkbox", { name: autoApprove });
  expect(initial).toBeChecked();
  await user.click(initial);
  await user.click(screen.getByRole("button", { name: "Connect project" }));
  await screen.findByRole("button", { name: "Open pioneer" });
  await user.click(screen.getByRole("tab", { name: "Behavior" }));
  const setting = await screen.findByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(setting).toBeEnabled());
  expect(setting).not.toBeChecked();
  expect(ipc.calls.some(({ cmd }) => cmd === "work_connector_set_access")).toBe(false);
});

it("keeps a fixed profile's explicit approval preference even when its legacy context flag is off", async () => {
  const user = userEvent.setup();
  ipc.handle("work_connector_statuses", () => [{ ...project, workContext: false, autoApprove: false }]);
  ipc.handle("work_connector_set_access", () => ({ ...project, workContext: false, autoApprove: true }));
  render(approvalPage("owner"));
  const permissions = within(await screen.findByRole("region", { name: "Work tool approvals" }));
  const setting = permissions.getByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(setting).toBeEnabled());
  expect(permissions.getAllByRole("checkbox")).toEqual([setting]);
  expect(setting).not.toBeChecked();
  const selector = screen.getByRole("combobox", { name: "Agent profile" });
  await user.click(selector);
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await user.keyboard("{Escape}");
  await user.click(setting);
  await waitFor(() => expect(setting).toBeChecked());
  expect(ipc.calls.filter(({ cmd }) => cmd === "work_connector_set_access").map(c => c.args)).toEqual([
    { accountScope: "owner", connectorId: project.connectorId, source: "autoApprove", enabled: true, agentId: "codex" },
  ]);
});

it("isolates permission changes between folders and profiles that use the same provider", async () => {
  const user = userEvent.setup();
  const auditor = { ...custom, id: "audit-team", name: "Audit agent" };
  const unavailable = { ...custom, id: "offline", name: "Unavailable agent", available: false };
  const office: LocalWorkConnector = {
    ...project, computerOwned: true, connectorId: "office", projectPath: "/work/orders",
    autoApprove: true, agentAccess: { [custom.id]: { autoApprove: false } },
  };
  const second: LocalWorkConnector = {
    ...office, connectorId: "lab", projectPath: "/work/tools", defaultAutoApprove: false,
    agentAccess: { [auditor.id]: { autoApprove: true } },
  };
  ipc.handle("work_connector_statuses", () => [office, second]);
  ipc.handle("work_connector_set_access", ({ connectorId, agentId, source, enabled }) => {
    if (connectorId !== "office" || agentId !== auditor.id || source !== "autoApprove" || enabled) {
      throw new Error("Unexpected permission change");
    }
    return { ...office, agentAccess: { ...office.agentAccess, [auditor.id]: { autoApprove: false } } };
  });
  const page = approvalPage("owner");
  ipc.handle("agent_hub_state", () => ({ ...state, profiles: [custom, auditor, unavailable], default_id: custom.id }));
  render(page);
  const agents = await screen.findByRole("combobox", { name: "Agent profile" });
  const folders = screen.getByRole("combobox", { name: "Project" });
  const auto = screen.getByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(agents).toHaveTextContent(custom.name));
  await user.click(agents);
  expect(screen.queryByRole("option", { name: unavailable.name })).toBeNull();
  await user.keyboard("{Escape}");
  expect(auto).not.toBeChecked();
  expect(auto).toHaveAccessibleDescription(/orders on this computer/);

  async function choose(selector: HTMLElement, option: string) {
    await user.click(selector);
    await user.click(await screen.findByRole("option", { name: option }));
  }
  await choose(agents, auditor.name);
  expect(auto).toBeEnabled();
  expect(auto).toBeChecked();
  await user.click(auto);
  await waitFor(() => expect(auto).not.toBeChecked());
  expect(ipc.calls.filter(({ cmd }) => cmd === "work_connector_set_access").map(c => c.args)).toEqual([
    { accountScope: "owner", connectorId: "office", agentId: auditor.id, source: "autoApprove", enabled: false },
  ]);
  await choose(folders, "/work/tools");
  expect(agents).toHaveTextContent(custom.name);
  expect(auto).not.toBeChecked();
  await choose(agents, auditor.name);
  expect(auto).toBeChecked();
  expect(auto).toHaveAccessibleDescription(/tools on this computer/);
  await choose(folders, "/work/orders");
  expect(auto).not.toBeChecked();
  await choose(agents, auditor.name);
  expect(auto).not.toBeChecked();
});

it("does not substitute another ACP profile when the fixed project agent is unavailable", async () => {
  const user = userEvent.setup();
  ipc.handle("work_connector_statuses", () => [{
    ...project, provider: "acp", agentProfileId: "removed-profile", workContext: true, autoApprove: true,
  }]);
  render(approvalPage("owner"));
  const agents = await screen.findByRole("combobox", { name: "Agent profile" });
  expect(agents).toBeDisabled();
  expect(within(agents).queryByRole("option", { name: custom.name })).toBeNull();
  const setting = screen.getByRole("checkbox", { name: autoApprove });
  expect(setting).toBeDisabled();
  expect(setting).toBeChecked();
  await user.click(setting);
  expect(ipc.calls.some(({ cmd }) => cmd === "work_connector_set_access")).toBe(false);
});

it("keeps the saved approval preference after a failed save and can retry without reconnecting", async () => {
  const user = userEvent.setup();
  let ready = false;
  ipc.handle("work_connector_statuses", () => [{ ...project, autoApprove: true }]);
  ipc.handle("work_connector_set_access", ({ enabled }) => {
    if (!ready) throw new Error("Could not save the project preference.");
    return { ...project, autoApprove: enabled };
  });
  render(approvalPage("owner"));
  const setting = await screen.findByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(setting).toBeEnabled());
  await user.click(setting);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the project preference.");
  expect(setting).toBeChecked();
  ready = true;
  await user.click(setting);
  await waitFor(() => expect(setting).not.toBeChecked());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(ipc.calls.filter(({ cmd }) => cmd === "work_connector_set_access").map(c => c.args)).toEqual(
    [false, false].map(enabled => ({
      accountScope: "owner", connectorId: project.connectorId, agentId: "codex", source: "autoApprove", enabled,
    })));
  expect(ipc.calls.some(({ cmd }) => cmd === "work_connector_enable" || cmd === "work_connector_disable")).toBe(false);
});

it("disables the setting after sign-in expires during a save and reloads the owner grant on retry", async () => {
  const user = userEvent.setup();
  ipc.handle("work_connector_statuses", () => [{ ...project, autoApprove: true }]);
  ipc.handle("work_connector_set_access", () => { throw new Error("Your sign-in changed."); });
  render(approvalPage("owner"));
  const setting = await screen.findByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(setting).toBeEnabled());
  await user.click(setting);
  expect(await screen.findByRole("alert")).toHaveTextContent("Your sign-in changed.");
  expect(setting).toBeDisabled();
  expect(setting).toBeChecked();
  ipc.handle("work_connector_statuses", () => [{ ...project, autoApprove: false }]);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(setting).toBeEnabled());
  expect(setting).not.toBeChecked();
});

it.each(["read", "save"])("ignores an old account's pending %s when accounts switch or sign out", async pending => {
  const user = userEvent.setup();
  let finish!: (status: LocalWorkConnector) => void;
  const delayed = new Promise<LocalWorkConnector>(resolve => { finish = resolve; });
  ipc.handle("work_connector_statuses", ({ accountScope }) => {
    if (accountScope === "old" && pending === "read") return delayed.then(status => [status]);
    return [{ ...project, connectorId: String(accountScope), projectPath: "/work/" + String(accountScope), autoApprove: accountScope !== "new" }];
  });
  ipc.handle("work_connector_set_access", () => delayed);
  const { rerender } = render(approvalPage("old"));
  await waitFor(() => expect(ipc.calls).toContainEqual({ cmd: "work_connector_statuses", args: { accountScope: "old" } }));
  if (pending === "read") {
    const setting = screen.getByRole("checkbox", { name: autoApprove });
    expect(setting).toBeDisabled();
    expect(setting).toBeChecked();
    expect(setting).toHaveAccessibleDescription(/checking this computer’s projects/i);
  }
  if (pending === "save") {
    const setting = screen.getByRole("checkbox", { name: autoApprove });
    await waitFor(() => expect(setting).toBeEnabled());
    await user.click(setting);
    expect(setting).toBeDisabled();
  }
  rerender(approvalPage("new"));
  expect(screen.queryByText("/work/old")).toBeNull();
  const current = screen.getByRole("checkbox", { name: autoApprove });
  await waitFor(() => expect(current).toHaveAccessibleDescription(/new on this computer/));
  await act(async () => { finish({ ...project, autoApprove: true }); });
  expect(current).not.toBeChecked();
  expect(current).toHaveAccessibleDescription(/new on this computer/);
  rerender(approvalPage());
  expect(screen.queryByText("/work/new")).toBeNull();
  const signedOut = screen.getByRole("checkbox", { name: autoApprove });
  expect(signedOut).toBeDisabled();
  expect(signedOut).toBeChecked();
  expect(signedOut).toHaveAccessibleDescription(/sign in/i);
  expect(new Set(ipc.calls.filter(({ cmd }) => cmd === "work_connector_statuses").map(call => call.args.accountScope)))
    .toEqual(new Set(["old", "new"]));
});
