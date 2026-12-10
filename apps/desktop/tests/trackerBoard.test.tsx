import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { TrackerBoard } from "../src/TrackerBoard";
import type { TrackerLayout } from "../src/api";
import { defaultTrackerPanels, type TrackerItem } from "../src/pairing";
import { dragTrackerCard } from "./dragTrackerCard";

type Props = ComponentProps<typeof TrackerBoard>;
const role: TrackerItem = { id: "m1", company: "Mallow", role: "Researcher", stage: "applied", resumeLabel: "", otherProfile: false };
const props: Props = { applications: [role], board: null, pending: new Set(),
  preferenceScope: "account-a/member", onOpen: vi.fn(), onMove: vi.fn(), onAdd: vi.fn(), actions: () => null };
const lane = (title: string) => screen.getByRole("region", { name: title });
const toggle = (title: string, folded = false) => screen.getByRole("button", { name: (folded ? "Expand " : "Collapse ") + title + " panel" });

it("paints the top of every large lane first and automatically exposes the entire opening response", () => {
  const rows = defaultTrackerPanels.flatMap(panel => Array.from({ length: 106 }, (_, i) => ({
    ...role, id: panel.id + i, stage: panel.on_enter_stage!, company: panel.title + " " + i,
  })));
  vi.useFakeTimers();
  try {
    const page = render(<TrackerBoard {...props} applications={rows} />);
    for (const panel of defaultTrackerPanels) {
      const cards = within(lane(panel.title)).getByRole("list");
      expect(within(cards).getByRole("button", { name: panel.title + " 0 Researcher" })).toBeVisible();
      expect(cards.querySelector(".tracker-paint-spacer")).toHaveAttribute("aria-hidden", "true");
    }
    expect(page.container.querySelectorAll(".tracker-open").length).toBeLessThan(rows.length);
    act(() => vi.advanceTimersByTime(64));
    expect(page.container.querySelectorAll(".tracker-open")).toHaveLength(rows.length);
    expect(page.container.querySelector(".tracker-paint-spacer")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("reveals offscreen rows on an early scroll and keeps subsequent pages immediately accessible", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...role, id: String(i), company: "Fixture " + i }));
  const page = render(<TrackerBoard {...props} applications={rows} />);
  const cards = within(lane("Applied")).getByRole("group", { name: "Applied cards" });
  expect(cards.querySelector(".tracker-paint-spacer")).toBeInTheDocument();
  fireEvent.scroll(cards);
  expect(within(cards).getByRole("button", { name: "Fixture 99 Researcher" })).toBeVisible();
  page.rerender(<TrackerBoard {...props} applications={[...rows, { ...role, id: "next", company: "Next page" }]} />);
  expect(within(cards).getByRole("button", { name: "Next page Researcher" })).toBeVisible();
  expect(cards.querySelector(".tracker-paint-spacer")).toBeNull();
});

it("keeps Add at the end of every open panel and exposes a compact rail with a live count", async () => {
  const add = vi.fn();
  const page = render(<TrackerBoard {...props} onAdd={add} />);
  const applied = lane("Applied");
  const group = within(applied).getByRole("group", { name: "Applied cards" });
  const footer = within(applied).getByRole("button", { name: "Add application to Applied" });
  expect(group.nextElementSibling).toBe(footer.closest("footer"));
  await userEvent.click(screen.getByRole("button", { name: "Add application to Rejected" }));
  expect(add).toHaveBeenCalledWith(defaultTrackerPanels[3]);
  await userEvent.click(toggle("Applied"));
  expect(toggle("Applied", true)).toHaveFocus();
  expect(toggle("Applied", true)).toHaveAttribute("aria-expanded", "false");
  expect(within(applied).queryByRole("button", { name: "Mallow Researcher" })).toBeNull();
  expect(within(applied).queryByRole("button", { name: /Add application/ })).toBeNull();
  page.rerender(<TrackerBoard {...props} applications={[role, { ...role, id: "m2" }]} onAdd={add} />);
  expect(within(applied).getByText("2")).toBeVisible();
  await userEvent.click(toggle("Applied", true));
  expect(toggle("Applied")).toHaveFocus();
  expect(within(applied).getAllByRole("button", { name: "Mallow Researcher" })).toHaveLength(2);
});

