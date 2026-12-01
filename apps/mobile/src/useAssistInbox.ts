import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Api } from "./api";
import type { AssistantSeat } from "./assistantState";
import {
  incomingRequests,
  requestKey,
  watchAssistSeats,
} from "./assistInvitations";
import { withDeadline } from "./requestScope";

export function useAssistInbox(api: Api, foreground: boolean) {
  const [seats, setSeats] = useState<AssistantSeat[]>([]);
  const [joined, setJoined] = useState<AssistantSeat | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [answerError, setAnswerError] = useState<{
    seatId: string;
    message: string;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const profile = api.profile;
  const action = useRef<AbortController | null>(null);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => () => action.current?.abort(), [api, profile]);
  useEffect(() => {
    if (!foreground) {
      setSeats([]);
      return;
    }
    if (busy) return;
    return watchAssistSeats(
      (signal) =>
        api.request("/seats", undefined, "GET", true, signal, true, profile),
      (next) => {
        setSeats(next);
        setReadError("");
        setAnswerError((old) =>
          old &&
          next.some(
            (seat) => seat.seat_id === old.seatId && seat.status === "invited",
          )
            ? old
            : null,
        );
        setDismissed((old) => {
          if (!old.size) return old;
          const remaining = new Set(
            next.map(requestKey).filter((key) => old.has(key)),
          );
          return remaining.size === old.size ? old : remaining;
        });
      },
      setReadError,
    );
  }, [api, profile, foreground, revision, busy]);

  function dismiss(seat: AssistantSeat) {
    setDismissed((old) => new Set(old).add(requestKey(seat)));
    setAnswerError(null);
  }
  function join(seat: AssistantSeat) {
    dismiss(seat);
    setJoined(seat);
  }
  async function answer(seat: AssistantSeat, choice: "accept" | "decline") {
    if (action.current || seat.status !== "invited") return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(true);
    setAnswerError(null);
    try {
      await withDeadline(
        (signal) =>
          api.request(
            `/seats/${encodeURIComponent(seat.seat_id)}/${choice}`,
            {},
            "POST",
            true,
            signal,
            true,
            profile,
          ),
        15_000,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setSeats((old) =>
          choice === "decline"
            ? old.filter((item) => item.seat_id !== seat.seat_id)
            : old.map((item) =>
                item.seat_id === seat.seat_id
                  ? { ...item, status: "accepted" }
                  : item,
              ),
        );
      }
    } catch (cause) {
      if (!controller.signal.aborted)
        setAnswerError({
          seatId: seat.seat_id,
          message: cause instanceof Error ? cause.message : String(cause),
        });
    } finally {
      action.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return {
    seats,
    joined,
    requests: incomingRequests(seats, dismissed, joined),
    busy,
    error: answerError?.message || readError,
    foreground,
    refresh,
    dismiss,
    join,
    leave: () => setJoined(null),
    answer,
  };
}

export const AssistInbox = createContext<
  (ReturnType<typeof useAssistInbox> & { banner: ReactNode }) | null
>(null);

/** Native sheets cover the workspace. Mirror its notice, and close the sheet only
 * when the user actually joins another call, including through a nested picker. */
export function AssistRequestOutlet({ onJoin }: { onJoin: () => void }) {
  const inbox = useContext(AssistInbox);
  const joinedId = inbox?.joined?.seat_id;
  const previous = useRef(joinedId);
  useEffect(() => {
    const switched = joinedId && previous.current !== joinedId;
    previous.current = joinedId;
    if (switched) onJoin();
  }, [joinedId, onJoin]);
  return inbox?.banner ?? null;
}
