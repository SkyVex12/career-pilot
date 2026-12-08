import type { ApplicationDetail, ApplicationItem, ResumeVersion } from "./api";

// Older stages and cached application summaries can still return the original import label.
const legacyImportedLabel = /^Career-OS ((?:base )?resume(?: \(\d{4}-\d{2}-\d{2}\))?)$/;

type ResumeLabel = { label: string; source?: ResumeVersion["source"] };

export function importedResumeLabel<T extends ResumeLabel>(resume: T): T {
  if (resume.source && resume.source !== "career_os") return resume;
  const label = resume.label.replace(legacyImportedLabel, "HubRuby $1");
  return label === resume.label ? resume : { ...resume, label };
}

export function displayApplicationResume(app: ApplicationItem & Pick<ApplicationDetail, "source_resume">) {
  const paired = app.resume;
  const source = app.source_resume;
  if (source && (!paired || (!paired.manual && paired.kind === "base" && source.kind === "tailored"))) return source;
  return paired;
}

export function applicationResumeLabels<T extends ApplicationItem & { versions?: ApplicationDetail["versions"] }>(app: T): T {
  const display = <V extends ResumeLabel>(version: V) =>
    version.source || app.career_os ? importedResumeLabel(version) : version;
  return {
    ...app,
    resume: app.resume && display(app.resume),
    ...(app.versions && { versions: app.versions.map(display) }),
  };
}
