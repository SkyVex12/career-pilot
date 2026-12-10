// Exercise the normal desktop navigation and the fictional local/server History stores.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(resolve(process.env.PW_DIR ?? process.cwd(), "package.json"));
const { chromium } = require("playwright-core");
const origin = new URL(process.env.AGENTS_PREVIEW_ORIGIN ?? "http://127.0.0.1:1457");
if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) throw new Error("Use the local design harness.");
const out = resolve(process.argv[2] ?? "target/qa-computer-projects");
mkdirSync(out, { recursive: true });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });

async function heading(scope, name, level) {
  const title = scope.getByRole("heading", { name, level, exact: true });
  await title.waitFor({ state: "attached" });
  assert.equal(await title.locator("svg, img").count(), 0);
  const leadingGraphic = await title.evaluate(el => {
    let previous = el.previousElementSibling;
    while (previous && !previous.checkVisibility()) previous = previous.previousElementSibling;
    return !!previous && !(previous.textContent ?? "").trim() && !!previous.querySelector("svg,img") &&
      !previous.matches("button,a") && !previous.querySelector("button,a");
  });
  assert.equal(leadingGraphic, false, name);
  return title;
}

async function run(browser, theme) {
  const page = await browser.newPage({ viewport: { width: 1080, height: 780 }, colorScheme: theme, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const errors = [], external = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === origin.origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  const nav = page.getByRole("navigation", { name: "Main" });
  const region = name => page.getByRole("region", { name: name + " workspace", exact: true });
  const visit = async name => {
    const link = button(nav, name);
    assert.equal(await link.locator("svg").count(), 1, name + " navigation icon");
    await link.click();
    const pageRegion = region(name);
    await pageRegion.waitFor();
    return pageRegion;
  };
  const shot = async name => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: resolve(out, theme + "-" + name + ".png"), animations: "disabled" });
  };
  try {
    await page.goto(origin.origin + "/?preview=history&calendar=accounts&theme=" + theme);
    const history = region("History");
    const filter = history.getByRole("combobox", { name: "Session type", exact: true });
    await heading(history, "Session history", 1);
    assert.equal(await filter.getAttribute("value"), "all");
    assert.equal(await button(history, "Project AI chats").count(), 0);
    await filter.click();
    await page.getByRole("option", { name: "Project AI chats", exact: true }).click();
    const groups = history.getByRole("list", { name: "Saved Project AI chats" });
    const rows = groups.getByRole("button");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    assert((await rows.first().innerText()).includes("example invoices"));
    const filterLabel = filter.locator(":scope > span");
    const labelFits = () => filterLabel.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    assert(await labelFits(), "The selected session type must be readable on desktop");
    const [filterBounds, sortBounds] = await Promise.all([
      filter.boundingBox(), button(history, "Sort by date: newest first").boundingBox(),
    ]);
    assert(Math.abs(filterBounds.y + filterBounds.height / 2 - sortBounds.y - sortBounds.height / 2) <= 2,
      "The session type and sort controls should share a row on desktop");
    await shot("history-project-chats");
    await page.setViewportSize({ width: 400, height: 720 });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert(await labelFits(), "The selected session type must be readable at 400px");
    await shot("history-project-chats-400");
    await page.setViewportSize({ width: 1080, height: 780 });
    await button(history, "Sort by date: newest first").click();
    assert((await rows.first().innerText()).includes("sample stock levels"));
    const search = history.getByRole("searchbox", { name: "Search chats" });
    await search.fill("Billing");
    assert.equal(await rows.count(), 1);
    await rows.first().click();
    const recording = history.getByRole("region", { name: "Saved Project AI conversation" });
    await recording.getByText("The Billing portal keeps its example invoices in invoices.json.", { exact: true }).waitFor();
    await heading(history, "Session history", 1);
    await button(history, "Back to chat list").click();
    await search.fill("");
    await history.getByRole("radio", { name: "Server History" }).click();
    await rows.filter({ hasText: "verify a release" }).waitFor();
    assert.equal(await rows.count(), 1);
    await rows.first().click();
    await recording.getByText("Use the smoke checks listed in release-checks.md before promoting the build.").waitFor();
    await shot("server-project-chat");
    await button(recording, "Delete chat").click();
    const confirm = page.getByRole("alertdialog", { name: "Delete this server chat?" });
    await button(confirm, "Cancel").click();
    await button(recording, "Delete chat").click();
    await button(confirm, "Delete chat").click();
    await history.getByText("No server Project AI chats yet").waitFor();
    await history.getByRole("radio", { name: "On this device" }).click();
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    await rows.filter({ hasText: "example invoices" }).click();
    await button(recording, "Delete chat").click();
    await button(page.getByRole("alertdialog", { name: "Delete this local chat?" }), "Delete chat").click();
    await rows.filter({ hasText: "sample stock levels" }).waitFor();
    assert.equal(await rows.count(), 1);
    await filter.click();
    await page.getByRole("option", { name: "All types", exact: true }).click();
    await history.getByRole("searchbox").waitFor();
    assert.equal(await groups.count(), 0);

    const agents = await visit("Agents");
    await heading(agents, "Agents", 1);
    await heading(agents, "Installed agents", 2);
    await agents.getByRole("tab", { name: "Catalog" }).click();
    await agents.getByRole("tab", { name: "My agents" }).click();
    await heading(agents, "Projects on this computer", 2);

    const work = await visit("Work");
    await heading(work, "Work context", 1);
    const company = work.getByRole("combobox", { name: "Company" });
    await company.getByText("Fernhill Logistics").waitFor();
    assert(await company.evaluate(el => getComputedStyle(el.closest(".ui-select-wrap"), "::after").display !== "none"));
    await company.click();
    await page.getByRole("option", { name: "Fernhill Logistics" }).click();
    await button(work, "Previous day").click();
    await button(work, "Today").click();
    assert.equal(await work.locator(".rd-journal-date svg").count(), 1);
    await shot("work-company-heading");

    const calendar = await visit("Calendar");
    await heading(calendar, "Calendar", 1);
    const agenda = calendar.getByRole("region", { name: "Day agenda" });
    const event = agenda.getByRole("listitem").filter({ has: button(agenda.page(), "Team standup") });
    await button(event, "Edit session context").click();
    await heading(calendar, "Team standup", 1);
    await heading(calendar, "Session context", 2);
    const folds = calendar.locator(".rd-cal-fold summary");
    assert((await folds.count()) >= 1);
    for (const fold of await folds.all()) {
      assert.equal(await fold.locator("svg").count(), 1);
      await fold.press("Enter");
      assert(await fold.evaluate(el => el.parentElement.open));
      await fold.press("Enter");
    }
    await shot("calendar-event-headings");
    await button(calendar, "Back to Calendar").click();
    await heading(calendar, "Calendar", 1);

    const session = await visit("Session");
    await heading(session, "Session setup", 1);
    await heading(session, "Session context", 2);
    await heading(session, "Audio setup", 2);
    const microphone = session.getByRole("combobox", { name: "Microphone" });
    await microphone.click();
    await page.getByRole("option").first().waitFor();
    await page.keyboard.press("Escape");
    await button(session, "Start session").waitFor();
    await shot("session-headings");

    const usage = await visit("Usage");
    await heading(usage, "Credits", 1);
    await heading(usage, "Available time", 2);
    await heading(usage, "Time history", 2);
    await shot("usage-headings");
    await button(usage, "Back").click();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(theme + " headings and saved chat flows passed");
  } catch (error) {
    console.error((await page.locator("body").ariaSnapshot()).split("\n").slice(29, 95).join("\n"));
    throw error;
  } finally { await page.context().close(); }
}

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? "msedge", headless: true });
try {
  const outcomes = await Promise.allSettled(["light", "dark"].map(theme => run(browser, theme)));
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
} finally { await browser.close(); }
