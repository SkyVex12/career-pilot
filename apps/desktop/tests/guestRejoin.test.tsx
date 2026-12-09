import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { GuestInvitationProvider } from "../src/GuestInvitations";
import { GuestInvites } from "../src/seats";
import { ipc } from "./ipc";

const seat = { seat_id: "guest-1", session_id: "host-call", host_name: "Alex", mode: "interview",
  title: "Platform interview", status: "admitted", capabilities: ["view", "note", "voice"], expires_at: null };
function view(running: boolean) {
  return <GuestInvitationProvider enabled running={running} currentSeat={running ? seat.seat_id : undefined}
    leftSeat={running ? undefined : seat.seat_id}><GuestInvites running={running} /></GuestInvitationProvider>;
}

describe("returning to an assistant seat", () => {
  it("keeps the live invitation available and waits for a deliberate rejoin", async () => {
    ipc.api("GET", /^\/seats$/, () => ({ seats: [seat] }));
    const app = render(view(true));
    app.rerender(view(false));
    const rejoin = await screen.findByRole("button", { name: "Rejoin Alex" });
    expect(ipc.calls.some(c => c.cmd === "seat_join")).toBe(false);
    await userEvent.click(rejoin);
    await waitFor(() => expect(ipc.calls.find(c => c.cmd === "seat_join")?.args).toEqual({
      request: { session_id: "host-call", seat_id: "guest-1" },
    }));
  });

  it("removes a seat that expired or ended after the invitation was drawn", async () => {
    let live = true;
    ipc.api("GET", /^\/seats$/, () => ({ seats: live ? [seat] : [] }));
    const app = render(view(true));
    app.rerender(view(false));
    const rejoin = await screen.findByRole("button", { name: "Rejoin Alex" });
    live = false;
    await userEvent.click(rejoin);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Rejoin Alex" })).toBeNull());
    expect(ipc.calls.some(c => c.cmd === "seat_join")).toBe(false);
  });
});
