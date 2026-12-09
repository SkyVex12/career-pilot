import { useEffect, useState } from "react";
import { api, type AudioPreference, type DeviceInfo, type Settings } from "./api";
import { DeviceTest } from "./AudioCheck";
import { isMac } from "./platform";
import { Select, Switch, useToast } from "./ui";
import { AudioFailureBanner } from "./MacAudioPermissions";
import { Icon } from "./ui/Icon";

export function useDevices() {
  const [devices, setDevices] = useState<{ inputs: DeviceInfo[]; outputs: DeviceInfo[] } | null>(null);
  useEffect(() => {
    let request = 0;
    const refresh = () => {
      const id = ++request;
      void api.listDevices().then(next => {
        if (id === request) setDevices(next);
      }, () => {
        if (id === request) setDevices(previous => previous ?? { inputs: [], outputs: [] });
      });
    };
    refresh();
    navigator.mediaDevices?.addEventListener("devicechange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      request++;
      navigator.mediaDevices?.removeEventListener("devicechange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return devices;
}

/** Both setup and live calls apply a single audio preference through the native capture engine. */
export function DevicePickers({ settings, onSaved, running = false, microphoneOnly = false, layout = "stack", showEcho = false }: {
  settings: Settings;
  onSaved?: () => void;
  running?: boolean;
  microphoneOnly?: boolean;
  layout?: "stack" | "inline" | "overlay";
  showEcho?: boolean;
}) {
  const devices = useDevices();
  const toast = useToast();
  const outputLabel = isMac() ? "Playback output" : "Session audio from";
  const [mic, setMic] = useState(settings.mic_device);
  const [output, setOutput] = useState(settings.output_device);
  const [echo, setEcho] = useState(settings.echo_cancellation);
  const [saving, setSaving] = useState(false);
  const [capturesAudio, setCapturesAudio] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setMic(settings.mic_device), [settings.mic_device]);
  useEffect(() => setOutput(settings.output_device), [settings.output_device]);
  useEffect(() => setEcho(settings.echo_cancellation), [settings.echo_cancellation]);
  useEffect(() => {
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const checkCapture = async () => {
      try {
        const status = await api.liveStatus();
        if (!active) return;
        if (status?.captures_audio === null) retry = setTimeout(checkCapture, 250);
        else setCapturesAudio(status?.captures_audio ?? true);
      } catch {
        if (active) setCapturesAudio(true);
      }
    };
    setCapturesAudio(null);
    if (running) void checkCapture();
    return () => { active = false; clearTimeout(retry); };
  }, [running]);
  const disabled = saving || (running && capturesAudio !== true);
  const pick = async (preference: AudioPreference) => {
    setSaving(true);
    setError(null);
    try {
      await api.setAudioPreference(preference);
      if (preference.key === "echo_cancellation") setEcho(preference.value);
      else (preference.key === "mic_device" ? setMic : setOutput)(preference.value);
      onSaved?.();
      if (layout !== "overlay") toast({ tone: "success", text: running ? "Audio updated." : "Saved." });
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };
  const deviceField = (part: "mic" | "call", list: DeviceInfo[] | undefined, value: string | null, key: "mic_device" | "output_device", label: string) => {
    const deviceIcon = part === "mic" ? "mic" : "speaker";
    const select = <Select aria-label={label} title={layout === "overlay" ? label : undefined} value={value ?? ""} disabled={disabled} onChange={e => void pick({ key, value: e.target.value || null })}>
      <option value="">System default</option>
      {value && !list?.some(device => device.id === value) && <option value={value} disabled>{list ? "Selected device unavailable" : "Selected device"}</option>}
      {list?.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name}
          {d.is_default ? " (default)" : ""}
        </option>
      ))}
    </Select>;
    if (layout === "overlay") return <div className="ov-audio-device">
      <span title={label}><Icon name={deviceIcon} size={16} /></span>{select}
    </div>;
    const heading = <span className="ui-field-label rd-device-label"><Icon name={deviceIcon} size={15} /><span>{label}</span></span>;
    return <div className="ui-field">
      {running ? <>{heading}{select}</> : <DeviceTest part={part} micDevice={mic} outputDevice={output}
        disabled={saving} label={heading} stableLayout>{select}</DeviceTest>}
      {part === "call" && layout === "stack" && <p className="ui-field-hint">{isMac()
        ? <>Assistant audio and test tone.{!microphoneOnly && " Transcription captures system audio from all apps."}</>
        : "The speakers or headset the session plays on; captured in loopback."}</p>}
    </div>;
  };
  return (
    <div className={layout === "inline" ? "devices devices-inline" : "ui-stack devices"} aria-busy={saving}>
      {deviceField("mic", devices?.inputs, mic, "mic_device", "Microphone")}
      {deviceField("call", devices?.outputs, output, "output_device", outputLabel)}
      {showEcho && !microphoneOnly && <Switch label="Echo cancellation" hint="Removes the session's sound from the microphone. Needed without headphones." hintMode="tooltip" checked={echo} disabled={disabled} onChange={value => void pick({ key: "echo_cancellation", value })} />}
      {running && capturesAudio === false && <p className="ui-field-hint">This session does not capture audio on this computer.</p>}
      {saving && <span role="status" className={layout === "overlay" ? "ui-visually-hidden" : "ui-field-hint"}>{running ? "Updating live audio…" : "Saving audio settings…"}</span>}
      {error && <AudioFailureBanner message={error} onPermissionCleared={() => setError(null)} inlineWhenQuiet />}
    </div>
  );
}
