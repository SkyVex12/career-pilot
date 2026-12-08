import { useEffect, useState } from "react";
import { api, type AudioPrivacyKind, type MacAudioPermissions } from "./api";
import { isMac } from "./platform";
import { Banner, Button } from "./ui";

const panes = {
  microphone: "Microphone",
  system_audio: "Screen & System Audio Recording",
} satisfies Record<AudioPrivacyKind, string>;

/** Only a marker emitted by the native capture backend identifies a denied permission. */
export function audioPermissionDetails(message: string) {
  const kinds = new Set<AudioPrivacyKind>();
  const text = message.replace(/\bmacos_audio_permission:(microphone|system_audio)\b[:\t ]*/g, (_, kind: AudioPrivacyKind) => {
    kinds.add(kind);
    return "";
  }).trim();
  return { text, kinds: [...kinds] };
}

export function AudioPrivacyActions({ kinds }: { kinds: readonly AudioPrivacyKind[] }) {
  const [error, setError] = useState("");
  if (!kinds.length || !isMac()) return null;
  async function open(kind: AudioPrivacyKind) {
    setError("");
    try {
      await api.openAudioPrivacySettings(kind);
    } catch {
      setError(`Open System Settings → Privacy & Security → ${panes[kind]}.`);
    }
  }
  return <div className="ui-stack-tight">
    <div className="ui-row-inline">
      {kinds.map(kind => <Button type="button" key={kind} size="sm" onClick={() => void open(kind)}>Open {panes[kind]} settings</Button>)}
    </div>
    {error && <p role="alert" className="ui-field-error">{error}</p>}
  </div>;
}

export function AudioFailureBanner({ message, inlineWhenQuiet = false }: { message: string; inlineWhenQuiet?: boolean }) {
  const { text, kinds } = audioPermissionDetails(message);
  return <Banner tone="danger" inlineWhenQuiet={inlineWhenQuiet}
    action={kinds.length ? <AudioPrivacyActions kinds={kinds} /> : undefined}>{text}</Banner>;
}

export function MacAudioAccessHint({ active = true }: { active?: boolean }) {
  const [permissions, setPermissions] = useState<MacAudioPermissions | null>(null);
  useEffect(() => {
    if (!active || !isMac()) return;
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
  const systemUnknown = permissions.system_audio === "unknown";
  if (mic === "granted" && !systemUnknown) return null;
  const review: AudioPrivacyKind[] = [];
  if (mic === "denied" || mic === "restricted" || mic === "unknown") review.push("microphone");
  if (systemUnknown) review.push("system_audio");

  return <aside className="ui-stack-tight" aria-label="macOS audio access">
    <strong>macOS audio access</strong>
    {mic === "not_determined" && <span>macOS will ask for microphone access when you first start or test audio.</span>}
    {mic === "denied" && <span>Allow CoRuby to use your microphone in System Settings, then retry.</span>}
    {mic === "restricted" && <span>Microphone access is restricted on this Mac. Contact the administrator if the setting is locked.</span>}
    {mic === "unknown" && <span>You can review microphone access in System Settings.</span>}
    {systemUnknown && <span>macOS may ask for permission to capture audio from other apps when you start or test a session. You can review CoRuby’s access in System Settings.</span>}
    <AudioPrivacyActions kinds={review} />
  </aside>;
}