it("keeps collapsed IDs separate across workspaces and boards and forgets deleted panels", async () => {
  const board: TrackerLayout = { id: "board-x", lists: defaultTrackerPanels, version: 1 };
  const page = render(<TrackerBoard {...props} board={board} />);
  await userEvent.click(toggle("Applied"));
  page.rerender(<TrackerBoard {...props} board={board} preferenceScope="account-b/member" />);
  expect(toggle("Applied")).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(toggle("Offer"));
  page.rerender(<TrackerBoard {...props} board={{ ...board, id: "board-y" }} />);
  expect(toggle("Applied")).toBeVisible();
  expect(toggle("Offer")).toBeVisible();
  page.rerender(<TrackerBoard {...props} board={board} />);
  expect(toggle("Applied", true)).toBeVisible();
  expect(toggle("Offer")).toBeVisible();
  page.rerender(<TrackerBoard {...props} board={{ ...board, version: 2, lists: board.lists.slice(1) }} />);
  page.rerender(<TrackerBoard {...props} board={{ ...board, version: 3 }} />);
  expect(toggle("Applied")).toBeVisible();
});

it("uses Enter for details, Space for keyboard moves, and leaves both action buttons out of dragging", async () => {
  const open = vi.fn(), move = vi.fn(), interview = vi.fn(), mock = vi.fn();
  render(<TrackerBoard {...props} onOpen={open} onMove={move} actions={() => <>
    <button onClick={interview}>Start interview</button><button onClick={mock}>Mock interview</button></>} />);
  const card = screen.getByRole("button", { name: "Mallow Researcher" });
  expect(card).toHaveAccessibleDescription(/Enter to open.*Space to pick/);
  card.focus();
  await userEvent.keyboard("{Enter}");
  expect(open).toHaveBeenCalledOnce();
  await userEvent.keyboard(" {ArrowRight}{Enter}");
  expect(move).toHaveBeenCalledWith(role, defaultTrackerPanels[1]);
  expect(open).toHaveBeenCalledOnce();
  const start = screen.getByRole("button", { name: "Start interview" });
  dragTrackerCard(start, lane("Offer"), "touch");
  expect(move).toHaveBeenCalledTimes(1);
  await userEvent.click(start);
  await userEvent.click(screen.getByRole("button", { name: "Mock interview" }));
  expect(interview).toHaveBeenCalledOnce();
  expect(mock).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  dragTrackerCard(screen.getByRole("button", { name: "Mallow Researcher" }), lane("Offer"), "touch");
  expect(move).toHaveBeenCalledWith(role, defaultTrackerPanels[2]);
});

function MovingBoard() {
  const [row, setRow] = useState(role);
  return <TrackerBoard {...props} applications={[row]} onMove={(application, panel) => {
    setRow({ ...application, stage: panel.on_enter_stage ?? application.stage });
  }} />;
}

it("accepts pointer drops on a rail without opening it, and expands and refocuses after a keyboard drop", async () => {
  render(<MovingBoard />);
  await userEvent.click(toggle("Interview"));
  dragTrackerCard(screen.getByRole("button", { name: "Mallow Researcher" }), lane("Interview"));
  expect(toggle("Interview", true)).toBeVisible();
  expect(within(lane("Interview")).getByText("1")).toBeVisible();
  await userEvent.click(toggle("Interview", true));
  await userEvent.click(toggle("Offer"));
  const card = screen.getByRole("button", { name: "Mallow Researcher" });
  card.focus();
  await userEvent.keyboard(" {ArrowRight}{Escape}");
  expect(toggle("Offer", true)).toBeVisible();
  await userEvent.keyboard(" {ArrowRight} ");
  expect(toggle("Offer")).toHaveAttribute("aria-expanded", "true");
  expect(within(lane("Offer")).getByRole("button", { name: "Mallow Researcher" })).toHaveFocus();
});

it("keeps panel controls usable without preference storage or an extra board toolbar", async () => {
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error("unavailable"); });
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("unavailable"); });
  try {
    render(<TrackerBoard {...props} />);
    toggle("Applied").focus();
    await userEvent.keyboard("{Enter}");
    expect(toggle("Applied", true)).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(toggle("Applied")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Load more applications" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    const board = screen.getByRole("group", { name: "Application board" });
    expect(board.nextElementSibling).toBe(screen.getByRole("scrollbar"));
  } finally { get.mockRestore(); set.mockRestore(); }
});

