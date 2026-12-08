// Settings and setup share this account-level HubRuby connection.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rest, accessRejected, type CareerOsConnection, type ApplicationItem, type CareerOsItem, type TrackerLayout, type WorkspaceRequestScope } from "./api";
import { searchRetryDelay, useTrackerBoardInventory, type TrackerCatalog } from "./trackerBoardInventory";
import { trackerRowMapper } from "./pairing";
import { useDataActivity } from "./usePolling";
import { when } from "./shared";
import { Badge, Banner, Button, ConfirmDialog, Field, Input, Spinner, useToast } from "./ui";

/** The connection, loaded per account (callers key it by account). */
export function useCareerOs(ready: boolean) {
  const [conn, setConn] = useState<CareerOsConnection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = async () => {
    if (!ready) return;
    try {
      setConn(await rest.careerOs());
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };
  useEffect(() => {
    setConn(null);
    setError(null);
    reload();
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
  return { conn, setConn, error, reload };
}

/** The one-time code form. */
export function CareerOsConnect({ conn, onConnected }: { conn: CareerOsConnection; onConnected: (c: CareerOsConnection) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async () => {
    if (code.trim().length < 6) {
      setError("Paste the whole code from HubRuby (at least 6 characters).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (conn.status === "revoked") await rest.disconnectCareerOs();
      const out = await rest.connectCareerOs(code.trim());
      setCode("");
      onConnected(out);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="ui-stack-tight"
      onSubmit={(e) => {
        e.preventDefault();
        connect();
      }}
    >
      {conn.status === "revoked" && <Banner tone="warning">HubRuby no longer accepts the link. Make a new code to connect again.</Banner>}
      <div className="career-code">
        <Field
          label="One-time code"
          error={error}
          hint="Create a CoRuby code in your HubRuby profile. The code lasts 10 minutes. Once linked, your applications appear in Interview Tracker."
        >
          <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Paste the code" autoComplete="off" spellCheck={false} />
        </Field>
        <Button type="submit" variant="primary" loading={busy}>
          Connect
        </Button>
      </div>
    </form>
  );
}

/** Settings, Account: the link's state, connect or disconnect. */
export function CareerOsSettings({ ready }: { ready: boolean }) {
  const { conn, setConn, error, reload } = useCareerOs(ready);
  const [disconnecting, setDisconnecting] = useState(false);
  const toast = useToast();
  if (!ready) return null;
  if (error && !conn) {
    return (
      <Banner tone="danger" title="Could not load the HubRuby link" action={<Button size="sm" onClick={reload}>Retry</Button>}>
        {error}
      </Banner>
    );
  }
  if (!conn) return <Spinner label="Loading the HubRuby link" />;
  if (!conn.available) return <p className="ui-field-hint">HubRuby is not set up on this server.</p>;
  if (!conn.connected) {
    return (
      <CareerOsConnect
        conn={conn}
        onConnected={(c) => {
          setConn(c);
          toast({ tone: "success", text: "Connected. Your HubRuby applications appear in Interview Tracker." });
        }}
      />
    );
  }
  return (
    <div className="ui-row-inline career-connected">
      <Badge tone="success">Connected</Badge>
      <span className="ui-text-2">
        as {conn.user?.name || conn.user?.id}
        {conn.account_type && conn.account_type !== "user" ? " (administrator)" : ""}
        {conn.connected_at ? `, since ${when(conn.connected_at)}` : ""}
      </span>
      <Button size="sm" variant="danger-ghost" onClick={() => setDisconnecting(true)}>
        Disconnect…
      </Button>
      <ConfirmDialog
        open={disconnecting}
        onOpenChange={setDisconnecting}
        title="Disconnect HubRuby?"
        confirmLabel="Disconnect"
        onConfirm={async () => {
          try {
            await rest.disconnectCareerOs();
            setConn(await rest.careerOs());
            toast({ tone: "success", text: "Disconnected from HubRuby." });
          } catch (e) {
            const text = String(e);
            toast({
              tone: "error",
              text: text.includes("only_sign_in_method")
                ? "HubRuby is the only way you sign in to this account. Add another sign-in first, then disconnect."
                : text,
            });
          }
        }}
      >
        CoRuby will stop reading your HubRuby applications. You can reconnect with a new code.{conn.required && " This workspace requires a HubRuby connection."}
      </ConfirmDialog>
    </div>
  );
}

function sourceAccessLost(error: unknown) {
  return accessRejected(error) || /HTTP 40[34]|revoked|no longer accepts (this |the )?link|not[ _-]?(linked|connected)/i.test(String(error));
}

interface HubPage {
  key: string;
  scopeKey: string;
  board: TrackerLayout | null;
  items: CareerOsItem[];
  cursor: string | null;
  loading: boolean;
  error: string | null;
}

function useTrackerList(active: boolean, connection: CareerOsConnection | null | undefined,
  scope: WorkspaceRequestScope | undefined, query: string, onConnectionInvalid?: () => void) {
  const enabled = useDataActivity(active && !!connection?.connected && !!scope);
  const text = query.trim().slice(0, 200);
  const accountScope = scope?.accountScope, profile = scope?.profile ?? null;
  const scopeKey = JSON.stringify([accountScope, profile, connection?.user?.id]);
  const key = JSON.stringify([scopeKey, text]);
  const [page, setPage] = useState<HubPage | null>(null);
  const refreshConnection = useRef(onConnectionInvalid);
  refreshConnection.current = onConnectionInvalid;
  const lostAccess = useRef<(error: unknown) => void>(() => {});
  const updateItem = useRef<(remote: CareerOsItem, local: ApplicationItem, refreshed: boolean) => void>(() => {});
  const fetchPage = useRef<(refresh?: boolean) => void>(() => {});
  const more = useCallback(() => fetchPage.current(), []);
  const retry = useCallback(() => fetchPage.current(true), []);
  useEffect(() => {
    if (!connection?.connected || accountScope === undefined) { setPage(null); return; }
    if (!enabled) return;
    let live = true, busy = false, failed = false, sequence = 0, recheckingConnection = false;
    let retryCount = 0, retryTimer: ReturnType<typeof setTimeout> | undefined;
    const checkConnection = (failure: unknown) => {
      if (recheckingConnection || !/revoked|no longer accepts (this |the )?link|not[ _-]?(linked|connected)/i.test(String(failure))) return;
      recheckingConnection = true;
      refreshConnection.current?.();
    };
    let items: CareerOsItem[] = [], cursor: string | null = null;
    let board: TrackerLayout | null = null;
    const seen = new Set<string>();
    const sources = new Set<string>();
    const load = async (refresh = false): Promise<void> => {
      if (!live || busy) return;
      clearTimeout(retryTimer);
      busy = true;
      failed = false;
      const ticket = ++sequence;
      setPage(previous => previous?.key === key ? { ...previous, loading: true, error: null }
        : { key, scopeKey, board: previous?.scopeKey === scopeKey ? previous.board : null, items, cursor, loading: true, error: null });
      try {
        const batch = await rest.searchCareerOs({ q: text, limit: 50, cursor, include_board: true }, { accountScope, profile }, refresh);
        if (!live || ticket !== sequence) return;
        const nextBoard = batch.board?.lists.length ? batch.board : null;
        if (cursor && (board?.id !== nextBoard?.id || board?.version !== nextBoard?.version)) {
          items = []; cursor = null; seen.clear(); sources.clear(); busy = false;
          return load(true);
        }
        board = nextBoard;
        if (batch.next_cursor && (batch.next_cursor === cursor || seen.has(batch.next_cursor))) throw new Error("HubRuby returned a repeated page.");
        if (cursor) seen.add(cursor);
        const added = batch.items.filter(item => {
          const id = JSON.stringify([item.user?.id ?? connection.user?.id ?? null, item.id]);
          if (sources.has(id)) return false;
          sources.add(id);
          return true;
        });
        retryCount = 0;
        items = [...items, ...added];
        cursor = batch.next_cursor ?? null;
        setPage({ key, scopeKey, board, items, cursor, loading: false, error: null });
      } catch (failure) {
        if (!live || ticket !== sequence) return;
        const revoked = sourceAccessLost(failure);
        const delay = searchRetryDelay(text, failure, retryCount);
        if (!revoked && delay !== undefined) {
          ++retryCount;
          retryTimer = setTimeout(() => void load(true), delay);
          return;
        }
        failed = true;
        if (revoked) { items = []; cursor = null; board = null; seen.clear(); sources.clear(); checkConnection(failure); }
        setPage(previous => ({ key, scopeKey, board: !revoked && previous?.scopeKey === scopeKey ? previous.board : board,
          items, cursor, loading: false, error: String(failure) }));
      } finally { if (ticket === sequence) busy = false; }
    };
    lostAccess.current = failure => {
      if (!sourceAccessLost(failure)) return;
      checkConnection(failure);
      ++sequence; busy = false; items = []; cursor = null; board = null; seen.clear(); sources.clear();
      setPage({ key, scopeKey, board, items, cursor, error: String(failure), loading: true });
      void load(true);
    };
    updateItem.current = (source, local, refreshed) => {
      items = items.map(row => row.id === source.id && row.user?.id === source.user?.id ? { ...row,
        pulled: { application_id: local.id, pulled_at: local.career_os?.pulled_at ?? row.pulled?.pulled_at ?? null, changed: !refreshed && !!row.pulled?.changed,
          tracker: { company: local.company, role: local.role, stage: local.stage, tracker_placement: local.tracker_placement } } } : row);
      setPage(previous => previous?.key === key ? { ...previous, items } : previous);
    };
    fetchPage.current = refresh => {
      if (refresh) retryCount = 0;
      if (refresh || (cursor && !failed)) void load(refresh);
    };
    const timer = text ? setTimeout(() => void load(), 250) : (void load(), undefined);
    return () => { live = false; clearTimeout(timer); clearTimeout(retryTimer); fetchPage.current = () => {}; updateItem.current = () => {}; lostAccess.current = () => {}; };
  }, [enabled, accountScope, profile, key, scopeKey, text, connection?.connected]);
  const current = connection?.connected && page?.key === key ? page : null;
  return { items: current?.items ?? [], board: connection?.connected && page?.scopeKey === scopeKey ? page.board : null,
    cursor: current?.cursor, error: current?.error,
    awaitingSourcePages: !!connection?.connected && accountScope !== undefined && !current?.error &&
      (!current || current.loading || current.cursor !== null),
    key, loading: enabled && (current?.loading ?? true), more, retry,
    accessFailure: (error: unknown) => lostAccess.current(error),
    saved: (source: CareerOsItem, local: ApplicationItem, refreshed: boolean) => updateItem.current(source, local, refreshed) };
}

const noLinkedRows: ReadonlySet<string> = new Set();

export { type TrackerPanelFeed } from "./trackerBoardInventory";

export function useTrackerHubApplications(active: boolean, connection: CareerOsConnection | null | undefined,
  scope: WorkspaceRequestScope | undefined, query: string, onConnectionInvalid?: () => void,
  view: "board" | "list" = "board", catalog?: TrackerCatalog) {
  const invalid = useRef(onConnectionInvalid);
  invalid.current = onConnectionInvalid;
  const recheck = useCallback(() => invalid.current?.(), []);
  const board = useTrackerBoardInventory(active && view === "board", connection, scope, query, recheck, catalog);
  const list = useTrackerList(active && view === "list", connection, scope, query, onConnectionInvalid);
  const readingBoard = view === "board";
  const listLinkedIds = useMemo(() => {
    if (readingBoard || !list.awaitingSourcePages || !catalog?.local) return noLinkedRows;
    // A saved copy can belong to a later source page. It takes that page's position when
    // it arrives. A complete search or unavailable source can still show unmatched local copies.
    const linked = new Set(catalog.local.filter(app => app.career_os).map(app => app.id));
    if (!linked.size) return noLinkedRows;
    const match = trackerRowMapper(catalog.local, catalog.here, connection, scope?.profile ?? null);
    for (const item of list.items) {
      const local = match(item).local;
      if (local) linked.delete(local.id);
    }
    return linked;
  }, [readingBoard, list.awaitingSourcePages, list.items, catalog?.local, catalog?.here, connection, scope?.profile]);
  return { key: list.key, items: readingBoard ? board.items : list.items, board: readingBoard ? board.board : list.board,
    panels: board.panels, cursor: readingBoard ? null : list.cursor, loading: readingBoard ? board.loading : list.loading,
    error: readingBoard ? board.error : list.error, linkedLocalIds: readingBoard ? board.linkedLocalIds : listLinkedIds,
    more: (panelId?: string) => { if (readingBoard) board.more(panelId); else list.more(); },
    retry: (panelId?: string) => { if (readingBoard) board.retry(panelId); else list.retry(); },
    adjustPanelCounts: board.adjustPanelCounts, refreshBoard: board.refreshBoard,
    accessFailure: (err: unknown) => {
      // A single application can be removed or reassigned while the account link is still valid.
      if (/\bHTTP 404\b/i.test(String(err))) board.refreshBoard();
      else board.accessFailure(err);
      list.accessFailure(err);
    },
    saved: (source: CareerOsItem, local: ApplicationItem, refreshed: boolean) => {
      board.saved(source, local, refreshed); list.saved(source, local, refreshed);
    } };
}
