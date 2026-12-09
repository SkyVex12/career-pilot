// Exercise the installed desktop UI against fictional project folders and hosts in the design harness.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(resolve(process.env.PW_DIR ?? process.cwd(), "package.json"));
const { chromium } = require("playwright-core");
const address = new URL(process.env.AGENTS_PREVIEW_ORIGIN ?? "http://127.0.0.1:1457");
if (!["127.0.0.1", "[::1]", "localhost"].includes(address.hostname)) throw new Error("Use the local design harness.");
const base = address.origin;
const out = resolve(process.argv[2] ?? "target/qa-computer-projects");
mkdirSync(out, { recursive: true });
const results = {};
const button = (scope, label) => scope.getByRole("button", { name: label, exact: true });
const inventory = page => page.evaluate(() => window.__TAURI_INTERNALS__.invoke("work_connector_statuses", { accountScope: "0" }));

async function monitorPairing(page) {
  await page.evaluate(() => {
    const driver = window.__TAURI_INTERNALS__;
    const original = driver.invoke.bind(driver);
    window.previewPairings = [];
    driver.invoke = (command, args, options) => {
      if (command === "work_connector_enable") window.previewPairings.push(args);
      return original(command, args, options);
    };
  });
}

async function pick(page, projects, folder) {
  await button(projects, "Add project").click();
  const dialog = page.getByRole("dialog", { name: "Choose a project folder", exact: true });
  await dialog.getByLabel("Example folder").selectOption({ label: folder });
  await button(dialog, "Choose folder").click();
  await projects.getByRole("heading", { name: "Connect " + folder, exact: true }).waitFor();
  assert.equal(await projects.getByRole("combobox").count(), 0, "Folder setup includes an agent selector");
}

async function viewFiles(page, projects, name, file) {
  await button(projects, "Open " + name).click();
  const dialog = page.getByRole("dialog", { name, exact: true });
  await dialog.locator("summary").filter({ hasText: file }).click();
  assert((await dialog.locator("pre").innerText()).trim());
  await button(dialog, "Done").click();
}

async function checkDefaultBadge(card, name, allowWrap = false) {
  const badge = card.getByText("Default", { exact: true });
  await badge.waitFor();
  const layout = await badge.evaluate((tag, name) => {
    const card = tag.closest("li");
    const heading = card.querySelector("h3");
    const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
    let nameText = walker.nextNode();
    while (nameText && nameText.textContent.trim() !== name) nameText = walker.nextNode();
    if (!nameText) throw new Error("Agent name missing from the card heading");
    const range = document.createRange();
    range.selectNodeContents(nameText);
    const lines = [...range.getClientRects()];
    const outer = card.getBoundingClientRect();
    const chip = tag.getBoundingClientRect();
    const actions = [...card.querySelectorAll("button")].map(control => control.getBoundingClientRect());
    const intersect = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const adjacent = lines.some(line => chip.left >= line.right - 1 && chip.left - line.right <= 16 &&
      Math.min(chip.bottom, line.bottom) - Math.max(chip.top, line.top) > 1);
    const last = lines.at(-1);
    return {
      inside: [chip, ...lines, ...actions].every(rect => rect.left >= outer.left - 1 && rect.right <= outer.right + 1 &&
        rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1),
      overlaps: lines.some(line => intersect(chip, line)) || actions.some(action => intersect(chip, action) || lines.some(line => intersect(line, action))),
      adjacent,
      wrapsAfterName: chip.top >= last.bottom - 1 && chip.top - last.bottom <= chip.height,
      lines: lines.length,
    };
  }, name);
  assert(layout.inside && !layout.overlaps, name + " and its badge and actions must fit inside the card");
  assert(layout.adjacent || (allowWrap && layout.wrapsAfterName), name + " badge must be next to the name");
  return layout.lines;
}

