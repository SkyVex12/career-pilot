import { mockWindows } from "@tauri-apps/api/mocks";
import { expect, it } from "vitest";
import { ensureWindowFitsWorkArea } from "../src/windowMotion";
import { ipc } from "./ipc";

// A secondary display at 125% with its taskbar on the left. Every native coordinate is physical.
const display = {
  name: "Secondary", position: { x: -1600, y: -120 }, size: { width: 1600, height: 960 }, scaleFactor: 1.25,
  workArea: { position: { x: -1560, y: -120 }, size: { width: 1560, height: 960 } },
};

function overlayAt(x: number, y: number, width = 950, height = 775) {
  mockWindows("overlay");
  ipc.handle("plugin:window|current_monitor", () => display);
  ipc.handle("plugin:window|outer_position", () => ({ x, y }));
  ipc.handle("plugin:window|outer_size", () => ({ width, height }));
}

function writes() {
  return ipc.calls.filter(call => call.cmd === "plugin:window|set_position" || call.cmd === "plugin:window|set_size")
    .map(call => ({ command: call.cmd.split("|")[1], value: JSON.parse(JSON.stringify(call.args.value)).Physical }));
}

it.each([
  [-1400, 480, -1400, 65],
  [-1750, -250, -1560, -120],
  [-500, 480, -950, 65],
])("brings a partly visible session at (%s, %s) fully onto its display", async (x, y, fitX, fitY) => {
  overlayAt(x, y);
  await ensureWindowFitsWorkArea();
  expect(writes()).toEqual([{ command: "set_position", value: { x: fitX, y: fitY } }]);
});

it("leaves an already visible session where the user placed it", async () => {
  overlayAt(-951, 65);
  await ensureWindowFitsWorkArea();
  expect(writes()).toEqual([]);
});

it("shrinks just the oversized dimension and accounts for the native frame when setting the client size", async () => {
  overlayAt(-1400, 150, 950, 1200);
  ipc.handle("plugin:window|inner_size", () => ({ width: 944, height: 1190 }));
  await ensureWindowFitsWorkArea();
  expect(writes()).toEqual([
    { command: "set_size", value: { width: 944, height: 950 } },
    { command: "set_position", value: { x: -1400, y: -120 } },
  ]);
});

it("recovers to the primary display when the window's original display is gone", async () => {
  overlayAt(2400, 280);
  ipc.handle("plugin:window|current_monitor", () => null);
  ipc.handle("plugin:window|primary_monitor", () => display);
  await ensureWindowFitsWorkArea();
  expect(writes()).toEqual([{ command: "set_position", value: { x: -950, y: 65 } }]);
});

it.each(["is_maximized", "is_fullscreen"])("preserves a window managed by the OS (%s)", async state => {
  overlayAt(-1600, -120, 1600, 960);
  ipc.handle(`plugin:window|${state}`, () => true);
  await ensureWindowFitsWorkArea();
  expect(writes()).toEqual([]);
});
