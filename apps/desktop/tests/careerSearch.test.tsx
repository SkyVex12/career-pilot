import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Applications } from "../src/Applications";
import type { ApplicationItem, CareerOsConnection, CareerOsItem } from "../src/api";
import { ProfileContext } from "../src/profiles";
import { ToastProvider } from "../src/ui";
import { app, detail } from "./fixtures";
import { dragTrackerCard } from "./dragTrackerCard";
import { ipc } from "./ipc";

const scope = { accountScope: "account-1", profile: null };
const link: CareerOsConnection = { available: true, connected: true, account_type: "user", user: { id: "self", name: "Alex" } };
const sourcePath = /^\/career-os\/applications$/;
const openPath = /^\/career-os\/applications\/external\/open$/;
function source(id: string, company: string, extra: Partial<CareerOsItem> = {}): CareerOsItem {
  return { id, company, role: "Engineer", stage: "applied", url: null, source_site: null, created_at: "", updated_at: "",
    profile_id: "me", user: link.user!, resume: "tailored", pulled: null, ...extra };
}
function setup(items: ApplicationItem[] = []) {
  ipc.api("GET", /^\/applications$/, () => ({ applications: items }));
  ipc.api("GET", /^\/interviews$/, () => ({ interviews: [] }));
  ipc.api("GET", /^\/resumes$/, () => ({ base: null, versions: [] }));
}
const tree = (props: React.ComponentProps<typeof Applications> = {}) =>
  <ToastProvider><ProfileContext.Provider value={{ current: null, here: "me", profiles: [] }}>
    <Applications workspaceScope={scope} hubRubyConnection={link} {...props} /></ProfileContext.Provider></ToastProvider>;
const prepared = () => ({ ...detail(app("local-7", "Harbor", "Engineer")), profile_id: "me",
  career_os: { application_id: "external", content_hash: null, pulled_at: "" } });

it("lists linked and native roles directly, paginates metadata and never prepares documents while browsing", async () => {
  setup([app("native", "Native", "Analyst")]);
  ipc.api("GET", sourcePath, path => path.includes("cursor=")
    ? { items: [source("b", "Beacon"), source("a", "Harbor")], next_cursor: null }
    : { items: [source("a", "Harbor")], next_cursor: "page 2" });
  render(tree());
  expect(await screen.findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /pull|import/i })).toBeNull();
  expect(within(screen.getByRole("group", { name: "Application board" })).queryByText(/resume/i)).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "List" }));
  expect(screen.getByText("HubRuby tailored resume")).toBeVisible();
  await userEvent.click(screen.getByRole("radio", { name: "Board" }));
  await userEvent.click(screen.getByRole("button", { name: "Load more applications" }));
  expect(await screen.findByRole("button", { name: "Beacon Engineer" })).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Harbor Engineer" })).toHaveLength(1);
  expect(ipc.apiCalls("GET").filter(c => c.path.startsWith("/career-os/")).map(c => c.path)).toEqual([
    "/career-os/applications?limit=50", "/career-os/applications?limit=50&cursor=page%202"]);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
});


it("opens only the chosen linked role under its scope and shows the returned materials", async () => {
  setup();
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Harbor")], next_cursor: null }));
  ipc.api("POST", openPath, prepared);
  render(tree());
  await userEvent.click(await screen.findByRole("button", { name: "Harbor Engineer" }));
  const record = within(await screen.findByRole("region", { name: "Application" }));
  expect(await record.findByText("We build routing.")).toBeInTheDocument();
  expect(record.getByRole("button", { name: "Mock interview" })).toBeEnabled();
  expect(ipc.apiCalls("POST")).toEqual([{ method: "POST", path: "/career-os/applications/external/open", body: { user_id: "self" } }]);
  expect(ipc.calls.find(c => c.args.path === "/career-os/applications/external/open")?.args.workspaceScope).toEqual(scope);
  expect(ipc.apiCalls("GET").some(c => c.path === "/applications/external")).toBe(false);
  await userEvent.click(record.getByRole("button", { name: "Application actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /Delete application/ }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("still appear in Interview Tracker");
});

it("deduplicates prepared roles and refreshes changed source material only on use", async () => {
  const existing = prepared(); setup([existing]);
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Old source name", { pulled: { application_id: existing.id,
    changed: true, pulled_at: "", tracker: { company: "Harbor", role: "Engineer", stage: "offer" } } })], next_cursor: null }));
  ipc.api("POST", openPath, () => ({ ...existing, jd_text: "New source description" }));
  render(tree());
  const card = await within(await screen.findByRole("region", { name: "Offer" })).findByRole("button", { name: "Harbor Engineer" });
  expect(screen.getAllByRole("button", { name: "Harbor Engineer" })).toHaveLength(1);
  expect(ipc.apiCalls("POST")).toHaveLength(0);
  await userEvent.click(card);
  expect(await screen.findByText("New source description")).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(1);
});

