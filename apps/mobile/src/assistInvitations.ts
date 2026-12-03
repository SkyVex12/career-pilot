import { parseSeats, type AssistantSeat } from "./assistantState.ts";
import { withDeadline } from "./requestScope.ts";

export function requestKey(seat: AssistantSeat): string {
  return `${seat.seat_id}:${seat.status}`;
}

export function incomingRequests(
  seats: AssistantSeat[],
  dismissed: ReadonlySet<string>,
  joined: AssistantSeat | null,
  now = Date.now(),
): AssistantSeat[] {
  // The API returns oldest first. A new request should surface above earlier ones.
  return seats
    .filter(
      (seat) =>
        (seat.status === "admitted" || seat.status === "invited") &&
        seat.seat_id !== joined?.seat_id &&
        !dismissed.has(requestKey(seat)) &&
        (!seat.expires_at || Date.parse(seat.expires_at) > now),
    )
    .reverse();
}

export function assistSwitchWarning(
  inPerson: boolean,
  joined: AssistantSeat | null,
): string {
  return [
    inPerson &&
      "Leaving the in-person screen ends any phone session running there.",
    joined &&
      `You’ll leave the session you’re assisting with ${joined.host_name}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** One in-flight read for the foreground workspace, regardless of the current page. */
export function watchAssistSeats(
  read: (signal: AbortSignal) => Promise<unknown>,
  receive: (seats: AssistantSeat[]) => void,
  failed: (message: string) => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      const seats = parseSeats(
        await withDeadline(read, 15_000, controller.signal),
      );
      if (!controller.signal.aborted) receive(seats);
    } catch (error) {
      if (!controller.signal.aborted)
        failed(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(poll, 10_000);
    }
  }
  void poll();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
