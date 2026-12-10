import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import * as sharing from "../src/screen";
import * as platform from "../src/platform";
import { HostScreenSection } from "../src/screenui";
import { initial, type SessionView } from "../src/session";

const shared: SessionView = { ...initial, running: true, sessionId: "s1", seats: [
  { seat_id: "viewer", name: "Casey", status: "admitted", capabilities: ["view", "device.view"] },
] } as SessionView;
const invited: SessionView = { ...shared, seats: [...shared.seats,
  { seat_id: "controller", name: "Taylor", status: "invited", capabilities: ["view", "device.view", "device.control"] } as SessionView["seats"][number],
] };

it("chooses sources using the live meeting's invitations, even before the controller joins", async () => {
  const windows = vi.spyOn(platform, "isWindows").mockReturnValue(true);
  const share = vi.spyOn(sharing, "shareScreen").mockResolvedValue(undefined);
  try {
    const view = render(<HostScreenSection s={shared} />);
    await userEvent.click(screen.getByRole("button", { name: "Share screen" }));
    expect(share).toHaveBeenLastCalledWith("s1", false);
    view.rerender(<HostScreenSection s={invited} />);
    await userEvent.click(screen.getByRole("button", { name: "Share display" }));
    expect(share).toHaveBeenLastCalledWith("s1", true);
  } finally { windows.mockRestore(); share.mockRestore(); }
});

it("explains view-only sharing on a platform without a host input driver", async () => {
  const windows = vi.spyOn(platform, "isWindows").mockReturnValue(false);
  const mac = vi.spyOn(platform, "isMac").mockReturnValue(false);
  const share = vi.spyOn(sharing, "shareScreen").mockResolvedValue(undefined);
  try {
    render(<HostScreenSection s={invited} />);
    expect(screen.getByText(/Remote control is available in the Windows and macOS/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Share screen" }));
    expect(share).toHaveBeenCalledWith("s1", false);
  } finally { windows.mockRestore(); mac.mockRestore(); share.mockRestore(); }
});
