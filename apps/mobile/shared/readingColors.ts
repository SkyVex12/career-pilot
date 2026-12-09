export const READING_COLORS = [["theme", "Theme"], ["blue", "Blue"], ["green", "Green"], ["amber", "Amber"]] as const;
export type ReadingColor = typeof READING_COLORS[number][0];

export function readingColor(value: unknown): ReadingColor {
  return READING_COLORS.find(([color]) => color === value)?.[0] ?? "theme";
}
