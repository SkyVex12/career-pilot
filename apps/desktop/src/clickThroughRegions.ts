import { invoke } from "@tauri-apps/api/core";

// The native window passes pointer input through outside these visible surfaces.
// Menus are often portaled to document.body, outside their toolbar's DOM tree.
const surfaces = [
  ".workspace-card-header", ".session-commandbar", ".session-compact-ruby", ".ov-head", ".ov-toolbar",
  ".ov .ov-divider", ".ov:has(.ov-divider[data-pane-resizing])",
  ".workspace-menu[open] > .workspace-menu-panel", ".workspace-quick-settings", ".ov-menu",
  ".ui-select-menu", '[role="menu"]', '[role="dialog"]', '[role="alertdialog"]', "dialog[open]",
].join(",");

export function installClickThroughRegions() {
  let frame = 0;
  let disposed = false;
  let suspended = false;
  let reporting = false;
  let lastReport = "";
  const observed = new Set<Element>();
  const resize = new ResizeObserver(schedule);

  function schedule() {
    if (!frame && !disposed && !suspended) frame = requestAnimationFrame(measure);
  }

  function clear() {
    suspended = true;
    cancelAnimationFrame(frame);
    frame = 0;
    lastReport = "";
    void invoke("set_click_through_regions", {
      regions: [], viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    }).catch(() => {});
  }

  function resume() {
    suspended = false;
    schedule();
  }

  function measure() {
    frame = 0;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const elements = new Set(Array.from(document.querySelectorAll(surfaces)));
    const regions: { x: number; y: number; width: number; height: number }[] = [];
    for (const old of observed) {
      if (!elements.has(old)) { resize.unobserve(old); observed.delete(old); }
    }
    for (const element of elements) {
      if (!observed.has(element)) { resize.observe(element); observed.add(element); }
      if (element.closest("[hidden], [inert], [aria-hidden=true], [data-state=closed], [data-rd-open=false]")) continue;
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height || getComputedStyle(element).visibility !== "visible") continue;
      const x = Math.max(0, Math.floor(bounds.left)), y = Math.max(0, Math.floor(bounds.top));
      const right = Math.min(viewportWidth, Math.ceil(bounds.right)), bottom = Math.min(viewportHeight, Math.ceil(bounds.bottom));
      if (right > x && bottom > y) regions.push({ x, y, width: right - x, height: bottom - y });
      // A popover's CSS transform can move its hit target without triggering a resize.
      if (element.getAnimations().some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)) schedule();
    }
    const report = { regions, viewportWidth, viewportHeight };
    const key = JSON.stringify(report);
    if (reporting || key === lastReport) return;
    reporting = true;
    lastReport = key;
    void invoke("set_click_through_regions", report).catch(() => {
      // Older native hosts do not expose selective hit testing.
    }).finally(() => {
      reporting = false;
      // A panel can open, close or move while the previous update is in flight.
      schedule();
    });
  }

  const mutations = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target;
      if (record.type === "attributes" && target instanceof Element) {
        if (target.matches(surfaces) || [...observed].some(surface => target.contains(surface))) { schedule(); return; }
      } else {
        for (const node of Array.from(record.addedNodes).concat(Array.from(record.removedNodes))) {
          if (node instanceof Element && (node.matches(surfaces) || node.querySelector(surfaces))) { schedule(); return; }
        }
      }
    }
  });
  mutations.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["class", "style", "open", "hidden", "inert", "aria-hidden", "data-state", "data-rd-open", "data-shape", "data-mini", "data-pane-resizing"] });
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  window.addEventListener("pagehide", clear);
  window.addEventListener("pageshow", resume);
  document.addEventListener("toggle", schedule, true);
  schedule();
  return () => {
    disposed = true;
    cancelAnimationFrame(frame);
    mutations.disconnect();
    resize.disconnect();
    clear();
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    window.removeEventListener("pagehide", clear);
    window.removeEventListener("pageshow", resume);
    document.removeEventListener("toggle", schedule, true);
  };
}
