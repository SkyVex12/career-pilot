import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "../src/SettingsScreen";
import { SignIn } from "../src/SignIn";
import { ToastProvider } from "../src/ui";
import { SETTINGS, settingsView } from "./fixtures";
import { ipc, pending } from "./ipc";

const settings = { ...SETTINGS, career_os_sign_in: true, email_sign_in: true };
const googleEmail = "google.user@gmail.example";
const hubrubyEmail = "hubruby.other@example.com";
const screenProps = {
  running: false,
  section: "account" as const,
  update: { state: "none" } as const,
  check: { busy: false, error: null, start: () => {} },
};

describe("HubRuby sign-in intent", () => {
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
    let current = settingsView({ settings, signed_in_as: googleEmail, signed_in_with: "browser" });
    ipc.api("GET", /.*/, () => pending());
    ipc.api("GET", /^\/me$/, () => ({
      sign_in_methods: [{ provider: current.signed_in_with === "career_os" ? "career_os" : "google", label: current.signed_in_as }],
    }));
    ipc.handle("sign_out", () => {
      current = { ...current, signed_in_as: null, signed_in_with: null, ready: false };
    });
    ipc.handle("career_os_sign_in", () => {
      current = { ...current, signed_in_as: hubrubyEmail, signed_in_with: "career_os", ready: true };
      return { status: "signed_in", name: hubrubyEmail, account: "existing" };
    });
    function AccountSettings() {
      const [view, setView] = useState(current);
      return <SettingsScreen {...screenProps} view={view} onSaved={() => setView(current)} />;
    }
    render(<ToastProvider><AccountSettings /></ToastProvider>);
    expect(screen.getByText(`Signed in as ${googleEmail}, with Google.`)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await userEvent.click(await screen.findByRole("button", { name: "Continue with HubRuby" }));

    expect(await screen.findByText(`Signed in as ${hubrubyEmail}, with HubRuby.`)).toBeVisible();
    expect(ipc.calls.filter(call => call.cmd === "sign_out" || call.cmd === "career_os_sign_in")).toEqual([
      { cmd: "sign_out", args: {} },
      { cmd: "career_os_sign_in", args: { linkAccount: false } },
    ]);
    expect(screen.queryByText(/already linked to a different HubRuby account/)).not.toBeInTheDocument();
  });

  it("adds HubRuby to the current account only through the explicit Settings action", async () => {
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
    expect(screen.getByText(`Signed in as ${googleEmail}, with Google.`)).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add HubRuby sign-in" })).not.toBeInTheDocument());
  });
});
