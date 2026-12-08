import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { accessRejected, rest, type ApplicationItem, type CareerOsConnection, type CareerOsItem, type CareerOsPage, type Stage,
  type TrackerBoardPage, type TrackerLayout, type WorkspaceRequestScope } from "./api";
import { defaultTrackerPanels, filterApplications, panelForApplication, trackerItems } from "./pairing";
import { useDataActivity } from "./usePolling";

export interface TrackerPanelFeed {
  cursor: string | null;
  loading: boolean;
  complete: boolean;
  error: string | null;
  total: number | null;
}
export interface TrackerCatalog { local: ApplicationItem[] | null | undefined; here: string | null }
interface BoardState {
  board: TrackerLayout | null;
  items: CareerOsItem[];
  panels: Record<string, TrackerPanelFeed>;
  linkedLocalIds: ReadonlySet<string>;
  loading: boolean;
  error: string | null;
}
type Stream = { stage: Stage | null; cursor: string | null; started: boolean; complete: boolean;
  busy: boolean; error: string | null; seen: Set<string> };
const stream = (stage: Stage | null): Stream => ({ stage, cursor: null, started: false, complete: false,
  busy: false, error: null, seen: new Set() });
const PAGE = 25;
const stages: Stage[] = ["offer", "rejected", "interview", "applied"];
const emptyState = (): BoardState => ({ board: null, items: [], panels: {}, linkedLocalIds: new Set(), loading: true, error: null });
const unavailable = (failure: unknown) => /\bHTTP (405|501)\b/i.test(String(failure));
const revoked = (failure: unknown) => accessRejected(failure) || /\bHTTP 404\b|revoked|not[ _-]?(linked|connected)|no longer accepts|HubRuby connection changed|workspace changed/i.test(String(failure));
function advance(feed: Stream, next: string | null) {
  if (next && feed.seen.has(next)) throw new Error("HubRuby returned a repeated page.");
  if (next) feed.seen.add(next);
  feed.cursor = next;
  feed.complete = !next;
  feed.started = true;
}
const boardIdentity = (layout: TrackerLayout | null | undefined) => JSON.stringify([layout?.id, layout?.version]);

/** A single account, selected profile and search. A view can pause this inventory without losing its cursors. */
class BoardInventory {
  private state = emptyState();
  private listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly snapshot = () => this.state;
  private mode: "new" | "grouped" | "stages" | "scan" | "complete" = "new";
  private active = false;
  private initialBusy = false;
  private refreshNeeded = false;
  private epoch = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private layout: TrackerLayout | null = null;
  private rows = new Map<string, CareerOsItem>();
  private change = 0;
  private rowChanges = new Map<string, number>();
  private totalChanges = new Map<string, number>();
  private lanes: Record<string, TrackerPanelFeed> = {};
  private linked = new Set<string>();
  private panelCursors = new Map<string, Stream>();
  private global = stream(null);
  private stageFeeds: Stream[] = [];
  private limits = new Map<string, number>();
  private waiting = new Map<string, number>();
  private failure: string | null = null;
  private catalog: TrackerCatalog | undefined;

