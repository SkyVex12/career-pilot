// @vitest-environment jsdom
// The applications screens' logic (src/pairing.ts).
import { describe, expect, it } from "vitest";
import type { ApplicationDetail } from "../src/api";
import { applicationOption, isTextFile, pairingChoices, pairingValue, pullState, resumeLabel } from "../src/pairing";
import { queryString, rest } from "../src/api";
import { app as application, detail as applicationDetail, resume as resumeVersion } from "./fixtures";
import { ipc } from "./ipc";

const detail = (manual: boolean): Pick<ApplicationDetail, "versions" | "resume"> => ({
  resume: { version_id: "t1", kind: "tailored", label: "Globex cut", status: "extracted", manual },
  versions: [
    { id: "b1", kind: "base", label: "Base resume", status: "extracted" },
    { id: "t1", kind: "tailored", label: "Globex cut", status: "extracted" },
  ],
});

describe("resume pairing", () => {
  it("offers automatic, the base and the application's own versions", () => {
    const choices = pairingChoices(detail(false));
    expect(choices.map((c) => c.value)).toEqual(["auto", "b1", "t1"]);
    expect(choices[0].label).toContain("now: Globex cut");
    expect(pairingChoices(detail(true))[0].label).not.toContain("now:");
  });

  it("shows the automatic choice unless the user picked one", () => {
    expect(pairingValue(detail(false))).toBe("auto");
    expect(pairingValue(detail(true))).toBe("t1");
    expect(resumeLabel(detail(true))).toBe("Tailored: Globex cut (chosen)");
    expect(resumeLabel({ resume: null })).toBe("No resume yet");
  });
});

describe("HubRuby pull", () => {
  it("displays generated labels from older imports throughout the catalog and keeps custom names", async () => {
    const legacy = "Career-OS resume (2026-10-01)";
    const imported = applicationDetail(application("a1", "Northwind", "Engineer"));
    imported.career_os = { application_id: "external-1", pulled_at: "2026-10-01", content_hash: null };
    imported.resume = { ...detail(false).resume!, label: legacy };
    imported.versions = [
      { id: "rt", kind: "tailored", label: legacy, status: "extracted" },
      { id: "rb", kind: "base", label: "Career-OS resume for Northwind", status: "extracted" },
    ];
    const local = { ...imported, id: "a2", career_os: null };
    ipc.api("GET", /^\/applications$/, () => ({ applications: [imported, local] }));
    ipc.api("GET", /^\/applications\/a1$/, () => imported);
    ipc.api("GET", /^\/resumes$/, () => ({
      base: { ...resumeVersion("rb", "base", legacy), source: "text" },
      versions: [{ ...resumeVersion("rt", "tailored", "Career-OS base resume"), source: "career_os" }],
    }));
    expect((await rest.applications()).applications.map(a => a.resume?.label)).toEqual(["HubRuby resume (2026-10-01)", legacy]);
    const picked = await rest.application("a1");
    expect(picked.versions.map(v => v.label)).toEqual(["HubRuby resume (2026-10-01)", "Career-OS resume for Northwind"]);
    const resumes = await rest.resumes();
    expect(resumes.base?.label).toBe(legacy);
    expect(resumes.versions[0].label).toBe("HubRuby base resume");
  });

  it("offers a pull, a pull again after a change, or nothing", () => {
    expect(pullState({ pulled: null })).toEqual({ label: "", action: "Pull" });
    const pulled = { application_id: "a", pulled_at: "2026-10-22T10:00:00Z", changed: false };
    expect(pullState({ pulled }).action).toBeNull();
    expect(pullState({ pulled: { ...pulled, changed: true } }).action).toBe("Pull again");
  });

  it("builds the search query without empty values", () => {
    expect(queryString({ q: "acme corp", stage: "", from: "2026-10-01", to: undefined })).toBe("?q=acme%20corp&from=2026-10-01");
    expect(queryString({})).toBe("");
  });
});

describe("start screen", () => {
  it("names the application with its resume without the stage", () => {
    const app = { company: "Globex", role: "Staff Engineer", stage: "interview" as const, resume: detail(false).resume };
    expect(applicationOption(app)).toBe("Globex · Staff Engineer · Tailored: Globex cut");
  });

  it("reads text files in the app and uploads the rest", () => {
    expect(isTextFile("jd.md")).toBe(true);
    expect(isTextFile("resume.PDF")).toBe(false);
  });
});
