import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { GuidedTour, type GuidedTourProps } from "../src/ui/GuidedTour";

function setup() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("guided-tour-card")) return new DOMRect(0, 0, Math.min(window.innerHeight <= 320 ? 388 : 352, window.innerWidth - (window.innerHeight <= 320 ? 12 : 24)), 190);
    return original.call(this);
  });
  const page = render(<main><button>Start tour</button><div data-testid="scroll"><button>Record session</button></div></main>);
  const opener = screen.getByRole("button", { name: "Start tour" });
  const anchor = screen.getByRole("button", { name: "Record session" });
  const bounds = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 55, 180, 44));
  opener.focus();
  const props: GuidedTourProps = { anchor, section: "Calls", title: "Record a call", body: "Save a recording on this computer.",
    hint: "Open the recording menu.", current: 1, total: 3, placement: "right", onNext: vi.fn(), onBack: vi.fn(), onSkip: vi.fn() };
  return { page, props, bounds, opener, anchor };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("spotlights the mounted control with a body portal and a labelled, anchored card", () => {
  const { props, page } = setup();
  render(<GuidedTour {...props} />);
  const dialog = screen.getByRole("dialog", { name: "Record a call" });
  expect(dialog).toHaveAccessibleDescription(/Step 1 of 3 Save a recording on this computer. Open the recording menu. When the tour is focused, use the left and right arrow keys/);
  expect(dialog).not.toHaveAttribute("aria-modal", "true");
  const layer = dialog.parentElement!;
  expect(layer.parentElement).toBe(document.body);
  expect(page.container).not.toContainElement(dialog);
  expect(layer.querySelector(".guided-tour-ring")).toBeInTheDocument();
  expect(layer.dataset.side).toBe("right");
  expect(layer.style.getPropertyValue("--tour-left")).toBe("25px");
  expect(layer.style.getPropertyValue("--tour-width")).toBe("190px");
  expect(layer.style.getPropertyValue("--tour-card-x")).toBe("229px");
  expect(layer).toHaveAttribute("data-arrow");
  expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
});

it("keeps the card inside a narrow viewport and flips a placement when that side is blocked", () => {
  vi.stubGlobal("innerWidth", 375);
  vi.stubGlobal("innerHeight", 380);
  const { props, bounds } = setup();
  bounds.mockReturnValue(new DOMRect(295, 315, 70, 40));
  render(<GuidedTour {...props} placement="bottom" />);
  const layer = screen.getByRole("dialog").parentElement!;
  expect(layer.dataset.side).toBe("top");
  expect(layer.style.getPropertyValue("--tour-card-width")).toBe("351px");
  expect(layer.style.getPropertyValue("--tour-card-x")).toBe("12px");
  expect(layer.style.getPropertyValue("--tour-card-y")).toBe("106px");
});

it("clips the ring to a scroll container and keeps the guide available when the user scrolls past its target", async () => {
  const { props, bounds, opener } = setup();
  const scroller = screen.getByTestId("scroll");
  scroller.style.overflowY = "auto";
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 400, 100));
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 100 });
  bounds.mockReturnValue(new DOMRect(30, 95, 150, 100));
  const tour = render(<GuidedTour {...props} />);
  expect(screen.getByRole("dialog").parentElement!.style.getPropertyValue("--tour-height")).toBe("30px");
  bounds.mockReturnValue(new DOMRect(30, 160, 150, 100));
  fireEvent.scroll(scroller);
  await waitFor(() => expect(screen.getByRole("dialog").parentElement!).toHaveAttribute("data-offscreen"));
  expect(opener).toHaveFocus();
  bounds.mockReturnValue(new DOMRect(30, 35, 150, 40));
  fireEvent.scroll(scroller);
  await waitFor(() => expect(screen.getByRole("dialog").parentElement!.style.getPropertyValue("--tour-height")).toBe("50px"));
  tour.rerender(<GuidedTour {...props} anchor={null} />);
  expect(screen.getByRole("dialog").parentElement!).toHaveAttribute("data-ready");
});

it("keeps workspace controls interactive and handles navigation keys only inside the guide", async () => {
  const { props, opener, page, anchor } = setup();
  const shortcut = vi.fn();
  window.addEventListener("keydown", shortcut);
  const user = userEvent.setup();
  try {
    const tour = render(<GuidedTour {...props} />);
    const dialog = screen.getByRole("dialog");
    expect(opener).toHaveFocus();
    expect(page.container).not.toHaveAttribute("inert");
    await user.click(anchor);
    expect(anchor).toHaveFocus();
    fireEvent.keyDown(anchor, { key: "ArrowRight" });
    fireEvent.keyDown(anchor, { key: "Escape" });
    expect(shortcut).toHaveBeenCalledTimes(2);
    expect(props.onSkip).not.toHaveBeenCalled();
    expect(props.onNext).not.toHaveBeenCalled();
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    fireEvent.keyDown(dialog, { key: "ArrowRight", repeat: true });
    expect(props.onNext).toHaveBeenCalledOnce();
    tour.rerender(<GuidedTour {...props} current={3} />);
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(props.onSkip).toHaveBeenCalledOnce();
    expect(shortcut).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Finish" }));
    await user.tab();
    expect(dialog).not.toContainElement(document.activeElement as HTMLElement);
  } finally { window.removeEventListener("keydown", shortcut); }
});

