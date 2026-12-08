// The profile switch (ARCHITECTURE.md, "Profiles"): "Me" (the account) and one profile per
// Career-OS user an admin link reads. The chosen profile is kept by the core (settings.profile),
// which names it on every API call and session; every screen reads and writes that profile's
// applications, resumes, interviews, sessions and work. The app remounts the screens on a switch,
// and on a sign-in to another account.
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, rest, type CareerOsConnection, type Profile, type SettingsView } from "./api";
import { useDataActivity, usePolling } from "./usePolling";
import { notifyCalendarChanged } from "./calendarEvents";

export interface ProfileState {
  profiles: Profile[];
  loading?: boolean;
  /** The authenticated person's name, independent of the selected workspace. */
  signedInAs?: string;
  /** Available while profile discovery is recovering from a failed read. */
  retry?: () => void;
  /** settings.profile: the profile chosen, null for "Me". */
  current: string | null;
  /** The id of the profile the app acts for ("Me": the account's id); null until loaded. */
  here: string | null;
  switching?: boolean;
}

export const ProfileContext = createContext<ProfileState>({ profiles: [], current: null, here: null });

/** The profile id the app acts for: the chosen one, else "Me". */
export function hereOf(profiles: Profile[], current: string | null): string | null {
  return current ?? profiles.find((p) => p.me)?.id ?? null;
}

/** A chosen profile that is no longer listed (unlinked in Career-OS, another account): back to "Me". */
export function isStale(profiles: Profile[], current: string | null): boolean {
  return current !== null && profiles.length > 0 && !profiles.some((p) => !p.me && p.id === current);
}

/** UI state is scoped to the configured deployment as well as the signed-in account.
 * The cloud URL retains its host placeholder, so a VM restart keeps the same identity. */
export function accountOf(view: SettingsView | null): string {
  if (!view) return "";
  const origin = view.settings.environment === "cloud" ? view.settings.cloud_api_url : view.settings.api_url;
  return JSON.stringify([view.settings.environment, origin?.trim().replace(/\/$/, "") ?? "",
    view.account_scope ?? null, view.signed_in_with ?? null, view.signed_in_as ?? ""]);
}

/** Locked until a Career-OS link: the stage requires one and the account has no active link. */
export function isLocked(conn: CareerOsConnection | null): boolean {
  return conn?.required === true && !conn.connected;
}

/** An API error that means the chosen profile is not this account's (any more). */
export function refusesProfile(error: string): boolean {
  return /\(HTTP 40[34]\)/.test(error);
}

/** The switch shows when there is someone besides "Me". */
export function showSwitch(profiles: Profile[]): boolean {
  return profiles.some((p) => !p.me);
}

