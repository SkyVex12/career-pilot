import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CalendarEventActions } from "../src/CalendarEventActions";
import { Dialog } from "../src/ui";
import { ipc } from "./ipc";

const context = { mode: "meeting" as const, employer_id: "acme" };
const event = { provider: "outlook" as const, connection_id: "outlook-1", calendar_id: "calendar-1",
  instance_id: "monday", title: "Standup", is_recurring: true, call_context: context };
const detail = { call_context: context, is_recurring: true, supports_series_setup: true };
const route = /^\/calendars\/outlook\/context$/;

it("opens the scope menu inside event details and returns focus there when dismissed", async () => {
  ipc.api("GET", route, () => detail);
  const user = userEvent.setup(), onEdit = vi.fn(), onDialogChange = vi.fn();
  render(<Dialog open title="Standup" onOpenChange={onDialogChange}>
    <CalendarEventActions showLabels event={event} onEdit={onEdit} onStart={vi.fn()} />
  </Dialog>);
  const dialog = screen.getByRole("dialog"), edit = within(dialog).getByRole("button", { name: "Edit setup" });
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 70, 500, 360));
  const editBounds = vi.spyOn(edit, "getBoundingClientRect").mockReturnValue(new DOMRect(220, 150, 90, 30));
  await user.click(edit);
  const menu = await within(dialog).findByRole("menu", { name: "Call setup scope" });
  expect(menu).toHaveStyle({ position: "absolute", top: "116px", left: "180px", width: "90px" });
  editBounds.mockReturnValue(new DOMRect(180.5, 140, 125.5, 32));
  act(() => { window.dispatchEvent(new Event("resize")); });
  expect(menu).toHaveStyle({ top: "108px", left: "140.5px", width: "125.5px" });
  expect(edit).toHaveAttribute("aria-controls", menu.id);
  expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["This event", "Entire series"]);
  await waitFor(() => expect(within(menu).getByRole("menuitem", { name: "This event" })).toHaveFocus());
  await user.keyboard("{End}");
  expect(within(menu).getByRole("menuitem", { name: "Entire series" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(edit).toHaveFocus();
  expect(edit).toHaveAttribute("aria-expanded", "false");
  expect(onDialogChange).not.toHaveBeenCalled();
  expect(onEdit).not.toHaveBeenCalled();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(screen.getByRole("menuitem", { name: "This event" })).toHaveFocus());
  await user.keyboard("{ArrowDown}{Enter}");
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ instance_id: "monday", scope: "series", context }));
});

it("keeps the chosen agenda event active when an earlier edit request finishes late", async () => {
  let finishFirst!: (value: typeof detail) => void;
  ipc.api("GET", route, path => new URLSearchParams(path.split("?")[1]).get("instance_id") === "monday"
    ? new Promise<typeof detail>(resolve => { finishFirst = resolve; }) : detail);
  const user = userEvent.setup(), onEdit = vi.fn();
  render(<>
    <CalendarEventActions event={{ ...event, call_context: null }} onEdit={onEdit} />
    <CalendarEventActions event={{ ...event, instance_id: "tuesday", call_context: null }} onEdit={onEdit} />
  </>);
  const [first, second] = screen.getAllByRole("button", { name: "Add call context" });
  vi.spyOn(second, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 100, 32, 32));
  await user.click(first);
  await user.click(second);
  const menu = await screen.findByRole("menu");
  expect(parseFloat(menu.style.width)).toBeGreaterThan(32);
  await act(async () => finishFirst(detail));
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  expect(second).toHaveAttribute("aria-expanded", "true");
  expect(first).toHaveAttribute("aria-expanded", "false");
  await user.click(screen.getByRole("menuitem", { name: "Entire series" }));
  expect(onEdit).toHaveBeenCalledTimes(1);
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ instance_id: "tuesday", scope: "series" }));
});

it("allows a single click on Start call outside the menu to launch with a freshly checked setup", async () => {
  ipc.api("GET", route, () => detail);
  const user = userEvent.setup(), onStart = vi.fn(), onEdit = vi.fn();
  render(<CalendarEventActions event={event} onEdit={onEdit} onStart={onStart} />);
  await user.click(screen.getByRole("button", { name: "Edit call context" }));
  await screen.findByRole("menu");
  await user.click(screen.getByRole("button", { name: "Start call" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
  expect(onStart).toHaveBeenCalledWith(event.title, context);
  expect(ipc.apiCalls("GET")).toHaveLength(2);
});
