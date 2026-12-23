import { mockWindows } from "@tauri-apps/api/mocks";
// The rebuilt main-window screens: each list's loading, error and empty states, inline form
// checks, confirmations before deleting, Settings saving on change, and hotkey recording.
import { emit } from "@tauri-apps/api/event";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { api, type CompanyDocument, type LiveStatus } from "../src/api";
import { Applications, checkApplication, filterApplications, listStamp } from "../src/Applications";
import { CallScreen, type CallProps } from "../src/CallScreen";
import { Shell } from "../src/Shell";
import { clashWith, duplicateHotkeys, prettyKey, recordKey } from "../src/hotkeys";
import { Resumes } from "../src/Resumes";
import { initial, type SessionView } from "../src/session";
import { SettingsScreen } from "../src/SettingsScreen";
import { ToastProvider } from "../src/ui";
import { Work, checkEmployer } from "../src/Work";
import { app, detail, employer, interview, resume, SETTINGS, settingsView } from "./fixtures";
import { ipc, pending } from "./ipc";

const wrap = (ui: ReactNode) => render(<ToastProvider>{ui}</ToastProvider>);

// --- Hotkeys ----------------------------------------------------------------------------------

describe("hotkeys", () => {
  const key = (code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({
    code,
    key: code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...mods,
  });
  it("records a combination in the accelerator form", () => {
    expect(recordKey(key("KeyH", { ctrlKey: true, shiftKey: true }))).toEqual({ accel: "CommandOrControl+Shift+H" });
    expect(recordKey(key("ArrowUp", { altKey: true }))).toEqual({ accel: "Alt+Up" });
    expect(recordKey(key("F8"))).toEqual({ accel: "F8" });
    expect(recordKey(key("ShiftLeft", { shiftKey: true }))).toEqual({ waiting: true });
    expect(recordKey(key("KeyA"))).toHaveProperty("error");
  });
  it("reads an accelerator", () => {
    expect(prettyKey("CommandOrControl+Shift+Up")).toBe("Ctrl+Shift+↑");
  });
  it("finds a key already in use", () => {
    expect(clashWith(SETTINGS, "Ctrl+Shift+O", "hotkey")?.action).toBe("toggle_overlay");
    expect(clashWith(SETTINGS, "Ctrl+Shift+O", "toggle_overlay_hotkey")).toBeNull();
    expect(clashWith(SETTINGS, "Ctrl+Shift+S", "hotkey")?.action).toBe("toggle_stealth");
    expect(clashWith(SETTINGS, "Ctrl+Shift+S", "toggle_stealth_hotkey")).toBeNull();
    expect(duplicateHotkeys({ ...SETTINGS, hotkey: "CommandOrControl+Shift+T" })).toEqual(new Set(["hotkey", "click_through_hotkey"]));
  });
});

// --- Applications -----------------------------------------------------------------------------

function appRoutes(apps = [app("a1", "Northwind", "Backend", "interview"), app("a2", "Lumen", "Payments")], ivs = [interview("i1", "a1", "Northwind", 60)]) {
  ipc.api("GET", /^\/applications$/, () => ({ applications: apps }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: ivs }));
  ipc.api("GET", /^\/applications\/[^/]+$/, (path) => detail(apps.find((a) => path.endsWith(a.id)) ?? apps[0]));
  ipc.api("GET", /^\/career-os\/connection$/, () => ({ connected: true, available: true }));
}

