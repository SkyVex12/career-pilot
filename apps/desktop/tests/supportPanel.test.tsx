import { emit } from "@tauri-apps/api/event";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { SupportPanel } from "../src/SupportPanel";
import { supportResources, type SupportReceipt } from "../src/supportReports";
import supportLinks from "../src-tauri/capabilities/support-links.json";
import { ipc } from "./ipc";

const launcher = () => screen.getByRole("button", { name: "Open Support" });
const reports = () => ipc.calls.filter(call => call.cmd === "send_support_report");
const receipt = { account_scope: "login-a", report_id: "server-report-123" };

function pendingReceipt() {
  let accept!: (value: SupportReceipt) => void;
  const promise = new Promise<SupportReceipt>(resolve => { accept = resolve; });
  ipc.handle("send_support_report", () => promise);
  return accept;
}

function phase(account_scope: string, submission_id: string, phase: string) {
  return act(async () => { await emit("copilot://support-report", { account_scope, submission_id, phase }); });
}

it("shows the real resources and copies the personal account ID without sending anything", async () => {
  const user = userEvent.setup();
  const guide = vi.fn(() => expect(screen.queryByRole("dialog")).toBeNull());
  const accountId = "25bca4d9-984a-4f15-9224-74c74ff80c01";
  render(<SupportPanel accountScope="login-a" accountId={accountId} onGuide={guide} />);
  await user.click(launcher());
  expect(screen.getByRole("dialog", { name: "Support" })).toBeVisible();
  expect(screen.getByText(accountId)).toHaveAttribute("title", accountId);
  await user.click(screen.getByRole("button", { name: "Copy account id" }));
  expect(await navigator.clipboard.readText()).toBe(accountId);
  const help = screen.getByRole("link", { name: "Help center" });
  expect(help).toHaveAttribute("href", supportResources.help);
  const feedback = screen.getByRole("link", { name: "Share feedback" });
  expect(feedback).toHaveAttribute("href", "https://feedback.xruby.com/");
  await user.click(feedback);
  expect(ipc.calls).toContainEqual({ cmd: "plugin:opener|open_url", args: { url: "https://feedback.xruby.com/" } });
  expect(screen.getByRole("link", { name: /Contact support.*support@xruby.tech/ })).toHaveAttribute("href", supportResources.contact);
  expect(supportLinks.windows).toEqual(["main"]);
  expect(supportLinks.permissions[0].allow.map(entry => entry.url).sort()).toEqual(Object.values(supportResources).sort());
  await user.click(help);
  expect(ipc.calls).toContainEqual({ cmd: "plugin:opener|open_url", args: { url: supportResources.help } });
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(launcher()).toHaveFocus();
  await user.click(launcher());
  await user.click(screen.getByRole("button", { name: "Workspace tour" }));
  await waitFor(() => expect(guide).toHaveBeenCalledOnce());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(reports()).toHaveLength(0);
  expect(ipc.apiCalls("GET")).toHaveLength(0);
});

it("sends once on click, shows actual phases, and displays only the acknowledged report ID", async () => {
  const user = userEvent.setup();
  const accept = pendingReceipt();
  render(<SupportPanel accountScope="login-a" accountId="my-account" />);
  await user.click(launcher());
  await user.dblClick(screen.getByRole("button", { name: "Send error logs" }));
  expect(reports()).toEqual([{ cmd: "send_support_report", args: { accountScope: "login-a" } }]);
  expect(screen.getByRole("progressbar", { name: "Preparing error logs" })).not.toHaveAttribute("value");
  await phase("login-a", "local-submission", "preparing");
  await phase("other-login", "local-submission", "uploading");
  await phase("login-a", "other-submission", "uploading");
  expect(screen.getByRole("button", { name: /Preparing report/ })).toBeDisabled();
  await phase("login-a", "local-submission", "uploading");
  expect(screen.getByRole("progressbar", { name: "Uploading error logs" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Close Support" }));
  await user.click(launcher());
  expect(screen.getByRole("button", { name: /Sending error logs/ })).toBeDisabled();
  await phase("login-a", "local-submission", "sent");
  expect(screen.queryByText("Error logs sent")).toBeNull();
  await act(async () => { accept(receipt); });
  expect(await screen.findByText("Error logs sent")).toBeVisible();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText("local-submission")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Copy report id" }));
  expect(await navigator.clipboard.readText()).toBe("server-report-123");
});

it("keeps the server error actionable and lets the user retry explicitly", async () => {
  const user = userEvent.setup();
  ipc.handle("send_support_report", () => { throw new Error("Could not reach support. Check your connection and retry."); });
  render(<SupportPanel accountScope="login-a" accountId="my-account" />);
  await user.click(launcher());
  await user.click(screen.getByRole("button", { name: "Send error logs" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Check your connection and retry");
  expect(screen.queryByText("Report ID")).toBeNull();
  ipc.handle("send_support_report", () => receipt);
  await user.click(screen.getByRole("button", { name: "Retry sending logs" }));
  expect(await screen.findByText("server-report-123")).toBeVisible();
  expect(reports().map(call => call.args)).toEqual([{ accountScope: "login-a" }, { accountScope: "login-a" }]);
});

it("clears receipts on account change and rejects an acknowledgement for another login", async () => {
  const user = userEvent.setup();
  const accept = pendingReceipt();
  const { rerender } = render(<SupportPanel accountScope="login-a" accountId="old-account" />);
  await user.click(launcher());
  await user.click(screen.getByRole("button", { name: "Send error logs" }));
  rerender(<SupportPanel accountScope="login-b" accountId="new-account" />);
  await user.click(launcher());
  await act(async () => { accept(receipt); });
  expect(screen.queryByText("old-account")).toBeNull();
  expect(screen.queryByText("server-report-123")).toBeNull();
  expect(screen.getByText("new-account")).toBeVisible();
  ipc.handle("send_support_report", () => receipt);
  await user.click(screen.getByRole("button", { name: "Send error logs" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed for this account");
  expect(screen.queryByText("server-report-123")).toBeNull();
});

it("loads the authenticated account ID on demand and offers sign-in when signed out", async () => {
  const user = userEvent.setup();
  const signIn = vi.fn();
  ipc.api("GET", /^\/me$/, () => ({ id: "own-account-not-delegated" }));
  const { rerender } = render(<SupportPanel accountScope="login-a" />);
  expect(ipc.apiCalls()).toHaveLength(0);
  await user.click(launcher());
  expect(await screen.findByText("own-account-not-delegated")).toBeVisible();
  await waitFor(() => expect(ipc.calls.find(call => call.cmd === "api_call")?.args).toMatchObject({ accountScope: "login-a" }));
  rerender(<SupportPanel onSignIn={signIn} />);
  await user.click(launcher());
  expect(screen.queryByText("own-account-not-delegated")).toBeNull();
  expect(screen.queryByText("Send error logs")).toBeNull();
  expect(screen.getByRole("link", { name: "Help center" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Go to sign in" }));
  await waitFor(() => expect(signIn).toHaveBeenCalledOnce());
  expect(reports()).toHaveLength(0);
});