async function renameAgent(page, installed, from, to) {
  await button(installed, "Edit " + from).click();
  const editor = page.getByRole("dialog", { name: "Edit agent", exact: true });
  await editor.getByRole("textbox", { name: "Agent name", exact: true }).fill(to);
  await button(editor, "Save agent").click();
  await editor.waitFor({ state: "hidden" });
  return installed.getByRole("listitem", { name: to, exact: true });
}

function agentMarkColors(card) {
  return card.locator(".agent-mark").evaluate(async mark => {
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(mark.getAnimations({ subtree: true }).map(animation => animation.finished));
    return { foreground: getComputedStyle(mark.querySelector("svg")).color, background: getComputedStyle(mark).backgroundColor };
  });
}

async function checkAgentCards(page, installed, width, saveSwitched) {
  const cards = ["Codex", "OpenCode", "Gemini CLI"].map(name =>
    installed.getByRole("listitem", { name, exact: true }));
  const [codex, opencode, gemini] = cards;
  const expectedActions = [["Open Codex setup guide"], ["Set OpenCode as default", "Edit OpenCode", "Remove OpenCode"],
    ["Set Gemini CLI as default", "Edit Gemini CLI", "Remove Gemini CLI"]];
  for (const [index, card] of cards.entries()) {
    await card.waitFor();
    assert.equal(await card.locator("summary, button[aria-expanded]").count(), 0);
    assert.equal(await card.getByRole("button").count(), expectedActions[index].length);
    for (const label of expectedActions[index]) {
      const action = button(card, label);
      assert.equal(await action.isVisible(), true, label);
      assert.equal((await action.innerText()).trim(), "", label);
      assert.equal(await action.locator("svg").count(), 1, label);
    }
    const outside = await card.evaluate(el => {
      const outer = el.getBoundingClientRect();
      return [...el.querySelectorAll("button")].filter(action => {
        const rect = action.getBoundingClientRect();
        return rect.left < outer.left - 1 || rect.right > outer.right + 1 || rect.bottom > outer.bottom + 1 || rect.top < outer.top - 1;
      }).map(action => action.getAttribute("aria-label"));
    });
    assert.deepEqual(outside, [], "All direct actions must fit inside the agent card");
  }
  const rects = await Promise.all(cards.map(card => card.boundingBox()));
  const columns = rects.filter(rect => Math.abs(rect.y - rects[0].y) < 1).length;
  if (width === 1080) assert(columns >= 2, "The wide layout should put cards beside each other");
  for (const rect of rects) assert(rect.x >= 0 && rect.x + rect.width <= width);
  await checkDefaultBadge(codex, "Codex");
  const accent = await agentMarkColors(codex);
  const neutral = await agentMarkColors(opencode);
  assert.notEqual(accent.foreground, neutral.foreground);
  assert.notEqual(accent.background, neutral.background);
  assert.deepEqual(await agentMarkColors(gemini), neutral);
  assert.equal(await codex.getByText("Default", { exact: true }).evaluate(tag => getComputedStyle(tag).color), accent.foreground);

  await button(codex, "Open Codex setup guide").press("Enter");
  await page.getByRole("status").filter({ hasText: "opens the Codex provider guide" }).waitFor();
  await button(opencode, "Set OpenCode as default").press("Enter");
  await checkDefaultBadge(opencode, "OpenCode");
  assert.deepEqual(await agentMarkColors(opencode), accent);
  assert.deepEqual(await agentMarkColors(codex), neutral);
  await saveSwitched();
  await button(codex, "Set Codex as default").click();
  await codex.getByText("Default", { exact: true }).waitFor();
  assert.deepEqual(await agentMarkColors(codex), accent);
  assert.deepEqual(await agentMarkColors(opencode), neutral);
  await button(opencode, "Edit OpenCode").press("Enter");
  const editor = page.getByRole("dialog", { name: "Edit agent", exact: true });
  assert.equal(await editor.getByRole("textbox", { name: "Agent name", exact: true }).inputValue(), "OpenCode");
  await button(editor, "Cancel").click();
  await button(gemini, "Remove Gemini CLI").press("Enter");
  const confirmation = page.getByRole("alertdialog", { name: "Remove Gemini CLI?", exact: true });
  await button(confirmation, "Cancel").click();
  await gemini.waitFor();
  return { columns, cards: cards.length };
}

