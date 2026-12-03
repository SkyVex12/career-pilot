import { api, onSettingsChanged, type SettingsView } from "./api";

/** Listen before the first local read so sign-in changes during startup reach the first frame. */
export function createWorkspaceSettings() {
  let snapshot: { view: SettingsView | null; failed: boolean } = { view: null, failed: false };
  let request = 0;
  let listening: ReturnType<typeof onSettingsChanged> | undefined;
  const subscribers = new Set<() => void>();

  const publish = (view: SettingsView | null, failed = false) => {
    snapshot = { view, failed };
    for (const notify of subscribers) notify();
  };
  const refresh = () => {
    const ticket = ++request;
    void api.getSettings().then(
      view => { if (ticket === request) publish(view?.account_changing ? null : view); },
      () => { if (ticket === request) publish(snapshot.view, true); },
    );
  };

  return {
    getSnapshot: () => snapshot.view,
    getReadState: () => snapshot,
    subscribe(notify: () => void) {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
    reload: refresh,
    start() {
      if (listening) return;
      const listener = onSettingsChanged(accountScope => {
        if (listening !== listener) return;
        if (accountScope !== undefined && snapshot.view?.account_scope !== accountScope) publish(null);
        refresh();
      });
      listening = listener;
      const load = () => { if (listening === listener) refresh(); };
      void listener.then(load, load);
    },
    stop() {
      ++request;
      void listening?.then(unlisten => unlisten(), () => {});
      listening = undefined;
    },
  };
}
