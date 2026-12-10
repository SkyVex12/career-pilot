import { emit } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { getTourSteps } from "../src/tourSteps";
import App from "../src/App";
import type { CreditHistoryItem, Profile, UpdateState, UsageTotals } from "../src/api";
import { app, detail, resume, settingsView } from "./fixtures";
import { ipc } from "./ipc";

// Load the real lazy screen before interaction deadlines, outside cold CI transforms.
beforeAll(async () => {
  await Promise.all([import("../src/SettingsScreen"), import("../src/Debug"), import("../src/Credits")]);
});

async function setup(applications: ReturnType<typeof app>[] = [], getSettings = () => settingsView(), getPrimaryId = () => "account", managed: Profile[] = [], initialUpdate: UpdateState = { state: "none" }) {
  mockWindows("main");
  ipc.handle("get_settings", getSettings);
  ipc.handle("snapshot", () => [[], false, 0]);
  ipc.handle("update_status", () => initialUpdate);
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.handle("plugin:window|inner_size", () => ({ width: 648, height: 520 }));
  ipc.handle("plugin:window|inner_position", () => ({ x: 0, y: 0 }));
  ipc.handle("plugin:window|cursor_position", () => ({ x: 1000, y: 1000 }));
  ipc.handle("plugin:window|scale_factor", () => 1);
  ipc.handle("plugin:window|is_decorated", () => false);
  ipc.handle("plugin:window|is_maximized", () => false);
  ipc.handle("plugin:window|is_focused", () => true);
  ipc.handle("plugin:window|is_minimized", () => false);
  ipc.handle("plugin:window|is_resizable", () => true);
  ipc.handle("set_compact_window_shape", () => true);
  ipc.api("GET", /^\/profiles$/, () => ({ items: [{ id: getPrimaryId(), name: "Dana", me: true, career_os_user_id: null }, ...managed] }));
  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: true, available: true, account_type: managed.length ? "admin" : "user" }));
  ipc.api("GET", /^\/career-os\/applications$/, () => ({ items: [], next_cursor: null }));
  ipc.api("GET", /^\/applications$/, () => ({ applications }));
  ipc.api("GET", /^\/applications\/[^/]+$/, path => detail(applications.find(a => path.endsWith(a.id))!));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
  // Settle settings and profile bootstrap before polling the interactive controls.
  await act(async () => { render(<App />); });
}

it("starts one linked board read from Start and shows all four lanes when that same read finishes in Tracker", async () => {
  let account = "1";
  await setup([], () => settingsView({ account_scope: account }));
  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: true, available: true, account_type: "user", user: { id: "hub-user", name: "Dana" } }));
  let finish!: (value: unknown) => void;
  const reads: string[] = [];
  ipc.api("GET", /^\/career-os\/applications$/, path => {
    reads.push(path);
    return new Promise(resolve => { finish = resolve; });
  });
  account = "2";
  await act(() => emit("copilot://settings", account));
  await waitFor(() => expect(reads).toHaveLength(1));
  expect(document.querySelector(".desktop-workspace")).toHaveAttribute("data-page", "start");
  const navigation = within(screen.getByRole("navigation", { name: "Main" }));
  fireEvent.click(navigation.getByRole("button", { name: "Tracker" }));
  const lanes = ["applied", "interview", "offer", "rejected"];
  const panels = Object.fromEntries(lanes.map(stage => [stage, {
    total: 1, next_cursor: null, items: [{ id: stage, stage, company: "Example " + stage, role: "Engineer",
      user: { id: "hub-user", name: "Dana" }, url: null, profile_id: "account", pulled: null, resume: "none" }],
  }]));
  await act(async () => finish({ board: null, panels, linked_local_ids: [], complete_board: true }));
  for (const lane of lanes) expect(await screen.findByRole("button", { name: "Example " + lane + " Engineer" })).toBeVisible();
  expect(reads).toHaveLength(1);
});

it("checks from the version footer and keeps a newer release event over an older foreground snapshot", async () => {
  await setup();
  await waitFor(() => expect(ipc.calls.some(call => call.cmd === "update_status")).toBe(true));
  expect(screen.queryByRole("button", { name: "Upgrade CoRuby" })).not.toBeInTheDocument();
  const gear = screen.getByRole("button", { name: "Quick settings" });
  fireEvent.click(gear);
  const quickSettings = await screen.findByRole("dialog", { name: "Quick settings" });
  expect(within(quickSettings).queryByRole("button", { name: /Software updates/ })).not.toBeInTheDocument();
  const refresh = screen.getByRole("button", { name: "Check for updates" });
  expect(refresh.closest("footer")).toHaveClass("workspace-version");
  expect(refresh.nextElementSibling).toBe(screen.getByLabelText(/^App version /));
  ipc.handle("check_updates", () => null);
  fireEvent.click(refresh);
  const panel = within(await screen.findByRole("dialog", { name: "Software updates" }));
  expect(ipc.calls.filter(call => call.cmd === "check_updates")).toHaveLength(1);
  expect(panel.getByRole("status")).toHaveTextContent("Checking for updates");
  fireEvent.click(refresh);
  expect(ipc.calls.filter(call => call.cmd === "check_updates")).toHaveLength(1);
  let older!: (value: unknown) => void;
  ipc.handle("update_status", () => new Promise(resolve => { older = resolve; }));
  fireEvent.focus(window);
  await waitFor(() => expect(older).toBeDefined());
  await act(async () => { await emit("copilot://update", { state: "ready", version: "1.2.3", auto: false, notes: null, install_in_s: null }); });
  await act(async () => older({ state: "up_to_date", version: "1.2.2", checked_at: 1 }));
  const upgrade = screen.getByRole("button", { name: "Upgrade CoRuby" });
  expect(upgrade.nextElementSibling).toBe(gear);
  expect(panel.getByRole("status")).toHaveTextContent("Version 1.2.3 is ready");
  expect(panel.getByRole("button", { name: "Update and restart" })).toBeEnabled();
  fireEvent.click(panel.getByRole("button", { name: "Close software updates" }));
  expect(refresh).toHaveFocus();
  fireEvent.click(upgrade);
  expect(screen.getByRole("dialog", { name: "Software updates" })).toBeVisible();
  expect(ipc.calls.some(call => call.cmd === "install_update")).toBe(false);
});

it("shows a downloading release from the launch snapshot and hides update controls on unsupported builds", async () => {
  let enabled = true;
  await setup([], () => settingsView({ updates: { enabled, checked_at: null } }), undefined, [],
    { state: "downloading", version: "1.2.3", percent: 18 });
  expect(await screen.findByRole("button", { name: "Upgrade CoRuby" })).toBeVisible();
  expect(ipc.calls.some(call => call.cmd === "check_updates" || call.cmd === "install_update")).toBe(false);
  enabled = false;
  await act(() => emit("copilot://settings"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Upgrade CoRuby" })).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Check for updates" })).not.toBeInTheDocument();
  expect(screen.getByLabelText(/^App version /)).toBeVisible();
});

