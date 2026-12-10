import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emit } from "@tauri-apps/api/event";
import { expect, it } from "vitest";
import { MyAgentList } from "../src/MyAgentList";
import type { AgentProfile } from "../src/agentProviders";
import type { LocalWorkConnector } from "../src/workConnector";
import { ipc } from "./ipc";

const codex: AgentProfile = { id: "codex", provider: "codex", available: true, name: "Codex", program: null, args: [], catalog_id: null };
function project(id: string, path: string, localOnly = true): LocalWorkConnector {
  return { enabled: true, connectorId: id, projectPath: path, provider: null, label: localOnly ? "This computer" : "Work laptop", lastError: null, localOnly, computerOwned: true };
}
function screenFor(profiles: AgentProfile[] = [codex], scope: string | null = "19") {
  return <MyAgentList profiles={profiles} defaultId="codex" workspaceScope={scope ? { accountScope: scope, profile: null } : undefined}
    onBrowseCatalog={() => {}} onRequestHandled={() => {}} actions={() => null} />;
}
function inventory(initial: LocalWorkConnector[]) {
  const rows = [...initial];
  ipc.handle("work_connector_statuses", () => rows);
  ipc.handle("work_connector_disable", ({ connectorId }) => {
    const i = rows.findIndex(item => item.connectorId === connectorId);
    if (i < 0) throw Error("The project connection changed.");
    rows.splice(i, 1);
    return { enabled: false, connectorId, lastError: null };
  });
  return rows;
}
const click = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));

it("adds, opens and disconnects independent folders with no agent installed", async () => {
  const rows = inventory([project("one", "/work/ledger"), project("two", "C:\\work\\catalog")]);
  ipc.handle("work_connector_choose_project", () => "/docs/handbook");
  ipc.handle("work_connector_enable", args => {
    const next = project("three", String(args.projectPath), args.localOnly === true);
    rows.push(next);
    return next;
  });
  render(screenFor([]));
  await screen.findByRole("button", { name: "Open ledger" });
  expect(screen.getByRole("button", { name: "Open catalog" })).toHaveAccessibleDescription(/Local/);
  await click("Add project");
  expect(await screen.findByText("/docs/handbook")).toBeVisible();
  expect(screen.getByText(/its connected work tools, search chats saved for this folder/)).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "Automatically approve read-only work tools" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Also allow my other computers" })).not.toBeChecked();
  expect(ipc.calls.some(call => call.cmd === "work_connector_enable")).toBe(false);
  await click("Connect project");
  const newProject = await screen.findByRole("button", { name: "Open handbook" });
  await waitFor(() => expect(newProject).toHaveFocus());
  expect(ipc.calls.find(call => call.cmd === "work_connector_enable")?.args).toEqual({
    accountScope: "19", projectPath: "/docs/handbook", label: "This computer", localOnly: true, autoApprove: true,
  });
  await click("Open ledger");
  expect(ipc.calls.find(c => c.cmd === "work_connector_open_project_folder")?.args).toEqual({ connectorId: "one", accountScope: "19" });
  await click("Disconnect ledger"); await click("Cancel");
  expect(ipc.calls.some(c => c.cmd === "work_connector_disable")).toBe(false);
  await click("Disconnect ledger"); await click("Disconnect project");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Open ledger" })).toBeNull());
  expect(newProject).toBeVisible();
  expect(screen.getByRole("button", { name: "Open catalog" })).toBeVisible();
  expect(ipc.calls.find(c => c.cmd === "work_connector_disable")?.args).toEqual({ connectorId: "one", accountScope: "19" });
  expect(ipc.apiCalls().some(call => call.path.startsWith("/work-connectors"))).toBe(false);
});

it("keeps same-named folders distinguishable and preserves legacy folder actions", async () => {
  inventory([project("a", "/client-a/service"),
    { ...project("old", "/client-b/service"), provider: "claude", agentProfileId: null, computerOwned: false }]);
  ipc.handle("work_connector_open_project_folder", () => { throw Error("The folder moved."); });
  render(screenFor());
  const [, second] = await screen.findAllByRole("button", { name: "Open service" });
  expect(second).toHaveAccessibleDescription(/client-b/);
  await userEvent.click(second);
  expect(await screen.findByRole("alert")).toHaveTextContent("The folder moved.");
  expect(ipc.calls.find(c => c.cmd === "work_connector_open_project_folder")?.args.connectorId).toBe("old");
  const tools = within(screen.getByRole("region", { name: "Installed agents" }));
  expect(tools.getByRole("listitem", { name: "Codex" })).toBeVisible();
  expect(tools.queryByText("/client-b/service")).toBeNull();
  expect(tools.queryByRole("button", { name: "Add project" })).toBeNull();
});

