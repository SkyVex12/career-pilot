// A device row with its own Test button (Settings, Audio, and the Call screen before a call): the
// device's picker, Test beside it, and while it runs a level bar under the row, then the
// verdict. The Rust core does the work (audio_check, one part at a time).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, onAudioCheck, type AudioPart } from "./api";
import { type CheckState, meterFill, partLevel, partLine, partVerdict } from "./audiotest";
import { Button, Tooltip } from "./ui";
import { audioPermissionDetails, AudioPrivacyActions } from "./MacAudioPermissions";
import { isMac } from "./platform";
import { useAudioPermissionRecovery } from "./useAudioPermissionRecovery";

export function DeviceTest({
  part,
  micDevice,
  outputDevice,
  disabled,
  disabledNote,
  stableLayout = false,
  label,
  children,
}: {
  part: AudioPart;
  micDevice: string | null;
  outputDevice: string | null;
  disabled?: boolean;
  /** Said under the row while testing is not possible. */
  disabledNote?: string;
  /** Show feedback in the existing label row, without adding height while testing. */
  stableLayout?: boolean;
  label: ReactNode;
  /** The device's dropdown, or a label when the device is chosen elsewhere. */
  children: ReactNode;
}) {
  const [check, setCheck] = useState<CheckState>({ state: "idle" });
  const running = check.state === "running";
  const runningRef = useRef(false);
  const [pickerTried, setPickerTried] = useState(false);
  useEffect(() => {
    const off = onAudioCheck((meter) => {
      if (runningRef.current) setCheck({ state: "running", meter });
    });
    return () => {
      off.then((f) => f());
    };
  }, []);
  // A different device makes the last verdict stale.
  useEffect(() => {
    if (!runningRef.current) setCheck({ state: "idle" });
  }, [micDevice, outputDevice]);

  const run = async (chooseAudioSource = false) => {
    if (disabled || runningRef.current) return;
    runningRef.current = true;
    setPickerTried(chooseAudioSource);
    setCheck({ state: "running", meter: null });
    try {
      const result = await api.audioCheck(micDevice, outputDevice, part, chooseAudioSource);
      setCheck(audioPermissionDetails(partVerdict(part, result).message).cancelled ? { state: "idle" } : { state: "done", result });
    } catch (e) {
      setCheck(audioPermissionDetails(String(e)).cancelled ? { state: "idle" } : { state: "failed", message: String(e) });
    } finally {
      runningRef.current = false;
    }
  };
  const { text: line, kinds, canChooseAudioSource, pickerDenied } = audioPermissionDetails(partLine(part, check));
  const settingsOpened = useAudioPermissionRecovery(kinds, () => setCheck({ state: "idle" }));
  const ok = check.state === "done" ? partVerdict(part, check.result).ok : null;
  const tone = ok === true ? "is-ok" : ok === false || check.state === "failed" ? "is-bad" : "";
  const status = running ? (part === "mic" ? "Speak now" : "Listening…") : ok === true ? "Ready" : line ? "Check device" : null;
  return (
    <div className={`device-test${stableLayout ? " device-test-stable" : ""}`}>
      <div className="device-test-heading">
        {label}
        {stableLayout && status && <Tooltip content={line}><button type="button" className={`device-status ${tone}`} aria-label={`${part === "mic" ? "Microphone" : "Session audio"} test: ${status}`}>{ok === true ? "✓ " : ok === false || check.state === "failed" ? "! " : ""}{status}</button></Tooltip>}
      </div>
      <div className="device-row">
        <div className="device-control">{children}</div>
        <Button
          size="md"
          onClick={() => void run()}
          disabled={disabled}
          loading={running}
          title={part === "mic" ? "Speak for 3 seconds to check this microphone" : "Plays a short tone on this device to check the app hears it"}
        >
          {running ? "Testing…" : "Test"}
        </Button>
      </div>
      <div className={stableLayout ? "device-feedback" : "device-feedback-flow"}>
        {(running || stableLayout) && (
          <div className="device-meter" style={!running ? { visibility: "hidden" } : undefined} aria-hidden={!running} role="meter" aria-label={part === "mic" ? "Microphone level" : isMac() ? "System audio level" : "Session audio level"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(meterFill(partLevel(part, check.state === "running" ? check.meter : null)) * 100)}>
            <div className="device-meter-fill" style={{ width: `${Math.round(meterFill(partLevel(part, check.state === "running" ? check.meter : null)) * 100)}%` }} />
          </div>
        )}
        {(line || stableLayout) && (
          <p className={`device-verdict ${tone}${stableLayout ? " ui-visually-hidden" : ""}`} aria-live="polite" title={line || undefined}>
            <span aria-hidden="true">{ok === true ? "✓ " : ok === false || check.state === "failed" ? "✕ " : ""}</span>
            {line}
          </p>
        )}
      </div>
      <AudioPrivacyActions kinds={kinds} onSettingsOpened={settingsOpened} showRestoreHelp={pickerDenied}
        onChooseAudioSource={part === "call" && canChooseAudioSource && !pickerTried && !disabled ? () => void run(true) : undefined} />
      {disabled && disabledNote && <p className="ui-field-hint">{disabledNote}</p>}
    </div>
  );
}
