import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type DocumentItem } from "../src/api";
import { InterviewDocuments } from "../src/InterviewDocuments";
import { ipc } from "./ipc";

const documentItem = (id: string, applicationId: string | null = null): DocumentItem => ({
  id, label: `${id}.md`, application_id: applicationId, job_id: applicationId, kind: "interview_document",
  status: "ingested", content_type: "text/markdown", created_at: "2026-12-01T12:00:00Z",
});

function Setup({ applicationId = null }: { applicationId?: string | null }) {
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  return <>
    <InterviewDocuments applicationId={applicationId} selectedIds={ids} onSelectionChange={setIds} onBusyChange={setBusy} />
    <button disabled={busy}>Start interview</button>
  </>;
}

afterEach(() => vi.restoreAllMocks());

const openMaterials = () => userEvent.click(screen.getByRole("button", { name: "Documents" }));

describe("interview document uploads", () => {
  it("adds to a selection from previously uploaded materials without uploading again", async () => {
    const docs = [documentItem("portfolio"), documentItem("panel")];
    ipc.api("GET", /^\/documents$/, () => ({ documents: docs, digest: null }));
    render(<Setup />);
    expect(screen.getByRole("button", { name: "Add documents" })).toBeVisible();
    await openMaterials();
    await userEvent.click(await screen.findByRole("checkbox", { name: "portfolio.md" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search saved materials" }), "panel");
    await userEvent.click(screen.getByRole("checkbox", { name: "panel.md" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Documents" })).toHaveTextContent("2 materials selected");
    expect(screen.getByRole("button", { name: "Documents" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("textbox", { name: "Search saved materials" })).toHaveFocus();
    expect(screen.getByRole("checkbox", { name: "portfolio.md" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "panel.md" })).toBeChecked();
    await userEvent.tab();
    expect(screen.getByRole("checkbox", { name: "portfolio.md" })).toHaveFocus();
    await userEvent.keyboard(" {Escape}");
    expect(screen.getByRole("button", { name: "Documents" })).toHaveTextContent("panel.md");
    expect(ipc.apiCalls("POST")).toHaveLength(0);
  });

  it("distinguishes a pending read, a failed read, and an empty collection and preserves tab order", async () => {
    let fail!: (error: Error) => void;
    ipc.api("GET", /^\/documents$/, () => new Promise((_resolve, reject) => { fail = reject; }));
    render(<Setup />);
    await openMaterials();
    const saved = within(screen.getByRole("dialog", { name: "Saved materials" }));
    expect(saved.getByRole("status")).toHaveTextContent("Loading saved materials");
    expect(saved.queryByText(/No saved materials/)).toBeNull();
    await act(async () => fail(new Error("Cannot load materials")));
    expect(saved.getByRole("alert")).toHaveTextContent("Cannot load materials");
    expect(saved.queryByText(/No saved materials/)).toBeNull();
    ipc.api("GET", /^\/documents$/, () => ({ documents: [], digest: null }));
    await userEvent.click(saved.getByRole("button", { name: "Refresh documents" }));
    expect(await saved.findByText(/No saved materials yet/)).toBeVisible();
    await userEvent.click(saved.getByRole("textbox"));
    await userEvent.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Documents" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Add documents" })).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("accepts both Word formats in the file picker and selects them for the interview", async () => {
    const docs: DocumentItem[] = [documentItem("selected"), documentItem("other-role", "app2")];
    ipc.api("GET", /^\/documents$/, () => ({ documents: docs, digest: null }));
    const upload = vi.spyOn(api, "uploadDocument").mockImplementation(async (_kind, file) => {
      const doc = { ...documentItem(file.name), label: file.name, content_type: file.type };
      docs.push(doc);
      return doc;
    });
    const files = [
      new File(["portfolio"], "Portfolio.DOC", { type: "application/msword" }),
      new File(["brief"], "Brief.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
    ];
    render(<Setup />);
    await openMaterials();
    await userEvent.click(await screen.findByRole("checkbox", { name: "selected.md" }));
    expect(screen.queryByRole("checkbox", { name: "other-role.md" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Add documents" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.upload(screen.getByLabelText("Choose interview documents"), files);
    await openMaterials();
    expect(screen.getByRole("checkbox", { name: "selected.md" })).toBeChecked();
    for (const file of files) {
      expect(upload).toHaveBeenCalledWith("interview_document", file, { application_id: null, label: file.name });
      expect(await screen.findByRole("checkbox", { name: file.name })).toBeChecked();
    }
  });

  it("keeps successful files selected across a failed upload and permits clearing a processing file", async () => {
    const docs: DocumentItem[] = [
      documentItem("general"), documentItem("other-role", "app2"),
      { ...documentItem("resume"), kind: "resume" }, { ...documentItem("jd", "app1"), kind: "job_description" },
    ];
    ipc.api("GET", /^\/documents$/, () => ({ documents: docs, digest: null }));
    const upload = vi.spyOn(api, "uploadDocument").mockImplementation(async (_kind, file) => {
      if (file.name === "broken.pdf") throw new Error("Unreadable PDF");
      const doc = { ...documentItem("brief", "app1"), status: "ingesting" as const };
      docs.push(doc);
      return doc;
    });
    const file = new File(["notes"], "brief.md");
    render(<Setup applicationId="app1" />);
    await userEvent.upload(screen.getByLabelText("Choose interview documents"), [file, new File(["broken"], "broken.pdf")]);
    await openMaterials();

    expect(upload).toHaveBeenCalledWith("interview_document", file, { application_id: "app1", label: "brief.md" });
    expect(screen.getByRole("checkbox", { name: "brief.md" })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "other-role.md" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "general.md" })).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "resume.md" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "jd.md" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "brief.md" })).toHaveAccessibleDescription("This application");
    expect(screen.getByRole("checkbox", { name: "general.md" })).toHaveAccessibleDescription("General");
    expect(screen.getByRole("alert")).toHaveTextContent("broken.pdf");
    expect(screen.getByRole("button", { name: "Start interview" })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "brief.md" }));
    expect(screen.getByRole("button", { name: "Start interview" })).toBeEnabled();
  });

  it("removes a saved general document after confirmation", async () => {
    const docs = [documentItem("notes")];
    ipc.api("GET", /^\/documents$/, () => ({ documents: docs, digest: null }));
    ipc.api("DELETE", /^\/documents\/notes$/, () => null);
    render(<Setup />);
    await openMaterials();
    await userEvent.click(await screen.findByRole("checkbox", { name: "notes.md" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete notes.md" }));
    const dialog = screen.getByRole("alertdialog");
    expect(ipc.apiCalls("DELETE")).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete document" }));
    await openMaterials();
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "notes.md" })).toBeNull());
    expect(ipc.apiCalls("DELETE")[0]?.path).toBe("/documents/notes");
    expect(screen.getByRole("button", { name: "Start interview" })).toBeEnabled();
  });

  it("stops a batch when the setup scope changes while a file is uploading", async () => {
    const docs = [documentItem("general")];
    ipc.api("GET", /^\/documents$/, () => ({ documents: docs, digest: null }));
    let finish!: (doc: DocumentItem) => void;
    const upload = vi.spyOn(api, "uploadDocument").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<Setup key="app1" applicationId="app1" />);
    await userEvent.upload(screen.getByLabelText("Choose interview documents"), [new File(["a"], "brief.md"), new File(["b"], "extra.md")]);
    expect(screen.getByRole("button", { name: "Start interview" })).toBeDisabled();
    view.rerender(<Setup key="general" />);
    await openMaterials();
    await screen.findByRole("checkbox", { name: "general.md" });
    await act(async () => finish(documentItem("brief", "app1")));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("checkbox", { name: "brief.md" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start interview" })).toBeEnabled();
  });
});
