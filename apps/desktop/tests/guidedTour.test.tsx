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
  expect(dialog).toHaveAccessibleDescription(/Step 1 of 3 Save a recording on this computer. Open the recording menu. Use the left and right arrow keys/);
  expect(dialog).toHaveAttribute("aria-modal", "true");
  const layer = dialog.parentElement!;
  expect(layer.parentElement).toBe(document.body);
  expect(page.container).not.toContainElement(dialog);
  expect(layer.querySelectorAll(".guided-tour-shade")).toHaveLength(4);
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

it("clips the ring to a scroll container, hides an offscreen target and follows it back on scroll", async () => {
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
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(opener).toHaveFocus();
  bounds.mockReturnValue(new DOMRect(30, 35, 150, 40));
  fireEvent.scroll(scroller);
  await waitFor(() => expect(screen.getByRole("dialog").parentElement!.style.getPropertyValue("--tour-height")).toBe("50px"));
  tour.rerender(<GuidedTour {...props} anchor={null} />);
  expect(document.querySelector(".guided-tour")).toBeNull();
});

it("routes keyboard navigation once, wraps focus inside the card, and restores the opener on exit", async () => {
  const { props, opener, page } = setup();
  const shortcut = vi.fn();
  const inert = document.createElement("div");
  inert.setAttribute("inert", "");
  document.body.append(inert);
  window.addEventListener("keydown", shortcut);
  const user = userEvent.setup();
  try {
    const tour = render(<GuidedTour {...props} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveFocus();
    expect(page.container).toHaveAttribute("inert");
    opener.focus();
    expect(dialog).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Skip tour" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    fireEvent.keyDown(dialog, { key: "ArrowRight", repeat: true });
    expect(props.onNext).toHaveBeenCalledTimes(1);
    expect(props.onBack).not.toHaveBeenCalled();
    tour.rerender(<GuidedTour {...props} current={3} />);
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(props.onSkip).toHaveBeenCalledOnce();
    expect(props.onNext).toHaveBeenCalledTimes(2);
    expect(shortcut).not.toHaveBeenCalled();
    const inserted = document.createElement("aside");
    try {
      await act(async () => { document.body.append(inserted); });
      expect(inserted).toHaveAttribute("inert");
      tour.unmount();
      expect(opener).toHaveFocus();
      expect(page.container).not.toHaveAttribute("inert");
      expect(inserted).not.toHaveAttribute("inert");
      expect(inert).toHaveAttribute("inert");
      fireEvent.keyDown(opener, { key: "ArrowRight" });
      expect(shortcut).toHaveBeenCalledOnce();
    } finally { inserted.remove(); }
  } finally {
    window.removeEventListener("keydown", shortcut);
    inert.remove();
  }
});

it("restores the original launcher after changing the anchor and route content between steps", async () => {
  const { props, opener } = setup();
  const tour = render(<GuidedTour {...props} />);
  const nextPage = render(<button>Interview Tracker</button>);
  const nextAnchor = nextPage.getByText("Interview Tracker");
  vi.spyOn(nextAnchor, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 250, 140, 32));
  tour.rerender(<GuidedTour {...props} anchor={null} current={2} />);
  tour.rerender(<GuidedTour {...props} anchor={nextAnchor} current={2} title="See interview stages" />);
  expect(screen.getByRole("dialog", { name: "See interview stages" })).toHaveFocus();
  tour.unmount();
  await waitFor(() => expect(opener).toHaveFocus());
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
  expect(screen.queryByText(/Use the left and right arrow keys/)).not.toBeInTheDocument();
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
