import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";

/** A shared bottom-right destination. Dialogs own a scope so actions stay in their focus trap. */
export const SessionNotificationsQuiet = createContext(false);
export const NotificationVisibility = createContext(true);
export const NotificationOutlet = createContext<HTMLElement | null>(null);
/** Workspace requests remain actionable inside the frontmost dialog's focus trap. */
export const ActiveNotificationOutlet = createContext<HTMLElement | null>(null);
const RegisterDialogOutlet = createContext<((node: HTMLElement) => () => void) | null>(null);
export function NotificationScope({ children, notices }: { children: ReactNode; notices?: ReactNode }) {
  const [outlet, setOutlet] = useState<HTMLElement | null>(null);
  const [dialogs, setDialogs] = useState<HTMLElement[]>([]);
  const parentRegister = useContext(RegisterDialogOutlet);
  const register = useCallback((node: HTMLElement) => {
    setDialogs(nodes => [...nodes, node]);
    return () => setDialogs(nodes => nodes.filter(item => item !== node));
  }, []);
  useEffect(() => { if (outlet && parentRegister) return parentRegister(outlet); }, [outlet, parentRegister]);
  return <RegisterDialogOutlet.Provider value={parentRegister ?? register}>
    <ActiveNotificationOutlet.Provider value={dialogs[dialogs.length - 1] ?? outlet}><NotificationOutlet.Provider value={outlet}>
    {children}
    <section ref={setOutlet} className="ui-toast-viewport" aria-label="Notifications">{notices}</section>
    </NotificationOutlet.Provider></ActiveNotificationOutlet.Provider>
  </RegisterDialogOutlet.Provider>;
}
