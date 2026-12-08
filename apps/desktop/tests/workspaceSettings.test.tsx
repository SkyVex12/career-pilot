import { emit } from "@tauri-apps/api/event";
import { waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import type { SettingsView } from "../src/api";
import { createWorkspaceSettings } from "../src/workspaceSettings";
import { settingsView } from "./fixtures";
import { ipc } from "./ipc";

it("captures sign-in changes during bundle loading and discards an older settings reply", async () => {
  const oldView = settingsView({ signed_in_as: "previous@example.com" });
  const newView = settingsView({ signed_in_as: "current@example.com" });
  let finishFirst!: (value: SettingsView) => void;
  const first = new Promise<SettingsView>(resolve => { finishFirst = resolve; });
  let reads = 0;
  ipc.handle("get_settings", () => ++reads === 1 ? first : newView);
  const settings = createWorkspaceSettings();
  settings.start();
  try {
    await waitFor(() => expect(reads).toBe(1));
    await emit("copilot://settings");
    await waitFor(() => expect(settings.getSnapshot()).toEqual(newView));
    finishFirst(oldView);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    settings.start();
    expect(settings.getSnapshot()).toEqual(newView);
    expect(reads).toBe(2);
  } finally {
    settings.stop();
  }
});

it("coalesces focus events while the initial settings read is pending", async () => {
  let finish!: (value: SettingsView) => void;
  const initial = new Promise<SettingsView>(resolve => { finish = resolve; });
  let reads = 0;
  ipc.handle("get_settings", () => ++reads === 1 ? initial : settingsView());
  const settings = createWorkspaceSettings();
  settings.start();
  try {
    await waitFor(() => expect(reads).toBe(1));
    for (let i = 0; i < 8; i++) {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    }
    expect(reads).toBe(1);
    finish(settingsView());
    await waitFor(() => expect(settings.getSnapshot()).toBeTruthy());
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(reads).toBe(2));
  } finally {
    settings.stop();
  }
});

it("hides the old account during revocation in existing windows and in windows opened during the switch", async () => {
  const oldView = settingsView({ account_scope: "0", signed_in_as: "old@example.com" });
  const changing = settingsView({ account_scope: null, account_changing: true, ready: false, signed_in_as: null });
  const signedOut = settingsView({ account_scope: "1", ready: false, signed_in_as: null });
  let nativeView = oldView;
  let reads = 0;
  let finishStale!: (value: SettingsView) => void;
  const stale = new Promise<SettingsView>(resolve => { finishStale = resolve; });
  ipc.handle("get_settings", () => ++reads === 2 ? stale : nativeView);
  const existing = createWorkspaceSettings();
  const openedDuring = createWorkspaceSettings();
  existing.start();
  try {
    await waitFor(() => expect(existing.getSnapshot()).toEqual(oldView));
    existing.reload();
    nativeView = changing;
    await emit("copilot://settings", "1");
    await waitFor(() => expect(existing.getSnapshot()).toBeNull());
    openedDuring.start();
    await waitFor(() => expect(reads).toBe(4));
    finishStale(oldView);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(existing.getSnapshot()).toBeNull();
    expect(openedDuring.getSnapshot()).toBeNull();
    // Completion is also emitted after a revocation error clears the local login.
    nativeView = signedOut;
    await emit("copilot://settings", "1");
    await waitFor(() => expect(existing.getSnapshot()).toEqual(signedOut));
    expect(openedDuring.getSnapshot()).toEqual(signedOut);
  } finally {
    existing.stop();
    openedDuring.stop();
  }
});