async function capture(page, workspace, prefix, state, anchor) {
  await workspace.evaluate(async el => {
    await document.fonts.ready;
    for (let node = el; node; node = node.parentElement) node.scrollTop = 0;
  });
  if (anchor) await anchor.evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
  const bounds = await workspace.evaluate(el => {
    const controls = [...el.querySelectorAll("button, input, select, summary")].filter(control =>
      control.checkVisibility({ checkOpacity: true }) && control.getBoundingClientRect().width > 1);
    return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      clipped: controls.filter(control => { const b = control.getBoundingClientRect(); return b.left < -1 || b.right > innerWidth + 1; })
        .map(control => control.getAttribute("aria-label") || control.innerText || control.tagName) };
  });
  assert.equal(bounds.overflow, 0, prefix + " " + state);
  assert.deepEqual(bounds.clipped, [], prefix + " " + state);
  await page.screenshot({ path: resolve(out, prefix + "-" + state + ".png"), animations: "disabled" });
  return bounds;
}

async function useChatAgent(manager, label) {
  const control = manager.getByRole("combobox", { name: "Chat agent", exact: true });
  if (await control.evaluate(el => el.tagName === "SELECT")) await control.selectOption({ label });
  else { await control.click(); await manager.getByRole("option", { name: label, exact: true }).click(); }
}
async function send(manager, text, reply) {
  await manager.getByRole("textbox", { name: "Project question", exact: true }).fill(text);
  await button(manager, "Ask work laptop").click();
  await manager.getByText(reply, { exact: true }).waitFor();
}

