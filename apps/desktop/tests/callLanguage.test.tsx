import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CallLanguage } from "../src/CallLanguage";
import { ipc } from "./ipc";
import corpus from "../../../tests/fixtures/call_languages.json";

describe("profile call language", () => {
  it("opens Customize by default and respects collapsing it through preference updates", async () => {
    let finish!: (value: { spoken_language: string }) => void;
    ipc.api("GET", /^\/profile\/call-preferences$/, () => new Promise(resolve => { finish = resolve; }));
    const change = vi.fn();
    const view = render(<CallLanguage value="en" onChange={change} />);
    const disclosure = screen.getByText("Customize").closest("details")!;
    expect(disclosure).toHaveAttribute("open");
    await userEvent.click(screen.getByText("Customize"));
    expect(disclosure).not.toHaveAttribute("open");
    finish({ spoken_language: "en" });
    await waitFor(() => expect(change).toHaveBeenCalledWith("en"));
    view.rerender(<CallLanguage value="en" onChange={change} disabled />);
    expect(disclosure).not.toHaveAttribute("open");
    await userEvent.click(screen.getByText("Customize"));
    expect(disclosure).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "Language" })).toBeVisible();
  });

  it("loads the profile default and changes the call language without rewriting it", async () => {
    ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "es" }));
    ipc.api("PATCH", /^\/profile\/call-preferences$/, (_p, body) => body);
    const change = vi.fn(); const ready = vi.fn();
    const { container } = render(<CallLanguage value="es" onChange={change} onReady={ready} />);
    await waitFor(() => expect(change).toHaveBeenCalledWith("es"));
    expect(ready).toHaveBeenLastCalledWith(true);
    expect(container.querySelector("select")!.options).toHaveLength(96);
    expect(screen.queryByLabelText("Use as default")).not.toBeInTheDocument();
    fireEvent.change(container.querySelector("select")!, { target: { value: "en" } });
    expect(change).toHaveBeenLastCalledWith("en");
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  });
  it("does not silently replace an unavailable persisted language", async () => {
    ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "unavailable-id" }));
    const change = vi.fn(); const ready = vi.fn();
    render(<CallLanguage value="unavailable-id" onChange={change} onReady={ready} />);
    await waitFor(() => expect(change).toHaveBeenCalledWith("unavailable-id"));
    expect(ready).toHaveBeenLastCalledWith(false);
    expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  });
  it("ignores a prior profile's delayed preference after unmount", async () => {
    let resolve!: (value: { spoken_language: string }) => void;
    ipc.api("GET", /^\/profile\/call-preferences$/, () => new Promise(r => { resolve = r; }));
    const change = vi.fn(); const view = render(<CallLanguage value="en" onChange={change} />);
    await waitFor(() => expect(resolve).toBeDefined()); view.unmount(); resolve({ spoken_language: "es" });
    await Promise.resolve(); expect(change).not.toHaveBeenCalled();
  });
});

it("makes all languages available immediately and preserves a choice made before the preference arrives", async () => {
  let finish!: (pref: { spoken_language: string }) => void;
  ipc.api("GET", /^\/profile\/call-preferences$/, () => new Promise(resolve => { finish = resolve; }));
  const change = vi.fn();
  const { container } = render(<CallLanguage value="en" onChange={change} />);
  const picker = screen.getByRole("button", { name: "Language" });
  expect(picker).toBeEnabled();
  expect(container.querySelector("select")!.options).toHaveLength(96);
  expect(screen.queryByText(/loading languages/i)).not.toBeInTheDocument();
  await userEvent.click(picker);
  await userEvent.click(screen.getByRole("option", { name: "Tiếng Việt · Vietnamese" }));
  await act(async () => { finish({ spoken_language: "es" }); });
  expect(change.mock.calls).toEqual([["vi"]]);
  expect(ipc.apiCalls("GET").map(call => call.path)).toEqual(["/profile/call-preferences"]);
});

