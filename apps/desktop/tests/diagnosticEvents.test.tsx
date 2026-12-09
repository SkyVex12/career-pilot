import { expect, it } from "vitest";
import { installUiDiagnostics } from "../src/diagnosticEvents";
import { ipc } from "./ipc";

it("journals an exception category and local source position without its message, filename or stack", () => {
  const stop = installUiDiagnostics();
  const event = new ErrorEvent("error", {
    message: "secret meeting", error: new TypeError("private transcript"),
    filename: location.origin + "/assets/sensitive-name.js?token=private", lineno: 37, colno: 8,
  });
  try {
    window.dispatchEvent(event);
    window.dispatchEvent(event);
    expect(ipc.calls.filter(({ cmd }) => cmd === "record_ui_diagnostic")).toEqual([{
      cmd: "record_ui_diagnostic", args: { kind: "window_error", exceptionClass: "TypeError", line: 37, column: 8 },
    }]);
  } finally { stop(); }
});

it("does not record payloads from rejected promises or normal cancellation", () => {
  const stop = installUiDiagnostics();
  function rejected(reason: unknown) {
    const event = new Event("unhandledrejection");
    Object.defineProperty(event, "reason", { value: reason });
    window.dispatchEvent(event);
  }
  try {
    rejected(new DOMException("cancelled", "AbortError"));
    rejected({ token: "secret", message: "private project" });
    expect(ipc.calls.map(c => c.args)).toEqual([{ kind: "unhandled_rejection", exceptionClass: "Other" }]);
    expect(ipc.calls.some(c => c.cmd === "send_support_report")).toBe(false);
  } finally { stop(); }
});