it("shows check failures and successful retries in the footer's update dialog", async () => {
  await setup();
  ipc.handle("check_updates", () => { throw "Network unavailable"; });
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  const panel = within(await screen.findByRole("dialog", { name: "Software updates" }));
  expect(await panel.findByRole("alert")).toHaveTextContent("Network unavailable");
  ipc.handle("check_updates", () => null);
  fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
  await act(() => emit("copilot://update", { state: "up_to_date", version: "1.2.2", checked_at: Date.now() }));
  expect(panel.getByRole("status")).toHaveTextContent("Version 1.2.2 is the newest");
  expect(panel.queryByRole("alert")).not.toBeInTheDocument();
});

function measureTourControls() {
  const real = Element.prototype.getBoundingClientRect;
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.closest("[hidden]")) return real.call(this);
    const closed = this.closest("details:not([open])");
    if (closed && this.closest("summary")?.parentElement !== closed) return real.call(this);
    if (this.matches('[role="dialog"]')) return new DOMRect(0, 0, 320, 180);
    if (this.matches(".ss-essentials, .ss-launcher, .desktop-workspace, .workspace-card-body")) return new DOMRect(0, 0, 640, 480);
    if (this.matches("[data-tour], [data-tour-replay]")) return new DOMRect(40, 85, 145, 32);
    return real.call(this);
  });
  onTestFinished(() => rect.mockRestore());
}

const tourReceipt = (id: string) => "coruby.sessionTutorial.v1." + JSON.stringify(["cloud", settingsView().settings.cloud_api_url, id]);

async function tourStep(title: string) {
  const dialog = await screen.findByRole("dialog", { name: title });
  await waitFor(() => expect(dialog.closest(".guided-tour")).toHaveAttribute("data-ready"));
  return within(dialog);
}

it("skips and replays the guided tour through the real pages, then restores focus to Settings", async () => {
  measureTourControls();
  const user = userEvent.setup();
  const account = "tour-owner", receipt = tourReceipt(account);
  const steps = getTourSteps({ hasUsage: true, showDebug: false });
  ipc.api("GET", /^\/calendars(?:\/events)?$/, () => ({ items: [] }));
  ipc.api("GET", /^\/sessions$/, () => ({ sessions: [], next_before: null }));
  ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "paid", available_rubies: 30, estimated_minutes: 90, rubies_per_hour: 20 }));
  ipc.api("GET", /^\/usage\/history$/, () => ({ items: [], next_cursor: null }));
  ipc.api("GET", /^\/oauth\/connections$/, () => ({ connections: [] }));
  await setup([], () => settingsView({ account_scope: "8", signed_in_as: "dana@example.org" }), () => account);

  const welcome = await tourStep(steps[0].title);
  expect(welcome.queryByRole("button", { name: "Back" })).toBeNull();
  await user.click(welcome.getByRole("button", { name: "Skip tour" }));
  await waitFor(() => expect(document.querySelector(".guided-tour")).toBeNull());
  expect(localStorage.getItem(receipt)).toBe("skipped");
  expect(document.querySelector(".desktop-workspace")?.closest("[inert]")).toBeNull();

  const navigation = screen.queryByLabelText(/^Workspace navigation, current page:/);
  if (navigation) await user.click(navigation);
  await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: "Replay tour" }));
  await tourStep(steps[0].title);
  await user.keyboard("{ArrowRight}");
  await tourStep(steps[1].title);
  await user.keyboard("{ArrowLeft}");
  const pages: string[] = [];
  for (const [index, step] of steps.entries()) {
    let card = await tourStep(step.title);
    expect(card.getByText(new RegExp(`${index + 1} of ${steps.length}$`))).toBeVisible();
    const page = document.querySelector(".desktop-workspace")?.getAttribute("data-page");
    expect(page).toBe(step.tab);
    if (page && page !== pages[pages.length - 1]) pages.push(page);
    if (step.tab === "calendar") {
      await user.click(card.getByRole("button", { name: "Back" }));
      const back = await tourStep(steps[index - 1].title);
      expect(document.querySelector(".desktop-workspace")).toHaveAttribute("data-page", "start");
      await user.click(back.getByRole("button", { name: "Next" }));
      card = await tourStep(step.title);
    }
    await user.click(card.getByRole("button", { name: index === steps.length - 1 ? "Finish" : "Next" }));
  }
  expect(pages).toEqual(["start", "calendar", "applications", "work", "agents", "history", "credits", "settings"]);
  await waitFor(() => expect(document.querySelector(".guided-tour")).toBeNull());
  expect(localStorage.getItem(receipt)).toBe("completed");
  expect(document.querySelector(".desktop-workspace")?.closest("[inert]")).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "Replay tour" })).toHaveFocus());
  expect(ipc.apiCalls().filter(call => call.method !== "GET")).toEqual([]);
  expect(ipc.calls.filter(call => ["start_session", "open_session", "recording_begin"].includes(call.cmd))).toEqual([]);
}, 20_000);

it("follows ordinary workspace navigation, yields to a real dialog, and keeps keyboard editing inside the page", async () => {
  measureTourControls();
  const user = userEvent.setup();
  await setup([], () => settingsView({ account_scope: "19", signed_in_as: "casey@example.org" }), () => "tour-browser");
  await tourStep("Welcome to CoRuby");
  const sessionType = screen.getByRole("radio", { name: "Work" });
  await user.click(sessionType);
  await tourStep("Choose the session type");
  expect(sessionType).toBeChecked();
  expect(sessionType).toHaveFocus();
  const start = screen.getByRole("button", { name: "Start session" });
  await act(() => start.focus());
  await tourStep("Review and start");
  expect(start).toHaveFocus();
  const materials = document.querySelector<HTMLElement>('[data-tour="session-context"] [role=combobox]')!;
  await act(() => materials.focus());
  await tourStep("Choose your materials");
  expect(materials).toHaveFocus();
  expect(ipc.calls.filter(call => call.cmd === "start_session")).toEqual([]);
  const jump = screen.queryByLabelText(/^Workspace navigation, current page:/);
  if (jump) await user.click(jump);
  const tracker = within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: "Tracker" });
  await user.click(tracker);
  const card = await tourStep("Track each application");
  expect(jump ?? tracker).toHaveFocus();
  const search = screen.getByRole("searchbox", { name: "Search company or role" });
  await user.type(search, "Cedr");
  await user.keyboard("{ArrowLeft}a");
  expect(search).toHaveValue("Cedar");
  expect(search).toHaveFocus();
  await user.click(within(screen.getByRole("radiogroup", { name: "Tracker view" })).getByRole("radio", { name: "List" }));
  expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
  await user.click(card.getByRole("button", { name: "Minimize tour" }));
  await user.click(screen.getAllByRole("button", { name: "Add application" })[0]);
  expect(await screen.findByRole("dialog", { name: "Add application" })).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Expand tour" })).toBeNull());
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "Expand tour" }));
  const resumed = await tourStep("Track each application");
  await user.click(resumed.getByRole("button", { name: "Skip tour" }));
  expect(document.querySelector(".desktop-workspace")).toHaveAttribute("data-page", "applications");
  expect(localStorage.getItem(tourReceipt("tour-browser"))).toBe("skipped");
});

