import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockWindows } from "@tauri-apps/api/mocks";
import App from "../src/App";
import { describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "../src/SettingsScreen";
import { SignIn } from "../src/SignIn";
import recovery from "../src-tauri/capabilities/password-recovery.json";
import { ToastProvider } from "../src/ui";
import { SETTINGS, settingsView } from "./fixtures";
import { ipc, pending } from "./ipc";

const settings = { ...SETTINGS, career_os_sign_in: true, email_sign_in: true };
const googleEmail = "google.user@gmail.example";
const hubrubyEmail = "hubruby.other@example.com";
const screenProps = {
  running: false,
  section: "account" as const,
};

it("shows a funded account's identity and restores workspace choices after discovery recovers", async () => {
  mockWindows("main");
  const view = settingsView({ settings, ready: true, signed_in_as: "", signed_in_with: "browser", account_scope: "17" });
  localStorage.setItem("coruby.sessionTutorial.v1." + JSON.stringify(["cloud", settings.cloud_api_url, "case-account"]), "skipped");
  ipc.handle("get_settings", () => view);
  ipc.handle("snapshot", () => [[], false, 0]);
  ipc.handle("update_status", () => ({ state: "none" }));
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
  ipc.api("GET", /.*/, () => pending());
  ipc.api("GET", /^\/usage\/wallet$/, () => ({ mode: "paid", available_rubies: 30, estimated_minutes: 90, rubies_per_hour: 20 }));
  ipc.api("GET", /^\/me$/, () => ({ id: "case-account", display_name: "Dana Wells", email: "dana@example.org" }));
  ipc.api("GET", /^\/profiles$/, () => { throw new Error("Profile discovery unavailable (HTTP 503)"); });
  await act(async () => { render(<App />); });
  expect(await screen.findByRole("button", { name: "Session credits, 90 min left" })).toBeVisible();
  await userEvent.click(screen.getByLabelText(/^Workspace navigation, current page:/));
  const account = await screen.findByRole("button", { name: "Account: Dana Wells" });
  await userEvent.click(account);
  expect(screen.getByRole("menuitem", { name: "Signed in as Dana Wells" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeEnabled();
  ipc.api("GET", /^\/profiles$/, () => ({ items: [
    { id: "case-account", name: "Dana Wells", me: true }, { id: "alex", name: "Alex Doe", me: false },
  ] }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Retry loading profiles" }));
  await userEvent.click(account);
  expect(await screen.findByRole("menuitem", { name: "Alex Doe" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: /Me \(Dana Wells\)/ })).toBeVisible();
});

describe("HubRuby sign-in intent", () => {
  it("opens XRuby password recovery in the browser without signing in", async () => {
    const signedIn = vi.fn();
    ipc.handle("plugin:opener|open_url", () => undefined);
    render(<ToastProvider><SignIn browserName="Google" emailOffered careerOsOffered hubrubyAccounts onSignedIn={signedIn} /></ToastProvider>);
    const link = screen.getByRole("link", { name: "Forgot your XRuby password?" });
    expect(link).toHaveAttribute("href", "https://hub.xruby.tech/forgot-password");
    expect(recovery.windows).toEqual(["main"]);
    expect(recovery.permissions).toEqual([{ identifier: "opener:allow-open-url", allow: [{ url: link.getAttribute("href") }] }]);
    await userEvent.click(link);
    expect(ipc.calls).toEqual([{ cmd: "plugin:opener|open_url", args: { url: "https://hub.xruby.tech/forgot-password" } }]);
    expect(signedIn).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Recover an existing CoRuby account" }));
    expect(screen.queryByRole("link", { name: /XRuby password/ })).not.toBeInTheDocument();
  });

  it("opens shared HubRuby accounts and keeps existing account recovery separate", async () => {
    const signedIn = vi.fn();
    ipc.handle("career_os_sign_in", () => ({ status: "signed_in", name: "Signed-in user", account: "existing" }));
    render(<ToastProvider><SignIn browserName="Google" emailOffered careerOsOffered hubrubyAccounts onSignedIn={signedIn} /></ToastProvider>);
    expect(screen.queryByRole("button", { name: "Continue with Google" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with email" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Recover an existing CoRuby account" }));
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Continue with email" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Back to HubRuby sign-in" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue with HubRuby" }));
    expect(signedIn).toHaveBeenCalledWith("Signed-in user");
    expect(ipc.calls.filter(c => c.cmd === "career_os_sign_in")).toEqual([{ cmd: "career_os_sign_in", args: { linkAccount: false } }]);
  });

  it("discovers the workspace on first use before opening HubRuby", async () => {
    const signedIn = vi.fn();
    ipc.handle("discover_sign_in", () => ({ hubruby_accounts: true, email_sign_in: false, career_os_sign_in: true }));
    ipc.handle("career_os_sign_in", () => ({ status: "signed_in", name: "New user", account: "new" }));
    render(<ToastProvider><SignIn browserName="Google" emailOffered={null} hubrubyAccounts={null} onSignedIn={signedIn} /></ToastProvider>);
    expect(screen.queryByRole("button", { name: /Google/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue to sign in" }));
    expect(signedIn).toHaveBeenCalledWith("New user");
    expect(ipc.calls.map(c => c.cmd)).toEqual(["discover_sign_in", "career_os_sign_in"]);
  });

  it("signs out of Google and starts a separate HubRuby sign-in for another email", async () => {
    mockWindows("main");
    let current = settingsView({ settings: { ...settings, hubruby_accounts: true }, signed_in_as: googleEmail, signed_in_with: "browser" });
    ipc.handle("get_settings", () => current);
    ipc.handle("snapshot", () => [[], false, 0]);
    ipc.handle("update_status", () => ({ state: "none" }));
    ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
    ipc.api("GET", /.*/, () => pending());
    ipc.api("GET", /^\/profiles$/, () => ({ items: [{ id: "me", name: current.signed_in_as, me: true, career_os_user_id: null }] }));
    ipc.handle("sign_out", () => {
      current = { ...current, signed_in_as: null, signed_in_with: null, ready: false };
    });
    ipc.handle("career_os_sign_in", () => {
      current = { ...current, signed_in_as: hubrubyEmail, signed_in_with: "career_os", ready: true };
      return { status: "signed_in", name: hubrubyEmail, account: "existing" };
    });
    await act(async () => { render(<App />); });
    const navigation = () => screen.getByLabelText(/^Workspace navigation, current page:/);
    await userEvent.click(navigation());
    const account = await screen.findByRole("button", { name: `Account: ${googleEmail}` });
    expect(account).toBeVisible();
    await userEvent.click(account);
    await userEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await userEvent.click(await screen.findByRole("button", { name: "Continue with HubRuby" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Continue with HubRuby" })).not.toBeInTheDocument());
    await userEvent.click(navigation());
    expect(await screen.findByRole("button", { name: `Account: ${hubrubyEmail}` })).toBeVisible();
    expect(ipc.calls.filter(call => call.cmd === "sign_out" || call.cmd === "career_os_sign_in")).toEqual([
      { cmd: "sign_out", args: {} },
      { cmd: "career_os_sign_in", args: { linkAccount: false } },
    ]);
    expect(screen.queryByText(/already linked to a different HubRuby account/)).not.toBeInTheDocument();
  });

  it("links an account on legacy workspaces only through the explicit Settings action", async () => {
    let added = false;
    ipc.api("GET", /.*/, () => pending());
    ipc.api("GET", /^\/me$/, () => ({
      sign_in_methods: [
        { provider: "google", label: googleEmail },
        ...(added ? [{ provider: "career_os", label: hubrubyEmail }] : []),
      ],
    }));
    ipc.handle("career_os_sign_in", () => {
      added = true;
      return { status: "added" };
    });
    const onSaved = vi.fn();
    render(
      <ToastProvider>
        <SettingsScreen {...screenProps} view={settingsView({ settings, signed_in_as: googleEmail })} onSaved={onSaved} />
      </ToastProvider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Add HubRuby sign-in" }));

    expect(await screen.findByText("HubRuby sign-in added.")).toBeVisible();
    expect(ipc.calls.filter(call => call.cmd === "career_os_sign_in")).toEqual([
      { cmd: "career_os_sign_in", args: { linkAccount: true } },
    ]);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(screen.getByText(googleEmail, { exact: true })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add HubRuby sign-in" })).not.toBeInTheDocument());
  });

  it("keeps account linking and sign-out controls out of Settings on HubRuby workspaces", () => {
    ipc.api("GET", /.*/, () => pending());
    render(<ToastProvider><SettingsScreen {...screenProps}
      view={settingsView({ settings: { ...settings, hubruby_accounts: true }, signed_in_as: hubrubyEmail })}
      onSaved={() => {}} /></ToastProvider>);
    expect(screen.getByText(hubrubyEmail, { exact: true })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Add HubRuby sign-in|Sign out/ })).not.toBeInTheDocument();
    expect(ipc.calls.filter(call => call.cmd === "career_os_sign_in")).toEqual([]);
  });

});
