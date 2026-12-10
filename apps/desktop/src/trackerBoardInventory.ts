import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { accessRejected, rest, type ApplicationItem, type CareerOsConnection, type CareerOsItem, type CareerOsPage, type Stage,
  type TrackerBoardPage, type TrackerLayout, type WorkspaceRequestScope } from "./api";
import { applicationMatches, defaultTrackerPanels, localTrackerItem, panelForApplication, trackerRowMapper, type TrackerItem } from "./pairing";
import { legacyPageSize, legacyReadBudget, StageOffsetCount, countHintKey, readCountHints, saveCountHints, type OffsetProbe, type LegacyReadBudget } from "./legacyTrackerReads";
import { useDataActivity } from "./usePolling";

export interface TrackerPanelFeed {
  cursor: string | null;
  loading: boolean;
  complete: boolean;
  error: string | null;
  total: number | null;
  counting?: boolean;
}
export interface TrackerCatalog { local: ApplicationItem[] | null | undefined; here: string | null; hintScope?: string }
interface BoardState {
  board: TrackerLayout | null;
  items: CareerOsItem[];
  panels: Record<string, TrackerPanelFeed>;
  linkedLocalIds: ReadonlySet<string>;
  loading: boolean;
  error: string | null;
}
type Stream = { stage: Stage | null; cursor: string | null; started: boolean; complete: boolean;
  busy: boolean; error: string | null; seen: Set<string>; read: number; offsets?: StageOffsetCount };
const stream = (stage: Stage | null): Stream => ({ stage, cursor: null, started: false, complete: false,
  busy: false, error: null, seen: new Set(), read: 0 });
const PAGE = 25;
const stages: Stage[] = ["offer", "rejected", "interview", "applied"];
const emptyState = (): BoardState => ({ board: null, items: [], panels: {}, linkedLocalIds: new Set(), loading: true, error: null });
const unavailable = (failure: unknown) => /\bHTTP (405|501)\b/i.test(String(failure));
const gatewayUnavailable = (failure: unknown) => /\bHTTP (502|503|504)\b/i.test(String(failure));
const searchRetryDelays = [400, 1200];
export function searchRetryDelay(query: string, failure: unknown, attempt: number): number | undefined {
  return query && gatewayUnavailable(failure) ? searchRetryDelays[attempt] : undefined;
}
const throttled = (failure: unknown) => /\bHTTP 429\b/i.test(String(failure));
const revoked = (failure: unknown) => accessRejected(failure) || /\bHTTP 404\b|revoked|not[ _-]?(linked|connected)|no longer accepts|HubRuby connection changed|workspace changed/i.test(String(failure));
function advance(feed: Stream, next: string | null) {
  if (next && feed.seen.has(next)) throw new Error("HubRuby returned a repeated page.");
  if (next) feed.seen.add(next);
  feed.cursor = next;
  feed.complete = !next;
  feed.started = true;
}
const boardIdentity = (layout: TrackerLayout | null | undefined) => JSON.stringify([layout?.id, layout?.version]);

// Update only the source rows present in each legacy page. Re-grouping every previous page
// after every network response made a large board progressively slower to count.
class LegacyProjection {
  readonly groups = new Map<string, { total: number; remote: Map<string, CareerOsItem>; unresolved: number }>();
  readonly linked = new Set<string>();
  private previous = new Map<string, { panel: string; unresolved: boolean }>();
  private matches;
  private fromSource;
  constructor(catalog: TrackerCatalog | undefined, private layout: TrackerLayout | null, query: string,
    connection: CareerOsConnection, scope: WorkspaceRequestScope) {
    const local = catalog?.local ?? [];
    this.matches = applicationMatches(query);
    this.fromSource = trackerRowMapper(local, catalog?.here ?? scope.profile, connection, scope.profile);
    for (const item of local) this.update(localTrackerItem(item));
  }
  source(item: CareerOsItem) { this.update(this.fromSource(item)); }
  private update(row: TrackerItem) {
    if (row.remote && row.local) this.linked.add(row.local.id);
    const old = this.previous.get(row.id);
    const next = this.matches(row) ? panelForApplication(row, this.layout) : null;
    if (old) {
      const group = this.groups.get(old.panel)!;
      --group.total;
      if (old.unresolved) --group.unresolved;
      if (next !== old.panel) group.remote.delete(row.id);
      this.previous.delete(row.id);
    }
    if (next === null) return;
    const group = this.groups.get(next) ?? { total: 0, remote: new Map<string, CareerOsItem>(), unresolved: 0 };
    const unresolved = !!row.local?.career_os && !row.remote;
    ++group.total;
    if (unresolved) ++group.unresolved;
    if (row.remote) group.remote.set(row.id, row.remote);
    this.groups.set(next, group);
    this.previous.set(row.id, { panel: next, unresolved });
  }
}

const cacheLifetime = 5 * 60 * 1000;
const openingLifetime = 30_000;
const maxCachedSearchRows = 500;
const maxCachedDefaultRows = 12_000;
const maxCachedQueries = 4;

function firstBoardPage(scope: WorkspaceRequestScope, query = "", refresh = false) {
  return rest.trackerBoard({ limit: PAGE, progressive: true, ...(query ? { q: query } : { complete_if_small: true, complete_board_limit: 500 }) }, scope, refresh);
}