it("honors a saved tour skip across login revisions and offers it to another account with the same revision", async () => {
  measureTourControls();
  const user = userEvent.setup();
  let scope = "1", primaryId = "existing-owner";
  localStorage.setItem(tourReceipt(primaryId), "skipped");
  await setup([], () => settingsView({ account_scope: scope, signed_in_as: primaryId + "@example.org" }), () => primaryId);
  const profileReads = () => ipc.apiCalls("GET").filter(call => call.path === "/profiles").length;
  await waitFor(() => expect(profileReads()).toBeGreaterThan(0));
  expect(screen.queryByRole("dialog", { name: "Welcome to CoRuby" })).toBeNull();
  const first = profileReads();
  scope = "2";
  await act(() => emit("copilot://settings", scope));
  await waitFor(() => expect(profileReads()).toBeGreaterThan(first));
  expect(localStorage.getItem(tourReceipt(primaryId))).toBe("skipped");
  expect(screen.queryByRole("dialog", { name: "Welcome to CoRuby" })).toBeNull();

  primaryId = "new-owner";
  await act(() => emit("copilot://settings", scope));
  await tourStep("Welcome to CoRuby");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(localStorage.getItem(tourReceipt("new-owner"))).toBe("skipped"));
  expect(localStorage.getItem(tourReceipt("existing-owner"))).toBe("skipped");
  expect(document.querySelector(".desktop-workspace")?.closest("[inert]")).toBeNull();
});

it("opens real interview setup from Tracker and keeps the chosen role separate from other viewed cards", async () => {
  const saved = { ...app("saved-pine", "Pine", "Analyst"), session_setup_eligible: false };
  const other = { ...app("viewed-ash", "Ash", "Designer"), session_setup_eligible: false };
  await setup([saved, other], () => settingsView({ account_scope: "12" }));
  ipc.api("PATCH", /^\/applications\/saved-pine$/, (_path, body) => {
    expect(body).toEqual({ prepare_for_session: true, preparation_context: "real" });
    return { ...detail(saved), session_setup_eligible: true };
  });
  const navigation = within(screen.getByRole("navigation", { name: "Main" }));
  const user = userEvent.setup();
  await user.click(navigation.getByRole("button", { name: "Tracker" }));
  await user.click(await screen.findByRole("button", { name: /^Start interview.*Pine/i }));
  const picker = await screen.findByRole("combobox", { name: "Application" });
  await waitFor(() => expect(picker).toHaveValue("Pine · Analyst"));
  const reads = () => ipc.apiCalls("GET").filter(call => call.path === "/applications").length;
  const beforeRefresh = reads();
  await act(() => emit("copilot://data-changed", "/applications/saved-pine"));
  await waitFor(() => expect(reads()).toBeGreaterThan(beforeRefresh));
  expect(picker).toHaveValue("Pine · Analyst");
  await user.click(picker);
  expect(screen.getByRole("option", { name: /Pine.*Analyst/ })).toBeVisible();
  expect(screen.queryByRole("option", { name: /Ash/ })).toBeNull();
  expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(0);
  expect(ipc.apiCalls("PATCH")).toHaveLength(1);
});

it.each(["detail", "interview", "ask"] as const)("opens a managed HubRuby %s in its owner’s profile after the native switch finishes", async action => {
  const user = userEvent.setup();
  const managed = { id: "jordan-profile", name: "Jordan Lee", me: false, career_os_user_id: "jordan" };
  const saved = app("local-cedar", "Cedar Systems", "Lead Engineer");
  let profile: string | null = null;
  let finishSwitch: (() => void) | undefined;
  const readScopes: Array<string | null> = [];
  let selected = false;
  await setup([], () => settingsView({ account_scope: "13", settings: { ...settingsView().settings, profile } }),
    () => "alex-account", [managed]);
  ipc.api("GET", /^\/career-os\/applications$/, () => ({ items: [{
    id: "hub-cedar", company: saved.company, role: saved.role, stage: "interview", source_site: null,
    created_at: saved.created_at, updated_at: saved.updated_at, url: null, resume: "tailored", pulled: null,
    user: { id: "jordan", name: managed.name }, profile_id: managed.id,
  }], next_cursor: null }));
  let releasePreview!: () => void;
  const previewReady = new Promise<void>(resolve => { releasePreview = resolve; });
  ipc.api("GET", /^\/ask\/conversations$/, () => ({ conversations: [] }));
  ipc.api("GET", /^\/ask\/context-options$/, path => {
    expect(path).toContain("kind=application");
    expect(profile).toBe(managed.id);
    return { options: [{ id: saved.id, label: "Cedar · Lead Engineer" }] };
  });
  ipc.api("POST", /^\/career-os\/applications\/hub-cedar\/open$/, async (_path, body) => {
    if (action === "ask") await previewReady;
    expect(body).toMatchObject({ user_id: "jordan" });
    if (action === "detail") expect(body).toMatchObject({ preview_only: true, company_hint: saved.company });
    return { ...detail(saved), profile_id: managed.id };
  });
  ipc.handle("set_profile", args => new Promise<void>(resolve => {
    finishSwitch = () => { profile = args.profile as string; resolve(); };
  }));
  ipc.api("GET", /^\/applications\/local-cedar$/, () => {
    readScopes.push(profile);
    return detail(saved);
  });
  await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: "Tracker" }));
  ipc.api("PATCH", /^\/applications\/local-cedar$/, (_path, body) => {
    expect(profile).toBe(managed.id);
    expect(body).toEqual({ prepare_for_session: true, preparation_context: "real" });
    selected = true;
    return { ...detail(saved), session_setup_eligible: true };
  });
  ipc.api("GET", /^\/applications$/, () => ({ applications: selected ? [{ ...saved, session_setup_eligible: true }] : [] }));
  await user.click(await screen.findByRole("button", { name: action === "interview" ? /^Start interview.*Cedar Systems/i : /^Cedar Systems.*Lead Engineer$/i }));
  if (action === "ask") {
    await user.click(await screen.findByRole("button", { name: "Ask about this role" }));
    await act(async () => { releasePreview(); });
  }
  await waitFor(() => expect(finishSwitch).toBeDefined());
  expect(selected).toBe(false);
  expect(readScopes).toEqual([]);
  await act(async () => { finishSwitch!(); });
  if (action === "detail") {
    expect(await screen.findByRole("heading", { name: saved.role })).toBeVisible();
    expect(readScopes.length).toBeGreaterThan(0);
    expect(selected).toBe(false);
  } else if (action === "ask") {
    expect(await screen.findByRole("button", { name: "Choose context: Cedar · Lead Engineer" })).toBeVisible();
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    expect(ipc.apiCalls("POST").filter(call => call.path.startsWith("/ask"))).toEqual([]);
  } else {
    const picker = await screen.findByRole("combobox", { name: "Application" });
    await waitFor(() => expect(picker).toHaveValue("Cedar Systems · Lead Engineer"));
    expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(0);
    expect(ipc.apiCalls("PATCH")).toHaveLength(1);
    expect(ipc.calls.find(call => call.args.method === "PATCH")?.args.workspaceScope).toEqual({ accountScope: "13", profile: managed.id });
  }
  expect(readScopes.every(id => id === managed.id)).toBe(true);
  const opened = ipc.apiCalls("POST").filter(call => call.path.includes("/career-os/")).map(call => call.path);
  expect(new Set(opened)).toEqual(new Set(["/career-os/applications/hub-cedar/open"]));
  if (action !== "ask") expect(opened).toHaveLength(1);
});

