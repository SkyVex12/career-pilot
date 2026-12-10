import { useCallback, useEffect, useRef, useState } from "react";
import { rest, type WorkspaceRequestScope } from "./api";
import { SupportThread, supportFailure } from "./supportThread";

type ConversationPage = Awaited<ReturnType<typeof rest.supportConversations>>;
type WorkspaceError = { message: string; action: "create" } | { message: string; action: "list"; cursor?: string };

export function useSupportWorkspace(scope: WorkspaceRequestScope | null | undefined, visible: boolean) {
  // AccountSupport is keyed by account and delegated profile. The map lives across panel dismissal.
  const [threads] = useState(() => new Map<string, SupportThread>(scope ? [["initial", new SupportThread(scope)]] : []));
  const [selected, setSelected] = useState("initial");
  const [list, setList] = useState(false);
  const [page, setPage] = useState<ConversationPage>({ conversations: [], nextCursor: null });
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<WorkspaceError | null>(null);
  const listRequest = useRef(0);
  const creating = useRef(false);
  const createId = useRef("");
  const mounted = useRef(false);
  const thread = threads.get(selected);
  const currentScope = thread?.scope;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Strict Mode reattaches this same workspace before the microtask runs.
      queueMicrotask(() => { if (!mounted.current) for (const t of threads.values()) t.dispose(); });
    };
  }, [threads]);
  useEffect(() => {
    if (visible && !list) return thread?.watch();
  }, [visible, list, thread]);

  const loadList = useCallback(async (cursor?: string) => {
    if (!currentScope) return;
    const request = ++listRequest.current;
    setBusy(true);
    setError(null);
    try {
      const result = await rest.supportConversations(currentScope, cursor);
      if (!mounted.current || request !== listRequest.current) return;
      setPage(previous => cursor ? { ...result, conversations: [...new Map(
        [...previous.conversations, ...result.conversations].map(item => [item.id, item])).values()] } : result);
    } catch (e) {
      if (mounted.current && request === listRequest.current) setError({ action: "list", cursor, message: supportFailure(e, "Couldn’t load your chats.") });
    } finally { if (mounted.current && request === listRequest.current) setBusy(false); }
  }, [currentScope]);
  useEffect(() => {
    if (visible && list) void loadList();
    return () => { listRequest.current++; };
  }, [visible, list, loadList]);

  function select(id: string) {
    if (!currentScope || creating.current) return;
    const initial = threads.get("initial");
    const useInitial = id === "initial" || initial?.getSnapshot().history.conversationId === id ||
      page.conversations.some(c => c.id === id && c.isDefault);
    const key = useInitial ? "initial" : id;
    if (!threads.has(key)) threads.set(key, new SupportThread(currentScope, id));
    setSelected(key);
    setBusy(false);
    setList(false);
    setError(null);
  }

  async function newChat() {
    if (!currentScope || creating.current) return;
    creating.current = true;
    setStarting(true);
    listRequest.current++;
    setBusy(true);
    setError(null);
    createId.current ||= crypto.randomUUID();
    try {
      const result = await rest.createSupportConversation(currentScope, createId.current);
      if (!mounted.current) return;
      if (!result.conversationId) throw new Error("Missing conversation");
      createId.current = "";
      threads.set(result.conversationId, new SupportThread(currentScope, result.conversationId, result));
      setSelected(result.conversationId);
      setList(false);
    } catch (e) {
      if (mounted.current) setError({ action: "create", message: supportFailure(e, "Couldn’t start a new chat.") });
    } finally {
      creating.current = false;
      if (mounted.current) { setBusy(false); setStarting(false); }
    }
  }
  function showList(value: boolean) {
    if (creating.current) return;
    setError(null);
    setBusy(false);
    setList(value);
  }
  return { thread, selected, list, setList: showList, page, busy, starting, error, select, newChat, loadList };
}
