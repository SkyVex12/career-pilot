import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { CompanionDevices } from "../src/CompanionDevices";
import { ipc } from "./ipc";
it("does not replace current display status with a previous call's delayed response", async () => {
 let finishOld!: (value: unknown) => void;
 ipc.api("GET", /^\/companion\/attachments$/, () => new Promise(resolve => { finishOld = resolve; }));
 const view = render(<CompanionDevices sessionId="old" />);
 await waitFor(() => expect(finishOld).toBeTypeOf("function"));
 expect(screen.getByRole("status")).toHaveTextContent("Checking…");
 ipc.api("GET", /^\/companion\/attachments$/, () => ({ items: [{ attachment_id: "new-phone", session_id: "new", device_name: "Current phone", expires_at: "2099-01-01T00:00:00Z", revoked: false }] }));
 view.rerender(<CompanionDevices sessionId="new" />);
 expect(await screen.findByText("Current phone")).toBeVisible();
 await act(async () => { finishOld({ items: [{ attachment_id: "old-phone", session_id: "old", device_name: "Previous phone", expires_at: "2099-01-01T00:00:00Z", revoked: false }] }); });
 expect(screen.getByText("Current phone")).toBeVisible();
 expect(screen.queryByText("Previous phone")).not.toBeInTheDocument();
});
it("only lists active displays for the current session and keeps capture running when disconnecting", async () => {
  const phone = { attachment_id: "a1", session_id: "s1", device_name: "My phone", expires_at: "2099-01-01T00:00:00Z", revoked: false };
  const items = [
    phone,
    { ...phone, attachment_id: "a2", session_id: "s2", device_name: "Other session" },
    { ...phone, attachment_id: "a3", revoked: true, device_name: "Revoked phone" },
    { ...phone, attachment_id: "a4", expires_at: "2000-01-01T00:00:00Z", device_name: "Expired phone" },
  ];
  ipc.api("GET", /^\/companion\/attachments$/, () => ({ items }));
  ipc.api("DELETE", /^\/companion\/attachments\/a1$/, () => { phone.revoked = true; return {}; });
  render(<CompanionDevices sessionId="s1" />);
  await screen.findByText("My phone");
  await userEvent.click(screen.getByRole("button", { name: "Manage phone displays" }));
  const phones = within(screen.getByRole("list", { name: "Linked phones" }));
  expect(phones.getAllByRole("listitem")).toHaveLength(1);
  await userEvent.click(phones.getByRole("button", { name: "Disconnect My phone" }));
  await waitFor(() => expect(screen.queryByRole("list", { name: "Linked phones" })).not.toBeInTheDocument());
  expect(ipc.apiCalls("DELETE").map(request => request.path)).toEqual(["/companion/attachments/a1"]);
  await userEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.getByRole("status")).toHaveTextContent("No phone linked");
  expect(ipc.calls.some(call => ["start_session", "end_session", "show_overlay"].includes(call.cmd))).toBe(false);
});
