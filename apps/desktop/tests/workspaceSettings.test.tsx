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