async function verify(browser, width, theme) {
  const name = width + "-" + theme;
  const page = await browser.newPage({ viewport: { width, height: width <= 400 ? 720 : 780 }, colorScheme: theme, reducedMotion: "reduce" });
  page.setDefaultTimeout(9000);
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  const workspace = page.locator(".agents-workspace");
  const projects = workspace.getByRole("region", { name: "Projects on this computer", exact: true });
  const installed = workspace.getByRole("region", { name: "Installed agents", exact: true });
  const folders = projects.getByRole("list", { name: "Connected project folders", exact: true });
  const report = {};
  try {
    await page.goto(base + "/?preview=agents&theme=" + theme);
    await button(projects, "Open Billing portal").waitFor();
    await monitorPairing(page);
    const before = await inventory(page);
    assert.equal(before.length, 5);
    assert(before.every(item => item.computerOwned));
    assert.equal(await folders.getByRole("listitem").count(), 5);
    assert.equal(await installed.getByRole("listitem").count(), 3);
    const headings = await workspace.getByRole("heading", { level: 2 }).allTextContents();
    assert(headings.includes("Installed agents") && headings.indexOf("Installed agents") < headings.indexOf("Projects on this computer"));
    const addAgent = button(installed, "Add custom agent");
    const addProject = button(projects, "Add project");
    for (const control of [addAgent, addProject]) {
      assert.equal((await control.innerText()).trim(), "");
      assert.equal(await control.locator("svg").count(), 1);
    }
    const projectRows = await folders.getByRole("listitem").all();
    for (const row of projectRows) {
      assert.equal(await row.getByRole("button").count(), 2);
      assert.equal(await row.getByRole("button", { name: /^Open / }).count(), 1);
      assert.equal(await row.getByRole("button", { name: /^Disconnect / }).count(), 1);
    }
    assert.equal(await folders.getByText("Shared", { exact: true }).count(), before.filter(folder => !folder.localOnly).length);
    assert.equal(await folders.getByText("Local", { exact: true }).count(), before.filter(folder => folder.localOnly).length);
    assert.equal(await projects.getByRole("button", { name: /sharing details|refresh/i }).count(), 0);
    report.overview = await capture(page, workspace, name, "overview");
    report.projects = await capture(page, workspace, name, "projects", projects.getByRole("heading", { level: 2 }));
    report.installedCards = await checkAgentCards(page, installed, width, () => capture(page, workspace, name, "opencode-default"));
    await addAgent.press("Enter");
    const agentDialog = page.getByRole("dialog", { name: "Add custom agent", exact: true });
    await agentDialog.waitFor();
    await button(agentDialog, "Cancel").click();
    await agentDialog.waitFor({ state: "hidden" });
    await viewFiles(page, projects, "Inventory service", "stock.json");
    await viewFiles(page, projects, "Billing portal", "invoices.json");

    await addProject.press("Enter");
    await button(page.getByRole("dialog"), "Cancel").click();
    assert.equal(await button(projects, "Connect project").count(), 0);
    await pick(page, projects, "Onboarding guide");
    const share = projects.getByRole("checkbox", { name: /also allow/i });
    assert.equal(await share.isChecked(), false);
    await button(projects, "Connect project").click();
    await button(projects, "Open Onboarding guide").waitFor();
    await pick(page, projects, "Dispatch planner");
    await share.check();
    report.addProject = await capture(page, workspace, name, "add-project", projects.getByRole("heading", { level: 2 }));
    await button(projects, "Connect project").click();
    await button(projects, "Open Dispatch planner").waitFor();
    const pairingArgs = await page.evaluate(() => window.previewPairings);
    assert.equal(pairingArgs.length, 2);
    for (const args of pairingArgs) {
      for (const field of ["provider", "agentProfileId", "model", "effort"]) assert.equal(args[field] == null, true, field);
    }
    await page.reload();
    await button(projects, "Open Dispatch planner").waitFor();
    const all = await inventory(page);
    assert.deepEqual(all.slice(0, before.length), before);
    const [local, shared] = all.slice(before.length);
    assert(local.computerOwned && local.localOnly && shared.computerOwned && !shared.localOnly);
    await pick(page, projects, "Onboarding guide");
    await button(projects, "Connect project").click();
    await projects.getByRole("alert").filter({ hasText: /already connected/i }).waitFor();
    await button(projects, "Cancel").click();
    assert.deepEqual(await inventory(page), all);
    await button(projects, "Disconnect Onboarding guide").click();
    await button(projects, "Cancel").click();
    assert.deepEqual(await inventory(page), all);
    await button(projects, "Disconnect Onboarding guide").click();
    assert.equal(await page.getByRole("dialog").count(), 0);
    await button(projects, "Disconnect project").click();
    await button(projects, "Open Onboarding guide").waitFor({ state: "hidden" });
    const survivors = await inventory(page);
    assert.deepEqual(survivors, all.filter(item => item.connectorId !== local.connectorId));
    const rejected = await page.evaluate(async id => {
      const requests = [
        ["work_connector_disable", { accountScope: "0", connectorId: id }],
        ["work_connector_open_project_folder", { accountScope: "0", connectorId: id }],
        ["work_connector_allow_agent_switching", { accountScope: "0", connectorId: id }],
        ["work_connector_statuses", { accountScope: "1" }],
      ];
      return (await Promise.allSettled(requests.map(([cmd, args]) => window.__TAURI_INTERNALS__.invoke(cmd, args))))
        .every(operation => operation.status === "rejected");
    }, local.connectorId);
    assert(rejected);
    await viewFiles(page, projects, "Dispatch planner", "routes.json");
    await workspace.locator("summary").filter({ hasText: "Manage connected projects" }).click();
    const manager = workspace.getByRole("region", { name: "Project AI conversation" });
    const selector = manager.getByRole("combobox", { name: "Work laptop and project", exact: true });
    const remote = selector.locator('optgroup[label="Studio laptop"] option');
    await remote.first().waitFor({ state: "attached" });
    assert.equal(await selector.locator('optgroup[label="This computer"] option').count(), 6);
    assert.equal(await remote.count(), 2);
    await selector.selectOption(shared.connectorId);
    await useChatAgent(manager, "OpenCode");
    await send(manager, "Where do I start?", "OpenCode found routes.json in the Dispatch planner project.");
    await useChatAgent(manager, "Codex");
    await send(manager, "What file should I open?", "Codex found routes.json in the Dispatch planner project.");
    await manager.evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
    await page.screenshot({ path: resolve(out, name + "-chat-agent.png"), animations: "disabled" });
    const remoteId = await remote.filter({ hasText: "Onboarding guide" }).getAttribute("value");
    await selector.selectOption(remoteId);
    await useChatAgent(manager, "Claude Code");
    await send(manager, "Which file is the guide?", "Claude Code found first-week.md in the Onboarding guide project.");
    assert.deepEqual(await inventory(page), survivors);
    const longName = "Infrastructure Observability and Incident Response Assistant";
    const unbrokenName = "NorthwindDeveloperInfrastructureAndReliabilityEngineeringAssistant";
    const longCard = await renameAgent(page, installed, "Gemini CLI", longName);
    await button(longCard, "Set " + longName + " as default").click();
    report.longNameLines = await checkDefaultBadge(longCard, longName, true);
    await capture(page, workspace, name, "long-default", installed.getByRole("heading", { level: 2 }));
    const unbrokenCard = await renameAgent(page, installed, longName, unbrokenName);
    report.unbrokenNameLines = await checkDefaultBadge(unbrokenCard, unbrokenName, true);
    await button(installed, "Set Codex as default").click();
    await renameAgent(page, installed, unbrokenName, "Gemini CLI");
    await button(installed, "Remove Gemini CLI").click();
    await button(page.getByRole("alertdialog", { name: "Remove Gemini CLI?", exact: true }), "Remove profile").click();
    await installed.getByRole("listitem", { name: "Gemini CLI", exact: true }).waitFor({ state: "hidden" });
    assert.equal(await installed.getByRole("listitem").count(), 2);
    assert.deepEqual(await inventory(page), survivors);
    if (width === 1080 && theme === "light") {
      await page.goto(base + "/?preview=agents&projects=empty&agents=none");
      await installed.getByText("No agents available on this computer.").waitFor();
      await pick(page, projects, "Inventory service");
      await button(projects, "Connect project").click();
      await button(projects, "Open Inventory service").waitFor();
      assert((await inventory(page))[0].computerOwned);
      report.savedWithNoAgents = true;
      await page.goto(base + "/?preview=agents&projects=legacy");
      const upgrade = button(projects, "Allow agent switching for Northwind routing");
      await upgrade.waitFor();
      const [old] = await inventory(page);
      await upgrade.click();
      await button(projects, "Cancel").click();
      assert.deepEqual((await inventory(page))[0], old);
      await upgrade.click();
      await button(projects, "Allow agent switching").click();
      await upgrade.waitFor({ state: "hidden" });
      assert.deepEqual((await inventory(page))[0], { ...old, computerOwned: true });
      report.legacyConnectionUpgraded = true;
    }
    assert.deepEqual(errors, []); assert.deepEqual(external, []);
    results[name] = { ...report, originalFolders: 5, remainingFolders: survivors.length, remoteFolders: 2,
      testedChatAgents: ["OpenCode", "Codex", "Claude Code"] };
    console.log(name + " passed");
  } catch (error) {
    const tree = await page.locator("body").ariaSnapshot({ timeout: 2000 }).catch(() => "");
    writeFileSync(resolve(out, name + "-diagnostics.json"), JSON.stringify({ message: String(error), errors, external, tree }, null, 2));
    throw error;
  } finally { await page.context().close(); }
}

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? "msedge", headless: true });
try {
  const widths = [1080, 640, 400, 360];
  for (const width of widths) {
    const scenarios = [[width, "light"], [width, "dark"]];
    const outcomes = await Promise.allSettled(scenarios.map(([width, theme]) => verify(browser, width, theme)));
    const failures = outcomes.filter(outcome => outcome.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(failure => failure.reason), "Project preview checks failed");
  }
  writeFileSync(resolve(out, "results.json"), JSON.stringify(results, null, 2));
} finally { await browser.close(); }
