import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { OverlayNote } from "../src/api";
import { OverlayNotes } from "../src/OverlayNotes";
import { ipc } from "./ipc";

const collection = /^\/me\/overlay-notes$/;
const item = /^\/me\/overlay-notes\/[^/]+$/;
const note = (id: string, title: string, body = ""): OverlayNote =>
  ({ id, title, body, revision: 1, updated_at: "2026-12-01T00:00:00Z" });
const list = (notes: OverlayNote[], account_id = "owner-a") => ({ notes, account_id, limit: 30 });
const panel = (open = true, accountScope = "scope-a", onClose = () => {}) => <OverlayNotes {...{ open, accountScope, onClose }} />;
const title = () => screen.getByRole("textbox", { name: "Note title" });
const editor = () => screen.getByRole("textbox", { name: "Note text" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

describe("overlay notes", () => {
  it("autosaves after typing stops while the editor stays focused", async () => {
    const original = note("one", "Checklist");
    ipc.api("GET", collection, () => list([original]));
    ipc.api("PUT", item, (_, body) => ({ ...original, ...(body as object), revision: 2 }));
    render(panel());
    await screen.findByDisplayValue(original.title);
    editor().focus();
    fireEvent.change(editor(), { target: { value: "First item" } });
    expect(screen.getByRole("status")).toHaveTextContent("Saving");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(ipc.apiCalls("PUT")[0].body).toMatchObject({ body: "First item", revision: 1 });
    expect(editor()).toHaveFocus();
  });

  it("creates named notes, edits them, and restores the selection after hiding the list or reopening the panel", async () => {
    const user = userEvent.setup();
    const saved = new Map<string, OverlayNote>();
    ipc.api("GET", collection, () => list([...saved.values()]));
    ipc.api("POST", collection, (_, body) => {
      const input = body as { account_id: string; id: string; title: string; body: string };
      expect(input.account_id).toBe("owner-a");
      const created = note(input.id, input.title, input.body);
      saved.set(created.id, created);
      return created;
    });
    ipc.api("PUT", item, (path, body) => {
      const input = body as { revision: number; title: string; body: string };
      const previous = saved.get(path.split("/").pop()!)!;
      expect(input.revision).toBe(previous.revision);
      const updated = { ...previous, ...input, revision: previous.revision + 1 };
      saved.set(updated.id, updated);
      return updated;
    });
    const view = render(panel());
    await screen.findByText("No saved notes yet.");
    await user.click(screen.getByRole("button", { name: "New note" }));
    await screen.findByDisplayValue("Untitled note");
    await user.clear(title());
    await user.type(title(), "Questions");
    await user.type(editor(), "How does handoff work?");
    await user.click(screen.getByRole("button", { name: "New note" }));
    await screen.findByDisplayValue("Untitled note");
    await user.clear(title());
    await user.type(title(), "Examples");
    await user.click(screen.getByRole("button", { name: "Questions" }));
    expect(editor()).toHaveValue("How does handoff work?");
    await user.click(screen.getByRole("button", { name: "Hide note list" }));
    expect(screen.queryByRole("list", { name: "Saved notes" })).toBeNull();
    expect(editor()).toHaveValue("How does handoff work?");
    view.rerender(panel(false));
    view.rerender(panel());
    await waitFor(() => expect(ipc.apiCalls("GET").some(call => call.path.includes("account_id=owner-a"))).toBe(true));
    expect(title()).toHaveValue("Questions");
    await user.click(screen.getByRole("button", { name: "Show note list" }));
    expect(within(screen.getByRole("list", { name: "Saved notes" })).getAllByRole("button")).toHaveLength(2);
    expect([...saved.values()].map(n => n.title)).toEqual(["Questions", "Examples"]);
  });

  it("serializes rapid edits and flushes the latest draft when switched or closed during a save", async () => {
    const first = note("one", "First", "initial");
    const second = note("two", "Second");
    const slow = deferred<OverlayNote>();
    ipc.api("GET", collection, () => list([first, second]));
    ipc.api("PUT", item, (path, body) => {
      const input = body as { title: string; body: string; revision: number };
      if (path.endsWith("/one") && input.revision === 1) return slow.promise;
      return { ...(path.endsWith("/one") ? first : second), ...input, revision: input.revision + 1 };
    });
    const view = render(panel());
    await screen.findByDisplayValue("initial");
    fireEvent.change(editor(), { target: { value: "first edit" } });
    fireEvent.blur(editor());
    fireEvent.change(editor(), { target: { value: "last edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    fireEvent.change(editor(), { target: { value: "also saved on close" } });
    view.rerender(panel(false));
    expect(ipc.apiCalls("PUT").length).toBe(2);
    await act(async () => { slow.resolve({ ...first, body: "first edit", revision: 2 }); });
    await waitFor(() => expect(ipc.apiCalls("PUT").map(call => call.body)).toEqual([
      { title: "First", body: "first edit", revision: 1, account_id: "owner-a" },
      { title: "Second", body: "also saved on close", revision: 1, account_id: "owner-a" },
      { title: "First", body: "last edit", revision: 2, account_id: "owner-a" },
    ]));
  });

  it("drops the previous account's UI immediately and binds unmount saves to their originating sign-in", async () => {
    const a = note("one", "My private A note");
    const b = note("two", "My private B note");
    const loadB = deferred<ReturnType<typeof list>>();
    const saveA = deferred<OverlayNote>();
    ipc.api("GET", collection, () => list([a]));
    ipc.api("PUT", item, () => saveA.promise);
    const view = render(panel());
    await screen.findByDisplayValue(a.title);
    fireEvent.change(editor(), { target: { value: "A draft" } });
    ipc.api("GET", collection, () => loadB.promise);
    view.rerender(panel(true, "scope-b"));
    expect(screen.queryByDisplayValue(a.title)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    const write = ipc.calls.find(c => c.args.method === "PUT");
    expect(write?.args).toMatchObject({ accountScope: "scope-a", body: { account_id: "owner-a", body: "A draft" } });
    await act(async () => { loadB.resolve(list([b], "owner-b")); });
    await act(async () => { saveA.resolve({ ...a, body: "A draft", revision: 2 }); });
    expect(title()).toHaveValue(b.title);
    expect(editor()).toHaveValue("");
    expect(screen.queryByText(a.title)).toBeNull();
  });

  it("retains local edits after failures and requires a choice before replacing a conflicting draft", async () => {
    const original = note("one", "Agenda");
    ipc.api("GET", collection, () => list([original]));
    ipc.api("PUT", item, () => { throw "temporarily offline"; });
    render(panel());
    await screen.findByDisplayValue(original.title);
    fireEvent.change(editor(), { target: { value: "my unsaved edit" } });
    fireEvent.blur(editor());
    await screen.findByRole("button", { name: "Retry save" });
    expect(editor()).toHaveValue("my unsaved edit");
    ipc.api("PUT", item, () => { throw "Note changed (HTTP 409)"; });
    fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
    await screen.findByRole("button", { name: "Load saved version" });
    expect(editor()).toHaveValue("my unsaved edit");
    ipc.api("GET", collection, () => list([{ ...original, revision: 2, body: "changed on another device" }]));
    fireEvent.click(screen.getByRole("button", { name: "Load saved version" }));
    await screen.findByDisplayValue("changed on another device");
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("clears private contents after credential rejection, including when earlier reads and writes finish later", async () => {
    const original = note("one", "Confidential notes", "Old body");
    const refresh = deferred<ReturnType<typeof list>>();
    const save = deferred<OverlayNote>();
    ipc.api("GET", collection, () => list([original]));
    ipc.api("PUT", item, () => save.promise);
    ipc.api("POST", collection, () => { throw "Sign-in rejected (HTTP 403)"; });
    const view = render(panel());
    await screen.findByDisplayValue(original.title);
    ipc.api("GET", collection, () => refresh.promise);
    view.rerender(panel(false));
    view.rerender(panel());
    fireEvent.change(editor(), { target: { value: "edit in flight" } });
    fireEvent.blur(editor());
    fireEvent.change(editor(), { target: { value: "queued edit" } });
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    await screen.findByText("Sign in again to access your notes.");
    await act(async () => {
      save.resolve({ ...original, body: "edit in flight", revision: 2 });
      refresh.resolve(list([original]));
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(original.title)).toBeNull();
    expect(ipc.apiCalls("PUT")).toHaveLength(1);
  });

  it("refreshes the notes and quota after another device creates the final available note", async () => {
    const original = note("one", "My note");
    ipc.api("GET", collection, () => ({ ...list([original]), limit: 2 }));
    ipc.api("POST", collection, () => { throw "You can save up to 2 notes. (HTTP 409)"; });
    render(panel());
    await screen.findByDisplayValue(original.title);
    ipc.api("GET", collection, () => ({ ...list([original, note("two", "Another device")]), limit: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    await screen.findByRole("button", { name: "Another device" });
    expect(screen.getByRole("button", { name: "New note" })).toBeDisabled();
    expect(screen.getByLabelText("2 of 2 notes")).toBeInTheDocument();
  });

  it("retries creation with the same ID and only deletes the chosen note after confirmation", async () => {
    const user = userEvent.setup();
    const original = note("one", "Existing");
    ipc.api("GET", collection, () => list([original]));
    ipc.api("POST", collection, () => { throw "connection lost"; });
    const close = vi.fn();
    render(panel(true, "scope-a", close));
    await screen.findByDisplayValue(original.title);
    await user.click(screen.getByRole("button", { name: "New note" }));
    await screen.findByRole("alert");
    ipc.api("POST", collection, (_, body) => note((body as {id: string}).id, "Untitled note"));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByDisplayValue("Untitled note");
    expect(ipc.apiCalls("POST")[0].body).toEqual(ipc.apiCalls("POST")[1].body);
    ipc.api("DELETE", item, () => ({ deleted: true }));
    await user.click(screen.getByRole("button", { name: "Delete note" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Delete note" }));
    await screen.findByDisplayValue(original.title);
    expect(ipc.apiCalls("DELETE")[0].path).toContain("account_id=owner-a&revision=1");
    await user.click(screen.getByRole("button", { name: "Close notes" }));
    expect(close).toHaveBeenCalledOnce();
  });
});