describe("Applications", () => {
  it("refreshes an open role after source or résumé changes and ignores background processing", () => {
    const a = app("a1", "Northwind", "Backend");
    const building = { ...a, pack: null };
    expect(listStamp(undefined)).toBe("");
    expect(listStamp(building)).toBe(listStamp(a));
    expect(listStamp({ ...a, career_os: { application_id: "c1", pulled_at: "2026-11-17T10:00:00Z", content_hash: null } })).not.toBe(listStamp(a));
    expect(listStamp({ ...a, resume: { ...a.resume!, status: "extracting" } })).toBe(listStamp(a));
    expect(listStamp({ ...a, resume: { ...a.resume!, version_id: "new-version" } })).not.toBe(listStamp(a));
    expect(listStamp({ ...a, resume: { ...a.resume!, label: "Renamed default resume" } })).not.toBe(listStamp(a));
    expect(listStamp({ ...a, note: "only in the view's form" })).toBe(listStamp(a));
  });

  it("shows initial loading inside every board panel", () => {
    ipc.api("GET", /.*/, () => pending());
    wrap(<Applications />);
    for (const stage of ["Applied", "Interview", "Offer", "Rejected"]) {
      expect(screen.getByRole("status", { name: `Loading ${stage} applications` })).toHaveTextContent("Loading applications");
    }
  });

  it("error: says what failed, Retry loads again", async () => {
    let fail = true;
    appRoutes();
    ipc.api("GET", /^\/applications$/, () => {
      if (fail) throw "Gateway down (HTTP 502)";
      return { applications: [app("a1", "Northwind", "Backend")] };
    });
    wrap(<Applications />);
    expect(await screen.findByText("Gateway down (HTTP 502)")).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Northwind/ })).toBeInTheDocument();
  });

  it("shows all empty panels and an Add application action", async () => {
    appRoutes([], []);
    wrap(<Applications />);
    const board = await screen.findByRole("group", { name: "Application board" });
    expect(within(board).getAllByRole("region").map(lane => lane.getAttribute("aria-label"))).toEqual(["Applied", "Interview", "Offer", "Rejected"]);
    expect(screen.getByRole("button", { name: "Add application" })).toBeVisible();
  });

  it("lists every stage, filters by words, and opens the selected application", async () => {
    appRoutes();
    wrap(<Applications />);
    await userEvent.click(screen.getByRole("radio", { name: "List" }));
    const list = await screen.findByRole("list", { name: "All applications" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    await userEvent.type(screen.getByRole("searchbox", { name: "Search company or role" }), "lum");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.clear(screen.getByRole("searchbox"));
    expect(screen.queryByRole("radio", { name: "Interviewing" })).not.toBeInTheDocument();
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(screen.getByRole("list", { name: "All applications" })).getByText("Northwind")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Upcoming interviews" })).not.toBeInTheDocument();
    await userEvent.click(within(list).getByRole("button", { name: /^Northwind/ }));
    const role = await screen.findByRole("heading", { name: "Backend" });
    expect(role).toBeVisible();
    expect(within(role.closest("header")!).getByText("Northwind")).toBeVisible();
  });

  it("the Add dialog checks fields inline and adds nothing until they pass", async () => {
    appRoutes();
    ipc.api("POST", /^\/applications$/, (_p, body) => detail({ ...app("a9", (body as { company: string }).company, "Role"), id: "a9" }));
    wrap(<Applications />);
    await userEvent.click(await screen.findByRole("button", { name: "Add application" }));
    const dialog = screen.getByRole("dialog", { name: "Add application" });
    expect(within(dialog).queryByLabelText("Stage")).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/More details/)).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Add application" }));
    expect(within(dialog).getByText("Enter the company.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Company")).toHaveAttribute("aria-invalid", "true");
    expect(ipc.apiCalls("POST")).toHaveLength(0);
    await userEvent.type(within(dialog).getByLabelText("Company"), "Cedar");
    await userEvent.type(within(dialog).getByLabelText("Role"), "Engineer");
    await userEvent.type(within(dialog).getByLabelText("Job description"), "Build things.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add application" }));
    await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
    expect(ipc.apiCalls("POST")[0].body).toMatchObject({ company: "Cedar", role: "Engineer", jd_text: "Build things." });
  });

  it("confirms deletion from the application menu", async () => {
    appRoutes();
    ipc.api("DELETE", /^\/applications\/a1$/, () => null);
    wrap(<Applications />);
    await userEvent.click(await screen.findByRole("button", { name: /^Northwind/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Application actions" }));
    expect(screen.queryByRole("menuitem", { name: "Schedule interview…" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete application…" }));
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete application" }));
    await waitFor(() => expect(ipc.apiCalls("DELETE")).toHaveLength(1));
  });

  it("helpers: field checks and filtering", () => {
    expect(checkApplication({ company: "", role: "x", url: "nope", source_site: null, stage: "applied", note: null, jd_text: "y" })).toMatchObject({ company: "Enter the company.", url: expect.any(String) });
    expect(filterApplications([app("a", "Northwind Freight", "Backend"), app("b", "Lumen", "Backend", "offer")], "backend north").map((a) => a.id)).toEqual(["a"]);
    expect(filterApplications([app("a", "Northwind", "Backend"), app("b", "Lumen", "Backend", "offer")], "").map((a) => a.id)).toEqual(["a", "b"]);
  });
});

// --- Resumes ----------------------------------------------------------------------------------

describe("Resumes", () => {
  it("loading, then an error with Retry", async () => {
    let fail = true;
    ipc.api("GET", /^\/resumes$/, () => {
      if (fail) throw "HTTP 500";
      return { base: resume("rb", "base", "Alex 2026"), versions: [] };
    });
    wrap(<Resumes />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading resumes");
    expect(await screen.findByText("HTTP 500")).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Alex 2026")).toBeInTheDocument();
  });

  it("empty: asks for the base resume; tailored says where they come from", async () => {
    ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
    wrap(<Resumes />);
    expect(await screen.findByRole("heading", { name: "Add your base resume" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "No tailored resumes" })).toBeInTheDocument();
  });

  it("deleting a tailored resume asks first", async () => {
    ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Alex 2026"), versions: [resume("rt", "tailored", "Northwind v2", { id: "a1", company: "Northwind", role: "Backend" })] }));
    ipc.api("DELETE", /^\/resumes\/rt$/, () => null);
    wrap(<Resumes />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Northwind v2" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Northwind then uses its next resume");
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete resume" }));
    await waitFor(() => expect(ipc.apiCalls("DELETE")[0].path).toBe("/resumes/rt"));
  });

  it("replacing needs text or a file", async () => {
    ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Alex 2026"), versions: [] }));
    wrap(<Resumes />);
    await userEvent.click(await screen.findByRole("button", { name: "Replace…" }));
    await userEvent.click(screen.getByRole("button", { name: "Save pasted text" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Paste the resume's text");
    expect(ipc.apiCalls("POST")).toHaveLength(0);
  });
});

// --- Work -------------------------------------------------------------------------------------

function workRoutes(list = [employer("e1", "Fernhill")]) {
  ipc.api("GET", /^\/employers$/, () => ({ employers: list }));
  ipc.api("GET", /^\/employers\/[^/]+\/logs$/, () => ({ logs: [], next_before: null }));
  ipc.api("GET", /^\/employers\/[^/]+\/documents$/, () => ({ documents: [] }));
  ipc.api("GET", /^\/employers\/[^/]+\/memory$/, () => ({ memory: [] }));
  ipc.api("GET", /^\/proposals$/, () => ({ proposals: [] }));
}

describe("Work", () => {
  it("loading and error states", async () => {
    let fail = true;
    workRoutes();
    ipc.api("GET", /^\/employers$/, () => {
      if (fail) throw "HTTP 503";
      return { employers: [employer("e1", "Fernhill")] };
    });
    wrap(<Work />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading companies");
    expect(await screen.findByText("HTTP 503")).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("tab", { name: "Work log" })).toBeInTheDocument();
  });

  it("empty: Add company opens a form that checks the name", async () => {
    workRoutes([]);
    ipc.api("POST", /^\/employers$/, () => employer("e2", "Cedar"));
    wrap(<Work />);
    await userEvent.click(await screen.findByRole("button", { name: "Add company" }));
    const dialog = screen.getByRole("dialog", { name: "Add a company" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Add company" }));
    expect(within(dialog).getByText("Enter the company's name.")).toBeInTheDocument();
    expect(ipc.apiCalls("POST")).toHaveLength(0);
    await userEvent.type(within(dialog).getByLabelText("Company"), "Cedar");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add company" }));
    await waitFor(() => expect(ipc.apiCalls("POST")).toHaveLength(1));
  });

  it("archive offers Undo", async () => {
    workRoutes();
    ipc.api("PATCH", /^\/employers\/e1$/, (_p, body) => employer("e1", "Fernhill", body as object));
    wrap(<Work />);
    await userEvent.click(await screen.findByRole("button", { name: "Company actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /Archive/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(ipc.apiCalls("PATCH")).toHaveLength(2));
    expect(ipc.apiCalls("PATCH").map((c) => c.body)).toEqual([{ status: "archived" }, { status: "active" }]);
  });

  it("deleting all of a company's data needs its name typed", async () => {
    workRoutes();
    ipc.api("DELETE", /^\/employers\/e1$/, () => ({ deleted: {} }));
    wrap(<Work />);
    await userEvent.click(await screen.findByRole("button", { name: "Company actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete all its data…" }));
    const confirm = within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete all data" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Type Fernhill to confirm/), "fernhill");
    await userEvent.click(confirm);
    await waitFor(() => expect(ipc.apiCalls("DELETE")[0].path).toBe("/employers/e1?confirm=Fernhill"));
  });

  it("edits original company text and keeps the draft when a save fails", async () => {
    workRoutes();
    const doc = { id: "d1", name: "dispatch.md", content_type: "text/markdown", size_bytes: 10, status: "ingested", sections: 2, pending_proposals: 0 };
    ipc.api("GET", /^\/employers\/e1\/documents$/, () => ({ documents: [doc] }));
    ipc.api("GET", /^\/employers\/e1\/documents\/d1\/source$/, () => ({ text: "# Dispatch\nOriginal source" }));
    ipc.api("GET", /^\/employers\/e1\/documents\/d[123]$/, () => ({ sections: 0, headings: [], facts: [] }));
    const send = vi.spyOn(api, "uploadCompanyFile").mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValueOnce({ ...doc, status: "ingesting" });
    try {
      wrap(<Work />);
      await userEvent.click(await screen.findByRole("tab", { name: /Documents/ }));
      await userEvent.click(await screen.findByRole("button", { name: "dispatch.md Ready" }));
      await userEvent.click(screen.getByRole("button", { name: "Edit text…" }));
      const editor = await screen.findByRole("textbox", { name: "Document text" });
      const save = screen.getByRole("button", { name: "Save changes" });
      expect(editor).toHaveValue("# Dispatch\nOriginal source");
      expect(save).toBeDisabled();
      fireEvent.change(editor, { target: { value: "# Dispatch\nRevised source" } });
      await userEvent.click(save);
      expect(await screen.findByText(/Connection lost/)).toBeInTheDocument();
      expect(editor).toHaveValue("# Dispatch\nRevised source");
      await userEvent.click(save);
      expect(send).toHaveBeenLastCalledWith("/employers/e1/documents/d1/source", expect.any(File));
      expect(screen.queryByRole("dialog", { name: "Edit dispatch.md" })).toBeNull();
    } finally { send.mockRestore(); }
  });

  it("replaces a company document by ID with a renamed file after a failed revision", async () => {
    workRoutes();
    const original: CompanyDocument = { id: "d1", name: "dispatch.md", content_type: "text/markdown", size_bytes: 10, status: "ingested", sections: 2 };
    let successor: CompanyDocument = { ...original, id: "d2", name: "broken.md", status: "failed", replaces: original.id };
    ipc.api("GET", /^\/employers\/e1\/documents$/, () => ({ documents: [original, successor] }));
    ipc.api("GET", /^\/employers\/e1\/documents\/d[123]$/, () => ({ sections: 0, headings: [], facts: [] }));
    const send = vi.spyOn(api, "uploadCompanyFile").mockRejectedValueOnce(new Error("Connection lost"))
      .mockImplementation(async (_path, file) => {
        successor = { ...successor, id: "d3", name: file.name, status: "ingesting" };
        return successor;
      });
    try {
      wrap(<Work />);
      await userEvent.click(await screen.findByRole("tab", { name: /Documents/ }));
      await userEvent.click(await screen.findByRole("button", { name: "dispatch.md Ready" }));
      const picker = screen.getByLabelText("Choose replacement file");
      const opened = vi.spyOn(picker, "click");
      await userEvent.click(screen.getByRole("button", { name: "Replace file…" }));
      expect(opened).toHaveBeenCalledOnce();
      fireEvent(picker, new Event("cancel", { bubbles: true }));
      expect(send).not.toHaveBeenCalled();
      const file = new File(["new content"], "dispatch architecture.txt", { type: "text/plain" });
      const chooseFile = async () => {
        await userEvent.click(screen.getByRole("button", { name: "Replace file…" }));
        await userEvent.upload(picker, file);
      };
      await chooseFile();
      expect(await screen.findByText(/Connection lost/)).toBeVisible();
      await chooseFile();
      expect(send).toHaveBeenLastCalledWith("/employers/e1/documents/d1/replace", file);
      expect(screen.getByRole("button", { name: "Replace file…" })).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: "Done" }));
      await userEvent.click(await screen.findByRole("button", { name: "dispatch architecture.txt Reading" }));
      expect(screen.getByRole("button", { name: "Edit text…" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Replace file…" })).toBeDisabled();
      expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    } finally { send.mockRestore(); }
  });

  it("engineering context: each file's status, what it gave, and a test question with its sources", async () => {
    workRoutes();
    const doc = { content_type: "text/markdown", size_bytes: 10, created_at: new Date().toISOString(), pending_proposals: 0 };
    ipc.api("GET", /^\/employers\/e1\/documents$/, () => ({
      documents: [
        { ...doc, id: "d1", name: "dispatch.md", status: "ingested", sections: 6, facts: 1 },
        { ...doc, id: "d2", name: "scan.md", status: "failed", sections: 0, facts: 0, error: "The file has no text." },
        { ...doc, id: "d3", name: "new.md", status: "ingesting", sections: 0, facts: 0, replaces: "d1" },
      ],
    }));
    ipc.api("GET", /^\/employers\/e1\/documents\/d1$/, () => ({
      id: "d1",
      name: "dispatch.md",
      status: "ingested",
      error: null,
      sections: 6,
      headings: ["Dispatch > Decisions"],
      facts: [
        {
          id: "n1",
          kind: "decision",
          title: "Keep SQS",
          summary: "Keep SQS FIFO for the dispatch queue",
          body: { why: "Ordering per route is enough", alternatives: ["Kafka: nobody runs it"] },
          day: null,
          status: "active",
          source: { type: "company_document", ref: "d1" },
          edited: false,
        },
      ],
    }));
    ipc.api("GET", /^\/employers\/e1\/documents\/(d2|d3)$/, () => ({ sections: 0, headings: [], facts: [] }));
    let polls = 0;
    ipc.api("POST", /^\/employers\/e1\/knowledge\/ask$/, () => ({ ask_id: "a1", status: "pending" }));
    ipc.api("GET", /^\/employers\/e1\/knowledge\/ask\/a1$/, () => {
      polls += 1;
      if (polls < 2) return { ask_id: "a1", status: "pending" };
      return {
        ask_id: "a1",
        status: "done",
        type: "decision",
        answer: "- We kept SQS FIFO\n- Kafka was rejected",
        sources: [{ kind: "section", label: "dispatch.md > Dispatch > Decisions" }],
      };
    });
    wrap(<Work />);
    await userEvent.click(await screen.findByRole("tab", { name: /Documents/ }));
    const files = within(await screen.findByRole("list", { name: "Documents" }));
    await userEvent.click(files.getByRole("button", { name: "scan.md Could not read" }));
    const failed = within(screen.getByRole("dialog", { name: "scan.md" }));
    expect(failed.getByText(/The file has no text\./)).toBeVisible();
    await userEvent.click(failed.getByRole("button", { name: "Done" }));

    await userEvent.click(files.getByRole("button", { name: "new.md Reading" }));
    const reading = within(screen.getByRole("dialog", { name: "new.md" }));
    expect(reading.getByText(/replaces the earlier upload once read/)).toBeVisible();
    await userEvent.click(reading.getByRole("button", { name: "Done" }));

    await userEvent.click(files.getByRole("button", { name: "dispatch.md Ready" }));
    const gave = within(screen.getByRole("dialog", { name: "dispatch.md" }));
    await userEvent.click(await gave.findByText("6 searchable sections", { selector: "summary" }));
    expect(gave.getByText("Dispatch > Decisions")).toBeVisible();
    await userEvent.click(gave.getByText("1 extracted fact", { selector: "summary" }));
    expect(gave.getByText("Keep SQS: Keep SQS FIFO for the dispatch queue")).toBeVisible();
    expect(gave.getByText("Why: Ordering per route is enough")).toBeVisible();
    expect(gave.getByText("Rejected: Kafka: nobody runs it")).toBeVisible();
    await userEvent.click(gave.getByRole("button", { name: "Done" }));

    await userEvent.click(screen.getByText("Test a question", { selector: "summary" }));
    const question = within(screen.getByRole("region", { name: "Ask about this company" }));
    const ask = question.getByRole("button", { name: "Ask" });
    expect(ask).toBeDisabled();
    await userEvent.type(question.getByLabelText("A question a teammate might ask"), "Why SQS for dispatch?");
    await userEvent.click(ask);
    const answer = await screen.findByLabelText("Answer", {}, { timeout: 5000 });
    expect(ipc.apiCalls("POST").slice(-1)[0].body).toEqual({ question: "Why SQS for dispatch?" });
    expect(within(answer).getByText("Decision")).toBeInTheDocument();
    expect(within(answer).getByText(/We kept SQS FIFO/)).toBeInTheDocument();
    expect(within(answer).getByText("Document: dispatch.md > Dispatch > Decisions")).toBeInTheDocument();
  }, 15000);

  it("field checks", () => {
    expect(checkEmployer({ name: " ", started: "", ended: "" })).toEqual({ name: "Enter the company's name." });
    expect(checkEmployer({ name: "A", started: "2024-05-01", ended: "2024-01-01" })).toEqual({ ended: "The end can't be before the start." });
  });
});

// --- Settings ---------------------------------------------------------------------------------

describe("Settings", () => {
  it("opens the shared account without starting CoRuby data deletion", async () => {
    const view = settingsView({ signed_in_as: "dana@example.org", ready: true });
    wrap(<SettingsScreen view={view} running={false} section="account" onSaved={() => {}} />);
    expect(screen.getByText("dana@example.org")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Delete CoRuby account" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Manage XRuby account" }));
    expect(ipc.calls.filter(call => call.cmd === "open_xruby_account")).toEqual([
      { cmd: "open_xruby_account", args: { support: false } },
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(ipc.calls.some(call => call.cmd === "delete_account")).toBe(false);
  });

  it("keeps recording folder controls out of General settings", () => {
    wrap(<SettingsScreen view={settingsView({ ready: true })} running={false} onSaved={() => {}} />);
    expect(screen.queryByText("Local recordings")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Updates" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open recordings folder" })).not.toBeInTheDocument();
  });

  it("selects a preset, accepts a custom hex color, and restores focus after editing", async () => {
    wrap(<SettingsScreen {...props()} />);
    const accents = within(screen.getByRole("radiogroup", { name: "Accent color" }));
    const blue = accents.getByRole("radio", { name: "Blue" });
    await userEvent.click(blue);
    expect(blue).toBeChecked();
    const custom = screen.getByRole("button", { name: "Custom" });
    await userEvent.click(custom);
    const hex = screen.getByRole("textbox", { name: "Hex color" });
    expect(hex).toHaveFocus();
    fireEvent.change(hex, { target: { value: "invalid" } });
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    fireEvent.change(hex, { target: { value: "#253" } });
    await userEvent.keyboard("{Enter}");
    expect(screen.getByText("#225533")).toBeVisible();
    expect(blue).not.toBeChecked();
    expect(custom).toHaveFocus();
    await userEvent.click(custom);
    fireEvent.change(screen.getByRole("textbox", { name: "Hex color" }), { target: { value: "#123456" } });
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText("#225533")).toBeVisible();
    expect(custom).toHaveFocus();
  });

  it("puts concise help beside setting titles and keeps the controls directly usable", async () => {
    wrap(<SettingsScreen view={settingsView()} running={false} onSaved={() => {}} />);
    expect(screen.queryByRole("button", { name: /^(Details|Hide details)$/ })).not.toBeInTheDocument();
    const theme = screen.getByRole("button", { name: "About Theme" });
    await userEvent.hover(theme);
    expect(screen.getByRole("tooltip")).toHaveTextContent("System follows your device’s light or dark appearance.");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "About Stealth mode" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("supported screen captures");
    expect(ipc.calls.some(call => call.cmd === "save_settings")).toBe(false);
    await userEvent.click(screen.getByRole("switch", { name: "Stealth mode" }));
    expect(ipc.calls.some(call => call.cmd === "save_settings")).toBe(true);
  });

  const props = () => ({
    view: settingsView(),
    running: false,
    onSaved: () => {},
  });

  it("saves answer colors and contrast under General appearance", async () => {
    localStorage.setItem("overlay.answerTextColor", "blue");
    wrap(<SettingsScreen {...props()} />);
    const text = within(screen.getByRole("radiogroup", { name: "Answer text color" }));
    expect(text.getByRole("radio", { name: "Blue" })).toBeChecked();
    await userEvent.click(text.getByRole("radio", { name: "Green" }));
    await userEvent.click(within(screen.getByRole("radiogroup", { name: "Highlight color" })).getByRole("radio", { name: "Amber" }));
    await userEvent.click(screen.getByRole("switch", { name: "High-contrast reading" }));
    expect(localStorage.getItem("overlay.answerTextColor")).toBe("green");
    expect(localStorage.getItem("overlay.answerHighlight")).toBe("amber");
    expect(localStorage.getItem("overlay.highContrast")).toBe("true");
  });

  it("saves echo cancellation as an audio preference", async () => {
    ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
    wrap(<SettingsScreen {...props()} />);
    await userEvent.click(screen.getByRole("button", { name: "Audio" }));
    await userEvent.click(screen.getByRole("switch", { name: "Echo cancellation" }));
    const saves = ipc.calls.filter((c) => c.cmd === "set_audio_preference");
    expect(saves).toHaveLength(1);
    expect(saves[0].args.preference).toEqual({ key: "echo_cancellation", value: false });
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
  });

  it("distinguishes Mac system capture from the selected playback output", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      ipc.handle("list_devices", () => ({ inputs: [], outputs: [{ id: "headset", name: "USB headset", is_default: true }] }));
      wrap(<SettingsScreen {...props()} />);
      await userEvent.click(screen.getByRole("button", { name: "Audio" }));
      expect(screen.getByText("Assistant audio and test tone. Transcription captures system audio from all apps.")).toBeVisible();
      expect(screen.queryByRole("combobox", { name: "Session audio from" })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("combobox", { name: "Playback output" }));
      await userEvent.click(await screen.findByRole("option", { name: "USB headset (default)" }));
      const save = ipc.calls.find(call => call.cmd === "set_audio_preference");
      expect(save?.args.preference).toEqual({ key: "output_device", value: "headset" });
    } finally { platform.mockRestore(); }
  });

  it("switches a live input only after the device opens and retains it if the next switch fails", async () => {
    ipc.handle("live_status", () => ({ running: true, captures_audio: true }));
    ipc.handle("list_devices", () => ({ inputs: [{ id: "usb", name: "USB mic" }], outputs: [] }));
    let finish!: () => void;
    ipc.handle("set_audio_preference", () => new Promise<void>(resolve => { finish = resolve; }));
    const onSaved = vi.fn();
    wrap(<SettingsScreen {...props()} running onSaved={onSaved} section="audio" />);
    const mic = screen.getByRole("combobox", { name: "Microphone" });
    await waitFor(() => expect(mic).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Test" })).not.toBeInTheDocument();
    await userEvent.click(mic);
    await userEvent.click(await screen.findByRole("option", { name: "USB mic" }));
    expect(mic).toHaveTextContent("System default");
    expect(mic).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Echo cancellation" })).toBeDisabled();
    expect(ipc.calls).toContainEqual({ cmd: "set_audio_preference", args: { preference: { key: "mic_device", value: "usb" } } });
    await act(async () => finish());
    expect(mic).toHaveTextContent("USB mic");
    expect(onSaved).toHaveBeenCalledOnce();

    ipc.handle("set_audio_preference", () => { throw "The default microphone is unavailable."; });
    await userEvent.click(mic);
    await userEvent.click(screen.getByRole("option", { name: "System default" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The default microphone is unavailable.");
    expect(mic).toHaveTextContent("USB mic");
    expect(mic).toBeEnabled();
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("enables the open audio controls once the new host capture is ready", async () => {
    let checks = 0;
    ipc.handle("live_status", () => ({ running: true, captures_audio: ++checks === 1 ? null : true }));
    await act(async () => { wrap(<SettingsScreen {...props()} running section="audio" />); });
    const mic = screen.getByRole("combobox", { name: "Microphone" });
    expect(checks).toBe(1);
    expect(mic).toBeDisabled();
    expect(screen.queryByText("This session does not capture audio on this computer.")).not.toBeInTheDocument();
    await waitFor(() => expect(mic).toBeEnabled());
    expect(checks).toBe(2);
  });

  it("keeps capture settings unavailable in a session without local audio capture", async () => {
    ipc.handle("live_status", () => ({ running: true, captures_audio: false }));
    wrap(<SettingsScreen {...props()} running section="audio" />);
    expect(await screen.findByText("This session does not capture audio on this computer.")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Microphone" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Echo cancellation" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Test" })).not.toBeInTheDocument();
  });

  it("the theme switches at once and is kept", async () => {
    wrap(<SettingsScreen {...props()} />);
    await userEvent.click(screen.getByLabelText("Dark"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("copilot.theme")).toBe("dark");
  });

  it("a hotkey is recorded by pressing it, and a key in use is refused", async () => {
    wrap(<SettingsScreen {...props()} />);
    await userEvent.click(screen.getByRole("button", { name: "Shortcuts" }));
    const row = screen.getByText("Answer the last thing said").closest(".ui-hotkey") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Change" }));
    const box = within(row).getByRole("textbox");
    fireEvent.keyDown(box, { code: "KeyO", key: "o", ctrlKey: true, shiftKey: true });
    expect(await within(row).findByRole("alert")).toHaveTextContent("“Hide or show the overlay” already uses that key");
    expect(ipc.calls.filter((c) => c.cmd === "save_settings")).toHaveLength(0);
    await userEvent.click(within(row).getByRole("button", { name: "Change" }));
    fireEvent.keyDown(within(row).getByRole("textbox"), { code: "KeyJ", key: "j", ctrlKey: true, altKey: true });
    await waitFor(() => expect(ipc.calls.filter((c) => c.cmd === "save_settings")).toHaveLength(1));
    expect((ipc.calls.find((c) => c.cmd === "save_settings")!.args.settings as typeof SETTINGS).hotkey).toBe("CommandOrControl+Alt+J");
  });

  it("the Stealth shortcut can be rebound without accepting another action's key", async () => {
    wrap(<SettingsScreen {...props()} />);
    await userEvent.click(screen.getByRole("button", { name: "Shortcuts" }));
    const row = screen.getByText("Stealth mode on or off").closest(".ui-hotkey") as HTMLElement;
    expect(within(row).getByText("Ctrl+Shift+S")).toBeInTheDocument();
    await userEvent.click(within(row).getByRole("button", { name: "Change" }));
    fireEvent.keyDown(within(row).getByRole("textbox"), { code: "KeyG", key: "g", ctrlKey: true, shiftKey: true });
    expect(await within(row).findByRole("alert")).toHaveTextContent("Turn click-through off");
    expect(ipc.calls.filter(call => call.cmd === "save_settings")).toHaveLength(0);
    await userEvent.click(within(row).getByRole("button", { name: "Change" }));
    fireEvent.keyDown(within(row).getByRole("textbox"), { code: "F9", key: "F9", altKey: true });
    await waitFor(() => expect(ipc.calls.filter(call => call.cmd === "save_settings")).toHaveLength(1));
    expect((ipc.calls.find(call => call.cmd === "save_settings")!.args.settings as typeof SETTINGS).toggle_stealth_hotkey).toBe("Alt+F9");
  });

  it("the fallback hotkey cannot be cleared", async () => {
    wrap(<SettingsScreen {...props()} />);
    await userEvent.click(screen.getByRole("button", { name: "Shortcuts" }));
    expect(screen.queryByRole("button", { name: "Clear Turn click-through off" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear Answer the last thing said" })).toBeInTheDocument();
  });
});

// --- Call -------------------------------------------------------------------------------------

function callProps(over: Partial<CallProps> = {}): CallProps {
  return {
    session: initial,
    tokenSet: true,
    environment: "cloud",
    release: true,
    signedInAs: "alex@example.com",
    settings: SETTINGS,
    careerOs: { connected: true, available: true },
    locked: false,
    onCareerOsChanged: () => {},
    onSettingsSaved: () => {},
    onSettings: () => {},
    onResumes: () => {},
    onOpenLive: async () => {},
    ...over,
  };
}

function wrapCallWindow(ui: ReactNode) {
  return wrap(<Shell tab="start" onTab={() => {}} session={initial} profiles={{ profiles: [], here: null, current: null }} onSwitchProfile={() => {}} profileError={null} version={null} showDebug={false}>{ui}</Shell>);
}
async function collapseToMedium() {
  await userEvent.click(screen.getByRole("button", { name: "Medium window" }));
}
function callRoutes() {
  appRoutes();
  ipc.handle("live_status", (): LiveStatus => ({ running: false, session_id: null, levels: null, stats: null }));
  ipc.handle("plugin:window|inner_position", () => ({ x: 0, y: 0 }));
  ipc.handle("plugin:window|cursor_position", () => ({ x: 10000, y: 10000 }));
  ipc.api("GET", /^\/employers$/, () => ({ employers: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Alex"), versions: [] }));
  ipc.api("GET", /^\/sessions\/live$/, () => ({ sessions: [] }));
  ipc.handle("list_devices", () => ({ inputs: [], outputs: [] }));
}

describe("Call", () => {
  it("puts the device pickers before a confirmed Mac microphone access notice", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      callRoutes();
      ipc.handle("get_audio_permissions", () => ({ microphone: "denied", system_audio: "unknown" }));
      wrap(<CallScreen {...callProps()} />);
      const setup = within(screen.getByRole("region", { name: "Audio setup" }));
      const notice = await setup.findByText("Microphone access needed");
      const devices = setup.getByRole("group", { name: "Audio devices" });
      expect(devices.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(setup.getByRole("button", { name: "Microphone settings" })).toBeVisible();
    } finally { platform.mockRestore(); }
  });

  it("starts on a Mac with unknown system-audio access and offers the correct pane if capture is denied", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      callRoutes();
      ipc.handle("get_audio_permissions", () => ({ microphone: "granted", system_audio: "unknown" }));
      ipc.handle("start_session", () => { throw "audio device error: macos_audio_permission:system_audio Allow CoRuby to record system audio in System Settings, then try again."; });
      wrap(<CallScreen {...callProps()} />);
      await waitFor(() => expect(ipc.calls.some(call => call.cmd === "get_audio_permissions")).toBe(true));
      const setup = within(screen.getByRole("region", { name: "Audio setup" }));
      expect(setup.queryByRole("button", { name: /settings/i })).not.toBeInTheDocument();
      expect(ipc.calls.some(call => call.cmd === "open_audio_privacy_settings" || call.cmd === "start_session")).toBe(false);
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
      await userEvent.click(screen.getByRole("button", { name: "Start session" }));
      const message = await screen.findByText("Allow CoRuby to record system audio in System Settings, then try again.");
      expect(message).not.toHaveTextContent("macos_audio_permission");
      const notice = message.closest('[role="alert"]') as HTMLElement;
      await userEvent.click(within(notice).getByRole("button", { name: "System audio settings" }));
      expect(ipc.calls).toContainEqual({ cmd: "open_audio_privacy_settings", args: { kind: "system_audio" } });
      expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(1);
    } finally { platform.mockRestore(); }
  });

  it("starts a granted Mac session directly and never opens display selection or settings", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      callRoutes();
      ipc.handle("get_audio_permissions", () => ({ microphone: "granted", system_audio: "granted" }));
      ipc.handle("start_session", () => null);
      wrap(<CallScreen {...callProps()} />);
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
      await userEvent.click(screen.getByRole("button", { name: "Start session" }));
      const starts = ipc.calls.filter(call => call.cmd === "start_session");
      expect(starts).toHaveLength(1);
      expect(starts[0].args.request).toMatchObject({ job_id: "a1", no_call: false });
      expect(starts[0].args.request).not.toHaveProperty("choose_audio_source");
      expect(starts[0].args.request).not.toHaveProperty("microphone_only");
      expect(ipc.calls.some(call => call.cmd === "open_audio_privacy_settings")).toBe(false);
      expect(screen.queryByRole("button", { name: /choose display|use microphone only|system audio settings/i })).not.toBeInTheDocument();
    } finally { platform.mockRestore(); }
  });

  it("retires a pending microphone-only retry when transcript consent changes", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      callRoutes();
      ipc.handle("start_session", () => { throw "macos_audio_permission:system_audio System audio is unavailable."; });
      wrap(<CallScreen {...callProps()} />);
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
      await userEvent.click(screen.getByRole("button", { name: "Start session" }));
      expect(await screen.findByRole("button", { name: "Use microphone only" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Change transcript settings" }));
      await userEvent.click(screen.getByRole("checkbox", { name: "Save transcript" }));
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("button", { name: "Use microphone only" })).not.toBeInTheDocument();
      expect(ipc.calls.filter(call => call.cmd === "start_session")).toHaveLength(1);
    } finally { platform.mockRestore(); }
  });

  it("starts with the original transcript consent and application only after an explicit microphone-only choice", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    try {
      callRoutes();
      ipc.handle("start_session", ({ request }) => {
        if (!(request as { microphone_only?: boolean }).microphone_only)
          throw "audio device error: macos_audio_permission:system_audio macOS declined call audio.";
      });
      wrap(<CallScreen {...callProps()} />);
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
      await userEvent.click(screen.getByRole("button", { name: "Change transcript settings" }));
      await userEvent.click(screen.getByRole("checkbox", { name: "Save transcript" }));
      await userEvent.keyboard("{Escape}");
      await userEvent.click(screen.getByRole("button", { name: "Start session" }));
      const mic = await screen.findByRole("button", { name: "Use microphone only" });
      const requests = () => ipc.calls.filter(call => call.cmd === "start_session").map(call => call.args.request as Record<string, unknown>);
      const [original] = requests();
      expect(original).toMatchObject({ job_id: "a1", store_transcript: false, no_call: false });
      expect(original).not.toHaveProperty("microphone_only");
      expect(mic).toHaveAccessibleDescription("Audio from other apps won’t be captured.");
      expect(mic.closest(".ss-launcher")).not.toBeNull();
      expect(mic.closest(".ui-toast-viewport")).toBeNull();
      expect(screen.queryByRole("button", { name: "Choose display…" })).not.toBeInTheDocument();
      const help = screen.getByText("Restore call audio");
      expect(help.closest("details")).not.toHaveAttribute("open");
      await userEvent.click(help);
      expect(screen.getByText(/quit coruby with ⌘q/i)).toBeVisible();
      expect(requests()).toEqual([original]);
      await userEvent.click(mic);
      await waitFor(() => expect(requests()).toEqual([original, { ...original, microphone_only: true }]));
      expect(screen.queryByRole("button", { name: "Use microphone only" })).not.toBeInTheDocument();
    } finally { platform.mockRestore(); }
  });

  it("adds an application inline and starts the session with it selected", async () => {
    callRoutes();
    const added = app("new-job", "Cedar", "Platform engineer");
    let saved = false;
    ipc.api("GET", /^\/applications$/, () => ({ applications: saved ? [added] : [] }));
    ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
    ipc.api("POST", /^\/applications$/, () => { saved = true; return detail(added); });
    wrap(<CallScreen {...callProps()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Change transcript settings" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Save transcript" }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("combobox", { name: "Application" }));
    await userEvent.click(screen.getByRole("option", { name: "New application…" }));
    const form = within(screen.getByRole("form", { name: "New application" }));
    await userEvent.type(form.getByLabelText("Company"), "Cedar");
    await userEvent.type(form.getByLabelText("Role"), "Platform engineer");
    await userEvent.type(form.getByLabelText("Job description"), "Build reliable services.");
    await userEvent.click(form.getByRole("button", { name: "Add application" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "New application" })).toBeNull());
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Cedar · Platform engineer");
    expect(screen.getByText("Transcript saving off · Get everyone’s consent")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "start_session")).toBe(true));
    expect(ipc.calls.find(call => call.cmd === "start_session")?.args).toMatchObject({ request: { job_id: "new-job", store_transcript: false } });
  });

  it("signed out: the setup steps, Sign in first, Start waits", async () => {
    callRoutes();
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null })} />);
    expect(screen.getByRole("heading", { name: "Get ready for your first session" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start session" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(ipc.calls.some((c) => c.cmd === "sign_in")).toBe(true);
  });

  it("email sign-in: a code, a resend countdown, then a wrong code and an expired one", async () => {
    callRoutes();
    ipc.handle("email_sign_in_start", () => ({ code_length: 6, expires_in_s: 600, resend_after_s: 60 }));
    let tries = 0;
    ipc.handle("email_sign_in_verify", () => {
      tries += 1;
      throw tries === 1
        ? { code: "invalid_code", message: "no" }
        : { code: "code_expired", message: "no" };
    });
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null, settings: { ...SETTINGS, email_sign_in: true } })} />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with email" }));
    await userEvent.type(screen.getByLabelText("Email address"), "sam@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect(await screen.findByText(/We sent a 6-digit code to/)).toBeInTheDocument();
    expect(screen.getByText("sam@example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send a new code in \d+:\d+/ })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Code"), "123 456");
    expect(screen.getByLabelText("Code")).toHaveValue("123456");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That code isn't right");
    await userEvent.type(screen.getByLabelText("Code"), "654321");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That code has expired or was already used");
    const start = ipc.calls.find((c) => c.cmd === "email_sign_in_start");
    expect(start?.args.email).toBe("sam@example.com");
  });

  it("HubRuby sign-in: several accounts, then an email that matches", async () => {
    callRoutes();
    ipc.handle("career_os_sign_in", () => ({
      status: "choose_account",
      ticket: "tkt",
      expires_in_s: 600,
      accounts: [
        { id: "a", email: "s•••@x.com", methods: ["google"], created_at: "2026-01-02" },
        { id: "b", email: "t•••@x.com", methods: ["email"], created_at: "2026-03-04" },
      ],
    }));
    ipc.handle("career_os_complete", () => ({ status: "added" }));
    ipc.handle("sign_in", () => "sam@example.com");
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null, settings: { ...SETTINGS, career_os_sign_in: true } })} />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with HubRuby" }));
    expect(await screen.findByText(/more than one account/)).toBeInTheDocument();
    expect(screen.getByText(/s•••@x.com/)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: "Use this account" })[0]);
    expect(screen.getByText(/Sign in to that account with Google or email/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(ipc.calls.some((c) => c.cmd === "career_os_complete")).toBe(true));
    const done = ipc.calls.find((c) => c.cmd === "career_os_complete");
    expect(done?.args.choice).toBe("existing");
    expect(done?.args.accountId ?? done?.args.account_id).toBe("a");
  });

  it("HubRuby sign-in: an unverified email offers the existing account or a new one", async () => {
    callRoutes();
    ipc.handle("career_os_sign_in", () => ({
      status: "existing_or_new",
      ticket: "tkt",
      expires_in_s: 600,
      verified: false,
      account: null,
    }));
    ipc.handle("career_os_complete", () => ({ status: "signed_in", name: "Sam", account: "new" }));
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null, settings: { ...SETTINGS, career_os_sign_in: true } })} />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with HubRuby" }));
    expect(await screen.findByText(/only a hint/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create a separate account" }));
    await waitFor(() => expect(ipc.calls.some((c) => c.cmd === "career_os_complete")).toBe(true));
    expect(ipc.calls.find((c) => c.cmd === "career_os_complete")?.args.choice).toBe("new");
  });

  it("HubRuby being down leaves the other buttons and says why", async () => {
    callRoutes();
    ipc.handle("career_os_sign_in", () => {
      throw { code: "career_os_unavailable", message: "down" };
    });
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null, settings: { ...SETTINGS, career_os_sign_in: true } })} />);
    await userEvent.click(screen.getByRole("button", { name: "Continue with HubRuby" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("HubRuby isn't answering");
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue with email" })).toBeInTheDocument();
  });

  it("a stage without email sign-in offers Google only", async () => {
    callRoutes();
    wrap(<CallScreen {...callProps({ tokenSet: false, signedInAs: null, careerOs: null, settings: { ...SETTINGS, email_sign_in: false, career_os_sign_in: false } })} />);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with email" })).not.toBeInTheDocument();
    expect(screen.getByText(/With your Google account\./)).toBeInTheDocument();
  });

  it("locked: the HubRuby step asks for the code", async () => {
    callRoutes();
    wrap(<CallScreen {...callProps({ locked: true, careerOs: { connected: false, available: true, required: true } })} />);
    expect(screen.getByRole("heading", { name: /Sign in.*done/ })).toBeInTheDocument();
    expect(screen.getByLabelText("One-time code")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Paste the whole code");
  });

  it("opens medium settings on hover, keeps them open across the gap, and restores only medium bounds on Escape", async () => {
    callRoutes();
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 800, height: 672 }));
    ipc.handle("plugin:window|outer_position", () => ({ x: 100, y: 100 }));
    ipc.handle("plugin:window|inner_position", () => ({ x: 100, y: 100 }));
    ipc.handle("plugin:window|cursor_position", () => ({ x: 355, y: 128 }));
    ipc.handle("plugin:window|scale_factor", () => 1);
    ipc.handle("get_settings", () => settingsView());
    ipc.handle("window_prefs", () => ({ opacity: 1, compact: false, click_through: false, on_top: true, hotkeys: {} }));
    wrapCallWindow(<CallScreen {...callProps()} />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
    await collapseToMedium();
    const surface = screen.getByRole("button", { name: "Keep medium window open" }).closest<HTMLElement>(".session-window")!;
    const gear = within(surface).getByRole("button", { name: "Quick settings" });
    await waitFor(() => expect(gear.closest("header")).not.toHaveAttribute("inert"));
    await userEvent.hover(gear);
    const menu = await screen.findByRole("dialog", { name: "Quick settings" });
    await screen.findByRole("slider", { name: "Window transparency" });
    expect(surface).toHaveAttribute("data-mini", "toolbar");
    expect(menu).toHaveStyle({ top: "64px" });
    fireEvent.pointerLeave(gear);
    fireEvent.pointerEnter(menu);
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(menu).toBeInTheDocument();
    expect(surface).toHaveAttribute("data-mini", "toolbar");
    await userEvent.click(within(menu).getByRole("switch", { name: "Keep on top" }));
    expect(ipc.calls.some(c => c.cmd === "set_window_on_top")).toBe(true);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quick settings" })).toBeNull());
    expect(surface).toHaveAttribute("data-mini", "toolbar");
    expect(gear).toHaveFocus();
    expect(ipc.calls.filter(c => c.cmd === "plugin:window|set_size").map(c => JSON.parse(JSON.stringify(c.args.value)))).toEqual([
      { Logical: { width: 280, height: 56 } },
      { Logical: { width: 280, height: 480 } },
      { Logical: { width: 280, height: 56 } },
    ]);
    await userEvent.click(gear);
    await screen.findByRole("dialog", { name: "Quick settings" });
    await userEvent.click(within(surface).getByRole("button", { name: "Expand setup" }));
    await waitFor(() => expect(surface).toHaveAttribute("data-mini", "full"));
    expect(screen.queryByRole("dialog", { name: "Quick settings" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    expect(JSON.parse(JSON.stringify(ipc.calls.filter(c => c.cmd === "plugin:window|set_size").slice(-1)[0]?.args.value))).toEqual({ Logical: { width: 800, height: 672 } });
  }, 15000);
  it("collapses to toolbar and dot, then restores the selected interview and native size", async () => {
    callRoutes();
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 1080, height: 780 }));
    ipc.handle("plugin:window|is_decorated", () => true);
    ipc.handle("plugin:window|is_maximized", () => false);
    wrapCallWindow(<CallScreen {...callProps()} />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
    await collapseToMedium();
    const compactRuby = await screen.findByRole("button", { name: "Keep medium window open" });
    const outline = compactRuby.parentElement!.querySelector(".session-compact-outline");
    fireEvent.pointerLeave(compactRuby.closest(".session-window")!);
    const dotRuby = await screen.findByRole("button", { name: "Expand compact toolbar" });
    expect(dotRuby).toBe(compactRuby);
    expect(dotRuby.parentElement!.querySelector(".session-compact-outline")).toBe(outline);
    await userEvent.click(dotRuby);
    await screen.findByRole("button", { name: "Keep medium window open" });
    await userEvent.click(screen.getByRole("button", { name: "Expand setup" }));
    await screen.findByRole("button", { name: "Medium window" });
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    expect(ipc.calls.filter((c) => c.cmd === "plugin:window|set_size").map((c) => JSON.parse(JSON.stringify(c.args.value)))).toEqual([
      { Logical: { width: 280, height: 56 } },
      { Physical: { width: 1080, height: 780 } },
    ]);
    expect(ipc.calls.filter((c) => c.cmd === "resize_compact_window").map((c) => c.args)).toEqual([
      { width: 64, height: 44 },
      { width: 280, height: 56 },
    ]);
  });

  it("selects the medium launcher without expanding to full setup", async () => {
    callRoutes();
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 800, height: 672 }));
    ipc.handle("plugin:window|scale_factor", () => 1);
    ipc.handle("plugin:window|is_focused", () => false);
    wrapCallWindow(<CallScreen {...callProps()} />);
    await collapseToMedium();
    const launcher = await screen.findByRole("button", { name: "Keep medium window open" });
    const surface = launcher.closest(".session-window")!;
    await act(() => emit("tauri://focus"));
    await userEvent.click(launcher);
    fireEvent.pointerLeave(surface);
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(surface).toHaveAttribute("data-mini", "toolbar");
    await userEvent.click(screen.getByRole("button", { name: "Expand setup" }));
    await waitFor(() => expect(surface).toHaveAttribute("data-mini", "full"));
  });

  it("keeps the full card open on blur, collapses on toolbar leave, and opens on ruby hover", async () => {
    callRoutes();
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 648, height: 480 }));
    ipc.handle("plugin:window|is_decorated", () => false);
    ipc.handle("plugin:window|is_maximized", () => false);
    ipc.handle("plugin:window|is_focused", () => false);
    ipc.handle("plugin:window|is_minimized", () => false);
    wrapCallWindow(<CallScreen {...callProps()} />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
    await act(() => emit("tauri://blur"));
    const surface = screen.getByRole("combobox", { name: "Application" }).closest(".session-window")!;
    fireEvent.pointerLeave(surface);
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(surface).toHaveAttribute("data-mini", "full");
    await collapseToMedium();
    fireEvent.pointerLeave(surface);
    const ruby = await screen.findByRole("button", { name: "Expand compact toolbar" });
    ipc.handle("plugin:window|inner_size", () => ({ width: 64, height: 44 }));
    ipc.handle("plugin:window|scale_factor", () => 1);
    ipc.handle("plugin:window|cursor_position", () => ({ x: 32, y: 22 }));
    fireEvent.pointerEnter(ruby);
    await screen.findByRole("button", { name: "Keep medium window open" });
    const expand = screen.getByRole("button", { name: "Expand setup" });
    await waitFor(() => expect(expand.closest("header")).not.toHaveAttribute("inert"));
    await userEvent.click(expand);
    expect(await screen.findByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
  });

  it("floats notices outside the card and hides them throughout compact transitions without remounting data", async () => {
    callRoutes();
    ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 648, height: 520 }));
    ipc.handle("plugin:window|is_decorated", () => false);
    ipc.handle("plugin:window|is_maximized", () => false);
    let completeResize!: () => void;
    let resize = new Promise<void>(resolve => { completeResize = resolve; });
    ipc.handle("plugin:window|set_size", () => resize);
    let settingsOpened = false;
    wrapCallWindow(<CallScreen {...callProps({ session: { ...initial, stopped: "unauthorized" }, onSettings: () => { settingsOpened = true; } })} />);
    const resumeNotice = await screen.findByText("Sign-in rejected");
    const surface = document.querySelector(".session-window")!;
    const card = surface.querySelector(".call-design")!;
    expect(resumeNotice.closest(".ui-toast-viewport")).not.toBeNull();
    expect(resumeNotice.closest(".call-design")).toBeNull();
    expect(card).not.toBeNull();
    expect(card).toContainElement(screen.getByRole("region", { name: "Session context" }));
    expect(resumeNotice).toBeVisible();
    const liveLoads = ipc.apiCalls("GET").filter(call => call.path === "/sessions/live").length;

    await collapseToMedium();
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "plugin:window|set_size")).toBe(true));
    try {
      expect(surface).toHaveAttribute("data-mini", "full");

      expect(screen.queryByText("Sign-in rejected")).not.toBeInTheDocument();

    } finally {
      await act(async () => { completeResize(); await resize; });
    }
    await screen.findByRole("button", { name: "Keep medium window open" });
    expect(card).toHaveAttribute("hidden");
    fireEvent.pointerLeave(surface);
    await screen.findByRole("button", { name: "Expand compact toolbar" });
    expect(screen.queryByText("Sign-in rejected")).not.toBeInTheDocument();


    await userEvent.click(screen.getByRole("button", { name: "Expand compact toolbar" }));
    resize = new Promise<void>(resolve => { completeResize = resolve; });
    const priorResizes = ipc.calls.filter(call => call.cmd === "plugin:window|set_size").length;
    await screen.findByRole("button", { name: "Keep medium window open" });
    await userEvent.click(screen.getByRole("button", { name: "Expand setup" }));
    await waitFor(() => expect(ipc.calls.filter(call => call.cmd === "plugin:window|set_size")).toHaveLength(priorResizes + 1));
    try {

      expect(screen.queryByText("Sign-in rejected")).not.toBeInTheDocument();
    } finally {
      await act(async () => { completeResize(); await resize; });
    }
    await screen.findByRole("button", { name: "Medium window" });
    expect(await screen.findByText("Sign-in rejected")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend");
    expect(ipc.apiCalls("GET").filter(call => call.path === "/sessions/live")).toHaveLength(liveLoads);
    await userEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(settingsOpened).toBe(true);
  });

  it("blocks compact controls during resizing without changing their disabled appearance", async () => {
    callRoutes();
    mockWindows("main");
    ipc.handle("plugin:window|inner_size", () => ({ width: 648, height: 480 }));
    ipc.handle("plugin:window|is_decorated", () => false);
    ipc.handle("plugin:window|is_maximized", () => false);
    let finishResize!: () => void;
    const resized = new Promise<void>(resolve => { finishResize = resolve; });
    ipc.handle("resize_compact_window", () => resized);
    wrapCallWindow(<CallScreen {...callProps()} />);
    await collapseToMedium();
    const ruby = await screen.findByRole("button", { name: "Keep medium window open" });
    const header = ruby.parentElement!;
    const start = within(header).getByRole("button", { name: "Start session" });
    const expand = within(header).getByRole("button", { name: "Expand setup" });
    const settings = within(header).getByRole("button", { name: "Quick settings" });
    fireEvent.pointerLeave(header.closest(".session-window")!);
    await waitFor(() => expect(ipc.calls.some(call => call.cmd === "resize_compact_window")).toBe(true));
    try {
      expect(header).toHaveAttribute("inert");
      expect(start).not.toBeDisabled();
      expect(ruby).not.toBeDisabled();
      expect(expand).not.toBeDisabled();
      expect(settings).not.toBeDisabled();
    } finally {
      await act(async () => { finishResize(); await resized; });
    }
    await screen.findByRole("button", { name: "Expand compact toolbar" });
    await waitFor(() => expect(header).not.toHaveAttribute("inert"));
  });

  it("ready: the next application is chosen without silently selecting a scheduled round", async () => {
    callRoutes();
    ipc.api("PATCH", /^\/applications\/a1$/, () => ({}));
    wrap(<CallScreen {...callProps()} />);
    expect(await screen.findByRole("option", { name: /Northwind · Backend/, hidden: true })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Application" })).toHaveValue("Northwind · Backend"));
    expect(ipc.apiCalls("PATCH")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.apiCalls("PATCH")).toEqual([{ method: "PATCH", path: "/applications/a1", body: { prepare_for_session: true, preparation_context: "real" } }]);
    const start = ipc.calls.find((c) => c.cmd === "start_session");
    expect(start?.args.request).toMatchObject({ mode: "interview", interview_id: null, job_id: "a1", store_transcript: true });
  });

  it("offers only Interview and Work and ignores old coding setup preferences", async () => {
    callRoutes();
    ipc.handle("get_settings", () => ({ settings: { ...SETTINGS, coding_mode: "assessment", coding_language: "C" } }));
    wrap(<CallScreen {...callProps()} />);
    await screen.findByRole("option", { name: /Northwind · Backend/, hidden: true });
    const types = screen.getByRole("radiogroup", { name: "Session type" });
    expect(within(types).getAllByRole("radio")).toHaveLength(2);
    expect(within(types).getByRole("radio", { name: "Interview" })).toBeChecked();
    expect(within(types).getByRole("radio", { name: "Work" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(ipc.calls.find((c) => c.cmd === "start_session")?.args.request).toMatchObject({ mode: "interview", no_call: false, platform: "other", job_id: "a1" });
    expect(ipc.calls.find((c) => c.cmd === "set_coding_prefs")).toBeUndefined();
  });

  it("asks a connected project from the live session workspace without opening the overlay", async () => {
    callRoutes();
    ipc.handle("work_connector_locals", () => []);
    ipc.handle("get_settings", () => settingsView({ account_scope: "scope-a" }));
    ipc.api("GET", /^\/work-connectors$/, () => ({ connectors: [
      { id: "laptop", label: "Office", project_label: "Orders", agent: "codex", online: true },
    ] }));
    ipc.api("POST", /^\/work-connectors\/laptop\/questions$/, (_path, body) => ({
      id: (body as { id: string }).id, status: "completed", answer: "Orders uses the ledger.", error: null,
    }));
    const session: SessionView = { ...initial, running: true, sessionId: "s1", connection: { state: "live", session_id: "s1", resumed: false } };
    wrap(<CallScreen {...callProps({ session })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Project AI" }));
    const panel = within(await screen.findByRole("region", { name: "Project AI conversation" }));
    await userEvent.selectOptions(await panel.findByLabelText("Work laptop and project"), "laptop");
    await userEvent.type(panel.getByLabelText("Project question"), "Where are orders stored?");
    await userEvent.click(panel.getByRole("button", { name: "Ask work laptop" }));
    expect(await panel.findByText("Orders uses the ledger.")).toBeVisible();
    expect(ipc.calls.some(call => call.cmd === "show_overlay")).toBe(false);
  });

  it("shows the active microphone-only route without a call-audio meter", async () => {
    callRoutes();
    const live: SessionView = { ...initial, microphoneOnly: true, running: true, sessionId: "s1" };
    wrap(<CallScreen {...callProps({ session: live })} />);
    expect(await screen.findByText("Microphone only · Call audio off")).toBeVisible();
    expect(screen.queryByText("Them")).not.toBeInTheDocument();
    expect(screen.getByText("You")).toBeVisible();
  });

  it("keeps the session type fixed once the session is live", async () => {
    callRoutes();
    const live: SessionView = { ...initial, running: true, sessionId: "s1", connection: { state: "live", session_id: "s1", resumed: false } };
    wrap(<CallScreen {...callProps({ session: live })} />);
    const preferences = await screen.findByRole("region", { name: "Session preferences" });
    expect(within(preferences).getByRole("radio", { name: "Bullets" })).toBeEnabled();
    expect(screen.queryByRole("radio", { name: /^(For )?(interviews?|work)$/i })).toBeNull();
    expect(ipc.calls.some(call => call.cmd === "set_mode")).toBe(false);
  });

  it("shown again: an application pulled meanwhile appears in Call for without a restart", async () => {
    callRoutes();
    const apps = [app("a1", "Northwind", "Backend", "interview")];
    ipc.api("GET", /^\/applications$/, () => ({ applications: apps }));
    const { rerender } = wrap(<CallScreen {...callProps({ active: true })} />);
    await screen.findByRole("option", { name: /Northwind · Backend/, hidden: true });
    expect(screen.queryByRole("option", { name: /Lumen/, hidden: true })).toBeNull();
    // Hidden on another tab while a Career-OS pull adds an application, then shown again.
    rerender(<ToastProvider><CallScreen {...callProps({ active: false })} /></ToastProvider>);
    apps.push(app("a2", "Lumen", "Payments"));
    rerender(<ToastProvider><CallScreen {...callProps({ active: true })} /></ToastProvider>);
    expect(await screen.findByRole("option", { name: /Lumen/, hidden: true })).toBeInTheDocument();
  });

  it("live: End call asks how to save it, then ends with a summary", async () => {
    callRoutes();
    ipc.handle("live_status", (): LiveStatus => ({
      running: true, session_id: "s1", stats: null,
      levels: { them_rms: 0.1, me_rms: 0.01, them_speech: 0, me_speech: 0, them_underruns: 0, me_underruns: 0 },
    }));
    const live: SessionView = { ...initial, running: true, sessionId: "s1", connection: { state: "live", session_id: "s1", resumed: false } };
    wrap(<CallScreen {...callProps({ session: live })} />);
    // Keep the call mounted through a real poll, including on a fast test runner.
    await waitFor(() => expect(screen.getByRole("meter", { name: "Them level" })).toHaveAttribute("aria-valuenow", "67"));
    expect(screen.getByRole("meter", { name: "You level" })).toHaveAttribute("aria-valuenow", "33");
    await userEvent.click(screen.getByRole("button", { name: "End session…" }));
    const dialog = screen.getByRole("alertdialog", { name: "End this session?" });
    expect(within(dialog).getByRole("button", { name: "End, transcript only" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Summarize and end" }));
    await waitFor(() => expect(ipc.calls.find((c) => c.cmd === "end_session")?.args).toEqual({ summarize: true }));
  });

  it("a call refused because another runs says so, with a way out", async () => {
    callRoutes();
    ipc.handle("end_other_session", () => "Ended the other session");
    wrap(<CallScreen {...callProps({ session: { ...initial, stopped: "session_active" } })} />);
    expect(await screen.findByText("Another session is active")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "End the other session" }));
    expect(await screen.findByText(/You can start now/)).toBeInTheDocument();
  });
});

// --- Accessibility ----------------------------------------------------------------------------

describe("accessibility", () => {
  const axeRun = async () => {
    const axe = (await import("axe-core")).default;
    const r = await axe.run(document.body, { rules: { "color-contrast": { enabled: false }, region: { enabled: false } } });
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
  };
  it("Call, Applications, Resumes, Work and Settings have no axe violations", async () => {
    callRoutes();
    workRoutes();
    ipc.api("GET", /^\/resumes$/, () => ({ base: resume("rb", "base", "Alex 2026"), versions: [resume("rt", "tailored", "Northwind v2", { id: "a1", company: "Northwind", role: "Backend" })] }));
    const screensToCheck: [string, ReactNode, () => Promise<unknown>][] = [
      ["Session", <CallScreen {...callProps()} />, () => screen.findByRole("combobox", { name: "Application" })],
      ["Session setup", <CallScreen {...callProps({ tokenSet: false, careerOs: null })} />, () => screen.findByRole("heading", { name: "Get ready for your first session" })],
      ["Applications", <Applications />, () => screen.findByRole("group", { name: "Application board" })],
      ["Resumes", <Resumes />, () => screen.findByText("Northwind v2")],
      ["Work", <Work />, () => screen.findByRole("tab", { name: "Work log" })],
      ["Settings", <SettingsScreen view={settingsView()} running={false} onSaved={() => {}} />, () => screen.findByRole("navigation", { name: "Settings sections" })],
    ];
    for (const [name, ui, ready] of screensToCheck) {
      const { unmount } = wrap(ui);
      await ready();
      expect({ name, violations: await axeRun() }).toEqual({ name, violations: [] });
      unmount();
    }
  });
});