it("prefetches before the end of the active panel and stops when the next page fills its buffer", () => {
  const more = vi.fn();
  const feeds = (cursor: string) => Object.fromEntries(["applied", "offer"].map(id => [id,
    { cursor, total: 6560, loading: false, complete: false, error: null }]));
  const page = render(<TrackerBoard {...props} feeds={feeds("next")} onApproachEnd={more} />);
  expect(toggle("Applied")).toHaveAccessibleDescription("6,560 applications");
  const cards = within(lane("Applied")).getByRole("group", { name: "Applied cards" });
  Object.defineProperties(cards, {
    clientHeight: { configurable: true, value: 300 },
    scrollHeight: { configurable: true, value: 1800 },
  });
  expect(more).not.toHaveBeenCalled();
  cards.scrollTop = 900;
  fireEvent.scroll(cards);
  expect(more).not.toHaveBeenCalled();
  cards.scrollTop = 1080;
  fireEvent.scroll(cards);
  expect(more.mock.calls).toEqual([["applied"]]);
  // The next panel page still leaves the reading position inside its prefetch buffer.
  page.rerender(<TrackerBoard {...props} feeds={feeds("later")} onApproachEnd={more} />);
  expect(more.mock.calls).toEqual([["applied"], ["applied"]]);
  Object.defineProperty(cards, "scrollHeight", { configurable: true, value: 3000 });
  page.rerender(<TrackerBoard {...props} feeds={feeds("last")} onApproachEnd={more} />);
  expect(more).toHaveBeenCalledTimes(2);
  const empty = within(lane("Offer")).getByRole("group", { name: "Offer cards" });
  fireEvent.wheel(empty, { deltaY: 60 });
  expect(more).toHaveBeenLastCalledWith("offer");
  fireEvent.click(toggle("Offer"));
  page.rerender(<TrackerBoard {...props} feeds={feeds("final")} onApproachEnd={more} />);
  expect(more).toHaveBeenCalledTimes(3);
  page.rerender(<TrackerBoard {...props} feeds={{ applied: { ...feeds("next").applied, loading: true } }} />);
  expect(within(cards).getByRole("status", { name: "Loading Applied applications" })).toBeVisible();
  expect(toggle("Applied")).toHaveAccessibleDescription("6,560 applications");
  page.rerender(<TrackerBoard {...props} feeds={{ applied: { ...feeds("next").applied, total: null } }} />);
  expect(toggle("Applied")).toHaveAccessibleDescription("Loading panel total");
  expect(toggle("Applied").querySelector(".tracker-count")).toHaveAttribute("data-pending", "true");
  expect(within(lane("Applied")).queryByRole("button", { name: /Scroll down|Back to top/ })).toBeNull();
});

it("keeps the bottom thumb proportional and synchronized with native scroll, keys, track paging and dragging", () => {
  render(<TrackerBoard {...props} />);
  const area = screen.getByRole("group", { name: "Application board" });
  const track = screen.getByRole("scrollbar", { name: "Scroll application panels" });
  const thumb = track.querySelector<HTMLElement>(".tracker-scrollbar-thumb")!;
  expect(track.getAttribute("aria-controls")).toBe(area.id);
  expect(track).toHaveAttribute("aria-disabled", "true");

  Object.defineProperties(area, { scrollWidth: { configurable: true, value: 900 }, clientWidth: { configurable: true, value: 300 } });
  Object.defineProperty(track, "clientWidth", { configurable: true, value: 300 });
  fireEvent.scroll(area);
  expect(thumb.style.width).toBe("100px");
  expect(track).toHaveAttribute("aria-disabled", "false");
  expect(screen.queryByRole("combobox")).toBeNull();

  function pointer(type: string, x: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    fireEvent(track, event);
  }
  pointer("pointerdown", 220);
  expect(area.scrollLeft).toBe(300);
  expect(track).toHaveAttribute("aria-valuenow", "50");
  expect(track).toHaveFocus();

  for (const [key, expected] of [["Home", 0], ["ArrowRight", 40], ["PageDown", 340], ["PageUp", 40], ["ArrowLeft", 0], ["End", 600]] as const) {
    fireEvent.keyDown(track, { key });
    expect(area.scrollLeft).toBe(expected);
  }
  fireEvent.wheel(track, { deltaX: -100 });
  expect(area.scrollLeft).toBe(500);
  fireEvent.wheel(track, { deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: -1 });
  expect(area.scrollLeft).toBe(484);
  area.scrollLeft = 150;
  fireEvent.scroll(area);
  expect(track).toHaveAttribute("aria-valuenow", "25");
  expect(thumb.style.transform).toBe("translateX(50px)");
  pointer("pointerdown", 70);
  pointer("pointermove", 220);
  expect(area.scrollLeft).toBe(600);
  expect(track).toHaveAttribute("aria-valuenow", "100");
  pointer("pointerup", 220);
  pointer("pointermove", 20);
  expect(area.scrollLeft).toBe(600);
});
