import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri, onServer, POLL_READ, request } from "./api";
import { calendarChangedEvent } from "./calendarEvents";
import { buildInterviewReminderPlan, type InterviewReminder, type InterviewReminderEvent } from "./interviewReminders";
import { isWindows } from "./platform";

/** Keep Windows' scheduled notifications current even when no calendar screen is mounted. */
export function useInterviewReminders(accountScope: string | null) {
  const [failedAccount, setFailedAccount] = useState<string | null>(null);
  useEffect(() => {
    // Native sign-out and credential changes clear the previous account's reminders. The
    // identity is unknown during startup, so leave schedules already held by Windows alone.
    if (!inTauri || !isWindows() || accountScope === null) return;
    let active = true, loading = false, dirty = false, resume = false;
    let lastSuccess = -Infinity;
    let savedPlan: InterviewReminder[] | undefined;

    const apply = async (reminders: InterviewReminder[]) => {
      try {
        await invoke("sync_calendar_interview_reminders", { reminders, accountScope });
        if (active) { lastSuccess = Date.now(); setFailedAccount(null); }
      } catch {
        if (active) { lastSuccess = -Infinity; setFailedAccount(accountScope); }
      }
    };
    const refresh = async () => {
      if (!active) return;
      dirty = true;
      if (loading) return;
      loading = true;
      try {
        do {
          dirty = false;
          const replayOnFailure = resume;
          resume = false;
          let plan: InterviewReminder[];
          try {
            const snapshot = await request<{ items: InterviewReminderEvent[] }>(
              "GET", "/calendars/reminders", undefined, { ...POLL_READ, accountScope },
            );
            if (!active || dirty) continue;
            plan = await buildInterviewReminderPlan(snapshot.items, Date.now());
          } catch {
            // A sleeping server or lost network is not an empty calendar. On tray resume
            // the native pause handler has cleared the queue, so replay the last good plan.
            if (active && !dirty && replayOnFailure && savedPlan) {
              await apply(savedPlan.filter(reminder => reminder.fireAtMs > Date.now() ||
                (reminder.minutesBefore === 5 && reminder.fireAtMs + 5 * 60_000 > Date.now())));
            } else if (active && !dirty && !savedPlan) {
              setFailedAccount(accountScope);
            }
            continue;
          }
          if (active && !dirty) { savedPlan = plan; await apply(plan); }
        } while (active && dirty);
      } finally { loading = false; }
    };
    const onFocus = () => {
      if (document.visibilityState !== "hidden" && Date.now() - lastSuccess >= 60_000) void refresh();
    };
    const onResume = () => { resume = true; void refresh(); };
    const subscriptions = [
      listen("copilot://background", onResume),
      listen("copilot://calendar-reminders-resumed", onResume),
      onServer(state => { if (state.state === "ready") void refresh(); }),
    ];
    // Background sync can discover meetings even when the workspace never regains focus.
    // POLL_READ keeps a sleeping server asleep and an offline read leaves Windows armed.
    const timer = window.setInterval(() => { void refresh(); }, 2 * 60_000);
    const onChange = () => { void refresh(); };
    window.addEventListener(calendarChangedEvent, onChange);
    window.addEventListener("online", onChange);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    void refresh();
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener(calendarChangedEvent, onChange);
      window.removeEventListener("online", onChange);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      for (const off of subscriptions) void off.then(unlisten => unlisten()).catch(() => {});
    };
  }, [accountScope]);
  return accountScope !== null && failedAccount === accountScope;
}
