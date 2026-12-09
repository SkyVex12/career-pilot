import { useEffect, useState } from "react";
import { api, type AudioPrivacyKind, type MacAudioPermissions } from "./api";
import { isMac } from "./platform";
import { Banner, Button } from "./ui";
import { Icon } from "./ui/Icon";
import { useAudioPermissionRecovery } from "./useAudioPermissionRecovery";

const panes = {
  microphone: { label: "Microphone settings", pane: "Microphone" },
  system_audio: { label: "System audio settings", pane: "Screen & System Audio Recording" },
} satisfies Record<AudioPrivacyKind, { label: string; pane: string }>;

/** Only a marker emitted by the native capture backend identifies a denied permission. */
export function audioPermissionDetails(message: string) {
  const kinds = new Set<AudioPrivacyKind>();
  const picker = /\bmacos_audio_picker:system_audio\b/.test(message);
  const cancelled = /\bmacos_audio_picker:cancelled\b/.test(message);
  const text = message.replace(/\bmacos_audio_picker:(?:system_audio|cancelled)\b[:\t ]*/g, "").replace(/(?:audio device error:\s*)?\bmacos_audio_permission:(microphone|system_audio)\b[:\t ]*/g, (_, kind: AudioPrivacyKind) => {
    kinds.add(kind);
    return "";
  }).trim();
  return { text, kinds: [...kinds], canChooseAudioSource: picker && kinds.has("system_audio"), cancelled };
}

export function AudioPrivacyActions({ kinds, onSettingsOpened, onChooseAudioSource }: {
  onChooseAudioSource?: () => void;
  kinds: readonly AudioPrivacyKind[];
  onSettingsOpened?: (kind: AudioPrivacyKind) => void;
}) {
  const [error, setError] = useState("");
  if (!kinds.length || !isMac()) return null;
  async function open(kind: AudioPrivacyKind) {
    setError("");
    try {
      await api.openAudioPrivacySettings(kind);
      onSettingsOpened?.(kind);
    } catch {
      setError(`Open System Settings → Privacy & Security → ${panes[kind].pane}.`);
    }
  }
  return <div className="audio-privacy-actions">
    {onChooseAudioSource && <Button size="sm" title="Choose a display to capture its audio"
      onClick={onChooseAudioSource}>Choose display…</Button>}
    {kinds.map(kind => <Button type="button" key={kind} size="sm" variant="link"
      title={`System Settings → Privacy & Security → ${panes[kind].pane}`}
      onClick={() => void open(kind)}>{panes[kind].label}</Button>)}
    {error && <p role="alert" className="ui-field-error">{error}</p>}
  </div>;
}

export function AudioFailureBanner({ message, onPermissionCleared, onChooseAudioSource, inlineWhenQuiet = false }: {
  onChooseAudioSource?: () => void;
  message: string;
  onPermissionCleared: () => void;
  inlineWhenQuiet?: boolean;
}) {
  const { text, kinds, canChooseAudioSource } = audioPermissionDetails(message);
  const settingsOpened = useAudioPermissionRecovery(kinds, onPermissionCleared);
  return <Banner tone="danger" inlineWhenQuiet={inlineWhenQuiet}
    action={kinds.length ? <AudioPrivacyActions kinds={kinds} onSettingsOpened={settingsOpened}
      onChooseAudioSource={canChooseAudioSource ? onChooseAudioSource : undefined} /> : undefined}>{text}</Banner>;
}

export function MacAudioAccessHint({ active = true }: { active?: boolean }) {
  const [permissions, setPermissions] = useState<MacAudioPermissions | null>(null);
  useEffect(() => {
    if (!active || !isMac()) {
      setPermissions(null);
      return;
    }
    let generation = 0;
    function refresh() {
      const check = ++generation;
      api.getAudioPermissions().then(
        value => { if (check === generation) setPermissions(value); },
        () => { if (check === generation) setPermissions(null); },
      );
    }
    refresh();
    window.addEventListener("focus", refresh);
    return () => { generation++; window.removeEventListener("focus", refresh); };
  }, [active]);

  if (!active || !permissions) return null;
  const mic = permissions.microphone;
  // A screen preflight can be unknown even when macOS permits audio-only recording.
  // Offer system-audio settings only after an actual capture denial.
  if (mic !== "denied" && mic !== "restricted") return null;
  return <aside className="audio-access-notice" aria-label="macOS audio access">
    <Icon name="mic" size={15} />
    <div>
      <strong>{mic === "denied" ? "Microphone access needed" : "Microphone restricted"}</strong>
      {mic === "denied"
        ? <AudioPrivacyActions kinds={["microphone"]} />
        : <p>Your Mac administrator controls microphone access.</p>}
    </div>
  </aside>;
}