// The workspace can start the one opening request while the signed-in Start screen is visible.
// Tracker claims the same promise, even if the user navigates before the response arrives.
class TrackerOpening {
  private entry?: { read: ReturnType<typeof firstBoardPage>; expires: number };
  private claimed = false;
  constructor(private scope: WorkspaceRequestScope, private budget: LegacyReadBudget) {}
  prepare() {
    if (this.claimed) return;
    if (this.entry && Date.now() < this.entry.expires) return;
    if (this.budget.avoidExpensiveBootstrap() || this.budget.delayForThrottle() > 0) return;
    const read = firstBoardPage(this.scope);
    const entry = { read, expires: Infinity };
    this.entry = entry;
    void read.then(() => { entry.expires = Date.now() + openingLifetime; }, error => {
      if (this.entry?.read !== read) return;
      if (throttled(error)) this.budget.throttled(error);
      // A known legacy response should still lead straight to its supported paging path.
      if (unavailable(error)) entry.expires = Date.now() + openingLifetime;
      else this.clear();
    });
  }
  take() {
    this.claimed = true;
    const entry = this.entry;
    this.clear();
    if (entry && Date.now() < entry.expires) return entry.read;
  }
  clear() { this.entry = undefined; }
}

export const TrackerOpeningContext = createContext<TrackerOpening | null>(null);

export function useTrackerOpening(scope: WorkspaceRequestScope | undefined, connection: CareerOsConnection | null, prepare: boolean) {
  const account = scope?.accountScope, profile = scope?.profile ?? null, owner = connection?.user?.id ?? null;
  const connected = connection?.connected, accountType = connection?.account_type, linkedAt = connection?.connected_at;
  const opening = useMemo(() => account && owner && connected
    ? new TrackerOpening({ accountScope: account, profile }, legacyReadBudget(account, owner)) : null,
    [account, profile, connected, accountType, owner, linkedAt]);
  const active = useDataActivity(prepare);
  useEffect(() => {
    if (!opening) return;
    const off = listen<string>("copilot://data-changed", event => {
      if (/^\/(applications|career-os)(\/|$)/.test(event.payload)) opening.clear();
    });
    return () => { opening.clear(); void off.then(unlisten => unlisten()); };
  }, [opening]);
  useEffect(() => {
    if (!active || !opening) return;
    const timer = setTimeout(() => opening.prepare(), 0);
    return () => clearTimeout(timer);
  }, [active, opening]);
  return opening;
}

/** A single account, selected profile and search. A view can pause this inventory without losing its cursors. */
class BoardInventory {
  private state = emptyState();
  private listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly snapshot = () => this.state;
  private mode: "new" | "grouped" | "stages" | "scan" | "complete" = "new";
  private active = false;
  private initialBusy = false;
  private searchRetries = 0;
  private previewRows: CareerOsItem[] = [];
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
  private panelCursors = new Map<string, Stream & { pageLimit: number }>();
  private global = stream(null);
  private firstFlatKeys: string[] = [];
  private stageFeeds: Stream[] = [];
  private limits = new Map<string, number>();
  private waiting = new Map<string, number>();
  private failure: string | null = null;
  private catalog: TrackerCatalog | undefined;
  private localById?: Map<string, ApplicationItem>;
  private projection: LegacyProjection | undefined;
  private verifiedAt = 0;
  private readonly createdAt = Date.now();
  private sharedRows = false;
  private unconfirmedCopies = new Set<string>();
  private inFlight = 0;
  private checkingTotal = false;
  private checkedTotal: number | null = null;
  private checkedCopies = new Set<string>();
  private copyFlights = 0;
  private checkedHint = false;
  private globalHintConfirmed: number | null = null;
  private hintKey: string | null = null;
  private hints: Record<string, number> = {};
  private knownCopies = new Map<string, { key: string; sourceId: string; originalStage: string; company: string; role: string; stage: Stage; localSignature: string }>();

  canReuse(now: number) {
    return !this.failure && now - (this.verifiedAt || this.createdAt) < cacheLifetime &&
      this.rows.size <= (this.query ? maxCachedSearchRows : maxCachedDefaultRows);
  }
  seedFrom(source: BoardInventory) {
    if (source.query || !source.verifiedAt || !source.canReuse(Date.now())) return;
    this.layout = source.layout;
    if (source.mode !== "complete") {
      const matches = applicationMatches(this.query);
      this.previewRows = source.snapshot().items.filter(row => matches(row.pulled?.tracker ?? row));
      this.emit();
      return;
    }
    this.rows = source.rows;
    this.sharedRows = true;
    this.mode = "complete";
    this.verifiedAt = source.verifiedAt;
  }