function projectSetupRoutes() {
  const codex = { id: "codex", provider: "codex", name: "Codex", available: true, program: "/bin/codex", args: [], catalog_id: null };
  const opencode = { id: "personal-open", provider: "acp", name: "OpenCode", available: true, program: "/bin/opencode", args: ["acp"], catalog_id: "opencode" };
  ipc.handle("agent_hub_state", () => ({ profiles: [opencode, codex], default_id: codex.id, behavior: "" }));
  ipc.handle("agent_mcp_list", () => []);
  ipc.handle("work_connector_statuses", () => []);
  ipc.handle("work_connector_choose_project", () => "/work/orders");
}

async function focusedProjects(signedIn = true) {
  const panel = within(await screen.findByRole("tabpanel", { name: "My agents" }));
  const project = within(await panel.findByRole("region", { name: "Projects on this computer" }));
  const target = signedIn ? await project.findByRole("button", { name: "Add project" }) : project.getByRole("status");
  await waitFor(() => expect(target).toHaveFocus());
  const main = within(screen.getByRole("navigation", { name: "Main" }));
  expect(main.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-current", "page");
  return project;
}

it.each(["Work", "MCP", "MCP opened from Work"])("opens shared project setup in My agents from %s", async entry => {
  await Promise.all([import("../src/Work"), import("../src/PersonalAI")]);
  const user = userEvent.setup();
  projectSetupRoutes();
  ipc.api("GET", /^\/personal-ai\/oauth\/connections$/, () => ({ connections: [] }));
  await setup([], () => settingsView({ account_scope: "scope-a" }));
  if (entry === "MCP") {
    await user.click(screen.getByRole("button", { name: "Agents" }));
    await user.click(await screen.findByRole("tab", { name: "MCP" }));
  } else {
    await user.click(screen.getByRole("button", { name: "Work" }));
    await user.click(await screen.findByText("Context from my AI", { selector: "summary" }));
    if (entry === "MCP opened from Work") {
      await user.click(await screen.findByRole("button", { name: "Connect MCP" }));
      expect(await screen.findByRole("button", { name: "Back to Work" })).toBeVisible();
    }
  }
  await user.click(await screen.findByRole("button", { name: "Connect a work laptop" }));
  const panel = await focusedProjects();
  expect(ipc.calls.some(call => call.cmd === "work_connector_choose_project")).toBe(false);
  await user.click(await panel.findByRole("button", { name: "Add project" }));
  expect(await panel.findByRole("checkbox", { name: "Also allow my other computers" })).toBeChecked();
  expect(ipc.calls.some(call => call.cmd === "work_connector_enable")).toBe(false);
}, 15000);

it("keeps project setup out of both Settings indexes and opens My agents with sharing off from the sidebar", async () => {
  const user = userEvent.setup();
  projectSetupRoutes();
  await setup([], () => settingsView({ account_scope: "scope-a" }));
  await act(() => emit("copilot://open-settings"));
  const nav = within(await screen.findByRole("navigation", { name: "Settings sections" }));
  expect(nav.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "true");
  expect(nav.queryByRole("button", { name: /work laptop|project access/i })).not.toBeInTheDocument();
  await user.click(nav.getByRole("combobox", { name: "Settings section" }));
  const options = within(await screen.findByRole("listbox", { name: "Settings section" }));
  expect(options.getByRole("option", { name: "General" })).toBeVisible();
  expect(options.queryByRole("option", { name: /work laptop|project access/i })).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Agents" }));
  const agents = within(await screen.findByRole("tabpanel", { name: "My agents" }));
  expect(await agents.findByRole("listitem", { name: "Codex" })).toBeVisible();
  await user.click(await agents.findByRole("button", { name: "Add project" }));
  expect(await agents.findByRole("checkbox", { name: "Also allow my other computers" })).not.toBeChecked();
}, 15000);

function totals(remaining: number): UsageTotals {
  return {
    tracking_only: true, measurement: "connected-v1", as_of: "2026-12-01T10:00:00Z",
    remaining_minutes: remaining, assigned_minutes: remaining + 6, total_minutes: 6, total_seconds: 360,
    total_sessions: 1, session_id: null, session_seconds: null, session_minutes: null, last_connected_at: null,
  };
}

it("opens Credits from the title bar with the keyboard and returns to the previous page", async () => {
  ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "paid", available_rubies: 30, estimated_minutes: 90, rubies_per_hour: 20 }));
  ipc.api("GET", /^\/usage\/totals$/, () => totals(83));
  ipc.api("GET", /^\/sessions$/, () => ({ sessions: [], next_before: null }));
  ipc.api("GET", /^\/usage\/history$/, () => ({ items: [], next_cursor: null }));
  await setup([], () => settingsView({ account_scope: "scope-a" }));
  expect(await screen.findByRole("button", { name: "Session credits, 90 min left" })).toBeVisible();
  expect(screen.queryByText(/20 Rubies\/hour/)).toBeNull();
  expect(screen.getByRole("button", { name: "Start session" })).not.toHaveAccessibleDescription(/Rubies|minutes|\bmin\b/);
  await userEvent.click(await screen.findByRole("button", { name: "History" }));
  await userEvent.type(await screen.findByRole("searchbox", { name: "Search sessions" }), "Northwind");
  expect(ipc.apiCalls().some(read => read.path.startsWith("/usage/history"))).toBe(false);

  const credits = await screen.findByRole("button", { name: "Session credits, 90 min left" });
  expect(credits.tagName).toBe("BUTTON");
  act(() => credits.focus());
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("heading", { name: "Credits" })).toBeVisible();
  expect(within(screen.getByRole("region", { name: "Ruby wallet" })).getByText("30 Rubies")).toBeVisible();
  expect(credits).toHaveAttribute("aria-current", "page");
  expect(await screen.findByRole("heading", { name: "No credit activity yet" })).toBeVisible();
  expect(ipc.calls.filter(c => c.cmd === "api_call" && String(c.args.path).startsWith("/usage/history")).map(c => c.args.accountScope)).toEqual(["scope-a"]);
  await userEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByRole("heading", { name: "Session history" })).toHaveClass("ui-visually-hidden");
  expect(screen.getByRole("searchbox", { name: "Search sessions" })).toHaveValue("Northwind");
  expect(credits).not.toHaveAttribute("aria-current");
});