it("connects a shared folder without choosing an agent or changing an existing folder", async () => {
  inventory([project("original", "/work/existing")]);
  ipc.handle("work_connector_choose_project", () => "/work/new-project");
  ipc.handle("work_connector_enable", () => project("shared", "/work/new-project", false));
  render(screenFor());
  await screen.findByRole("button", { name: "Open existing" });
  await click("Add project");
  await userEvent.click(await screen.findByRole("checkbox", { name: "Also allow my other computers" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Automatically approve read-only work tools" }));
  fireEvent.change(screen.getByLabelText("Computer name"), { target: { value: "Design studio" } });
  await click("Connect project");
  expect(ipc.calls.find(c => c.cmd === "work_connector_enable")?.args).toEqual({
    accountScope: "19", projectPath: "/work/new-project", label: "Design studio", localOnly: false, autoApprove: false,
  });
  expect(await screen.findByRole("button", { name: "Open new-project" })).toHaveAccessibleDescription(/Shared/);
  expect(screen.getByRole("button", { name: "Open existing" })).toBeVisible();
});

it("preserves a legacy project’s ID and single-agent permission until the user enables switching", async () => {
  const legacy = { ...project("old", "/old/research"), computerOwned: false, provider: "claude" as const };
  const rows = inventory([legacy, project("sibling", "/old/notes")]);
  ipc.handle("work_connector_allow_agent_switching", ({ connectorId }) => {
    if (connectorId !== legacy.connectorId) throw Error("Unexpected folder");
    return rows[0] = { ...legacy, computerOwned: true };
  });
  render(screenFor());
  await click("Allow agent switching for research");
  await click("Cancel");
  expect(ipc.calls.some(c => c.cmd === "work_connector_allow_agent_switching")).toBe(false);
  await click("Allow agent switching for research"); await click("Allow agent switching");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Allow agent switching for research" })).toBeNull());
  await click("Open research");
  expect(ipc.calls.find(c => c.cmd === "work_connector_open_project_folder")?.args).toEqual({ accountScope: "19", connectorId: "old" });
  expect(screen.getByRole("button", { name: "Open notes" })).toBeVisible();
  expect(ipc.calls.some(c => c.cmd === "work_connector_disable")).toBe(false);
});

it("drops saved paths and a pending picker result when the account changes", async () => {
  let finish!: (path: string) => void;
  ipc.handle("work_connector_statuses", args => args.accountScope === "19" ? [project("a", "/old/customer")] : []);
  ipc.handle("work_connector_choose_project", () => new Promise<string>(resolve => { finish = resolve; }));
  const view = render(screenFor());
  expect(await screen.findByText("/old/customer")).toBeVisible();
  await click("Add project");
  view.rerender(screenFor([codex], null));
  expect(screen.queryByText("/old/customer")).toBeNull();
  expect(screen.getByText(/Sign in under Settings/)).toBeVisible();
  view.rerender(screenFor([codex], "20"));
  await act(async () => finish("/private/old"));
  expect(screen.queryByText("/private/old")).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect project" })).toBeNull();
  expect(await screen.findByText(/connect a folder to use your agent’s work tools/i)).toBeVisible();
  expect(ipc.calls.some(call => call.cmd === "work_connector_enable")).toBe(false);
});

it("retries an inventory error while preserving unrelated authorization", async () => {
  let broken = true;
  ipc.handle("work_connector_statuses", () => {
    if (broken) { broken = false; throw Error("Cannot read project access."); }
    return [project("old-id", "/work/legacy")];
  });
  ipc.handle("work_connector_disable", () => { throw Error("The project connection changed."); });
  render(screenFor([]));
  expect(await screen.findByRole("alert")).toHaveTextContent("Cannot read project access");
  await click("Retry");
  expect(await screen.findByRole("button", { name: "Open legacy" })).toBeVisible();
  await click("Disconnect legacy"); await click("Disconnect project");
  expect(await screen.findByRole("alert")).toHaveTextContent(/connection changed/);
  expect(ipc.calls.filter(c => c.cmd === "work_connector_disable").map(c => c.args)).toEqual([{ accountScope: "19", connectorId: "old-id" }]);
  expect(screen.getByText("Manage connected projects")).toBeVisible();
});

it.each(["Refresh connection", "background change"])("recovers an existing project after enrollment fails via %s", async trigger => {
  const rows = inventory([]);
  const message = "This account already has a project. Refresh its connection before replacing it.";
  ipc.handle("work_connector_choose_project", () => "/work/new");
  ipc.handle("work_connector_enable", () => { throw Error(message); });
  render(screenFor());
  await screen.findByText(/connect a folder to use your agent’s work tools/i);
  await click("Add project");
  await click("Connect project");
  const connect = screen.getByRole("button", { name: "Connect project" });
  expect(connect).toHaveAccessibleDescription(message);
  await act(async () => emit("work-connector-paired", { accountScope: "19", connectorId: null }));
  expect(connect).toHaveAccessibleDescription(message);
  rows.push(project("recovered", "/work/original", false));
  if (trigger === "Refresh connection") await click(trigger);
  else await act(async () => emit("work-connector-paired", { accountScope: "19", connectorId: "recovered" }));
  expect(await screen.findByRole("button", { name: "Open original" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect project" })).toBeNull();
  expect(ipc.calls.filter(call => call.cmd === "work_connector_enable")).toHaveLength(1);
});

it("shows sharing inline and refreshes account-scoped inventory when folders change", async () => {
  const rows = inventory([project("share", "/work/orders", false), project("local", "/work/notes")]);
  render(screenFor());
  const folder = await screen.findByRole("button", { name: "Open orders" });
  expect(folder).toHaveAccessibleDescription(/Shared/);
  expect(within(folder.closest("li")!).getAllByRole("button").map(button => button.getAttribute("aria-label")))
    .toEqual(["Open orders", "Disconnect orders"]);
  expect(ipc.apiCalls().filter(c => c.path.startsWith("/work-connectors"))).toHaveLength(0);
  rows.push(project("another", "/team/new"));
  await act(async () => emit("work-connector-paired", { accountScope: "19", connectorId: "another" }));
  expect(await screen.findByRole("button", { name: "Open new" })).toBeVisible();
});
