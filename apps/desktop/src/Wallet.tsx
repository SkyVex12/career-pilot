import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { rest, type AccountWallet } from "./api";
import { usePolling } from "./usePolling";
import { MinutesBadge, RemainingMinutes, useAccountCredits } from "./Usage";

type WalletState = { data: AccountWallet | null; error: boolean };
const Wallet = createContext<(WalletState & { refresh: () => void }) | null>(null);
export const useWallet = () => useContext(Wallet);

export function useInterviewMinutesExhausted() {
  const wallet = useWallet()?.data;
  const usage = useAccountCredits();
  const remaining = wallet?.estimated_minutes ?? (wallet?.mode === "legacy" && !usage?.error ? usage?.data?.remaining_minutes : null);
  return Boolean(wallet?.seats?.renewalRequired) || (remaining != null && remaining <= 0);
}

/** All wallet displays share one read, pinned to the current native sign-in. */
export function WalletProvider({ accountScope, refreshKey, children }: {
  accountScope?: string | null; refreshKey: string; children: ReactNode;
}) {
  const [focus, setFocus] = useState(0);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") setFocus(n => n + 1);
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const owner = useMemo(() => ({ accountScope, refreshKey, focus }), [accountScope, refreshKey, focus]);
  const current = useRef(owner);
  current.current = owner;
  const lastRead = useRef<typeof owner | null>(null);
  const [snapshot, setSnapshot] = useState<WalletState & { accountScope: string }>();
  usePolling(async () => {
    if (!accountScope || document.visibilityState === "hidden") return true;
    const wake = lastRead.current !== owner;
    lastRead.current = owner;
    try {
      const data = await rest.wallet(accountScope, { wake });
      if (current.current === owner) setSnapshot({ accountScope, data, error: false });
      return true;
    } catch {
      if (current.current === owner) setSnapshot({ accountScope, data: null, error: true });
      return false;
    }
  }, 30_000, Boolean(accountScope), { immediate: true, timeoutMs: Infinity, scope: owner });
  const refresh = useCallback(() => {
    setSnapshot(undefined);
    setFocus(n => n + 1);
  }, []);
  const state = accountScope && snapshot?.accountScope === accountScope ? snapshot : { data: null, error: !accountScope };
  return <Wallet.Provider value={{ ...state, refresh }}>{children}</Wallet.Provider>;
}

const rubyFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, roundingMode: "trunc" } as Intl.NumberFormatOptions);
export function rubyAmount(value: number) {
  const amount = value > 0 && value < 0.01 ? "<0.01" : rubyFormat.format(value);
  return `${amount} ${value === 1 ? "Ruby" : "Rubies"}`;
}

export function WalletBadge({ onOpen, current }: { onOpen: () => void; current: boolean }) {
  const wallet = useWallet();
  if (wallet?.data?.mode === "legacy") return <RemainingMinutes onOpen={onOpen} current={current} availableMinutes={wallet.data.estimated_minutes} />;
  return <MinutesBadge onOpen={onOpen} current={current} remaining={wallet?.data?.estimated_minutes}
    unavailable={Boolean(wallet?.error || wallet?.data)} />;
}

export function useInterviewTimeLabel() {
  const wallet = useWallet();
  if (!wallet) return undefined;
  const data = wallet.data;
  if (data?.mode === "legacy" && data.estimated_minutes == null) return undefined;
  if (data?.seats?.renewalRequired) return "Team renewal required";
  if (data?.workspace_id && !data.sponsored && data.member_limited && data.estimated_minutes === 0)
    return "Team spending limit reached";
  const minutes = data?.estimated_minutes;
  if (minutes == null) return data || wallet.error ? "Time estimate unavailable" : "Checking interview time…";
  let estimate = "0 min available";
  if (minutes > 0 && minutes < 1) estimate = "Less than 1 min available";
  if (minutes >= 1) estimate = `About ${Math.floor(minutes).toLocaleString()} min available`;
  return data?.mode === "paid" && data.rubies_per_hour != null ? `${estimate} · ${rubyAmount(data.rubies_per_hour)}/hour` : estimate;
}

export function InterviewFundingLabel() {
  const data = useWallet()?.data;
  if (!data?.workspace_name) return null;
  const detail = data.sponsored ? "Sponsored by " : "Billed to ";
  const rate = data.rubies_per_hour != null ? " · " + rubyAmount(data.rubies_per_hour) + "/hour" : "";
  const label = data.seats?.renewalRequired ? data.workspace_name + " · Renewal required" : detail + data.workspace_name + rate;
  return <span className="interview-funding" title={label}>{label}</span>;
}

export function InterviewTimeEstimate() {
  const label = useInterviewTimeLabel();
  return label ? <span className="interview-time-estimate">{label}</span> : null;
}
