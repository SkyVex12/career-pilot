import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MockInterviewCommand, MockInterviewSnapshot } from "./mockInterview";

// Only the workspace owns practice audio and server requests. The overlay gets an
// ephemeral view of the turn over the two native windows' shared app origin.
const CHANNEL = "copilot.practice-overlay";

type Message =
  | { type: "ready" }
  | { type: "snapshot"; snapshot: MockInterviewSnapshot | null }
  | { type: "command"; sessionId: string; questionId: string | null; command: MockInterviewCommand };

export function supportsPracticeOverlay() {
  return typeof BroadcastChannel !== "undefined";
}

function send(channel: BroadcastChannel, message: Message) {
  channel.postMessage(message);
}

export function usePracticeOverlayHost(snapshot: MockInterviewSnapshot | null, onCommand: (command: MockInterviewCommand) => void) {
  const channel = useRef<BroadcastChannel | null>(null);
  const latest = useRef({ snapshot, onCommand });
  useLayoutEffect(() => { latest.current = { snapshot, onCommand }; }, [snapshot, onCommand]);
  useLayoutEffect(() => {
    if (channel.current) send(channel.current, { type: "snapshot", snapshot });
  }, [snapshot]);

  useEffect(() => {
    if (!supportsPracticeOverlay()) return;
    const port = new BroadcastChannel(CHANNEL);
    channel.current = port;
    const publish = () => send(port, { type: "snapshot", snapshot: latest.current.snapshot });
    port.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data?.type === "ready") { publish(); return; }
      const current = latest.current;
      if (data?.type === "command" && current.snapshot && data.sessionId === current.snapshot.sessionId
          && data.questionId === current.snapshot.questionId) {
        current.onCommand(data.command);
      }
    };
    publish();
    const clear = () => send(port, { type: "snapshot", snapshot: null });
    window.addEventListener("pagehide", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      clear();
      channel.current = null;
      port.close();
    };
  }, []);
}

export function usePracticeOverlayClient() {
  const [snapshot, setSnapshot] = useState<MockInterviewSnapshot | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (!supportsPracticeOverlay()) return;
    const port = new BroadcastChannel(CHANNEL);
    channel.current = port;
    port.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data?.type === "snapshot") setSnapshot(data.snapshot);
    };
    // A reloaded overlay can attach in the middle of a turn. Subscribe before asking.
    send(port, { type: "ready" });
    return () => { channel.current = null; port.close(); };
  }, []);

  // Scope an action to the question the user actually saw, even if the host has advanced.
  const onCommand = useCallback((command: MockInterviewCommand) => {
    if (channel.current && snapshot) send(channel.current, {
      type: "command", sessionId: snapshot.sessionId, questionId: snapshot.questionId, command,
    });
  }, [snapshot]);
  return { snapshot, onCommand };
}
