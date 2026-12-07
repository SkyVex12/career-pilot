import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { ConfirmDialog, Dialog, Field, Select } from "../src/ui";

function Example() {
  const [value, setValue] = useState("interview");
  return <><Field label="Session type" hint="Choose a mode"><Select value={value} onChange={e => setValue(e.target.value)}>
    <option value="interview">Interview</option><option value="unavailable" disabled>Unavailable</option>
    <optgroup label="Work"><option value="standup">Standup</option><option value="meeting">Meeting</option></optgroup>
  </Select></Field><button>Next</button></>;
}
it("selects by keyboard, skips disabled options, and preserves focus", async () => {
  render(<Example />);
  const combo = screen.getByRole("combobox", { name: "Session type" });
  expect(combo).toHaveAccessibleDescription("Choose a mode");
  combo.focus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  expect(combo).toHaveTextContent("Standup");
  expect(combo).toHaveFocus();
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.keyboard("{ArrowDown}{Home}{Escape}");
  expect(combo).toHaveTextContent("Standup");
  await userEvent.keyboard("{ArrowDown}{Tab}");
  expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
});
it("supports typeahead and pointer selection without an OS picker", async () => {
  render(<Example />);
  const combo = screen.getByRole("combobox", { name: "Session type" });
  combo.focus();
  await userEvent.keyboard("m");
  expect(combo).toHaveTextContent("Meeting");
  await userEvent.click(combo);
  await userEvent.click(screen.getByRole("option", { name: "Interview" }));
  expect(combo).toHaveTextContent("Interview");
  await userEvent.click(combo);
  await userEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.queryByRole("listbox")).toBeNull();
});
it("does not open a disabled control or select a disabled group", async () => {
  const change = vi.fn();
  render(<Select aria-label="Device" disabled onChange={change}><option>Default</option></Select>);
  await userEvent.click(screen.getByRole("combobox", { name: "Device" }));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it("keeps a dialog open while choosing an option or dismissing only its list", async () => {
  const onOpenChange = vi.fn();
  render(<Dialog open onOpenChange={onOpenChange} title="Edit"><Example /></Dialog>);
  const combo = screen.getByRole("combobox", { name: "Session type" });
  await userEvent.click(combo);
  expect(screen.getByRole("dialog")).toContainElement(screen.getByRole("listbox"));
  await userEvent.click(screen.getByRole("option", { name: "Standup" }));
  expect(combo).toHaveTextContent("Standup");
  expect(onOpenChange).not.toHaveBeenCalled();
  await userEvent.click(combo);
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it.each(["dialog", "alertdialog"] as const)("dismisses a %s with Escape while a background combobox is expanded", async role => {
  const user = userEvent.setup();
  const onOpenChange = vi.fn();
  render(<>
    <input role="combobox" aria-label="Background search" aria-expanded="true" aria-controls="background-results" />
    <div id="background-results" role="listbox" aria-label="Background results" />
    {role === "dialog"
      ? <Dialog open onOpenChange={onOpenChange} title="Transcript"><input aria-label="Note" /></Dialog>
      : <ConfirmDialog open onOpenChange={onOpenChange} title="Delete draft?" confirmLabel="Delete" onConfirm={vi.fn()}>Delete this draft.</ConfirmDialog>}
  </>);
  const modal = screen.getByRole(role);
  const inside = role === "dialog" ? within(modal).getByRole("textbox") : within(modal).getByRole("button", { name: "Cancel" });
  inside.focus();
  expect(inside).toHaveFocus();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.getByRole("combobox", { hidden: true })).toHaveAttribute("aria-expanded", "true");
  await user.keyboard("{Escape}");
  expect(onOpenChange).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("dismisses a searchable list first, then its dialog while the list is still animating out", () => {
  const onOpenChange = vi.fn();
  render(<Dialog open onOpenChange={onOpenChange} title="Session preferences">
    <Select aria-label="Language" searchLabel="Search languages" defaultValue="en">
      <option value="en">English</option><option value="es">Spanish</option>
    </Select>
  </Dialog>);
  const trigger = screen.getByRole("button", { name: "Language" });
  fireEvent.click(trigger);
  const search = screen.getByRole("combobox", { name: "Search languages" });
  expect(search).toHaveFocus();
  expect(search).toHaveAttribute("aria-expanded", "true");

  fireEvent.keyDown(search, { key: "Escape" });
  expect(trigger).toHaveFocus();
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(search).toBeInTheDocument();
  expect(search.closest("[inert]")).toHaveAttribute("aria-hidden", "true");
  expect(search).toHaveAttribute("aria-expanded", "false");
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(onOpenChange).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
