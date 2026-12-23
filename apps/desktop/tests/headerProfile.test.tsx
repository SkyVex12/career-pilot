import { mockWindows } from "@tauri-apps/api/mocks";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Shell, useWorkspaceCallBusy } from "../src/Shell";
import { SupportPanel } from "../src/SupportPanel";
import { initial } from "../src/session";
import type { ProfileState } from "../src/profiles";
import { ipc } from "./ipc";

const profiles: ProfileState = {
  current: null, here: "me",
  profiles: [
    { id: "me", name: "Dana", me: true, career_os_user_id: null },
    { id: "p1", name: "Alex Doe", me: false, career_os_user_id: "alex" },
  ],
};
function Busy({ busy }: { busy: boolean }) { useWorkspaceCallBusy(busy); return null; }
function view(onSwitch = vi.fn(), state = profiles, busy = false, error: string | null = null, signedInAs?: string, onSignOut?: () => Promise<void>) {
  mockWindows("main");
  return <Shell tab="start" onTab={() => {}} session={initial} profiles={state} signedInAs={signedInAs} onSwitchProfile={onSwitch} onSignOut={onSignOut} profileError={error} version={null} showDebug={false}>
    <Busy busy={busy} />
  </Shell>;
}

describe("sidebar account menu", () => {
  it("shows the authenticated Me identity while discovering profiles, including after returning from another account", () => {
    const loading = { profiles: [], here: null, current: null, loading: true };
    const shell = render(view(vi.fn(), loading, false, null, "dana@example.org"));
    const profile = screen.getByRole("button", { name: /^Account/ });
    expect(profile).toHaveTextContent("DA");
    expect(profile).toBeDisabled();
    expect(profile).toHaveAttribute("title", expect.stringContaining("Loading profiles"));
    shell.rerender(view(vi.fn(), { ...loading, current: "p1", here: "p1" }, false, null, "dana@example.org"));
    expect(profile).toHaveAccessibleName("Account: signed in as dana@example.org");
  });
  it("identifies the signed-in person and offers retry and sign-out while workspace discovery is unavailable", async () => {
    const retry = vi.fn(), signOut = vi.fn(async () => {});
    render(view(vi.fn(), { profiles: [], here: "work", current: "work", signedInAs: "Dana Wells", retry }, false, null, "", signOut));
    const account = screen.getByRole("button", { name: "Account: signed in as Dana Wells" });
    expect(account).toHaveTextContent("DW");
    await userEvent.click(account);
    expect(screen.getByRole("menuitem", { name: "Signed in as Dana Wells" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Profiles unavailable" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeEnabled();
    await userEvent.click(screen.getByRole("menuitem", { name: "Retry loading profiles" }));
    expect(retry).toHaveBeenCalledOnce();
  });
  it("uses the authenticated account label for a nameless Me entry and preserves delegated workspace names", async () => {
    const state = { ...profiles, profiles: [{ ...profiles.profiles[0], name: "" }, profiles.profiles[1]] };
    render(view(vi.fn(), { ...state, signedInAs: "Dana Wells" }));
    await userEvent.click(screen.getByRole("button", { name: "Account: Dana Wells" }));
    expect(screen.getByRole("menuitem", { name: "Me (Dana Wells) Current profile" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Alex Doe" })).toBeVisible();
  });
  it("opens XRuby account pages independently of the active applicant", async () => {
    const change = vi.fn();
    const logout = vi.fn(async () => {});
    render(view(change, { ...profiles, current: "p1", here: "p1" }, false, null, "dana@example.org", logout));
    const menu = screen.getByRole("button", { name: "Account: Alex Doe" });
    for (const name of ["My account", "Support requests"]) {
      await userEvent.click(menu);
      await userEvent.click(screen.getByRole("menuitem", { name }));
    }
    expect(ipc.calls.filter(call => call.cmd === "open_xruby_account")).toEqual([
      { cmd: "open_xruby_account", args: { support: false } },
      { cmd: "open_xruby_account", args: { support: true } },
    ]);
    expect(change).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });
  it("keeps sign-out accessible while cached profiles are refreshing", async () => {
    const change = vi.fn();
    const signOut = vi.fn(async () => {});
    render(view(change, { ...profiles, loading: true }, false, null, "dana@example.org", signOut));
    const account = screen.getByRole("button", { name: "Account: Dana" });
    account.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Alex Doe" })).toBeDisabled();
    const action = screen.getByRole("menuitem", { name: "Sign out" });
    await waitFor(() => expect(action).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(account).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Sign out" })).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    expect(signOut).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
  });
  it("uses the existing switching callback and retains the current profile on failure", async () => {
    const change = vi.fn();
    const { rerender } = render(view(change));
    const profile = screen.getByRole("button", { name: /^Account/ });
    expect(profile).toHaveTextContent("DA");
    await userEvent.click(profile);
    await userEvent.click(screen.getByRole("menuitem", { name: "Alex Doe" }));
    expect(change).toHaveBeenCalledWith("p1");
    rerender(view(change, profiles, false, "Could not switch profiles"));
    expect(profile).toHaveTextContent("DA");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not switch profiles");
  });
  it("prevents changing profiles while starting a call", async () => {
    const change = vi.fn();
    render(view(change, profiles, true));
    const profile = screen.getByRole("button", { name: /^Account/ });
    expect(profile).toBeDisabled();
    await userEvent.click(profile);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(change).not.toHaveBeenCalled();
  });
  it("shows unavailable profiles without inventing an account", () => {
    render(view(vi.fn(), { profiles: [], here: null, current: null }));
    const profile = screen.getByRole("button", { name: /^Account/ });
    expect(profile).toBeDisabled();
    expect(profile).toHaveAccessibleName("Account");
    expect(profile).not.toHaveTextContent("?");
  });
});

it("opens the xRuby website from the workspace footer", async () => {
  render(view());
  const credit = screen.getByRole("link", { name: "xruby" });
  expect(credit.closest("footer")).toHaveTextContent("Powered by xruby");
  expect(credit).toHaveAttribute("href", "https://xruby.tech/");
  await userEvent.click(credit);
  expect(ipc.calls.filter(call => call.cmd === "open_xruby_website")).toEqual([
    { cmd: "open_xruby_website", args: {} },
  ]);
});

it("keeps the same footer Support control while starting, running and ending a session", async () => {
  mockWindows("main");
  const workspace = (busy: boolean, running: boolean) => <Shell tab="start" onTab={() => {}}
    session={{ ...initial, running }} profiles={profiles} onSwitchProfile={() => {}} profileError={null} showDebug={false}
    version="1.0.0" support={<SupportPanel />}><Busy busy={busy} /></Shell>;
  const shell = render(workspace(false, false));
  const support = screen.getByRole("button", { name: "Open Support" });
  expect(support.closest("footer")).toHaveClass("workspace-version");
  shell.rerender(workspace(true, false));
  expect(screen.getByRole("button", { name: "Open Support" })).toBe(support);
  shell.rerender(workspace(false, true));
  await userEvent.click(support);
  expect(screen.getByRole("link", { name: "Help center" })).toBeVisible();
  shell.rerender(workspace(true, true));
  shell.rerender(workspace(false, false));
  expect(screen.getByRole("dialog", { name: "Support" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(support).toHaveFocus();
});
