/// <reference lib="es2021.intl" />
import { memo, useMemo } from "react";
import type { NarrationVoice } from "./api";
import { Select } from "./ui";

const languages = new Intl.DisplayNames(["en"], { type: "language" });
const standardLocales = new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" });
const regions = new Intl.DisplayNames(["en"], { type: "region" });
const cloudNote = "Cloud voices send answer text to the voice provider.";
const accents: Record<string, string> = {
  AU: "Australian", CA: "Canadian", GB: "British UK", HK: "Hong Kong", IE: "Irish", IN: "Indian",
  NZ: "New Zealand", PH: "Filipino", SG: "Singaporean", US: "American USA", ZA: "South African",
};

function localeDetails(tag: string) {
  try {
    const locale = new Intl.Locale(tag.replace(/_/g, "-"));
    const language = languages.of(locale.language) ?? locale.language;
    const region = locale.region;
    const group = region ? language + " · " + (regions.of(region) ?? region) : language;
    return { group, keywords: [group, tag, languages.of(locale.baseName), accents[region ?? ""]].filter(Boolean).join(" ") };
  } catch { return { group: tag || "Other voices", keywords: tag }; }
}

/** Windows voices often repeat the manufacturer, Desktop designation and locale. */
function displayVoices(voices: NarrationVoice[]) {
  const counts = new Map<string, number>();
  const candidates = voices.map(voice => {
    const windowsName = voice.source !== "cloud" && /^Microsoft\s/i.test(voice.name);
    let name = voice.name.replace(/\bMicrosoft\b/gi, "").replace(/\s+/g, " ").trim();
    const suffix = windowsName && name.match(/^(.*)\s+[-–—]\s+(.+)$/);
    if (suffix) {
      const tag = voice.language.replace(/_/g, "-");
      try {
        const locale = standardLocales.of(tag);
        if ([tag, locale].some(value => value?.toLowerCase() === suffix[2].toLowerCase())) name = suffix[1].trim();
      } catch { /* Keep an unrecognized OS locale suffix. */ }
    }
    const short = (windowsName ? name.replace(/\s+Desktop$/i, "") : name) || "Voice";
    const key = voice.language.toLowerCase() + "/" + short.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { voice, name, short, key };
  });
  return candidates.map(({ voice, name, short, key }) => ({
    ...voice, name: counts.get(key)! > 1 && name ? name : short,
  }));
}

export const NarrationVoicePicker = memo(function NarrationVoicePicker({ voices, choice, defaultVoice, choose }: {
  voices: NarrationVoice[] | null; choice: string; defaultVoice?: NarrationVoice; choose: (id: string) => void;
}) {
  const displayed = useMemo(() => displayVoices(voices ?? []), [voices]);
  const groups = useMemo(() => {
    const catalog = new Map<string, { keywords: string; voices: NarrationVoice[] }>();
    for (const voice of displayed) {
      const { group, keywords } = localeDetails(voice.language);
      if (!catalog.has(group)) catalog.set(group, { keywords, voices: [] });
      catalog.get(group)!.voices.push(voice);
    }
    for (const group of catalog.values()) group.voices.sort((a, b) => a.name.localeCompare(b.name));
    return Array.from(catalog).sort(([a], [b]) => a.localeCompare(b));
  }, [displayed]);
  const selected = displayed.find(item => item.id === choice);
  const automatic = displayed.find(item => item.id === defaultVoice?.id);
  const current = selected ?? automatic;
  const cloudSelected = current?.source === "cloud";
  const searchNote = displayed.some(voice => voice.source === "cloud") ? { text: cloudNote, describesSelection: cloudSelected } : undefined;
  const displayValue = cloudSelected
    ? <span className="ui-voice-selection"><span>{current.name}</span> <small>Cloud</small></span>
    : current?.name || "Choose a voice";
  return <label className="ov-reading-voice">Voice
    <Select aria-label="Narration voice" searchLabel="Search voices or accents" searchNote={searchNote}
      value={selected?.id ?? ""} displayValue={displayValue} disabled={!voices?.length} onChange={e => choose(e.target.value)}>
      <option value="" disabled={!automatic}>{automatic ? "Automatic device voice · " + automatic.name : "Choose a voice"}</option>
      {groups.map(([locale, group]) => <optgroup label={locale} key={locale}>
        {group.voices.map(voice => <option key={voice.id} value={voice.id} data-search={group.keywords}>
          {[voice.name, voice.gender, voice.source === "cloud" ? "Cloud" : "On device"].filter(Boolean).join(" · ")}
        </option>)}
      </optgroup>)}
    </Select>
  </label>;
});
