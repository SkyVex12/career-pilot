export function speakerNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

export function remoteSpeakerLabel(value: unknown, fallback: string): string {
  const id = speakerNumber(value);
  return id === undefined ? fallback : `Speaker ${id}`;
}
