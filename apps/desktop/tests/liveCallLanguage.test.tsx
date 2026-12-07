import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { LiveCallLanguage } from "../src/LiveCallLanguage";
import { initial, type SessionView } from "../src/session";
import { ipc } from "./ipc";

afterEach(() => vi.useRealTimers());
const live = (): SessionView => ({ ...initial, running: true, sessionId: "session-one", connection: { state: "live", session_id: "session-one", resumed: false }, spokenLanguage: "en", languageSwitching: true });
async function pick() {
  const button = screen.getByRole("button", { name: "Session language" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  await userEvent.type(screen.getByRole("combobox", { name: "Search session languages" }), "viet");
  await userEvent.keyboard("{Enter}");
  return button;
}
const sent = () => ipc.calls.filter(call => call.cmd === "set_spoken_language");

it("previews compact language options on hover without changing the language or taking typing focus", async () => {
  render(<><input aria-label="Question" /><LiveCallLanguage session={live()} compact /></>);
  const button = screen.getByRole("button", { name: "Session language" });
  await waitFor(() => expect(button).toBeEnabled());
  const composer = screen.getByRole("textbox", { name: "Question" });
  composer.focus();
  vi.useFakeTimers();
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  await wait(150);
  const dialog = screen.getByRole("dialog", { name: "Session language" });
  expect(composer).toHaveFocus();
  fireEvent.pointerLeave(button, { pointerType: "mouse" });
  await wait(75);
  fireEvent.pointerEnter(dialog, { pointerType: "mouse" });
  await wait(300);
  expect(dialog).toBeVisible();
  fireEvent.pointerLeave(dialog, { pointerType: "mouse" });
  await wait(300);
  expect(screen.queryByRole("dialog", { name: "Session language" })).not.toBeInTheDocument();
  await wait(200);
  expect(dialog).not.toBeInTheDocument();
  expect(composer).toHaveFocus();
  expect(sent()).toHaveLength(0);
  fireEvent.pointerEnter(button, { pointerType: "mouse" });
  await wait(150);
  fireEvent.click(button);
  const search = screen.getByRole("combobox", { name: "Search session languages" });
  expect(search).toHaveFocus();
  fireEvent.pointerLeave(button, { pointerType: "mouse" });
  await wait(300);
  expect(search).toHaveFocus();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(button).toHaveFocus();
  expect(button).toHaveTextContent("English");
  expect(sent()).toHaveLength(0);
});

it("keeps the confirmed selection until a matching acknowledgement, then shows the new language", async () => {
  const session = live(); const view = render(<LiveCallLanguage session={session} />);
  const button = await pick();
  expect(sent()).toHaveLength(1);
  const requestId = sent()[0].args.requestId as string;
  expect(sent()[0].args).toMatchObject({ language: "vi", requestId: expect.any(String) });
  expect(button).toHaveTextContent("English"); expect(button).toBeDisabled();
  expect(button).toHaveAccessibleDescription("English");
  expect(screen.getByRole("status")).toHaveTextContent("Changing to Vietnamese");
  view.rerender(<LiveCallLanguage session={{ ...session, languageResult: { requestId: "another-request", error: null, seq: 2 } }} />);
  expect(button).toBeDisabled();
  view.rerender(<LiveCallLanguage session={{ ...session, spokenLanguage: "vi", languageResult: { requestId, error: null, seq: 3 } }} />);
  await waitFor(() => expect(button).toBeEnabled());
  expect(button).toHaveTextContent("Tiếng Việt · Vietnamese");
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
});

it("shows a correlated rejection without claiming the requested language is active", async () => {
  const session = live(); const view = render(<LiveCallLanguage session={session} compact />);
  const button = await pick();
  view.rerender(<LiveCallLanguage session={{ ...session, languageResult: { requestId: sent()[0].args.requestId as string, error: "The recognition provider is unavailable. Try again.", seq: 2 } }} compact />);
  expect(await screen.findByRole("alert")).toHaveTextContent("recognition provider is unavailable");
  expect(button).toHaveTextContent("English"); expect(button).toBeEnabled();
});

it("handles native command failure and allows retry", async () => {
  ipc.handle("set_spoken_language", () => { throw new Error("Socket disconnected"); });
  render(<LiveCallLanguage session={live()} />);
  const button = await pick();
  expect(await screen.findByRole("alert")).toHaveTextContent("Socket disconnected");
  expect(button).toBeEnabled(); expect(button).toHaveTextContent("English");
});

it("clears pending after disconnect and accepts the authoritative resumed language", async () => {
  const session = live(); const view = render(<LiveCallLanguage session={session} />);
  const button = await pick();
  view.rerender(<LiveCallLanguage session={{ ...session, connection: { state: "reconnecting", attempt: 1, in_ms: 1000, close_code: null } }} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
  expect(button).toBeDisabled();
  view.rerender(<LiveCallLanguage session={{ ...session, spokenLanguage: "ar" }} />);
  await waitFor(() => expect(button).toBeEnabled());
  expect(button).toHaveTextContent("العربية · Arabic");
  expect(button.querySelector("bdi")).toHaveAttribute("dir", "rtl");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("opens the full bundled live catalog immediately without making an API request", async () => {
  render(<LiveCallLanguage session={live()} compact />);
  const button = screen.getByRole("button", { name: "Session language" });
  expect(button).toBeEnabled();
  await userEvent.click(button);
  expect(screen.getAllByRole("option")).toHaveLength(96);
  expect(ipc.apiCalls("GET")).toHaveLength(0);
  expect(sent()).toHaveLength(0);
});

it("does not enable changing against old gateways or while reconnecting", async () => {
  const session = live(); const view = render(<LiveCallLanguage session={{ ...session, languageSwitching: false }} />);
  expect(await screen.findByText("Update the server to change language during sessions.")).toBeVisible();
  expect(ipc.apiCalls("GET")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Session language" })).toBeDisabled();
  view.rerender(<LiveCallLanguage session={{ ...session, connection: { state: "connecting", attempt: 1 } }} />);
  expect(screen.getByRole("button", { name: "Session language" })).toBeDisabled();
  expect(sent()).toHaveLength(0);
});

it("times out honestly and still accepts a late correlated acknowledgement", async () => {
  const session = live(); const view = render(<LiveCallLanguage session={session} />);
  const button = screen.getByRole("button", { name: "Session language" });
  await waitFor(() => expect(button).toBeEnabled());
  vi.useFakeTimers();
  fireEvent.click(button); fireEvent.click(screen.getByRole("option", { name: "Tiếng Việt · Vietnamese" }));
  await act(async () => vi.advanceTimersByTime(30000));
  expect(screen.getByRole("alert")).toHaveTextContent("not confirmed"); expect(button).toHaveTextContent("English");
  view.rerender(<LiveCallLanguage session={{ ...session, spokenLanguage: "vi", languageResult: { requestId: sent()[0].args.requestId as string, error: null, seq: 8 } }} />);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument(); expect(button).toHaveTextContent("Vietnamese");
});
