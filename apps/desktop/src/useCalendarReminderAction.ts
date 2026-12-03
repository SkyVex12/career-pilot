import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { inTauri, request } from "./api";
import { calendarReminderKey, type InterviewReminderEvent } from "./interviewReminders";
import { isWindows } from "./platform";

type ReminderAction = { eventKey: string; startMs: number; action: "setup" | "start" };
export type ReminderMeeting = InterviewReminderEvent;

/** Subscribe before taking a queued cold-start click. Native take consumes the action once. */
export function useCalendarReminderAction(accountScope: string | null, ready: boolean,
  onOpen: (meeting: ReminderMeeting, action: ReminderAction["action"]) => void, onFailure: () => void) {
  const latest = useRef({ accountScope, ready, onOpen, onFailure });
  latest.current = { accountScope, ready, onOpen, onFailure };
  useEffect(() => {
    if (!inTauri || !isWindows() || !accountScope || !ready) return;
    let current = true, reading = false, again = false;
    const live = () => current && latest.current.accountScope === accountScope && latest.current.ready;
    const drain = async () => {
      again = true;
      if (reading || !live()) return;
      reading = true;
      try {
        do {
          again = false;
          const click = await invoke<ReminderAction | null>("take_calendar_reminder_action", { accountScope });
          if (!live() || !click) continue;
          const { items } = await request<{ items: ReminderMeeting[] }>("GET", "/calendars/reminders", undefined,
            { refresh: true, accountScope });
          if (!live()) return;
          const matchingTime = items.filter(event => !event.all_day && Date.parse(event.start) === click.startMs && Date.parse(event.end) > Date.now());
          for (const event of matchingTime) {
            const key = await calendarReminderKey(event);
            if (!live()) return;
            if (key === click.eventKey && Date.parse(event.end) > Date.now()) {
              latest.current.onOpen(event, click.action);
              break;
            }
          }
        } while (again && live());
      } catch {
        if (live()) latest.current.onFailure();
      } finally { reading = false; }
    };
    const subscription = listen("copilot://calendar-reminder-action", () => { void drain(); });
    void subscription.then(() => { if (live()) void drain(); }).catch(() => {});
    return () => {
      current = false;
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, [accountScope, ready]);
}
