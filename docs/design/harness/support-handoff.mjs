// Run against the isolated desktop and staff previews with synthetic accounts.
// PW_DIR, SUPPORT_DESKTOP_URL, SUPPORT_ADMIN_URL and SUPPORT_MARKETING_URL are required.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

function loopback(name) {
  const url = new URL(process.env[name]);
  assert.equal(url.protocol, "http:");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Use an isolated local " + name);
  return url;
}
const desktopUrl = loopback("SUPPORT_DESKTOP_URL");
const adminUrl = loopback("SUPPORT_ADMIN_URL");
const marketingUrl = loopback("SUPPORT_MARKETING_URL");
const require = createRequire(join(process.env.PW_DIR ?? process.cwd(), "package.json"));
const { chromium } = require("playwright-core");
const browser = await chromium.launch({ headless: true,
  ...(process.env.PW_BROWSER ? { executablePath: process.env.PW_BROWSER } : { channel: "msedge" }) });
const participant = await browser.newContext({ viewport: { width: 900, height: 710 } });
const operator = await browser.newContext({ viewport: { width: 1050, height: 760 } });
const id = "QA-" + randomUUID().slice(0, 8);
const first = "How do I start a session?";
const reply = id + " I joined from the staff inbox.";
const acknowledgement = id + " I can see your reply.";

try {
  for (const context of [participant, operator]) {
    await context.route(/^https?:/, route => {
      const origin = new URL(route.request().url()).origin;
      return [desktopUrl.origin, adminUrl.origin, marketingUrl.origin].includes(origin) ? route.continue() : route.abort();
    });
  }
  const desktop = await participant.newPage();
  const admin = await operator.newPage();
  desktop.setDefaultTimeout(35_000);
  admin.setDefaultTimeout(35_000);
  const log = desktop.getByRole("log", { name: "Support conversation" });
  const send = async text => {
    await desktop.getByRole("textbox", { name: "Your question" }).fill(text);
    await desktop.getByRole("button", { name: "Send message" }).click();
  };
  await Promise.all([desktop.goto(desktopUrl.href), admin.goto(adminUrl.href)]);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await desktop.route("**/__preview/support/chat", async route => {
    const request = route.request().postDataJSON();
    if (request?.method === "POST" && request.path === "/support/conversations") await gate;
    await route.fallback();
  });
  const created = desktop.waitForResponse(response =>
    response.url().endsWith("/__preview/support/chat") &&
    response.request().postDataJSON()?.method === "POST" &&
    response.request().postDataJSON()?.path === "/support/conversations");
  await desktop.getByRole("button", { name: "New chat" }).click();
  try {
    await desktop.getByText("Opening your new chat…").waitFor();
    assert.equal(await desktop.getByRole("textbox", { name: "Your question" }).isEditable(), false);
    assert.equal(await desktop.getByRole("button", { name: "Send message" }).isDisabled(), true);
  } finally {
    release();
  }
  const conversation = (await (await created).json()).conversationId;
  assert.ok(conversation);
  await desktop.waitForFunction(() => !Array.from(document.querySelectorAll("button"))
    .some(button => button.textContent === "New chat" && button.disabled));
  await send(first);
  await log.locator('[data-sender="assistant"]').filter({ hasText: /start session|session tab|audio setup/i })
    .first().waitFor({ timeout: 45_000 });
  await send("I want to speak to a human support agent.");
  await desktop.getByText("Waiting for XRuby support", { exact: true }).waitFor();
  const queue = admin.waitForResponse(response => response.url().endsWith("/api/support/conversations"));
  await admin.getByRole("button", { name: "Refresh", exact: true }).first().click();
  const records = (await (await queue).json()).items;
  const index = records.findIndex(record => record.id === conversation);
  assert.ok(index >= 0, "The staff page must list this CoRuby conversation");
  await admin.locator(".support-record").nth(index).click();
  await admin.getByRole("region", { name: "Chat transcript" }).getByText(first, { exact: true }).waitFor();
  await admin.getByRole("button", { name: "Join chat" }).click();
  await admin.getByRole("textbox", { name: "Reply to the visitor" }).fill(reply);
  await admin.getByRole("button", { name: "Send reply" }).click();
  await log.getByText(reply, { exact: true }).waitFor();
  await desktop.getByText("Chatting with XRuby support", { exact: true }).waitFor();
  await send(acknowledgement);
  await admin.getByRole("region", { name: "Chat transcript" }).getByText(acknowledgement, { exact: true }).waitFor();
  console.log("Operator joined the CoRuby thread, and both participants received each other's replies.");

  await desktop.reload();
  await desktop.getByRole("button", { name: "Your chats" }).click();
  await desktop.getByRole("button", { name: new RegExp(id) }).click();
  await log.getByText(reply, { exact: true }).waitFor();
  await log.getByText(acknowledgement, { exact: true }).waitFor();
  if (process.env.SUPPORT_QA_SCREENSHOTS) {
    await mkdir(process.env.SUPPORT_QA_SCREENSHOTS, { recursive: true });
    await desktop.screenshot({ path: join(process.env.SUPPORT_QA_SCREENSHOTS, "coruby-support.png") });
    await admin.screenshot({ path: join(process.env.SUPPORT_QA_SCREENSHOTS, "xruby-staff-inbox.png") });
  }
  await admin.getByRole("button", { name: "Return to xruby" }).click();
  await desktop.getByText("Chatting with XRuby support", { exact: true }).waitFor({ state: "hidden" });
  console.log("History survived reload; staff returned the chat to XRuby.");

  // The normal website API remains a distinct visitor, even on the same isolated service.
  const guest = await fetch(new URL("/api/xruby/support/session", marketingUrl));
  assert.equal(guest.status, 200);
  const history = await guest.json();
  assert.equal(history.conversationId, null);
  assert.deepEqual(history.messages, []);
  console.log("Marketing guest chat stayed isolated from the signed-in desktop conversation.");
} catch (error) {
  for (const [name, context] of [["CoRuby", participant], ["Inbox", operator]]) {
    const page = context.pages()[0];
    if (page) console.error(name, (await page.locator(name === "CoRuby" ? ".support-panel" : ".support-inbox")
      .innerText({ timeout: 2000 }).catch(() => "(panel unavailable)")).slice(-900));
  }
  throw error;
} finally {
  await browser.close();
}