  constructor(private scope: WorkspaceRequestScope, private connection: CareerOsConnection, private query: string,
    private onInvalid: () => void, private cache: WorkspaceInventory, refresh = false) {
    this.refreshNeeded = refresh;
    this.layout = cache.layout;
    this.emit();
  }
  private setLayout(layout: TrackerLayout | null) {
    this.layout = layout;
    this.cache.rememberLayout(this, layout);
  }
  private get panelList() { return this.layout?.lists ?? defaultTrackerPanels; }
  private key(item: CareerOsItem) { return JSON.stringify([item.user?.id ?? this.connection.user?.id ?? null, item.id]); }
  private merge(items: CareerOsItem[], requestedAt: number) {
    for (const row of items) {
      const key = this.key(row);
      if ((this.rowChanges.get(key) ?? 0) <= requestedAt) {
        this.rows.set(key, row);
        if (row.pulled) this.confirmCopy(row);
        this.projection?.source(row);
      }
    }
  }
  private notify(state: BoardState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private emit() {
    if (this.mode === "stages" || this.mode === "scan" || this.mode === "complete") { this.emitLegacy(); return; }
    let panels = { ...this.lanes };
    if (this.mode === "new" && !this.failure && (this.query || this.cache.knowsLayout)) {
      panels = Object.fromEntries(this.panelList.map(panel => [panel.id, {
        total: null, cursor: null, loading: true, counting: true, complete: false, error: null,
      }]));
    }
    this.notify({ board: this.layout, items: this.mode === "new" ? this.previewRows : Array.from(this.rows.values()), panels,
      linkedLocalIds: this.linked, loading: this.initialBusy || (this.mode === "new" && !this.failure), error: this.failure });
  }
  updateCatalog(catalog?: TrackerCatalog) {
    if (this.catalog?.local === catalog?.local && this.catalog?.here === catalog?.here && this.projection) return;
    const before = this.catalog?.local, after = catalog?.local;
    if (before !== after) this.localById = undefined;
    if (before && after && before !== after && (before.length !== after.length || before.some((a, i) => {
      const b = after[i];
      return a.id !== b.id || a.company !== b.company || a.role !== b.role || a.stage !== b.stage ||
        a.tracker_placement?.list_id !== b.tracker_placement?.list_id || a.tracker_placement?.board_id !== b.tracker_placement?.board_id ||
        a.career_os?.application_id !== b.career_os?.application_id;
    }))) this.cache.discardOthers(this);
    this.catalog = catalog;
    if (this.unconfirmedCopies.size && after) for (const row of this.rows.values()) if (row.pulled) this.confirmCopy(row);
    this.projection = undefined;
    if (this.mode !== "new" && this.mode !== "grouped") { this.emitLegacy(); this.schedule(0); }
  }
  activate() {
    this.cache.select(this.query, this);
    this.cache.expireLayout(Date.now());
    this.active = true;
    if (this.mode === "new" && !this.cache.knowsLayout && this.layout) { this.layout = null; this.emit(); }
    if (this.verifiedAt && Date.now() - this.verifiedAt >= cacheLifetime) { this.restart(); return; }
    if (this.mode === "new" && !this.initialBusy && !this.failure && !this.query) {
      // Start before the next paint. A synchronous unmount or Strict Mode replay can still cancel the read.
      queueMicrotask(() => { if (this.active && this.mode === "new" && !this.failure) void this.bootstrap(); });
    } else if (this.mode === "new" && !this.initialBusy && !this.failure) this.schedule(150);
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
    this.searchRetries = 0; this.previewRows = [];
    this.rows = new Map(); this.sharedRows = false; this.projection = undefined; this.verifiedAt = 0; this.unconfirmedCopies.clear(); this.knownCopies.clear();
    this.inFlight = 0; this.checkingTotal = false; this.checkedTotal = null; this.checkedCopies.clear(); this.copyFlights = 0; this.checkedHint = false; this.globalHintConfirmed = null; this.hintKey = null; this.hints = {};
    this.rowChanges.clear(); this.totalChanges.clear(); this.lanes = {}; this.panelCursors.clear(); this.linked = new Set();
    this.global = stream(null); this.firstFlatKeys = []; this.stageFeeds = []; this.waiting.clear(); this.limits.clear();
    this.layout = null; this.failure = null; this.initialBusy = false; this.mode = "new";
  }
  retire() { this.pause(); this.clear(); }
  deny(failure: unknown) {
    this.clear(); this.failure = String(failure); this.emit();
  }
  accessFailure = (failure: unknown) => {
    if (!revoked(failure)) return;
    this.cache.denyAll(this, failure);
    this.onInvalid();
  };
  private async bootstrap(refresh = false) {
    if (this.initialBusy || !this.active) return;
    const throttle = this.cache.budget.delayForThrottle();
    if (throttle > 0) { this.schedule(throttle); return; }
    const epoch = this.epoch, requestedAt = this.change;
    refresh ||= this.refreshNeeded;
    this.refreshNeeded = false;
    this.initialBusy = true; this.failure = null; this.emit();
    try {
      let legacySeed: CareerOsPage | undefined;
      if (!this.cache.flatOnly()) try {
        const result = await this.cache.firstPage(this.query, refresh);
        if (epoch !== this.epoch) return;
        if (result && "panels" in result && result.panels) {
          this.setLayout(result.board?.lists.length ? result.board : null);
          for (const panel of this.panelList) {
            if (!result.panels[panel.id]) throw new Error("HubRuby did not return the requested panels.");
            this.applyPanel(panel.id, result, requestedAt);
          }
          if (result.linked_local_ids) this.linked = new Set(result.linked_local_ids);
          this.mode = "grouped"; this.verifiedAt = Date.now();
          return;
        }
        if (result && "items" in result && Array.isArray(result.items)) {
          legacySeed = result; this.cache.flatResponse(); this.cache.budget.note();
        }
        else throw new Error("HubRuby returned an invalid application inventory.");
      } catch (error) {
        if (epoch !== this.epoch) return;
        if (unavailable(error)) {
          this.cache.flatResponse();
          this.cache.budget.note();
          if (/count budget reached/i.test(String(error))) this.cache.budget.providerBudgetUsed();
        } else if (!this.query || !gatewayUnavailable(error) || revoked(error)) {
          throw error;
        }
        // Search through the same scoped catalog if the board is temporarily unavailable.
      }
      // Every supported legacy CoRuby version has a scoped global inventory. Its first page also identifies its layout.
      if (!legacySeed && !this.active) return;
      if (!legacySeed) {
        const wait = this.cache.budget.reserve(true);
        if (wait > 0) { this.schedule(wait); return; }
      }
      const first = legacySeed ?? await rest.searchCareerOs({ q: this.query, limit: legacyPageSize, include_board: true }, this.scope, refresh);
      if (epoch !== this.epoch) return;
      this.setLayout(first.board?.lists.length ? first.board : null);
      this.merge(first.items, requestedAt); advance(this.global, first.next_cursor ?? null);
      this.firstFlatKeys = first.items.map(item => this.key(item));
      this.mode = this.global.complete ? "complete" : "stages";
      this.verifiedAt = Date.now();
      if (this.mode === "stages") {
        this.stageFeeds = stages.map(stream);
        this.schedule(0);
      }
      this.emit();
      if (this.mode === "stages" && !this.query && this.catalog?.hintScope && this.numericWorkspace()) {
        const hintKey = await countHintKey(JSON.stringify([this.catalog.hintScope, this.scope.profile, this.connection.account_type, this.connection.user?.id]));
        if (epoch !== this.epoch) return;
        this.hintKey = hintKey;
        this.hints = readCountHints(hintKey);
      }
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (revoked(error)) { this.accessFailure(error); return; }
      if (throttled(error)) { this.cache.budget.throttled(error); this.schedule(this.cache.budget.delayForThrottle()); return; }
      const retryDelay = searchRetryDelay(this.query, error, this.searchRetries);
      if (retryDelay !== undefined) {
        ++this.searchRetries;
        this.refreshNeeded = true;
        this.schedule(retryDelay);
        return;
      }
      this.failure = String(error);
      if (this.query && gatewayUnavailable(error)) {
        for (const panel of this.panelList) this.lanes[panel.id] = {
          total: null, cursor: null, complete: false, loading: false, error: this.failure,
        };
      }
    } finally {
      if (epoch === this.epoch) { this.initialBusy = false; this.emit(); this.schedule(0); }
    }
  }
  private applyPanel(id: string, result: TrackerBoardPage, requestedAt: number) {
    const page = result.panels[id];
    if (!page || !Array.isArray(page.items) || !Number.isInteger(page.total) || page.total < 0 || (page.next_cursor !== null && typeof page.next_cursor !== "string")) throw new Error("HubRuby returned an invalid panel.");
    const feed = this.panelCursors.get(id) ?? { ...stream(null), pageLimit: PAGE };
    advance(feed, page.next_cursor ?? null);
    // Each signed cursor belongs to one lane and page size. Older APIs retain the size just requested.
    if (page.next_page_limit === 25 || page.next_page_limit === 50) feed.pageLimit = page.next_page_limit;
    this.panelCursors.set(id, feed);
    this.merge(page.items, requestedAt);
    const total = (this.totalChanges.get(id) ?? 0) > requestedAt ? this.lanes[id]?.total ?? page.total : page.total;
    this.lanes[id] = { total, cursor: feed.cursor, complete: feed.complete, loading: false, error: null };
  }
  private async loadPanel(id: string, refresh: boolean) {
    const old = this.lanes[id], feed = this.panelCursors.get(id);
    if (!old || !feed?.cursor || feed.busy || (!refresh && old.error)) return;
    const epoch = this.epoch, requestedAt = this.change;
    feed.busy = true; this.lanes[id] = { ...old, loading: true, error: null }; this.emit();
    try {
      const result = await rest.trackerBoard({ q: this.query, list_id: id, limit: feed.pageLimit, cursor: feed.cursor }, this.scope, refresh);
      if (epoch !== this.epoch) return;
      if (!result || !("panels" in result) || boardIdentity(result.board) !== boardIdentity(this.layout)) { this.restart(); return; }
      this.applyPanel(id, result, requestedAt);
      if (result.linked_local_ids) this.linked = new Set(result.linked_local_ids);
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (revoked(error)) { this.accessFailure(error); return; }
      if (/\bHTTP 409\b/i.test(String(error)) && /application board changed|invalid.*cursor|cursor.*invalid|board.*revision|board.*version/i.test(String(error))) {
        this.restart(); return;
      }
      this.lanes[id] = { ...this.lanes[id], loading: false, error: String(error) };
    } finally { if (epoch === this.epoch) { feed.busy = false; this.emit(); } }
  }
  private restart() {
    this.cache.discardOthers(this);
    this.clear();
    this.layout = this.cache.layout;
    this.refreshNeeded = true; this.emit(); if (this.active) void this.bootstrap(true);
  }
  refreshBoard = () => this.restart();
  private numericWorkspace() {
    return !this.layout && !/[%_]/.test(this.query) && (this.connection.account_type === "user" || !!this.scope.profile);
  }
  private confirmCopy(row: CareerOsItem) {
    if (!row.pulled) return false;
    if (!this.localById && this.catalog?.local) this.localById = new Map(this.catalog.local.map(item => [item.id, item]));
    const key = this.key(row), local = this.localById?.get(row.pulled.application_id);
    const owner = this.connection.account_type === "user"
      ? row.user?.id === this.connection.user?.id : !!row.profile_id && row.profile_id === this.scope.profile;
    if (!owner || !local || local.career_os?.application_id !== row.id) { this.unconfirmedCopies.add(key); return false; }
    const effective = row.pulled.tracker ?? local;
    this.unconfirmedCopies.delete(key);
    this.knownCopies.set(local.id, { key, sourceId: row.id, originalStage: row.stage,
      company: effective.company, role: effective.role, stage: effective.stage, localSignature: JSON.stringify([local.company, local.role, local.stage]) });
    return true;
  }
  private canCountOffsets() {
    return this.numericWorkspace() && !this.unconfirmedCopies.size && !!this.catalog?.local &&
      this.catalog.local.every(row => {
        if (!row.career_os) return true;
        const known = this.knownCopies.get(row.id);
        return known?.sourceId === row.career_os.application_id && known.localSignature === JSON.stringify([row.company, row.role, row.stage]);
      });
  }
  private copyLookups() {
    if (this.query || !this.numericWorkspace()) return [];
    const missing = (this.catalog?.local ?? []).filter(row => row.career_os && !this.knownCopies.has(row.id));
    if (!missing.length || missing.length > 8 || this.checkedCopies.size >= 8) return [];
    // The released search returns original stage and the authorized local UUID. A renamed role may need its other field.
    const terms = new Set<string>();
    for (const row of missing) {
      const term = [row.company, row.role].map(s => s.trim()).find(s => s && s.length <= 200 && !this.checkedCopies.has(s));
      if (term) terms.add(term);
    }
    return [...terms];
  }
  private async findCopies(term: string) {
    const epoch = this.epoch, requestedAt = this.change;
    this.checkedCopies.add(term); ++this.inFlight; ++this.copyFlights;
    try {
      const page = await rest.searchCareerOs({ q: term, limit: legacyPageSize, include_board: true }, this.scope);
      if (epoch !== this.epoch || this.mode !== "stages") return;
      if (boardIdentity(page.board) !== boardIdentity(this.layout)) { this.restart(); return; }
      for (const row of page.items) if (row.pulled && (this.rowChanges.get(this.key(row)) ?? 0) <= requestedAt && this.confirmCopy(row)) {
        this.merge([row], requestedAt);
      }
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (throttled(error)) { this.cache.budget.throttled(error); this.checkedCopies.delete(term); }
      else if (revoked(error)) this.accessFailure(error);
    } finally {
      if (epoch === this.epoch) { --this.inFlight; --this.copyFlights; this.emit(); this.schedule(0); }
    }
  }
  private verifyPriorTotal() {
    const sum = Object.values(this.hints).reduce((a, b) => a + b, 0);
    if (this.checkedHint || !sum || sum > 1_000_000 || this.inFlight >= 4) return;
    const delay = this.cache.budget.reserve(false);
    if (delay > 0) return;
    const epoch = this.epoch;
    this.checkedHint = true; ++this.inFlight;
    void rest.searchCareerOs({ q: "", limit: 1, cursor: String(sum - 1), include_board: true }, this.scope).then(page => {
      if (this.epoch === epoch && this.mode === "stages" && boardIdentity(page.board) === boardIdentity(this.layout) &&
          page.items.length === 1 && page.next_cursor === null) this.globalHintConfirmed = sum;
    }).catch(error => {
      if (this.epoch !== epoch) return;
      if (revoked(error)) this.accessFailure(error);
      else if (throttled(error)) this.cache.budget.throttled(error);
    }).finally(() => { if (epoch === this.epoch) { --this.inFlight; this.schedule(0); } });
  }
  private verifyTotal() {
    if (this.checkingTotal) return;
    const allRead = this.stageFeeds.every(s => s.complete);
    if (!allRead && (!this.canCountOffsets() || !this.stageFeeds.some(s => s.offsets?.valid && s.offsets.result != null))) return;
    // A flat provider may omit unassigned applications from every stage filter. Follow its actual
    // cursor if its first page does not support a numeric check against the global inventory.
    if (allRead && this.global.cursor !== String(this.firstFlatKeys.length)) { this.useGlobalScan(); this.emit(); return; }
    const counts: Record<string, number> = {};
    for (const stage of this.stageFeeds) {
      const n = stage.complete ? stage.read : stage.offsets?.valid ? stage.offsets.result : null;
      if (n == null || !stage.stage) return;
      counts[stage.stage] = n;
    }
    const sum = Object.values(counts).reduce((a, b) => a + b, 0);
    if (this.checkedTotal === sum) {
      if (allRead) { this.mode = "complete"; this.emit(); }
      return;
    }
    if (this.globalHintConfirmed === sum) {
      this.checkedTotal = sum;
      if (allRead) this.mode = "complete";
      if (!this.query) saveCountHints(this.hintKey, counts);
      this.emit(); return;
    }
    if (!sum || sum > 1_000_000) { this.useGlobalScan(); return; }
    const delay = this.cache.budget.reserve(true);
    if (delay > 0) { this.schedule(delay); return; }
    const epoch = this.epoch;
    this.checkingTotal = true; ++this.inFlight;
    void rest.searchCareerOs({ q: this.query, limit: 1, cursor: String(sum - 1), include_board: true }, this.scope).then(page => {
      if (epoch !== this.epoch || this.mode !== "stages") return;
      if (boardIdentity(page.board) !== boardIdentity(this.layout)) { this.restart(); return; }
      if (page.items.length !== 1 || page.next_cursor !== null) { this.useGlobalScan(true); return; }
      this.checkedTotal = sum;
      if (allRead) this.mode = "complete";
      if (!this.query) saveCountHints(this.hintKey, counts);
    }).catch(error => {
      if (epoch !== this.epoch) return;
      if (throttled(error)) this.cache.budget.throttled(error);
      else if (revoked(error)) this.accessFailure(error);
      else this.useGlobalScan();
    }).finally(() => { if (epoch === this.epoch) { this.checkingTotal = false; --this.inFlight; this.emit(); this.schedule(0); } });
  }
  private offsetAdjustment(panel: string) {
    const matches = applicationMatches(this.query);
    let delta = 0;
    // These source rows were observed in this scoped result before they were materialized or moved.
    for (const copy of this.knownCopies.values()) {
      if (copy.originalStage === panel) --delta;
      if (copy.stage === panel && matches(copy)) ++delta;
    }
    return delta;
  }
  private pump() {
    if (!this.active || (this.mode !== "scan" && this.mode !== "stages")) return;
    const feeds = this.mode === "scan" ? [this.global] : this.stageFeeds;
    let room = 4 - this.inFlight;
    if (room <= 0) return;
    const requestedStages = new Set(this.panelList.filter(p => this.waiting.has(p.id)).map(p => p.on_enter_stage));
    const demanded = (s: Stream) => this.waiting.size > 0 &&
      (this.mode === "scan" || requestedStages.has(null) || requestedStages.has(s.stage));
    const fast = this.canCountOffsets(), checks = this.mode === "stages" ? this.copyLookups() : [];
    if (checks.length && !this.copyFlights && this.stageFeeds.every(s => s.started || s.busy)) {
      for (const term of checks.slice(0, Math.min(2, room))) {
        const wait = this.cache.budget.reserve(false);
        if (wait > 0) { this.schedule(wait); break; }
        void this.findCopies(term); --room;
      }
    }
    const pending = feeds.filter(s => !s.busy && !s.complete && !s.error &&
      (demanded(s) || !s.started || ((!this.copyFlights && (!checks.length || !this.inFlight)) && (!fast || s.offsets?.result == null))));
    pending.sort((a, b) => Number(demanded(b)) - Number(demanded(a)) || Number(a.started) - Number(b.started) || a.seen.size - b.seen.size);
    for (const [index, feed] of pending.entries()) {
      if (!room) break;
      const share = Math.max(1, Math.ceil(room / (pending.length - index)));
      const visible = !feed.started || demanded(feed);
      const plan: (OffsetProbe | undefined)[] = !visible && fast && feed.offsets?.valid
        ? feed.offsets.plan(share, this.hints[feed.stage!]) : [undefined];
      const reads: (OffsetProbe | undefined)[] = [];
      for (const sample of plan) {
        const wait = this.cache.budget.reserve(visible);
        if (wait > 0) { this.schedule(wait); break; }
        reads.push(sample);
      }
      if (!reads.length) continue;
      const epoch = this.epoch;
      room -= reads.length; this.inFlight += reads.length; feed.busy = true;
      void Promise.all(reads.map(sample => this.legacyPage(feed, sample))).finally(() => {
        if (epoch !== this.epoch) return;
        this.inFlight -= reads.length; feed.busy = false; this.emit(); this.schedule(0);
      });
    }
    if (this.mode === "stages") {
      if (this.inFlight > 0) this.verifyPriorTotal();
      else this.verifyTotal();
    }
  }
  private async legacyPage(feed: Stream, probe?: OffsetProbe) {
    const epoch = this.epoch, mode = this.mode, requestedAt = this.change;
    const initial = !feed.started, cursor = probe ? String(probe.offset) : feed.cursor;
    try {
      const page = await rest.searchCareerOs({ q: this.query, limit: probe?.size ?? legacyPageSize, stage: feed.stage ?? undefined,
        cursor, include_board: true }, this.scope, !!feed.error);
      if (epoch !== this.epoch || this.mode !== mode) return;
      if (boardIdentity(this.layout) !== boardIdentity(page.board)) { this.restart(); return; }
      if (feed.stage && page.items.some(item => item.stage !== feed.stage)) { this.useGlobalScan(); return; }
      this.verifiedAt = Date.now(); this.cache.rememberLayout(this, this.layout);
      if (probe) {
        feed.offsets?.accept(probe, page.items.length, page.next_cursor ?? null);
        if (feed.offsets?.valid && cursor === feed.cursor) {
          advance(feed, page.next_cursor ?? null);
          feed.read += page.items.length;
          this.merge(page.items, requestedAt);
        } else {
          for (const row of page.items) if (row.pulled && this.confirmCopy(row)) this.merge([row], requestedAt);
        }
        return;
      }
      advance(feed, page.next_cursor ?? null); feed.read += page.items.length; this.merge(page.items, requestedAt);
      if (initial && feed.stage && page.items.length === legacyPageSize && page.next_cursor === String(legacyPageSize)) {
        feed.offsets = new StageOffsetCount();
      }
      if (mode === "scan" && feed.complete) { this.projection = undefined; this.mode = "complete"; }
    } catch (error) {
      if (epoch !== this.epoch || this.mode !== mode) return;
      if (throttled(error)) { this.cache.budget.throttled(error); return; }
      if (revoked(error)) { this.accessFailure(error); return; }
      if (probe && feed.offsets) { feed.offsets.valid = false; feed.offsets.result = null; return; } // Opaque or unsupported offsets continue through actual page cursors.
      if (feed.stage && (unavailable(error) || /\bHTTP (400|422)\b/.test(String(error)))) { this.useGlobalScan(); return; }
      feed.error = String(error);
    }
  }
  private useGlobalScan(fresh = false) {
    if (fresh) {
      this.rows = new Map(); this.projection = undefined; this.global = stream(null);
      this.knownCopies.clear(); this.unconfirmedCopies.clear();
    } else {
      // Keep the visible stage previews until the last global page establishes membership and order.
      const ordered = new Map<string, CareerOsItem>();
      for (const key of this.firstFlatKeys) { const item = this.rows.get(key); if (item) ordered.set(key, item); }
      this.rows = ordered;
    }
    this.mode = "scan"; this.stageFeeds = []; this.schedule(0);
  }
  private legacyGroups() {
    if (!this.projection) {
      this.projection = new LegacyProjection(this.catalog, this.layout, this.query, this.connection, this.scope);
      for (const row of this.rows.values()) this.projection.source(row);
    }
    return this.projection;
  }
  private emitLegacy() {
    const { groups, linked } = this.legacyGroups();
    const panels: Record<string, TrackerPanelFeed> = {}, items: CareerOsItem[] = [];
    const singleProfile = this.connection.account_type === "user" || !!this.scope.profile;
    for (const panel of this.panelList) {
      const group = groups.get(panel.id), available = group?.remote.size ?? 0;
      const cap = this.limits.get(panel.id) ?? PAGE;
      const canonical = !this.layout && singleProfile;
      const source = this.mode === "scan" ? this.global : canonical ? this.stageFeeds.find(s => s.stage === panel.id) : undefined;
      const counted = this.mode === "complete" || (!!source?.complete && !group?.unresolved && (panel.id !== "applied" || this.checkedTotal !== null));
      const error = source?.error ?? (this.mode === "stages" && !canonical ? this.stageFeeds.find(s => s.error)?.error : null) ?? null;
      const offsetTotal = !counted && this.checkedTotal !== null && this.canCountOffsets() ? source?.offsets?.result : null;
      const total = offsetTotal != null ? offsetTotal + (group?.total ?? 0) - available + this.offsetAdjustment(panel.id)
        : counted && this.catalog?.local ? group?.total ?? 0 : null;
      const complete = counted && available <= cap;
      const waiting = this.waiting.get(panel.id);
      if (waiting !== undefined && (available > waiting || counted || error)) this.waiting.delete(panel.id);
      panels[panel.id] = { total,
        cursor: complete ? null : "legacy:" + cap + ":" + Math.min(cap, available),
        complete, counting: !error && total === null, loading: !error && (this.waiting.has(panel.id) || (!available && !counted)), error };
      if (group) {
        let shown = 0;
        for (const row of group.remote.values()) { if (shown++ >= cap) break; items.push(row); }
      }
    }
    this.notify({ board: this.layout, items, panels, linkedLocalIds: new Set(linked), loading: this.initialBusy, error: this.failure });
  }
  more = (id?: string) => {
    if (!id || !this.active) return;
    if (this.mode === "grouped") { void this.loadPanel(id, false); return; }
    const lane = this.state.panels[id];
    if (!lane || lane.complete || lane.error || this.waiting.has(id)) return;
    const count = this.legacyGroups().groups.get(id)?.remote.size ?? 0, cap = this.limits.get(id) ?? PAGE;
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
    this.cache.discardOthers(this);
    const key = this.key(source), row = this.rows.get(key);
    if (!row) return;
    if (this.sharedRows) { this.rows = new Map(this.rows); this.sharedRows = false; }
    this.unconfirmedCopies.delete(key);
    this.knownCopies.set(local.id, { key, sourceId: row.id, originalStage: row.stage, company: local.company, role: local.role, stage: local.stage, localSignature: JSON.stringify([local.company, local.role, local.stage]) });
    this.rowChanges.set(key, ++this.change);
    this.rows.set(key, { ...row, pulled: { application_id: local.id, pulled_at: local.career_os?.pulled_at ?? row.pulled?.pulled_at ?? null,
      changed: refreshed ? false : row.pulled?.changed ?? null, tracker: { company: local.company, role: local.role, stage: local.stage,
        tracker_placement: local.tracker_placement } } });
    this.projection?.source(this.rows.get(key)!);
    if (this.mode === "grouped" && !this.linked.has(local.id)) this.linked = new Set([...this.linked, local.id]);
    this.emit();
  };
  adjustPanelCounts = (from: string | null, to: string | null) => {
    if (from === to) return;
    this.cache.discardOthers(this);
    if (this.mode !== "grouped") return;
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

/** Lives with the signed-in Tracker workspace. No rows, searches or panel labels are persisted. */
class WorkspaceInventory {
  private queries = new Map<string, BoardInventory>();
  private selected: BoardInventory | undefined;
  private verifiedLayoutAt = 0;
  knowsLayout = false;
  layout: TrackerLayout | null = null;
  readonly budget: LegacyReadBudget;
  private flatUntil = 0;
  constructor(private scope: WorkspaceRequestScope, private connection: CareerOsConnection, private onInvalid: () => void,
    private opening: TrackerOpening | null) {
    this.budget = legacyReadBudget(scope.accountScope, connection.user?.id ?? null);
  }
  firstPage(query: string, refresh: boolean) {
    return (!query && !refresh ? this.opening?.take() : undefined) ?? firstBoardPage(this.scope, query, refresh);
  }
  flatOnly() { return Date.now() < this.flatUntil || this.budget.avoidExpensiveBootstrap(); }
  flatResponse() { this.flatUntil = Date.now() + 60_000; }
  expireLayout(now: number) {
    if (this.knowsLayout && now - this.verifiedLayoutAt >= cacheLifetime) { this.knowsLayout = false; this.layout = null; }
  }
  forQuery(query: string) {
    const now = Date.now(), hadLayout = this.knowsLayout;
    this.expireLayout(now);
    const cached = this.queries.get(query);
    if (cached?.canReuse(Date.now())) {
      this.queries.delete(query); this.queries.set(query, cached);
      return cached;
    }
    cached?.retire();
    const store = new BoardInventory(this.scope, this.connection, query, this.onInvalid, this, !!cached || (hadLayout && !this.knowsLayout));
    const base = this.queries.get("");
    if (query && base) store.seedFrom(base);
    this.queries.set(query, store);
    for (const [key, entry] of this.queries) {
      if (key !== query && (!entry.canReuse(Date.now()) || (key && this.queries.size > maxCachedQueries))) {
        entry.retire(); this.queries.delete(key);
      }
    }
    return store;
  }
  select(query: string, store: BoardInventory) {
    this.selected = store;
    this.queries.set(query, store);
  }
  rememberLayout(source: BoardInventory, layout: TrackerLayout | null) {
    if (this.selected !== source) return;
    if (this.knowsLayout && boardIdentity(this.layout) !== boardIdentity(layout)) this.discardOthers(source);
    this.knowsLayout = true;
    this.verifiedLayoutAt = Date.now();
    this.layout = layout;
  }
  discardOthers(current: BoardInventory) {
    for (const [key, store] of this.queries) if (store !== current) { store.retire(); this.queries.delete(key); }
  }
  denyAll(source: BoardInventory, failure: unknown) {
    this.knowsLayout = false; this.layout = null;
    for (const store of new Set([source, ...this.queries.values()])) store.deny(failure);
  }
  retire() {
    for (const store of this.queries.values()) store.retire();
    this.queries.clear(); this.knowsLayout = false; this.layout = null; this.selected = undefined;
  }
}

export function useTrackerBoardInventory(active: boolean, connection: CareerOsConnection | null | undefined,
  scope: WorkspaceRequestScope | undefined, text: string, onInvalid: () => void, catalog?: TrackerCatalog) {
  const account = scope?.accountScope, profile = scope?.profile ?? null;
  const opening = useContext(TrackerOpeningContext);
  const cache = useMemo(() => new WorkspaceInventory({ accountScope: account ?? "", profile },
    connection ?? { available: false, connected: false }, onInvalid, opening),
    // Identity fields cover the entire selected authority, while labels do not affect its results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [account, profile, connection?.connected, connection?.account_type, connection?.user?.id, onInvalid, opening]);
  const query = text.trim().slice(0, 200);
  const source = useMemo(() => cache.forQuery(query), [cache, query]);
  const enabled = useDataActivity(active && !!scope && !!connection?.connected);
  useLayoutEffect(() => () => cache.retire(), [cache]);
  useLayoutEffect(() => { source.updateCatalog(catalog); }, [source, catalog?.local, catalog?.here, catalog?.hintScope]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!enabled) return;
    source.activate();
    return () => source.pause();
  }, [source, enabled]);
  const state = useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot);
  return { ...state, loading: enabled && state.loading, more: source.more, retry: source.retry, saved: source.saved,
    accessFailure: source.accessFailure, adjustPanelCounts: source.adjustPanelCounts, refreshBoard: source.refreshBoard };
}
