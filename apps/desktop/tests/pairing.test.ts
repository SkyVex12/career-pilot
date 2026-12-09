// @vitest-environment jsdom
// The applications screens' logic (src/pairing.ts).
import { describe, expect, it } from "vitest";
import type { ApplicationDetail, CareerOsItem, TrackerLayout } from "../src/api";
import { applicationOption, defaultTrackerPanels, isTextFile, pairingChoices, pairingValue, panelForApplication, resumeLabel, trackerItems } from "../src/pairing";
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

describe("HubRuby application labels", () => {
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

  it("builds the search query without empty values", () => {
    expect(queryString({ q: "acme corp", stage: "", from: "2026-10-01", to: undefined })).toBe("?q=acme%20corp&from=2026-10-01");
    expect(queryString({})).toBe("");
  });
});

describe("Tracker card order", () => {
  const account = { connected: true, available: true, account_type: "admin" as const, user: { id: "owner", name: "Alex" } };
  const board: TrackerLayout = { id: "board", version: 1, lists: [
    ...defaultTrackerPanels,
    { ...defaultTrackerPanels[0], id: "screen", title: "Screen", default_for_stages: [], on_enter_stage: null },
  ] };
  const source = (id: string, stage: string, panel: string = stage): CareerOsItem => ({
    id, company: id, role: "Designer", stage, board_list_id: panel, user: account.user, profile_id: "me",
    created_at: "2025-02-10", updated_at: "2025-02-10", resume: "none", pulled: null, url: null, source_site: null,
  });

  it("leaves an old source card in its absolute list and panel positions when its local copy is added or refreshed", () => {
    const fresh = source("Zeta", "offer"), first = source("North", "applied", "screen");
    const old = source("Birch", "applied", "screen"), offer = source("Cedar", "offer");
    const rare = source("Alder", "unrecognized", "screen");
    const native = application("native", "Private role", "Designer", "offer");
    const secondNative = application("native-2", "Another private role", "Designer");
    const cached = { ...application("saved", "Local Birch name", "Designer"), career_os: {
      application_id: old.id, pulled_at: "2026-12-08", content_hash: null,
    }, created_at: "2026-12-08", updated_at: "2026-12-08" };
    const rows = [fresh, first, old, offer, rare];
    const before = trackerItems([native, secondNative], rows, "me", account, null);
    const loaded = trackerItems([cached, native, secondNative], rows, "me", account, null);
    const refreshed = trackerItems([native, cached, secondNative], [
      fresh, first, { ...old, pulled: { application_id: cached.id, pulled_at: "2026-12-08", changed: false } }, offer, rare,
    ], "me", account, null);
    for (const displayed of [before, loaded, refreshed]) {
      const key = (row: typeof displayed[number]) => row.remote?.id ?? row.id;
      expect(displayed.map(key)).toEqual(["native", "native-2", "Zeta", "North", "Birch", "Cedar", "Alder"]);
      expect(displayed.filter(row => panelForApplication(row, board) === "screen").map(key)).toEqual(["North", "Birch", "Alder"]);
      expect(displayed.filter(row => panelForApplication(row, board) === "offer").map(key)).toEqual(["native", "Zeta", "Cedar"]);
    }
    expect(loaded[4]).toMatchObject({ id: cached.id, company: "Local Birch name", remote: old });
    expect(refreshed[4].local).toBe(cached);
  });

  it("merges overlapping pages in their first source slot while keeping another owner's card with the same ID", () => {
    const first = source("same", "interview"), second = source("next", "interview");
    const foreign = { ...first, user: { id: "other", name: "Robin" }, profile_id: "delegated" };
    const newer = { ...first, company: "Fresh company", pulled: { application_id: "saved", pulled_at: "2026-12-08", changed: false } };
    const cached = application("saved", "Fresh company", "Designer", "interview");
    const result = trackerItems([cached], [first, second, foreign, newer], "me", account, null);
    expect(result.map(row => [row.remote?.id, row.remote?.user?.id])).toEqual([["same", "owner"], ["next", "owner"], ["same", "other"]]);
    expect(result[0]).toMatchObject({ id: cached.id, company: "Fresh company" });
    expect(result[0].remote).toBe(newer);
    expect(result[2].local).toBeUndefined();
    expect(result[2].otherProfile).toBe(true);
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