it("clears the previous account's balance and activity before the new account's history arrives", async () => {
  let account = "a";
  ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "legacy", available_rubies: null, estimated_minutes: account === "a" ? 82 : 3, rubies_per_hour: null }));
  type Page = { items: CreditHistoryItem[]; next_cursor: string | null };
  const firstPage: Page = {
    items: [{ id: "old", kind: "live_usage", occurred_at: "2026-12-01T10:00:00Z", delta_seconds: -420, mode: "standup" }],
    next_cursor: "older",
  };
  let completeOld!: (page: Page) => void;
  let completeNew!: (page: Page) => void;
  const oldPage = new Promise<Page>(resolve => { completeOld = resolve; });
  const newPage = new Promise<Page>(resolve => { completeNew = resolve; });
  ipc.api("GET", /^\/usage\/history$/, path => account === "b" ? newPage : path.includes("cursor=") ? oldPage : firstPage);
  ipc.api("GET", /^\/usage\/totals$/, () => totals(account === "a" ? 83 : 4));
  await setup([], () => settingsView({ signed_in_as: `${account}@example.com`, account_scope: `scope-${account}` }));
  const button = await screen.findByRole("button", { name: /Session credits, 82 min left/i });
  act(() => button.focus());
  await userEvent.keyboard(" ");
  expect(await screen.findByText("−7 min")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "Credit balance" })).getByText("1 hr 22 min")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Load more activity" }));
  account = "b";
  await act(() => emit("copilot://settings", "scope-b"));
  await screen.findByRole("button", { name: /Session credits, 3 min left/i });
  expect(screen.queryByText("−7 min")).not.toBeInTheDocument();
  expect(screen.queryByText("1 hr 22 min")).not.toBeInTheDocument();
  await act(async () => { completeOld(firstPage); });
  expect(screen.queryByText("−7 min")).not.toBeInTheDocument();
  await act(async () => { completeNew({
    items: [{ id: "new", kind: "allocation", occurred_at: "2026-12-01T12:00:00Z", delta_seconds: 240, mode: null }],
    next_cursor: null,
  }); });
  expect(await screen.findByText("+4 min")).toBeVisible();
  const scopes = ipc.calls.filter(c => c.cmd === "api_call" && String(c.args.path).startsWith("/usage/history")).map(c => c.args.accountScope);
  expect(scopes).toEqual(["scope-a", "scope-a", "scope-b"]);
});

async function compact(mode: "toolbar" | "dot") {
  await waitFor(() => expect(screen.getByRole("button", { name: /^Account/ })).toHaveTextContent("DA"));
  await userEvent.click(screen.getByRole("button", { name: "Medium window" }));
  const ruby = await screen.findByRole("button", { name: "Keep medium window open" });
  await waitFor(() => expect(ruby.closest("header")).not.toHaveAttribute("inert"));
  if (mode === "dot") {
    await act(() => emit("tauri://blur"));
    fireEvent.pointerLeave(ruby.closest(".session-window")!);
    await screen.findByRole("button", { name: "Expand compact toolbar" });
    await waitFor(() => expect(ruby.closest("header")).not.toHaveAttribute("inert"));
  }
  return ruby.closest(".session-window")!;
}

it("receives an assist invitation on Settings, keeps it on Debug, and joins the requested call", async () => {
  const seat = { seat_id: "guest-17", session_id: "live-34", host_name: "Jamie Lee", title: "Design review", mode: "meeting", status: "admitted", expires_at: null };
  let deliver!: () => void;
  const incoming = new Promise(resolve => { deliver = () => resolve({ seats: [seat] }); });
  ipc.api("GET", /^\/seats$/, () => incoming);
  await setup();
  await act(() => emit("copilot://open-settings"));
  await screen.findByRole("heading", { name: "Settings" });
  await act(async () => { deliver(); });
  const notice = await screen.findByRole("region", { name: "Invitation to assist" });
  expect(notice).toHaveTextContent("Jamie Lee invited you to assist with Design review");
  expect(screen.getByRole("heading", { name: "Settings" })).toBeVisible();
  fireEvent.keyDown(window, { key: "D", ctrlKey: true, shiftKey: true });
  await screen.findByRole("heading", { name: "Debug" });
  expect(screen.getAllByRole("region", { name: "Invitation to assist" })).toHaveLength(1);
  await userEvent.click(within(notice).getByRole("button", { name: "Assist" }));
  expect(ipc.calls.filter(call => call.cmd === "seat_join").map(call => call.args)).toEqual([{ request: { session_id: "live-34", seat_id: "guest-17" } }]);
  expect(screen.queryByRole("region", { name: "Invitation to assist" })).not.toBeInTheDocument();
});

function holdRestore() {
  let complete!: () => void;
  let started = false;
  ipc.handle("plugin:window|set_size", () => {
    started = true;
    return new Promise<void>(resolve => { complete = resolve; });
  });
  return {
    wait: () => waitFor(() => expect(started).toBe(true)),
    finish: () => act(async () => complete()),
  };
}

it("restores the compact window for Project AI and resets the local-only draft on each request", async () => {
  const user = userEvent.setup();
  projectSetupRoutes();
  ipc.handle("work_connector_choose_project", () => "/work/unconfirmed");
  await setup([], () => settingsView({ ready: true, account_scope: "19" }));
  const surface = await compact("toolbar");
  const restore = holdRestore();
  await act(() => emit("copilot://open-settings", "local-project"));
  await restore.wait();
  expect(surface).toHaveAttribute("data-mini", "toolbar");
  expect(screen.queryByRole("tabpanel", { name: "My agents" })).not.toBeInTheDocument();
  await restore.finish();
  const first = await focusedProjects();
  expect(surface).toHaveAttribute("data-mini", "full");
  expect(ipc.calls.some(call => call.cmd === "work_connector_choose_project")).toBe(false);
  await user.click(await first.findByRole("button", { name: "Add project" }));
  const sharing = await first.findByRole("checkbox", { name: "Also allow my other computers" });
  expect(sharing).not.toBeChecked();
  await user.click(sharing);
  expect(await first.findByText("/work/unconfirmed")).toBeVisible();
  expect(first.getByRole("button", { name: "Connect project" })).toBeEnabled();
  await act(() => emit("copilot://open-settings", "local-project"));
  const next = await focusedProjects();
  const choose = await next.findByRole("button", { name: "Add project" });
  expect(next.queryByText("/work/unconfirmed")).not.toBeInTheDocument();
  expect(next.queryByRole("button", { name: "Connect project" })).not.toBeInTheDocument();
  await user.click(choose);
  expect(await next.findByRole("checkbox", { name: "Also allow my other computers" })).not.toBeChecked();
  expect(ipc.calls.some(call => call.cmd === "work_connector_enable")).toBe(false);
});