  constructor(private scope: WorkspaceRequestScope, private connection: CareerOsConnection, private query: string,
    private onInvalid: () => void) {}
  private get panelList() { return this.layout?.lists ?? defaultTrackerPanels; }
  private key(item: CareerOsItem) { return JSON.stringify([item.user?.id ?? this.connection.user?.id ?? null, item.id]); }
  private merge(items: CareerOsItem[], requestedAt: number) {
    for (const row of items) {
      const key = this.key(row);
      if ((this.rowChanges.get(key) ?? 0) <= requestedAt) this.rows.set(key, row);
    }
  }
  private notify(state: BoardState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private emit() {
    if (this.mode === "stages" || this.mode === "scan" || this.mode === "complete") { this.emitLegacy(); return; }
    this.notify({ board: this.layout, items: Array.from(this.rows.values()), panels: { ...this.lanes },
      linkedLocalIds: this.linked, loading: this.initialBusy || (this.mode === "new" && !this.failure), error: this.failure });
  }
  updateCatalog(catalog?: TrackerCatalog) {
    this.catalog = catalog;
    if (this.mode !== "new" && this.mode !== "grouped") this.emitLegacy();
  }
  activate() {
    this.active = true;
    if (this.mode === "new" && !this.initialBusy && !this.failure) this.schedule(this.query ? 250 : 0);
    else this.schedule(0);
  }
  pause() { this.active = false; clearTimeout(this.timer); this.timer = undefined; }
  private schedule(delay: number) {
    if (!this.active || this.timer !== undefined || this.failure) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.active) return;
      if (this.mode === "new") void this.bootstrap();
      else this.pump();
    }, delay);
  }
  private clear() {
    ++this.epoch;
    clearTimeout(this.timer); this.timer = undefined;
    this.rows.clear(); this.rowChanges.clear(); this.totalChanges.clear(); this.lanes = {}; this.panelCursors.clear(); this.linked = new Set();
    this.global = stream(null); this.stageFeeds = []; this.waiting.clear(); this.limits.clear();
    this.layout = null; this.failure = null; this.initialBusy = false; this.mode = "new";
  }
  retire() { this.pause(); this.clear(); }
  accessFailure = (failure: unknown) => {
    if (!revoked(failure)) return;
    this.clear(); this.failure = String(failure); this.emit(); this.onInvalid();
  };
  private async bootstrap(refresh = false) {
    if (this.initialBusy || !this.active) return;
    const epoch = this.epoch, requestedAt = this.change;
    refresh ||= this.refreshNeeded;
    this.refreshNeeded = false;
    this.initialBusy = true; this.failure = null; this.emit();
    try {
      let legacySeed: CareerOsPage | undefined;
      try {
        const result = await rest.trackerBoard({ q: this.query, limit: PAGE }, this.scope, refresh);
        if (epoch !== this.epoch) return;
        if (result && "panels" in result && result.panels) {
          this.layout = result.board?.lists.length ? result.board : null;
          for (const panel of this.panelList) {
            if (!result.panels[panel.id]) throw new Error("HubRuby did not return the requested panels.");
            this.applyPanel(panel.id, result, requestedAt);
          }
          this.mode = "grouped";
          return;
        }
        if (result && "items" in result && Array.isArray(result.items)) legacySeed = result;
        else throw new Error("HubRuby returned an invalid application inventory.");
      } catch (error) {
        if (epoch !== this.epoch) return;
        if (!unavailable(error)) throw error;
      }
      // Every supported legacy CoRuby version has a scoped global inventory. Its first page also identifies its layout.
      if (!legacySeed && !this.active) return;
      const first = legacySeed ?? await rest.searchCareerOs({ q: this.query, limit: 50, include_board: true }, this.scope, refresh);
      if (epoch !== this.epoch) return;
      this.layout = first.board?.lists.length ? first.board : null;
      this.merge(first.items, requestedAt); advance(this.global, first.next_cursor ?? null);
      this.mode = this.global.complete ? "complete" : "stages";
      if (this.mode === "stages") this.stageFeeds = stages.map(stream);
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (revoked(error)) { this.accessFailure(error); return; }
      this.failure = String(error);
    } finally {
      if (epoch === this.epoch) { this.initialBusy = false; this.emit(); this.schedule(0); }
    }
  }
  private applyPanel(id: string, result: TrackerBoardPage, requestedAt: number) {
    const page = result.panels[id];
    if (!page || !Array.isArray(page.items) || !Number.isInteger(page.total) || page.total < 0 || (page.next_cursor !== null && typeof page.next_cursor !== "string")) throw new Error("HubRuby returned an invalid panel.");
    const feed = this.panelCursors.get(id) ?? stream(null);
    advance(feed, page.next_cursor ?? null);
    this.panelCursors.set(id, feed);
    this.merge(page.items, requestedAt);
    if (result.linked_local_ids) this.linked = new Set(result.linked_local_ids);
    const total = (this.totalChanges.get(id) ?? 0) > requestedAt ? this.lanes[id]?.total ?? page.total : page.total;
    this.lanes[id] = { total, cursor: feed.cursor, complete: feed.complete, loading: false, error: null };
  }
  private async loadPanel(id: string, refresh: boolean) {
    const old = this.lanes[id], feed = this.panelCursors.get(id);
    if (!old || !feed?.cursor || feed.busy || (!refresh && old.error)) return;
    const epoch = this.epoch, requestedAt = this.change;
    feed.busy = true; this.lanes[id] = { ...old, loading: true, error: null }; this.emit();
    try {
      const result = await rest.trackerBoard({ q: this.query, list_id: id, limit: PAGE, cursor: feed.cursor }, this.scope, refresh);
      if (epoch !== this.epoch) return;
      if (!result || !("panels" in result) || boardIdentity(result.board) !== boardIdentity(this.layout)) { this.restart(); return; }
      this.applyPanel(id, result, requestedAt);
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (revoked(error)) { this.accessFailure(error); return; }
      if (/\bHTTP 409\b/i.test(String(error)) && /application board changed|invalid.*cursor|cursor.*invalid|board.*revision|board.*version/i.test(String(error))) {
        this.restart(); return;
      }
      this.lanes[id] = { ...this.lanes[id], loading: false, error: String(error) };
    } finally { if (epoch === this.epoch) { feed.busy = false; this.emit(); } }
  }
  private restart() { this.clear(); this.refreshNeeded = true; this.emit(); if (this.active) void this.bootstrap(true); }
  refreshBoard = () => this.restart();
  private pump() {
    if (!this.active) return;
    if (this.mode === "scan") {
      if (!this.global.busy && !this.global.complete && !this.global.error) void this.legacyPage(this.global);
      return;
    }
    if (this.mode !== "stages") return;
    const feeds = this.stageFeeds;
    const pending = feeds.filter(s => !s.busy && !s.complete && !s.error);
    const requested = this.panelList.find(p => this.waiting.has(p.id))?.on_enter_stage;
    pending.sort((a, b) => Number(a.started) - Number(b.started) ||
      Number(b.stage === requested) - Number(a.stage === requested) || a.seen.size - b.seen.size);
    for (const feed of pending.slice(0, Math.max(0, 2 - feeds.filter(s => s.busy).length))) void this.legacyPage(feed);
  }
  private async legacyPage(feed: Stream) {
    const epoch = this.epoch, mode = this.mode, requestedAt = this.change;
    feed.busy = true;
    try {
      const page = await rest.searchCareerOs({ q: this.query, limit: 50, stage: feed.stage ?? undefined,
        cursor: feed.cursor, include_board: true }, this.scope, !!feed.error);
      if (epoch !== this.epoch || this.mode !== mode) return;
      if (boardIdentity(this.layout) !== boardIdentity(page.board)) { this.restart(); return; }
      if (feed.stage && page.items.some(item => item.stage !== feed.stage)) { this.useGlobalScan(); return; }
      advance(feed, page.next_cursor ?? null); this.merge(page.items, requestedAt);
      if ((mode === "scan" && feed.complete) || (mode === "stages" && this.stageFeeds.every(s => s.complete))) this.mode = "complete";
    } catch (error) {
      if (epoch !== this.epoch || this.mode !== mode) return;
      if (feed.stage && (unavailable(error) || /\bHTTP (400|422)\b/.test(String(error)))) { this.useGlobalScan(); return; }
      if (revoked(error)) { this.accessFailure(error); return; }
      feed.error = String(error);
    } finally {
      feed.busy = false;
      if (epoch === this.epoch) {
        this.emit();
        this.schedule(this.stageFeeds.some(s => !s.started && !s.error) && this.mode === "stages" ? 0 : 175);
      }
    }
  }
  private useGlobalScan() { this.mode = "scan"; this.stageFeeds = []; this.schedule(0); }
  private legacyGroups() {
    const merged = trackerItems(this.catalog?.local ?? [], Array.from(this.rows.values()), this.catalog?.here ?? this.scope.profile,
      this.connection, this.scope.profile);
    const groups = new Map<string, { total: number; remote: CareerOsItem[] }>();
    for (const row of filterApplications(merged, this.query)) {
      const id = panelForApplication(row, this.layout), group = groups.get(id) ?? { total: 0, remote: [] };
      ++group.total; if (row.remote) group.remote.push(row.remote);
      groups.set(id, group);
    }
    const linked = new Set(merged.flatMap(row => row.local && row.remote ? [row.local.id] : []));
    const unverified = new Set(filterApplications(merged, this.query).filter(row => row.local?.career_os && !row.remote)
      .map(row => panelForApplication(row, this.layout)));
    return { groups, linked, unverified };
  }
  private emitLegacy() {
    const { groups, linked, unverified } = this.legacyGroups();
    const panels: Record<string, TrackerPanelFeed> = {}, items: CareerOsItem[] = [];
    const singleProfile = this.connection.account_type === "user" || !!this.scope.profile;
    for (const panel of this.panelList) {
      const group = groups.get(panel.id), remote = group?.remote ?? [];
      const cap = this.limits.get(panel.id) ?? PAGE;
      const canonical = !this.layout && singleProfile;
      const source = this.mode === "scan" ? this.global : canonical ? this.stageFeeds.find(s => s.stage === panel.id) : undefined;
      const counted = this.mode === "complete" || (!!source?.complete && !unverified.has(panel.id));
      const error = source?.error ?? (this.mode === "stages" && !canonical ? this.stageFeeds.find(s => s.error)?.error : null) ?? null;
      const complete = counted && remote.length <= cap;
      const waiting = this.waiting.get(panel.id);
      if (waiting !== undefined && (remote.length > waiting || counted || error)) this.waiting.delete(panel.id);
      panels[panel.id] = { total: counted && this.catalog?.local ? group?.total ?? 0 : null,
        cursor: complete ? null : "legacy:" + cap + ":" + Math.min(cap, remote.length),
        complete, loading: !error && (this.waiting.has(panel.id) || (!remote.length && !counted)), error };
      items.push(...remote.slice(0, cap));
    }
    this.notify({ board: this.layout, items, panels, linkedLocalIds: linked, loading: this.initialBusy, error: this.failure });
  }
  more = (id?: string) => {
    if (!id || !this.active) return;
    if (this.mode === "grouped") { void this.loadPanel(id, false); return; }
    const lane = this.state.panels[id];
    if (!lane || lane.complete || lane.error || this.waiting.has(id)) return;
    const count = this.legacyGroups().groups.get(id)?.remote.length ?? 0, cap = this.limits.get(id) ?? PAGE;
    if (count <= cap) this.waiting.set(id, count);
    this.limits.set(id, Math.max(cap, count > cap ? cap + PAGE : count + PAGE));
    this.emitLegacy(); this.pump();
  };
  retry = (id?: string) => {
    if (!this.active) return;
    if (this.failure) { this.restart(); return; }
    if (id && this.mode === "grouped") { void this.loadPanel(id, true); return; }
    for (const feed of [this.global, ...this.stageFeeds]) if (feed.error) feed.error = null;
    this.emit(); this.pump();
  };
  saved = (source: CareerOsItem, local: ApplicationItem, refreshed: boolean) => {
    const key = this.key(source), row = this.rows.get(key);
    if (!row) return;
    this.rowChanges.set(key, ++this.change);
    this.rows.set(key, { ...row, pulled: { application_id: local.id, pulled_at: local.career_os?.pulled_at ?? local.updated_at,
      changed: !refreshed && !!row.pulled?.changed, tracker: { company: local.company, role: local.role, stage: local.stage,
        tracker_placement: local.tracker_placement } } });
    if (this.mode === "grouped" && !this.linked.has(local.id)) this.linked = new Set([...this.linked, local.id]);
    this.emit();
  };
  adjustPanelCounts = (from: string | null, to: string | null) => {
    if (from === to || this.mode !== "grouped") return;
    for (const [id, delta] of [[from, -1], [to, 1]] as const) {
      const lane = id && this.lanes[id];
      if (id && lane && lane.total !== null) {
        this.totalChanges.set(id, ++this.change);
        this.lanes[id] = { ...lane, total: Math.max(0, lane.total + delta) };
      }
    }
    this.emit();
  };
}