it("retains the same card and ring while an asynchronous page changes its target without moving user focus", () => {
  const { props, opener } = setup();
  const tour = render(<GuidedTour {...props} />);
  const first = screen.getByRole("dialog");
  const layer = first.parentElement!, ring = layer.querySelector(".guided-tour-ring");
  const nextPage = render(<button>Tracker</button>);
  const nextAnchor = nextPage.getByText("Tracker");
  vi.spyOn(nextAnchor, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 250, 140, 32));
  tour.rerender(<GuidedTour {...props} anchor={null} current={2} />);
  expect(screen.getByRole("dialog")).toBe(first);
  expect(layer).toHaveAttribute("data-ready");
  tour.rerender(<GuidedTour {...props} anchor={nextAnchor} current={2} title="See interview stages" />);
  expect(screen.getByRole("dialog", { name: "See interview stages" })).toBe(first);
  expect(layer.querySelector(".guided-tour-ring")).toBe(ring);
  expect(layer.style.getPropertyValue("--tour-top")).toBe("245px");
  expect(opener).toHaveFocus();
});

it("minimizes to give page controls room, expands on request and yields to an actual dialog", async () => {
  const { props, anchor } = setup();
  const user = userEvent.setup();
  const tour = render(<GuidedTour {...props} focusOnStart />);
  expect(screen.getByRole("dialog")).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Minimize tour" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  const restore = screen.getByRole("button", { name: "Expand tour" });
  await user.click(anchor);
  expect(anchor).toHaveFocus();
  await user.click(restore);
  await waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());
  tour.rerender(<GuidedTour {...props} paused />);
  expect(screen.queryByRole("dialog")).toBeNull();
  anchor.focus();
  tour.rerender(<GuidedTour {...props} />);
  expect(anchor).toHaveFocus();
});

it("keeps the highlighted choices exposed at the compact desktop minimum", () => {
  vi.stubGlobal("innerWidth", 400);
  vi.stubGlobal("innerHeight", 240);
  const { props, bounds } = setup();
  bounds.mockReturnValue(new DOMRect(20, 100, 360, 38));
  render(<GuidedTour {...props} current={2} placement="bottom" />);
  const layer = screen.getByRole("dialog").parentElement!;
  const value = (name: string) => parseFloat(layer.style.getPropertyValue("--tour-" + name));
  expect(value("card-y")).toBeGreaterThanOrEqual(value("top") + value("height"));
  expect(value("card-y") + value("card-height")).toBeLessThanOrEqual(240);
  expect(value("card-width")).toBe(388);
  expect(screen.queryByText(/use the left and right arrow keys/i)).not.toBeInTheDocument();
});

it("keeps compact controls above a workspace notification and narrows an oversized group to its visible action", () => {
  vi.stubGlobal("innerWidth", 400);
  vi.stubGlobal("innerHeight", 240);
  const { props, anchor } = setup();
  const group = screen.getByTestId("scroll");
  vi.spyOn(group, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 16, 368, 208));
  vi.mocked(anchor.getBoundingClientRect).mockReturnValue(new DOMRect(20, 14, 68, 30));
  const notice = render(<div className="ui-floating-notice">Calendar reminders unavailable</div>).getByText("Calendar reminders unavailable");
  vi.spyOn(notice, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 138, 368, 86));
  render(<GuidedTour {...props} anchor={group} placement="bottom" />);
  const layer = screen.getByRole("dialog").parentElement!;
  const value = (name: string) => parseFloat(layer.style.getPropertyValue("--tour-" + name));
  expect(value("width")).toBe(78);
  expect(value("card-y")).toBeGreaterThan(value("top") + value("height"));
  expect(value("card-y") + value("card-height")).toBeLessThanOrEqual(138);
});

it("reveals an already tracked target when asynchronous page content displaces it", async () => {
  const { props, anchor, bounds } = setup();
  vi.spyOn(anchor, "getClientRects").mockReturnValue([new DOMRect(0, 1000, 100, 30)] as unknown as DOMRectList);
  const reveal = vi.spyOn(anchor, "scrollIntoView").mockImplementation(() => {
    bounds.mockReturnValue(new DOMRect(30, 90, 150, 40));
  });
  render(<GuidedTour {...props} />);
  bounds.mockReturnValue(new DOMRect(30, 1200, 150, 40));
  await act(async () => { screen.getByTestId("scroll").prepend(document.createElement("p")); });
  await waitFor(() => expect(reveal).toHaveBeenCalledWith({ block: "center", inline: "nearest", behavior: "instant" }));
  expect(screen.getByRole("dialog").parentElement!.style.getPropertyValue("--tour-top")).toBe("85px");
});