it("opens the computer’s existing project from Project AI regardless of the installed default agent", async () => {
  projectSetupRoutes();
  const connectorId = crypto.randomUUID();
  ipc.handle("work_connector_statuses", () => [{
    enabled: true, connectorId, projectPath: "/work/orders", localOnly: true,
    agentProfileId: "personal-open", provider: "acp", agentLabel: "OpenCode", label: "This computer", lastError: null,
  }]);
  await setup([], () => settingsView({ account_scope: "scope-a" }));
  await act(() => emit("copilot://open-settings", "local-project"));
  const active = await focusedProjects();
  expect(await active.findByText("/work/orders")).toBeVisible();
  expect(screen.getByRole("listitem", { name: "Codex" })).toBeVisible();
  expect(ipc.calls.some(call => call.cmd === "work_connector_choose_project")).toBe(false);
  await userEvent.click(active.getByRole("button", { name: "Open orders" }));
  expect(ipc.calls.filter(call => call.cmd === "work_connector_open_project_folder").map(call => call.args))
    .toEqual([{ accountScope: "scope-a", connectorId }]);
});

it("requires sign-in for project access and keeps local setup reachable when the HubRuby link is required", async () => {
  let view = settingsView({ ready: false, signed_in_as: null, account_scope: null });
  projectSetupRoutes();
  await setup([], () => view);
  await act(() => emit("copilot://open-settings", "local-project"));
  const signedOut = await focusedProjects(false);
  expect(signedOut.getByText(/sign in/i)).toBeVisible();
  expect(signedOut.queryByRole("button", { name: "Add project" })).not.toBeInTheDocument();
  expect(ipc.calls.some(call => call.cmd === "work_connector_statuses")).toBe(false);

  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: false, available: true, required: true }));
  view = settingsView({ account_scope: "locked-account" });
  await act(() => emit("copilot://settings", view.account_scope));
  await act(() => emit("copilot://open-settings"));
  const nav = within(await screen.findByRole("navigation", { name: "Settings sections" }));
  await waitFor(() => expect(nav.getByRole("button", { name: "Account" })).toHaveAttribute("aria-current", "true"));
  await act(() => emit("copilot://open-settings", "local-project"));
  const local = await focusedProjects();
  expect(await local.findByRole("button", { name: "Add project" })).toBeEnabled();
  await userEvent.click(local.getByRole("button", { name: "Add project" }));
  expect(await local.findByRole("checkbox", { name: "Also allow my other computers" })).not.toBeChecked();
  expect(ipc.calls.filter(call => call.cmd === "work_connector_statuses").map(call => call.args.accountScope))
    .toContain("locked-account");
  view = settingsView({ ready: false, account_changing: true, account_scope: null, signed_in_as: null });
  await act(() => emit("copilot://settings", view.account_scope));
  await waitFor(() => expect(screen.queryByText("/work/orders")).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Connect project" })).not.toBeInTheDocument();
  expect(ipc.calls.filter(call => call.cmd === "work_connector_statuses").every(call => call.args.accountScope === "locked-account")).toBe(true);
});

it.each(["toolbar", "dot"] as const)("restores %s bounds before opening native Settings", async mode => {
  await setup();
  const surface = await compact(mode);
  const restore = holdRestore();
  await act(() => emit("copilot://open-settings"));
  await restore.wait();
  expect(surface).toHaveAttribute("data-mini", mode);
  expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
  await restore.finish();
  expect(await screen.findByRole("heading", { name: "Settings" })).toBeVisible();
  expect(surface).toHaveAttribute("data-mini", "full");
  expect(ipc.calls.filter(call => call.cmd === "set_compact_window_shape").slice(-1)[0]?.args).toEqual({ shape: "full" });
  const bounds = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").slice(-1)[0]?.args.value;
  expect(JSON.parse(JSON.stringify(bounds))).toEqual({ Logical: { width: 648, height: 520 } });
  expect(ipc.calls.some(call => ["start_session", "open_session", "end_session"].includes(call.cmd))).toBe(false);
});

it("restores compact bounds for the idle overlay's return-to-call event", async () => {
  await setup();
  const surface = await compact("dot");
  await act(() => emit("copilot://open-call"));
  await waitFor(() => expect(surface).toHaveAttribute("data-mini", "full"));
  expect(screen.getByRole("button", { name: "Medium window" })).toBeVisible();
  expect(screen.getByRole("button", { name: /^Start session/ })).toBeVisible();
  expect(ipc.calls.some(call => ["start_session", "open_session", "end_session"].includes(call.cmd))).toBe(false);
});

it("keeps compact controls reachable when expansion fails and allows a later retry", async () => {
  await setup();
  const surface = await compact("toolbar");
  ipc.handle("set_compact_window_shape", ({ shape }) => {
    if (shape === "full") throw "Could not restore the window";
    return true;
  });
  await act(() => emit("copilot://open-settings"));
  await waitFor(() => expect(document.documentElement).not.toHaveAttribute("data-window-transition"));
  expect(surface).toHaveAttribute("data-mini", "toolbar");
  expect(screen.getByRole("button", { name: "Keep medium window open" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
  ipc.handle("set_compact_window_shape", () => true);
  await act(() => emit("copilot://open-settings"));
  expect(await screen.findByRole("heading", { name: "Settings" })).toBeVisible();
  expect(surface).toHaveAttribute("data-mini", "full");
});

it("uses the latest native destination during a single pending expansion", async () => {
  await setup();
  const surface = await compact("toolbar");
  const before = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").length;
  const restore = holdRestore();
  await act(() => emit("copilot://open-settings"));
  await restore.wait();
  await act(() => emit("copilot://open-call"));
  await restore.finish();
  await waitFor(() => expect(surface).toHaveAttribute("data-mini", "full"));
  expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Start session/ })).toBeVisible();
  expect(ipc.calls.filter(call => call.cmd === "plugin:window|set_size")).toHaveLength(before + 1);
});

const toggleDebug = () => fireEvent.keyDown(window, { key: "D", ctrlKey: true, shiftKey: true });

it.each(["toolbar", "dot"] as const)("restores %s bounds before the debug shortcut opens its page, then toggles back to Call", async mode => {
  await setup();
  const surface = await compact(mode);
  const before = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").length;
  const restore = holdRestore();
  toggleDebug();
  await restore.wait();
  expect(surface).toHaveAttribute("data-mini", mode);
  expect(screen.queryByRole("heading", { name: "Debug" })).not.toBeInTheDocument();
  await restore.finish();
  expect(await screen.findByRole("heading", { name: "Debug" })).toBeVisible();
  expect(surface).toHaveAttribute("data-mini", "full");
  const bounds = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").slice(-1)[0]?.args.value;
  expect(JSON.parse(JSON.stringify(bounds))).toEqual({ Logical: { width: 648, height: 520 } });
  toggleDebug();
  expect(await screen.findByRole("button", { name: /^Start session/ })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Debug" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Debug" })).not.toBeInTheDocument();
  expect(ipc.calls.filter(call => call.cmd === "plugin:window|set_size")).toHaveLength(before + 1);
});

