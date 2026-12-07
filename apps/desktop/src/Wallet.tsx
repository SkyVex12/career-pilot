import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { rest, type AccountWallet } from "./api";
import { usePolling } from "./usePolling";
import { RemainingMinutes } from "./Usage";
import { Icon } from "./ui/Icon";

type WalletState = { data: AccountWallet | null; error: boolean };
const Wallet = createContext<WalletState | null>(null);
export const useWallet = () => useContext(Wallet);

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
  const state = accountScope && snapshot?.accountScope === accountScope ? snapshot : { data: null, error: !accountScope };
  return <Wallet.Provider value={state}>{children}</Wallet.Provider>;
}

const rubyFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, roundingMode: "trunc" } as Intl.NumberFormatOptions);
const compactRubyFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 2, roundingMode: "trunc" } as Intl.NumberFormatOptions);
export function rubyAmount(value: number) {
  const amount = value > 0 && value < 0.01 ? "<0.01" : rubyFormat.format(value);
  return `${amount} ${value === 1 ? "Ruby" : "Rubies"}`;
}

export function WalletBadge({ onOpen, current }: { onOpen: () => void; current: boolean }) {
  const wallet = useWallet();
  if (wallet?.data?.mode === "legacy") return <RemainingMinutes onOpen={onOpen} current={current} availableMinutes={wallet.data.estimated_minutes} />;
  const amount = wallet?.data?.mode === "paid" ? wallet.data.available_rubies : null;
  const label = amount == null ? wallet?.error || wallet?.data ? "Wallet unavailable" : "Loading wallet…" : rubyAmount(amount);
  const compact = amount != null && amount >= 1000;
  return <button type="button" id="workspace-credits" className="desktop-minutes" onClick={onOpen}
    data-balance={amount == null ? "unknown" : amount === 0 ? "empty" : "available"}
    aria-current={current ? "page" : undefined} aria-label={amount == null ? label : `Wallet, ${label}`} title={`View credits and usage\n${label}`}>
    <strong className={compact ? "desktop-minutes-full" : undefined}>{label}</strong>
    {compact && <strong className="desktop-minutes-short">{compactRubyFormat.format(amount)} Rubies</strong>}
    <Icon name="chevronRight" size={13} />
  </button>;
}

export function useInterviewTimeLabel() {
  const wallet = useWallet();
  if (!wallet) return undefined;
  const data = wallet.data;
  if (data?.mode === "legacy" && data.estimated_minutes == null) return undefined;
  const minutes = data?.estimated_minutes;
  if (minutes == null) return data || wallet.error ? "Time estimate unavailable" : "Checking interview time…";
  let estimate = "0 min available";
  if (minutes > 0 && minutes < 1) estimate = "Less than 1 min available";
  if (minutes >= 1) estimate = `About ${Math.floor(minutes).toLocaleString()} min available`;
  return data?.mode === "paid" && data.rubies_per_hour != null ? `${estimate} · ${rubyAmount(data.rubies_per_hour)}/hour` : estimate;
}

export function InterviewTimeEstimate() {
  const label = useInterviewTimeLabel();
  return label ? <span className="interview-time-estimate">{label}</span> : null;
}