it("opens a managed role in its verified owner's workspace for detail or mock without patching Me", async () => {
  setup();
  const handoff = vi.fn(), delegated = source("external", "Harbor", { profile_id: null, user: { id: "person-2", name: "Jordan" } });
  ipc.api("GET", sourcePath, () => ({ items: [delegated], next_cursor: null }));
  ipc.api("POST", openPath, () => ({ ...prepared(), profile_id: "their-profile" }));
  render(tree({ hubRubyConnection: { ...link, account_type: "admin" }, onHubRubyOpen: handoff }));
  expect(await screen.findByText("Jordan")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open to edit stage" })).toBeNull();
  const card = screen.getByRole("button", { name: "Harbor Engineer" });
  expect(card).toHaveAccessibleDescription("HubRuby · Jordan");
  expect(card.closest("li")?.querySelector(".tracker-grip")).toBeNull();
  await userEvent.click(card);
  await waitFor(() => expect(handoff).toHaveBeenCalledWith("their-profile", { id: "local-7", role: "Engineer", action: "detail" }));
  await userEvent.click(screen.getByRole("button", { name: "Start mock interview for Engineer at Harbor" }));
  await waitFor(() => expect(handoff).toHaveBeenCalledWith("their-profile", { id: "local-7", role: "Engineer", action: "mock" }));
  expect(ipc.apiCalls("POST").every(c => (c.body as { user_id: string }).user_id === "person-2")).toBe(true);
  expect(ipc.apiCalls("PATCH")).toHaveLength(0);
});


it("debounces linked search, drops late results, and clears remote-only rows on unlink", async () => {
  setup([app("native", "Native", "Analyst")]);
  let release!: (response: { items: CareerOsItem[]; next_cursor: null }) => void;
  ipc.api("GET", sourcePath, path => path.includes("q=old") ? new Promise(resolve => { release = resolve; }) :
    { items: path.includes("q=new") ? [source("new", "New employer")] : [], next_cursor: null });
  const view = render(tree());
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "old" } });
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.change(input, { target: { value: "new" } });
  expect(await screen.findByRole("button", { name: "New employer Engineer" })).toBeVisible();
  await act(async () => { release({ items: [source("old", "Old employer")], next_cursor: null }); });
  expect(screen.queryByText("Old employer")).toBeNull();
  view.rerender(tree({ hubRubyConnection: { available: true, connected: false } }));
  expect(screen.queryByText("New employer")).toBeNull();
  fireEvent.change(input, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
});

it("shows a separate recoverable linked-list failure and never declares an inaccessible list empty", async () => {
  setup(); let fails = true;
  ipc.api("GET", sourcePath, () => { if (fails) throw new Error("Provider unavailable"); return { items: [source("x", "Recovered")], next_cursor: null }; });
  render(tree());
  expect(await screen.findByText("Could not load HubRuby applications")).toBeVisible();
  expect(screen.queryByText("No applications yet")).not.toBeInTheDocument();
  fails = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry HubRuby" }));
  expect(await screen.findByRole("button", { name: "Recovered Engineer" })).toBeVisible();
});


it("clears remote rows on revoked action and preserves local roles while access is rechecked", async () => {
  setup([app("native", "Native", "Analyst")]); let revoked = false; const recheck = vi.fn();
  ipc.api("GET", sourcePath, () => { if (revoked) throw new Error("HubRuby no longer accepts this link; connect again (HTTP 409)"); return { items: [source("external", "Harbor")], next_cursor: null }; });
  ipc.api("POST", openPath, () => { revoked = true; throw new Error("HubRuby no longer accepts this link; connect again (HTTP 409)"); });
  render(tree({ onRetryHubRubyLink: recheck }));
  await userEvent.click(await screen.findByRole("button", { name: "Harbor Engineer" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Harbor Engineer" })).toBeNull());
  expect(screen.getByRole("button", { name: "Native Analyst" })).toBeVisible();
  expect(await screen.findByRole("button", { name: "Retry HubRuby" })).toBeVisible();
  expect(recheck).toHaveBeenCalledOnce();
});
it("materializes only the selected role for stage changes and patches its verified local UUID", async () => {
  setup();
  ipc.api("GET", sourcePath, () => ({ items: [source("external", "Harbor"), source("x", "Beacon")], next_cursor: null }));
  ipc.api("POST", openPath, prepared);
  ipc.api("PATCH", /^\/applications\/local-7$/, () => ({ ...prepared(), stage: "offer" }));
  render(tree());
  const card = await screen.findByRole("button", { name: "Harbor Engineer" });
  dragTrackerCard(card, screen.getByRole("region", { name: "Offer" }));
  expect(await within(screen.getByRole("region", { name: "Offer" })).findByRole("button", { name: "Harbor Engineer" })).toBeVisible();
  expect(ipc.apiCalls("POST")).toHaveLength(1);
  expect(ipc.apiCalls("PATCH")).toEqual([{ method: "PATCH", path: "/applications/local-7", body: { stage: "offer" } }]);
  expect(ipc.calls.find(c => c.args.method === "PATCH")?.args.workspaceScope).toEqual(scope);
});
it("distinguishes pending and failed account-link discovery from an empty tracker", async () => {
  setup(); const retry = vi.fn();
  const view = render(tree({ hubRubyConnection: null }));
  expect(await screen.findByText("Checking the HubRuby connection…")).toBeVisible();
  expect(screen.queryByText("No applications yet")).toBeNull();
  view.rerender(tree({ hubRubyConnection: null, hubRubyLinkError: "Cannot reach the server", onRetryHubRubyLink: retry }));
  await userEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByText("No applications yet")).toBeNull();
});