it.each(["settings-first", "debug-first"] as const)("shares one pending restoration between native Settings and the debug shortcut (%s)", async order => {
  await setup();
  const surface = await compact("toolbar");
  const before = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").length;
  const restore = holdRestore();
  if (order === "settings-first") await act(() => emit("copilot://open-settings"));
  else toggleDebug();
  await restore.wait();
  if (order === "settings-first") toggleDebug();
  else await act(() => emit("copilot://open-settings"));
  expect(screen.queryByRole("heading", { name: "Debug" })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
  await restore.finish();
  const destination = order === "settings-first" ? "Debug" : "Settings";
  expect(await screen.findByRole("heading", { name: destination })).toBeVisible();
  expect(surface).toHaveAttribute("data-mini", "full");
  expect(ipc.calls.filter(call => call.cmd === "plugin:window|set_size")).toHaveLength(before + 1);
});

it("toggles a pending debug destination back to Call without starting another restoration", async () => {
  await setup();
  const surface = await compact("dot");
  const before = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").length;
  const restore = holdRestore();
  toggleDebug();
  await restore.wait();
  toggleDebug();
  expect(surface).toHaveAttribute("data-mini", "dot");
  await restore.finish();
  expect(await screen.findByRole("button", { name: /^Start session/ })).toBeVisible();
  expect(surface).toHaveAttribute("data-mini", "full");
  expect(screen.queryByRole("heading", { name: "Debug" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Debug" })).not.toBeInTheDocument();
  expect(ipc.calls.filter(call => call.cmd === "plugin:window|set_size")).toHaveLength(before + 1);
});


it("adds an application directly from Call and selects it for starting", async () => {
  const created = detail(app("a3", "New company", "Engineer"));
  let applications = [app("a1", "Northwind", "Backend")];
  await setup(applications);
  ipc.api("GET", /^\/applications$/, () => ({ applications }));
  ipc.api("POST", /^\/applications$/, (_path, body) => {
    expect(body).toMatchObject({ prepare_for_session: true });
    applications = [...applications, created];
    return created;
  });
  ipc.api("GET", /^\/applications\/a3$/, () => created);
  const application = await screen.findByRole("combobox", { name: "Application" });
  await userEvent.click(application);
  await userEvent.click(screen.getByRole("option", { name: "New application…" }));
  const form = screen.getByRole("form", { name: "New application" });
  await userEvent.type(within(form).getByRole("textbox", { name: "Company" }), "New company");
  await userEvent.type(within(form).getByRole("textbox", { name: "Role" }), "Engineer");
  await userEvent.type(within(form).getByRole("textbox", { name: /Job description/ }), "Build reliable systems.");
  await userEvent.click(within(form).getByRole("button", { name: "Add application" }));
  await waitFor(() => expect(screen.queryByRole("form", { name: "New application" })).not.toBeInTheDocument());
  expect(application).toHaveValue("New company · Engineer");
  expect(screen.getByRole("button", { name: "Session" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("button", { name: "Start session" })).toBeVisible();
});

it("places Calendar immediately after Call and loads calendar preparation", async () => {
  ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
  await setup();
  const call = screen.getByRole("button", { name: "Session" });
  const calendar = screen.getByRole("button", { name: "Calendar" });
  expect(call.compareDocumentPosition(calendar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [] }));
  await userEvent.click(calendar);
  expect(await screen.findByRole("heading", { name: "Calendar" })).toHaveClass("ui-visually-hidden");
  expect(await screen.findByText("No synced events for this day.")).toBeVisible();
});

it.each(["Cancel", "Save setup"])("keeps the ordinary Call draft and retires its old launch while an event editor uses %s", async finish => {
  const start = new Date();
  start.setHours(10, 0, 0, 0);
  const event = { provider: "google", connection_id: "connection", calendar_id: "primary", instance_id: "event",
    calendar_name: "Team", account_label: "Work", title: "Scheduled review", start: start.toISOString(),
    end: new Date(start.getTime() + 3600000).toISOString(), all_day: false };
  let context: Record<string, unknown> = { mode: "interview", application_id: null };
  ipc.api("GET", /^\/calendars$/, () => ({ items: [] }));
  ipc.api("GET", /^\/meeting-preparation$/, () => ({ items: [], connections: [] }));
  ipc.api("GET", /^\/calendars\/events$/, () => ({ items: [{ ...event, call_context: context }] }));
  ipc.api("GET", /^\/calendars\/google\/context$/, () => ({ call_context: context }));
  ipc.api("PUT", /^\/calendars\/google\/context$/, (_path, body) => {
    context = (body as { call_context: Record<string, unknown> }).call_context;
    return { saved: true };
  });
  ipc.api("GET", /^\/call-languages$/, () => ({ items: [{ id: "en", name: "English" }] }));
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
  ipc.handle("start_session", () => { throw "Test audio disconnected"; });
  await setup();
  const navigation = within(screen.getByRole("navigation", { name: "Main" }));
  const calendar = navigation.getByRole("button", { name: "Calendar" });
  const sessionTab = navigation.getByRole("button", { name: "Session" });
  const sessionSetup = () => within(document.querySelector<HTMLElement>('.desktop-workspace[data-page="start"]')!);
  await userEvent.click(calendar);
  const calendarPage = within(document.querySelector<HTMLElement>('.desktop-workspace[data-page="calendar"]')!);
  await userEvent.click(await calendarPage.findByRole("button", { name: "Start session" }));
  await screen.findByText("Test audio disconnected");

  await userEvent.click(sessionSetup().getByRole("radio", { name: "Work" }));
  await userEvent.click(sessionSetup().getByText("Agenda", { selector: "summary > strong" }));
  const original = sessionSetup().getByRole("textbox", { name: "Agenda" });
  fireEvent.change(original, { target: { value: "My unsaved session agenda" } });
  await userEvent.click(calendar);
  await userEvent.click(await calendarPage.findByRole("button", { name: "Edit session context" }));
  const editor = within(await screen.findByRole("region", { name: event.title }));
  expect(editor.getByRole("heading", { name: event.title })).toBeVisible();
  expect(screen.getByRole("button", { name: "Medium window" })).toBeDisabled();
  expect(editor.getByRole("radio", { name: "Interview" })).toBeChecked();
  await userEvent.click(editor.getByRole("radio", { name: "Work" }));
  await userEvent.click(editor.getByText("Agenda", { selector: "summary > strong" }));
  const edited = editor.getByRole("textbox", { name: "Agenda" });
  expect(edited.id).not.toBe(original.id);
  expect(edited).toHaveValue("");
  fireEvent.change(edited, { target: { value: "For the scheduled event" } });
  await userEvent.click(editor.getByRole("button", { name: finish }));
  await calendarPage.findByRole("heading", { name: "Calendar" });
  await userEvent.click(sessionTab);

  expect(sessionSetup().getByRole("radio", { name: "Work" })).toBeChecked();
  expect(sessionSetup().getByRole("textbox", { name: "Agenda" })).toBe(original);
  expect(sessionSetup().getByRole("button", { name: "Medium window" })).toBeEnabled();
  expect(original).toHaveValue("My unsaved session agenda");
  expect(ipc.apiCalls("PUT")).toHaveLength(finish === "Cancel" ? 0 : 1);
  expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(1);
  ipc.handle("start_session", () => undefined);
  await userEvent.click(sessionSetup().getByRole("button", { name: "Start session" }));
  await waitFor(() => expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(2));
  expect(ipc.calls.filter(call => call.cmd === "start_session")[1].args.request).toMatchObject({
    mode: "meeting", agenda: "My unsaved session agenda", job_id: null,
  });
}, 15000);

it("adds and renames the base resume in the current Session draft", async () => {
  await setup();
  await userEvent.click(await screen.findByRole("button", { name: "Add resume" }));
  const dialog = await screen.findByRole("dialog", { name: "Add your base resume" });
  expect(within(dialog).getByLabelText("Resume text")).toBeVisible();
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Add resume" })).toBeVisible();
  expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name: "Session" })).toHaveAttribute("aria-current", "page");
  expect(screen.queryByRole("heading", { name: "Resumes" })).not.toBeInTheDocument();

  let base: ReturnType<typeof resume> | null = null;
  ipc.api("GET", /^\/resumes$/, () => ({ base, versions: [] }));
  ipc.api("POST", /^\/resumes$/, () => (base = resume("base", "base", "General resume")));
  ipc.api("PATCH", /^\/resumes\/base$/, (_path, body) => (base = resume("base", "base", (body as { label: string }).label)));

  await userEvent.click(screen.getByRole("button", { name: "Add resume" }));
  const add = await screen.findByRole("dialog", { name: "Add your base resume" });
  fireEvent.change(within(add).getByLabelText("Resume text"), { target: { value: "Experience leading a design team." } });
  await userEvent.click(within(add).getByRole("button", { name: "Save pasted text" }));
  await userEvent.click(await screen.findByRole("button", { name: "Manage resume" }));
  const manage = screen.getByRole("dialog", { name: "Manage base resume" });
  await userEvent.click(await within(manage).findByRole("button", { name: "Rename" }));
  const rename = await screen.findByRole("dialog", { name: "Rename resume" });
  fireEvent.change(within(rename).getByLabelText("Name"), { target: { value: "Design leadership" } });
  await userEvent.click(within(rename).getByRole("button", { name: "Save" }));
  expect(await screen.findByText(/Resume · Design leadership/)).toBeVisible();
});

it("shares one footer Support entry across sign-in states and clears chat on account or profile changes", async () => {
  let scope = "support-first";
  let profile: string | null = null;
  let ready = true;
  const managed = { id: "managed-profile", name: "Jordan", me: false, career_os_user_id: "jordan" };
  await setup([], () => settingsView({ account_scope: scope, ready, settings: { ...settingsView().settings, profile } }),
    () => "owner", [managed]);
  const help = () => screen.getByRole("button", { name: "Open Support" });
  expect(help().closest("footer")).toHaveClass("workspace-version");
  fireEvent.click(help());
  const question = () => within(screen.getByRole("dialog", { name: "Support" })).getByRole("textbox", { name: "Your question" });
  expect(screen.getByRole("tab", { name: "Ask XRuby" })).toHaveAttribute("aria-selected", "true");
  fireEvent.change(question(), { target: { value: "A question from the first account" } });
  fireEvent.click(screen.getByRole("button", { name: "Close Support" }));

  await act(() => emit("copilot://open-settings"));
  await screen.findByRole("heading", { name: "Settings" });
  fireEvent.click(help());
  expect(question()).toHaveValue("A question from the first account");

  scope = "support-second";
  await act(() => emit("copilot://settings", scope));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Support" })).not.toBeInTheDocument());
  fireEvent.click(help());
  expect(question()).toHaveValue("");
  fireEvent.change(question(), { target: { value: "A question for my own profile" } });
  profile = managed.id;
  await act(() => emit("copilot://settings", scope));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Support" })).not.toBeInTheDocument());
  fireEvent.click(help());
  expect(question()).toHaveValue("");

  ready = false;
  await act(() => emit("copilot://settings", scope));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Support" })).not.toBeInTheDocument());
  fireEvent.click(help());
  const signedOut = within(screen.getByRole("dialog", { name: "Support" }));
  expect(signedOut.getByRole("link", { name: "Help center" })).toBeVisible();
  expect(signedOut.getByRole("button", { name: "Go to sign in" })).toBeVisible();
  expect(signedOut.queryByRole("tab", { name: "Ask XRuby" })).not.toBeInTheDocument();
});

it("opens Ask inside Work and practice inside Interview prep without adding main tabs", async () => {
  ipc.api("GET", /^\/personal-ai\/requests$/, () => ({ requests: [] }));
  ipc.api("GET", /^\/ask\/conversations$/, () => ({ conversations: [] }));
  ipc.api("GET", /^\/ask\/context-options/, () => ({ options: [] }));
  ipc.api("GET", /^\/practice\/sessions$/, () => ({ sessions: [] }));
  ipc.api("GET", /^\/practice\/context/, () => ({ sources: [], notice: "Current profile" }));
  await setup();
  const main = screen.getByRole("navigation", { name: "Main" });
  await act(async () => { window.dispatchEvent(new CustomEvent("copilot:open-ask", { detail: { kind: "general" } })); });
  expect(await screen.findByLabelText("Ask a question")).toBeVisible();
  expect(within(main).getByRole("button", { name: "Work" })).toHaveAttribute("aria-current", "page");
  fireEvent.change(screen.getByLabelText("Ask a question"), { target: { value: "Keep this thought" } });
  fireEvent.click(screen.getByRole("button", { name: "Back to work context" }));
  fireEvent.click(screen.getByRole("button", { name: /^Ask a question$/ }));
  expect(screen.getByLabelText("Ask a question")).toHaveValue("Keep this thought");
  await act(async () => { window.dispatchEvent(new CustomEvent("copilot:open-practice", { detail: { topic: "A saved interview question" } })); });
  expect(await screen.findByLabelText("Role or topic")).toHaveValue("A saved interview question");
  expect(within(main).getByRole("button", { name: "Tracker" })).toHaveAttribute("aria-current", "page");
  expect(within(main).queryByRole("button", { name: /^Ask$/ })).toBeNull();
  expect(within(main).queryByRole("button", { name: /^Practice$/ })).toBeNull();
  expect(ipc.calls.some(call => ["start_session", "open_session"].includes(call.cmd))).toBe(false);
});
