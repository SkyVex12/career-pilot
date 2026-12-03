import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { SettingsScreen } from "../src/SettingsScreen";
import { settingsView } from "./fixtures";
import { ipc } from "./ipc";

const path = "/calendars/preferences";
const endpoint = /^\/calendars\/preferences$/;
const toggle = "Automatically sync invitations and attachments";
const prefs = (enabled: boolean, excluded = 0) => ({ sync_invitation_materials: enabled, excluded_event_count: excluded });

function settings(accountScope: string, section?: "calendar", profile: string | null = null) {
  const view = settingsView({ account_scope: accountScope });
  return <SettingsScreen view={{ ...view, settings: { ...view.settings, profile } }} section={section} running={false}
    onSaved={() => {}} update={{ state: "none" }} check={{ busy: false, error: null, start: () => {} }} />;
}

it("saves invitation sync for the signed-in account and keeps the same preference across profiles", async () => {
  const user = userEvent.setup();
  let value = prefs(true);
  ipc.api("GET", endpoint, () => value);
  ipc.api("PUT", endpoint, (_path, body) => { value = prefs((body as typeof value).sync_invitation_materials); return value; });
  const view = render(settings("owner"));
  expect(ipc.apiCalls()).toHaveLength(0);
  const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
  await user.click(nav.getByRole("button", { name: "Calendar" }));
  const action = await screen.findByRole("switch", { name: toggle });
  expect(action).toBeChecked();
  expect(action).toHaveAccessibleDescription(/private to your CoRuby account/);
  expect(screen.queryByRole("button", { name: "Restore excluded events" })).not.toBeInTheDocument();
  await user.click(action);
  await waitFor(() => expect(action).not.toBeChecked());
  view.rerender(settings("owner", "calendar", "work"));
  expect(action).not.toBeChecked();
  expect(ipc.apiCalls()).toEqual([
    { method: "GET", path, body: null },
    { method: "PUT", path, body: { sync_invitation_materials: false } },
  ]);
  expect(ipc.calls.filter(call => call.cmd === "api_call").every(call => call.args.accountScope === "owner")).toBe(true);
  await user.click(nav.getByRole("button", { name: "General" }));
  await user.click(nav.getByRole("button", { name: "Calendar" }));
  expect(await screen.findByRole("switch", { name: toggle })).not.toBeChecked();
});

it("ignores a late preference response from the previous account", async () => {
  let finish!: (value: ReturnType<typeof prefs>) => void;
  ipc.api("GET", endpoint, () => new Promise(resolve => { finish = resolve; }));
  const view = render(settings("previous", "calendar"));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  ipc.api("GET", endpoint, () => prefs(false));
  view.rerender(settings("current", "calendar"));
  const action = await screen.findByRole("switch", { name: toggle });
  expect(action).not.toBeChecked();
  await act(async () => finish(prefs(true, 8)));
  expect(action).not.toBeChecked();
  expect(screen.queryByRole("button", { name: "Restore excluded events" })).not.toBeInTheDocument();
});

it("waits for an in-flight change when the same account reopens Calendar settings", async () => {
  const user = userEvent.setup();
  let value = prefs(true), finish!: () => void;
  ipc.api("GET", endpoint, () => value);
  ipc.api("PUT", endpoint, () => new Promise(resolve => {
    finish = () => { value = prefs(false); resolve(value); };
  }));
  render(settings("editing", "calendar"));
  await user.click(await screen.findByRole("switch", { name: toggle }));
  expect(screen.getByRole("switch", { name: toggle })).toBeDisabled();
  const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
  await user.click(nav.getByRole("button", { name: "General" }));
  await user.click(nav.getByRole("button", { name: "Calendar" }));
  expect(ipc.apiCalls("GET")).toHaveLength(1);
  await act(async () => finish());
  expect(await screen.findByRole("switch", { name: toggle })).not.toBeChecked();
  expect(ipc.apiCalls("GET")).toHaveLength(2);
});

it("confirms restoring previously excluded events and leaves automatic sync off", async () => {
  const user = userEvent.setup();
  ipc.api("GET", endpoint, () => prefs(false, 3));
  ipc.api("DELETE", /^\/calendars\/preferences\/exclusions$/, () => prefs(false));
  render(settings("review", "calendar"));
  await user.click(await screen.findByRole("button", { name: "Restore excluded events" }));
  const confirmation = () => within(screen.getByRole("alertdialog"));
  expect(confirmation().getByText(/across your profiles/)).toBeVisible();
  await user.click(confirmation().getByRole("button", { name: "Cancel" }));
  expect(ipc.apiCalls("DELETE")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Restore excluded events" }));
  await user.click(confirmation().getByRole("button", { name: "Restore events" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByRole("button", { name: "Restore excluded events" })).toBeNull();
  expect(screen.getByRole("switch", { name: toggle })).not.toBeChecked();
  expect(ipc.calls).toContainEqual({ cmd: "api_call", args: {
    method: "DELETE", path: path + "/exclusions", body: null, accountScope: "review",
  } });
});

it("recovers from failed loads and preserves the saved switch value on a failed write", async () => {
  const user = userEvent.setup();
  ipc.api("GET", endpoint, () => { throw "offline"; });
  ipc.api("PUT", endpoint, () => { throw "offline"; });
  render(settings("retry", "calendar"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load calendar settings.");
  ipc.api("GET", endpoint, () => prefs(false));
  await user.click(screen.getByRole("button", { name: "Retry" }));
  const action = await screen.findByRole("switch", { name: toggle });
  await user.click(action);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save calendar settings.");
  expect(action).not.toBeChecked();
  expect(action).toBeEnabled();
});