export function useTrackerBoardInventory(active: boolean, connection: CareerOsConnection | null | undefined,
  scope: WorkspaceRequestScope | undefined, text: string, onInvalid: () => void, catalog?: TrackerCatalog) {
  const account = scope?.accountScope, profile = scope?.profile ?? null;
  const source = useMemo(() => new BoardInventory({ accountScope: account ?? "", profile },
    connection ?? { available: false, connected: false }, text.trim().slice(0, 200), onInvalid),
    // Identity fields cover the entire selected authority, while labels do not affect its results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [account, profile, connection?.connected, connection?.account_type, connection?.user?.id, text.trim().slice(0, 200), onInvalid]);
  const enabled = useDataActivity(active && !!scope && !!connection?.connected);
  useLayoutEffect(() => () => source.retire(), [source]);
  useLayoutEffect(() => { source.updateCatalog(catalog); }, [source, catalog?.local, catalog?.here]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!enabled) return;
    source.activate();
    return () => source.pause();
  }, [source, enabled]);
  const state = useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot);
  return { ...state, loading: enabled && state.loading, more: source.more, retry: source.retry, saved: source.saved,
    accessFailure: source.accessFailure, adjustPanelCounts: source.adjustPanelCounts, refreshBoard: source.refreshBoard };
}