export function useProfiles(ready: boolean, saved: string | null, account: string, onChange?: () => void,
  auth: { scope?: string | null; signedInAs?: string } = {}) {
  const visible = useDataActivity(ready);
  const scope = useMemo(() => ({ account }), [account]);
  const [list, setList] = useState<{ owner: string; profiles: Profile[]; status: "loading" | "ready" | "failed" }>({
    owner: account, profiles: [], status: "loading",
  });
  const profiles = ready && list.owner === account ? list.profiles : [];
  const failed = ready && list.owner === account && list.status === "failed";
  const [identity, setIdentity] = useState<{ owner: string; name: string } | null>(null);
  const signedInAs = ready ? profiles.find(p => p.me)?.name?.trim() || auth.signedInAs?.trim()
    || (identity?.owner === account ? identity.name : undefined) : undefined;
  const [current, setCurrent] = useState<string | null>(saved);
  const currentRef = useRef(current);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const applyCurrent = useCallback((next: string | null) => {
    if (next === currentRef.current) return;
    // Drop the old profile's call/preset before remounting its screens with the new profile.
    onChangeRef.current?.();
    currentRef.current = next;
    setCurrent(next);
  }, []);
  useEffect(() => applyCurrent(saved), [saved, applyCurrent]);
  // Bumped on every account change, so a list loaded for the previous account is dropped.
  const generation = useRef(0);
  const pendingSwitch = useRef(false);
  const latestLoad = useRef(0);
  const pendingLoad = useRef<{ generation: number; current: string | null; promise: Promise<boolean> } | null>(null);
  const [switching, setSwitching] = useState(false);

  // A saved calendar setup can become available or disappear with a workspace grant.
  const membership = useRef<{ account: string; ids: string } | null>(null);
  const acceptProfiles = useCallback((items: Profile[], status: "ready" | "failed" = "ready") => {
    const ids = items.map(item => item.id).sort().join(",");
    const previous = membership.current;
    membership.current = { account, ids };
    const name = items.find(profile => profile.me)?.name?.trim();
    if (name) setIdentity({ owner: account, name });
    setList({ owner: account, profiles: items, status });
    if (previous?.account === account && previous.ids !== ids) notifyCalendarChanged();
  }, [account]);

  const reload = useCallback((): Promise<boolean> => {
    // Native settings may restore a selected workspace as this effect mounts. Start
    // discovery once React and the native selection agree.
    if (!visible || pendingSwitch.current || current !== currentRef.current) return Promise.resolve(false);
    const gen = generation.current;
    const pending = pendingLoad.current;
    if (pending?.generation === gen && pending.current === current) return pending.promise;
    const sequence = ++latestLoad.current;
    const applicable = () => sequence === latestLoad.current && gen === generation.current && !pendingSwitch.current && current === currentRef.current;
    const load = async () => {
      try {
        // This read binds the native data cache to the selected workspace.
        const out = await rest.profiles();
        if (!applicable()) return false;
        // Every complete discovery includes Me. An incomplete response cannot revoke grants.
        if (!out.items?.some(profile => profile.me)) throw new Error("Profiles unavailable");
        acceptProfiles(out.items);
        if (isStale(out.items, current)) {
          await api.setProfile(null);
          if (applicable()) applyCurrent(null);
        }
        return true;
      } catch (e) {
        if (!applicable()) return false;
        if (refusesProfile(String(e))) {
          acceptProfiles([], "failed");
          if (current !== null) {
            try {
              await api.setProfile(null);
              if (applicable()) applyCurrent(null);
            } catch { /* A running call keeps its profile. */ }
          }
        } else {
          setList(prev => ({ owner: account, profiles: prev.owner === account ? prev.profiles : [], status: "failed" }));
        }
        return false;
      }
    };
    const promise = load().finally(() => {
      if (pendingLoad.current?.promise === promise) pendingLoad.current = null;
    });
    pendingLoad.current = { generation: gen, current, promise };
    return promise;
  }, [visible, current, account, applyCurrent, acceptProfiles]);

  // Signed out, or another account signed in: forget the old account's profiles, then load.
  useEffect(() => {
    generation.current += 1;
    pendingSwitch.current = false;
    setSwitching(false);
    setList({ owner: account, profiles: [], status: "loading" });
    setIdentity(null);
    return () => { generation.current += 1; };
  }, [ready, account]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (visible && !switching) void reload(); }, [visible, switching, reload]);

  usePolling(reload, 2_000, failed, { scope, timeoutMs: Infinity });
  useEffect(() => {
    if (!visible || !failed) return;
    const retry = () => { void reload(); };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [visible, failed, reload]);

  // Some valid sign-ins have a credential but no saved name. /me can identify the
  // account even when shared workspace discovery is unavailable.
  usePolling(async () => {
    const gen = generation.current;
    try {
      const person = await rest.me(auth.scope ?? undefined);
      const name = person.display_name?.trim() || person.email?.trim();
      if (!name || gen !== generation.current) return false;
      setIdentity({ owner: account, name });
      return true;
    } catch { return false; }
  }, 2_000, ready && !signedInAs, { scope, immediate: true, timeoutMs: Infinity });

  const switchTo = async (id: string | null) => {
    const me = profiles.find((p) => p.me);
    const next = id === null || id === me?.id ? null : id;
    if (pendingSwitch.current || next === currentRef.current) return;
    const gen = generation.current;
    pendingSwitch.current = true;
    setSwitching(true);
    try {
      await api.setProfile(next);
      if (gen === generation.current) applyCurrent(next);
    } finally {
      if (gen === generation.current) {
        pendingSwitch.current = false;
        setSwitching(false);
      }
    }
  };

  const state: ProfileState = { profiles, current, here: hereOf(profiles, current), switching, signedInAs,
    loading: ready && (list.owner !== account || list.status === "loading"), retry: failed ? () => { void reload(); } : undefined };
  return { state, reload, switchTo };
}
