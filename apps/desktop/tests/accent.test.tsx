import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCENT_PRESETS, DEFAULT_ACCENT, accentPalette, normalizeAccent } from "../src/ui/accent";
import { ACCENT_KEY, THEME_KEY, applyTheme, loadAccent, setAccent, startTheme, useAccent, useTheme } from "../src/ui/theme";

function contrast(a: string, b: string) {
  const luminance = (hex: string) => {
    const [r, g, blue] = hex.slice(1).match(/../g)!.map(pair => {
      const channel = parseInt(pair, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.05 + 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  };
  const x = luminance(a);
  const y = luminance(b);
  return Math.max(x, y) / Math.min(x, y);
}

// Match CSS color-mix(in srgb, ...) for opaque active and tinted control backgrounds.
function mix(a: string, b: string, fraction: number) {
  const channels = [1, 3, 5].map(i => {
    const left = parseInt(a.slice(i, i + 2), 16);
    const right = parseInt(b.slice(i, i + 2), 16);
    return Math.round(left + (right - left) * fraction).toString(16).padStart(2, "0");
  });
  return "#" + channels.join("");
}

const root = document.documentElement;
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  setAccent(DEFAULT_ACCENT);
  delete root.dataset.window;
});

describe("custom desktop accents", () => {
  it("parses only RGB hex colors and restores the default for corrupt or unavailable storage", () => {
    expect(normalizeAccent(" #aB9 ")).toBe("#aabb99");
    expect(normalizeAccent("aABB99")).toBe("#aabb99");
    for (const invalid of ["#12", "#ff000080", "red", "url(https://example.com)", "", null]) {
      expect(normalizeAccent(invalid)).toBeNull();
    }
    expect(loadAccent({ getItem: () => "broken" })).toBe(DEFAULT_ACCENT);
    expect(loadAccent({ getItem() { throw new Error("unavailable"); } })).toBe(DEFAULT_ACCENT);
  });

  it.each(["light", "dark"] as const)("keeps text, focus and selected controls legible in the %s palette", theme => {
    const [canvas, card, rail, selected] = theme === "light"
      ? ["#ffffff", "#ffffff", "#efeff1", "#e1e1e3"]
      : ["#181818", "#252525", "#252525", "#363636"];
    for (const swatch of [...ACCENT_PRESETS.map(p => p.color), "#000000", "#ffffff",
      "#ffff00", "#00ff00", "#0000ff", "#777777", "#121414", "#f5eeee"]) {
      const colors = accentPalette(swatch, theme);
      for (const background of [canvas, card, rail, selected, colors["--accent-soft"], mix(selected, swatch, 0.13)]) {
        expect(contrast(colors["--accent"], background)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors["--accent-hover"], background)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors["--focus"], background)).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(colors["--action"], selected)).toBeGreaterThanOrEqual(3);
      const pressed = mix(colors["--action"], colors["--on-action"], 0.08);
      expect(contrast(colors["--on-action"], pressed)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colors["--on-action"], colors["--action"])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colors["--on-action"], colors["--action-hover"])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colors["--on-accent"], colors["--accent"])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(["main", "overlay", "suggestion"])("applies the saved accent on first render in the %s window", kind => {
    root.dataset.window = kind;
    localStorage.setItem(ACCENT_KEY, "#0ad");
    localStorage.setItem(THEME_KEY, "dark");
    const stop = startTheme();
    try {
      expect(root.dataset.theme).toBe("dark");
      expect(root.style.getPropertyValue("--action")).toBe(accentPalette("#00aadd", "dark")["--action"]);
      expect(root.style.getPropertyValue("--ov-fast")).toBe(root.style.getPropertyValue("--accent"));
      expect(root.style.getPropertyValue("--danger")).toBe("");
    } finally { stop(); }
  });

  it("updates every mounted consumer, follows cross-window changes, and restores stylesheet defaults", () => {
    const stop = startTheme();
    try {
      const left = renderHook(useAccent);
      const right = renderHook(useAccent);
      act(() => left.result.current[1]("#13c"));
      expect(right.result.current[0]).toBe("#1133cc");
      expect(localStorage.getItem(ACCENT_KEY)).toBe("#1133cc");

      act(() => {
        localStorage.setItem(ACCENT_KEY, "#714ac2");
        window.dispatchEvent(new StorageEvent("storage", { key: ACCENT_KEY, storageArea: localStorage }));
      });
      expect(left.result.current[0]).toBe("#714ac2");
      expect(root.style.getPropertyValue("--accent")).toBe(accentPalette("#714ac2", "light")["--accent"]);

      act(() => right.result.current[1]("#oops"));
      expect(left.result.current[0]).toBe("#714ac2");
      act(() => right.result.current[1](DEFAULT_ACCENT));
      expect(localStorage.getItem(ACCENT_KEY)).toBeNull();
      expect(root.style.getPropertyValue("--accent")).toBe("");
      expect(root.style.getPropertyValue("--wordmark")).toBe("");
      expect(left.result.current[0]).toBe(DEFAULT_ACCENT);
    } finally { stop(); }
  });

  it("derives fresh tones as the OS or explicit theme changes, retaining the selected swatch", () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.spyOn(window, "matchMedia").mockImplementation(() => media as unknown as MediaQueryList);
    localStorage.setItem(ACCENT_KEY, "#0066ff");
    const stop = startTheme();
    try {
      const theme = renderHook(useTheme);
      const light = root.style.getPropertyValue("--accent");
      media.matches = true;
      media.dispatchEvent(new Event("change"));
      expect(root.dataset.theme).toBe("dark");
      expect(root.style.getPropertyValue("--accent")).not.toBe(light);
      act(() => theme.result.current[1]("light"));
      expect(root.style.getPropertyValue("--accent")).toBe(light);
      expect(localStorage.getItem(ACCENT_KEY)).toBe("#0066ff");
      act(() => {
        localStorage.clear();
        window.dispatchEvent(new StorageEvent("storage", { key: null }));
      });
      expect(root.dataset.theme).toBe("dark");
      expect(root.style.getPropertyValue("--accent")).toBe("");
    } finally { stop(); }
  });

  it("retains the selected swatch through theme changes when storage rejects a write", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    const pref = renderHook(useAccent);
    act(() => pref.result.current[1]("#12f"));
    expect(pref.result.current[0]).toBe("#1122ff");
    applyTheme("dark");
    expect(root.style.getPropertyValue("--accent")).toBe(accentPalette("#1122ff", "dark")["--accent"]);
  });
});
