import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { UpdateState } from "../src/api";
import { SoftwareUpdates } from "../src/SoftwareUpdates";
import { settingsView } from "./fixtures";
import { ipc } from "./ipc";

const ready = { state: "ready", version: "1.2.3", auto: false, notes: "Improved startup.", install_in_s: null } as const;
const options = () => ({ view: settingsView(), check: { busy: false, error: null, start: vi.fn() }, onSettingsSaved: vi.fn(), running: false,
  manualAnchor: null, onManualClose: vi.fn() });

it("offers an upgrade only for a newer release and carries known progress into the same open panel", async () => {
  const props = options();
  const show = (update: UpdateState, running = false) => <SoftwareUpdates {...props} running={running} update={update} />;
  const { rerender } = render(show({ state: "none" }));
  for (const state of [
    { state: "checking" }, { state: "up_to_date", version: "1.2.2", checked_at: 1 },
    { state: "updated", version: "1.2.2" }, { state: "outdated", message: "No release yet" },
    { state: "check_failed", checked_at: 1, message: "Offline" }, { state: "failed", message: "Could not download" },
  ] as UpdateState[]) {
    rerender(show(state));
    expect(screen.queryByRole("button", { name: "Upgrade CoRuby" })).not.toBeInTheDocument();
  }
  rerender(show({ state: "downloading", version: "1.2.3", percent: null }));
  const trigger = screen.getByRole("button", { name: "Upgrade CoRuby" });
  fireEvent.click(trigger);
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  rerender(show({ state: "downloading", version: "1.2.3", percent: 68 }));
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "68");
  rerender(show(ready, true));
  const install = screen.getByRole("button", { name: "Update and restart" });
  expect(install).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("after this session");
  fireEvent.click(install);
  expect(ipc.calls.some(c => c.cmd === "install_update")).toBe(false);
  rerender(show(ready));
  ipc.handle("install_update", () => { throw "Installer unavailable"; });
  fireEvent.click(install);
  expect(await screen.findByRole("alert")).toHaveTextContent("Installer unavailable");
  ipc.handle("install_update", () => null);
  fireEvent.click(install);
  expect(install).toBeDisabled();
  rerender(show({ state: "installing", version: "1.2.3" }));
  expect(screen.getByRole("status")).toHaveTextContent("will restart shortly");
  expect(screen.queryByRole("button", { name: "Update and restart" })).not.toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it("keeps explicit checks and the automatic installation choice available without a pending upgrade", async () => {
  const props = options();
  const gear = document.createElement("button");
  document.body.appendChild(gear);
  try {
    render(<SoftwareUpdates {...props} update={{ state: "up_to_date", version: "1.2.2", checked_at: Date.now() }} manualAnchor={gear} />);
    expect(screen.queryByRole("button", { name: "Upgrade CoRuby" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(props.check.start).toHaveBeenCalledOnce();
    ipc.handle("get_settings", () => ({ ...props.view, settings: { ...props.view.settings, display_name: "Newest device name" } }));
    ipc.handle("save_settings", () => null);
    fireEvent.click(screen.getByRole("switch", { name: "Install automatically" }));
    await waitFor(() => expect(props.onSettingsSaved).toHaveBeenCalledOnce());
    expect(ipc.calls.find(c => c.cmd === "save_settings")?.args).toMatchObject({ settings: { update_mode: "ask", display_name: "Newest device name" } });
    fireEvent.click(screen.getByRole("button", { name: "Close software updates" }));
    expect(gear).toHaveFocus();
    expect(props.onManualClose).toHaveBeenCalledOnce();
  } finally { gear.remove(); }
});
