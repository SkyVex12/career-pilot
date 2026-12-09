import { useEffect, useEffectEvent, useRef } from "react";
import { api, type AudioPrivacyKind } from "./api";
import { isMac } from "./platform";

/** Clear outdated capture errors on return to the app. A new recording always needs a user action. */
export function useAudioPermissionRecovery(kinds: readonly AudioPrivacyKind[], clearError: () => void) {
  const microphone = kinds.includes("microphone");
  const systemAudio = kinds.includes("system_audio");
  const visitedSystemSettings = useRef(false);
  const clear = useEffectEvent(clearError);

  useEffect(() => {
    visitedSystemSettings.current = false;
    if ((!microphone && !systemAudio) || !isMac()) return;
    let sequence = 0;
    async function recheck() {
      const request = ++sequence;
      // The screen preflight cannot overrule an actual system-audio refusal.
      // Retire that verdict after a visit to recording settings for a manual retry.
      if (systemAudio && !visitedSystemSettings.current) return;
      try {
        if (microphone) {
          const permissions = await api.getAudioPermissions();
          if (request !== sequence || permissions?.microphone !== "granted") return;
        }
        clear();
      } catch { /* Keep the original result if the status check fails. */ }
    }
    window.addEventListener("focus", recheck);
    return () => { sequence++; window.removeEventListener("focus", recheck); };
  }, [microphone, systemAudio]);

  return (kind: AudioPrivacyKind) => {
    if (kind === "system_audio") visitedSystemSettings.current = true;
  };
}
