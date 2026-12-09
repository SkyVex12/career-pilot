import { render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WindowErrorBoundary } from "../src/WindowRecovery";
import { ipc } from "./ipc";

it("keeps Support reachable after the workspace crashes and waits for an explicit send", async () => {
  function BrokenWorkspace(): never { throw new RangeError("private meeting text"); }
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    ipc.handle("get_settings", () => ({ ready: true, account_scope: "12" }));
    render(<WindowErrorBoundary workspace><BrokenWorkspace /></WindowErrorBoundary>);
    expect(screen.getByRole("heading", { name: "CoRuby couldn’t open this window" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload window" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Open Support" })).toBeEnabled();
    await waitFor(() => expect(ipc.calls.find(c => c.cmd === "record_ui_diagnostic")?.args).toMatchObject({
      kind: "render_error", exceptionClass: "RangeError",
    }));
    expect(JSON.stringify(ipc.calls)).not.toContain("private meeting text");
    expect(ipc.calls.some(c => c.cmd === "send_support_report")).toBe(false);
  } finally { logged.mockRestore(); }
});
