import { useEffect, useId, useState } from "react";
import { api, type AudioPrivacyKind, type MacAudioPermissions } from "./api";
import { isMac } from "./platform";
import { Banner, Button } from "./ui";
import { Icon } from "./ui/Icon";
import { NotificationOutlet } from "./ui/NotificationScope";
import { useAudioPermissionRecovery } from "./useAudioPermissionRecovery";

const panes = {
  microphone: { label: "Microphone settings", pane: "Microphone" },
  system_audio: { label: "System audio settings", pane: "Screen & System Audio Recording" },
} satisfies Record<AudioPrivacyKind, { label: string; pane: string }>;

/** Only a marker emitted by the native capture backend identifies a denied permission. */
export function audioPermissionDetails(message: string) {
  const kinds = new Set<AudioPrivacyKind>();
  // Older native builds also tagged their display-picker recovery on a real denial.
  const legacyPicker = /\bmacos_audio_picker:(?:system_audio|permission_failed)\b/.test(message);
  if (/\bmacos_audio_picker:permission_failed\b/.test(message)) kinds.add("system_audio");
  const plain = message
    .replace(/(?:audio device error:\s*)?\bmacos_audio_picker:\w+\b[:\t ]*/g, "")
    .replace(/(?:audio device error:\s*)?\bmacos_audio_permission:(microphone|system_audio)\b[:\t ]*/g, (_, kind: AudioPrivacyKind) => {
      kinds.add(kind);
      return "";
    }).trim();
  const systemDenied = kinds.has("system_audio");
  const text = legacyPicker && systemDenied ? "macOS declined call audio for CoRuby." : plain;
  return { text: kinds.size ? text.replace(/^Error:\s*/, "") : text, kinds: [...kinds], canUseMicrophoneOnly: systemDenied && !kinds.has("microphone") };
}

export function AudioPrivacyActions({ kinds, onSettingsOpened, onMicrophoneOnly }: {
  kinds: readonly AudioPrivacyKind[];
  onSettingsOpened?: (kind: AudioPrivacyKind) => void;
  onMicrophoneOnly?: () => void;
}) {
  const [error, setError] = useState("");
  const micHint = useId();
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
    {kinds.map(kind => <Button type="button" key={kind} size="sm"
      title={`System Settings → Privacy & Security → ${panes[kind].pane}`}
      onClick={() => void open(kind)}>{panes[kind].label}</Button>)}
    {onMicrophoneOnly && <Button size="sm" variant="link" aria-describedby={micHint} onClick={onMicrophoneOnly}>Use microphone only</Button>}
    {onMicrophoneOnly && <p id={micHint} className="ui-field-hint">Audio from other apps won’t be captured.</p>}
    {kinds.includes("system_audio") && <RestoreCallAudio />}
    {error && <p role="alert" className="ui-field-error">{error}</p>}
  </div>;
}

function RestoreCallAudio() {
  const [bundle, setBundle] = useState<MacAudioPermissions | null>(null);
  const path = bundle?.app_path;
  const temporaryCopy = bundle?.app_read_only === true || /\/AppTranslocation\/[a-f\d-]{36}\/d\//i.test(path ?? "");
  return <details className="audio-restore-help" onToggle={event => {
    if (event.currentTarget.open && !bundle) void api.getAudioPermissions().then(setBundle).catch(() => {});
  }}>
    <summary>Restore call audio</summary>
    {temporaryCopy
      ? <p>Quit CoRuby with ⌘Q. Copy the app to Applications, open it there, and enable the installed copy in recording settings.</p>
      : <>
        <p>Enable {path ? <code>{path}</code> : "the installed copy of Copilot Desktop"} in recording settings. Quit CoRuby with ⌘Q and reopen that copy.</p>
        <p>If it is already enabled and capture still fails, remove its entry and add the same app again.</p>
      </>}
  </details>;
}

export function AudioFailureBanner({ message, onPermissionCleared, onMicrophoneOnly, inlineWhenQuiet = false }: {
  onMicrophoneOnly?: () => void;
  message: string;
  onPermissionCleared: () => void;
  inlineWhenQuiet?: boolean;
}) {
  const { text, kinds, canUseMicrophoneOnly } = audioPermissionDetails(message);
  const settingsOpened = useAudioPermissionRecovery(kinds, onPermissionCleared);
  if (!kinds.length || !isMac()) return <Banner tone="danger" inlineWhenQuiet={inlineWhenQuiet}>{text}</Banner>;
  return <NotificationOutlet.Provider value={null}>
    <Banner tone="danger" className="audio-recovery-notice" inlineWhenQuiet
      action={<AudioPrivacyActions kinds={kinds} onSettingsOpened={settingsOpened}
        onMicrophoneOnly={canUseMicrophoneOnly ? onMicrophoneOnly : undefined} />}>{text}</Banner>
  </NotificationOutlet.Provider>;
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