it("retains the bundled picker if the preference service is offline", async () => {
  ipc.api("GET", /^\/profile\/call-preferences$/, () => { throw "Offline"; });
  const change = vi.fn();
  render(<CallLanguage value="en" onChange={change} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load your saved language");
  await userEvent.click(screen.getByRole("button", { name: "Language" }));
  await userEvent.click(screen.getByRole("option", { name: "Español · Spanish" }));
  expect(change).toHaveBeenLastCalledWith("es");
});

it("renders the configured languages with native labels and isolated right-to-left text", async () => {
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "ar" }));
  const { container } = render(<CallLanguage value="ar" onChange={() => {}} />);
  await waitFor(() => expect(container.querySelector("select")!.options).toHaveLength(corpus.length));
  const picker = screen.getByRole("button", { name: "Language" });
  expect(picker).toHaveTextContent("العربية · Arabic");
  expect(picker.querySelector("bdi")).toHaveAttribute("dir", "rtl");
  expect(picker.querySelector("bdi")).toHaveAttribute("lang", "ar");
  fireEvent.click(picker);
  const option = screen.getByRole("option", { name: "العربية · Arabic" });
  expect(option.querySelector("bdi")).toHaveAttribute("dir", "rtl");
  expect(option.querySelector("bdi")).toHaveAttribute("lang", "ar");
});

it("searches a large catalog by English, native name and code, and changes only after selection", async () => {
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
  ipc.api("PATCH", /^\/profile\/call-preferences$/, (_p, body) => body);
  function Picker() {
    const [value, setValue] = useState("en");
    return <CallLanguage value={value} onChange={setValue} />;
  }
  render(<Picker />);
  const picker = screen.getByRole("button", { name: "Language" });
  await waitFor(() => expect(picker).toBeEnabled());
  await userEvent.click(picker);
  const search = screen.getByRole("combobox", { name: "Search languages" });
  expect(search).toHaveFocus();
  expect(screen.getAllByRole("option")).toHaveLength(96);
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(search).toHaveFocus();
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  await userEvent.type(search, "vietnam");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option")).toHaveTextContent("Tiếng Việt · Vietnamese");
  await userEvent.clear(search);
  await userEvent.type(search, "tieng viet");
  expect(screen.getByRole("option")).toHaveTextContent("Tiếng Việt · Vietnamese");
  await userEvent.clear(search);
  await userEvent.type(search, "العربية");
  expect(screen.getByRole("option")).toHaveTextContent("العربية · Arabic");
  await userEvent.clear(search);
  await userEvent.type(search, "zh-HK");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  expect(picker).toHaveTextContent("English");
  await userEvent.keyboard("{Enter}");
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
  expect(picker).toHaveFocus();
  expect(picker).toHaveTextContent("Chinese (Cantonese)");
  expect(screen.queryByRole("dialog", { name: "Language" })).not.toBeInTheDocument();
});

it("leaves the selection unchanged for an empty search and cancels cleanly with Escape", async () => {
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
  const change = vi.fn();
  render(<CallLanguage value="en" onChange={change} />);
  const picker = screen.getByRole("button", { name: "Language" });
  await waitFor(() => expect(picker).toBeEnabled());
  await userEvent.click(picker);
  await userEvent.type(screen.getByRole("combobox", { name: "Search languages" }), "not a language");
  expect(screen.getByRole("status")).toHaveTextContent("No matches");
  expect(screen.queryByRole("option")).not.toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Search languages" })).not.toHaveAttribute("aria-activedescendant");
  await userEvent.keyboard("{Enter}{Escape}");
  expect(change).toHaveBeenCalledTimes(1);
  expect(picker).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("combobox", { name: "Search languages" })).toHaveValue("");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(change).toHaveBeenLastCalledWith("es");
});

it("closes the searchable popup and continues to the next field with Tab", async () => {
  ipc.api("GET", /^\/profile\/call-preferences$/, () => ({ spoken_language: "en" }));
  render(<><CallLanguage value="en" onChange={() => {}} /><button>Next option</button></>);
  const picker = screen.getByRole("button", { name: "Language" });
  await waitFor(() => expect(picker).toBeEnabled());
  await userEvent.click(picker);
  await userEvent.tab();
  expect(screen.queryByRole("dialog", { name: "Language" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Next option" })).toHaveFocus();
});

it("keeps the supplied language on servers without saved preferences", async () => {
  const change = vi.fn();
  ipc.api("GET", /^\/profile\/call-preferences$/, () => { throw "Not found (HTTP 404)"; });
  const { container } = render(<CallLanguage value="en" onChange={change} />);
  await waitFor(() => expect(change).toHaveBeenCalledWith("en"));
  expect(container.querySelector("select")!.options).toHaveLength(96);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
