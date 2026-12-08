import type { Tab } from "./Shell";

export interface TourStep {
  id: string;
  tab: Tab;
  section: string;
  target: string;
  title: string;
  body: string;
  placement?: "top" | "right" | "bottom" | "left";
  hint?: string;
}

const steps: readonly TourStep[] = [
  {
    id: "welcome", tab: "start", section: "Workspace", target: '[data-tour="workspace-navigation"]', placement: "right",
    title: "Welcome to CoRuby",
    body: "Use CoRuby to prepare for interviews and meetings, get help during a call, and review it afterward. This tour shows you where each step happens.",
  },
  {
    id: "type", tab: "start", section: "Session", target: '[data-tour="session-type"]', placement: "bottom",
    title: "Choose the session type",
    body: "Choose Interview for a hiring conversation or Work for a company meeting. Your choice determines which materials you can bring into the session.",
  },
  {
    id: "context", tab: "start", section: "Session", target: '[data-tour="session-context"]', placement: "bottom",
    title: "Choose your materials",
    body: "Select an application for its job description and résumé, or a company for its work log and documents. A general interview uses your base résumé.",
  },
  {
    id: "start", tab: "start", section: "Session", target: '[data-tour="session-start"]', placement: "top",
    title: "Review and start",
    body: "Check your audio devices and choose whether to save a transcript. When you’re ready for a real call, Start session opens the live overlay.",
  },
  {
    id: "calendar", tab: "calendar", section: "Calendar", target: '[data-tour="calendar-tools"]', placement: "bottom",
    title: "Prepare for an upcoming meeting",
    body: "Switch between Week and Month to find a date, then choose Schedule to plan a session. Open an existing event to review its details and prepare the call.",
  },
  {
    id: "tracker", tab: "applications", section: "Tracker", target: '[data-tour="tracker-views"]', placement: "bottom",
    title: "Track each application",
    body: "Follow your HubRuby and CoRuby applications in Board or List. Open a role to find its résumé and notes, or practice with a mock interview.",
  },
  {
    id: "work", tab: "work", section: "Work", target: '[data-tour="work-context"]', placement: "bottom",
    title: "Build your company context",
    body: "Add or select a company to keep a work log, upload documents, and review saved facts. Use Ask to find answers in your saved material.",
  },
  {
    id: "agents", tab: "agents", section: "Agents", target: '.agents-workspace [role="tablist"]', placement: "bottom",
    title: "Choose an agent for project questions",
    body: "Use My agents to choose a local agent for questions during a meeting. Open Behavior to set its instructions or MCP to connect tools and prepare a brief.",
  },
  {
    id: "history", tab: "history", section: "History", target: '[data-tour="history-filters"]', placement: "bottom",
    title: "Find a past session",
    body: "Search by role, company, title, or date. Open a past call for its notes and local recordings, or open a mock interview to review feedback.",
  },
  {
    id: "usage", tab: "credits", section: "Usage", target: '[data-tour="usage-balance"]', placement: "bottom",
    title: "Check your available time",
    body: "See how much interview time remains and look through your time history. Accounts with a Ruby wallet also show their balance here.",
  },
  {
    id: "debug", tab: "debug", section: "Debug", target: '[data-tour="debug-latency"]', placement: "top",
    title: "Inspect session diagnostics",
    body: "During a call, check microphone and call audio levels, the questions CoRuby detected, and how long each response took.",
  },
  {
    id: "settings", tab: "settings", section: "Settings", target: '[data-tour="settings-sections"]', placement: "right",
    title: "Set up CoRuby for you",
    body: "Use Audio to choose your devices and Shortcuts to review your keys. General holds appearance settings, the recordings folder, and the tour replay.",
  },
];

export function getTourSteps({ hasUsage, showDebug }: { hasUsage: boolean; showDebug: boolean }): readonly TourStep[] {
  return steps.filter(step => (step.tab !== "credits" || hasUsage) && (step.tab !== "debug" || showDebug));
}
