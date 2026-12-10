/** The stored value is the user's swatch. Generated colors are specific to the visible theme. */
export const DEFAULT_ACCENT = "#f05a3c";
export const ACCENT_PRESETS = [
  { name: "Coral", color: DEFAULT_ACCENT },
  { name: "Amber", color: "#d59216" },
  { name: "Green", color: "#448a42" },
  { name: "Teal", color: "#17867c" },
  { name: "Blue", color: "#437ad2" },
  { name: "Violet", color: "#8764cd" },
  { name: "Rose", color: "#cc547e" },
] as const;

export function normalizeAccent(value: string | null | undefined): string | null {
  const hex = value?.trim().replace(/^#/, "").toLowerCase();
  if (!hex || !/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(hex)) return null;
  return "#" + (hex.length === 3 ? [...hex].map(digit => digit + digit).join("") : hex);
}

type RGB = readonly [number, number, number];
const BLACK: RGB = [0, 0, 0];
const WHITE: RGB = [255, 255, 255];

function rgb(hex: string): RGB {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function format(color: RGB) {
  return "#" + color.map(channel => channel.toString(16).padStart(2, "0")).join("");
}

function mix(from: RGB, to: RGB, amount: number): RGB {
  const channel = (i: number) => Math.round(from[i] + (to[i] - from[i]) * amount);
  return [channel(0), channel(1), channel(2)];
}

function luminance(color: RGB): number {
  const linear = color.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a: RGB, b: RGB) {
  const left = luminance(a) + 0.05;
  const right = luminance(b) + 0.05;
  return Math.max(left, right) / Math.min(left, right);
}

/** Find the smallest change toward black or white that passes each real control state. */
function adjust(source: RGB, toward: RGB, passes: (color: RGB) => boolean): RGB {
  if (passes(source)) return source;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 10; step++) {
    const mid = (low + high) / 2;
    if (passes(mix(source, toward, mid))) high = mid;
    else low = mid;
  }
  return mix(source, toward, high);
}

export function accentPalette(hex: string, theme: "light" | "dark") {
  const source = rgb(normalizeAccent(hex) ?? DEFAULT_ACCENT);
  const dark = theme === "dark";
  const toward = dark ? WHITE : BLACK;
  // The card and selected navigation row bound the neutral control surfaces in tokens.css.
  const surface = rgb(dark ? "#252525" : "#ffffff");
  const selected = rgb(dark ? "#363636" : "#e1e1e3");
  const soft = mix(surface, source, dark ? 0.15 : 0.12);
  const tinted = mix(selected, source, 0.13);
  const ink = adjust(source, toward, color =>
    [selected, soft, tinted].every(background => contrast(color, background) >= 4.6),
  );
  const onAction = dark ? rgb("#10100f") : WHITE;
  const action = adjust(source, toward, color =>
    contrast(color, selected) >= 3.1 && contrast(mix(color, onAction, 0.08), onAction) >= 4.6,
  );
  return {
    "--accent": format(ink),
    "--accent-hover": format(mix(ink, toward, 0.16)),
    "--accent-soft": format(soft),
    "--on-accent": format(onAction),
    "--action": format(action),
    "--action-hover": format(mix(action, toward, 0.14)),
    "--on-action": format(onAction),
    "--focus": format(ink),
    "--brand": format(ink),
    "--wordmark": format(ink),
    "--ov-fast": format(ink),
  };
}
