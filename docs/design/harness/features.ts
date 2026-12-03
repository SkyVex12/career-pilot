// Deterministic fictional feature states for screenshot/accessibility verification.
import languages from "../../../apps/desktop/src/callLanguages.json";
const q = { id:"question-1",text:"Tell me about a time you traded latency for consistency.",kind:"experience",attempts:[],assistance:[],saved_for_later:false };
const practice = { id:"practice-1",status:"answering",setup:{topic:"Backend engineering"},questions:[q],current_question_id:q.id,elapsed_seconds:95,sources:[{id:"resume",label:"Current resume"}],spoken_language:"en",voice_available:false,speech_available:false,retention_notice:"Practice transcripts remain until deleted. Raw audio is never retained." };
const conversation = {id:"conversation-1",title:"Prepare for Acme",scope:{kind:"auto"},messages:[{id:"m1",request_id:"r1",question:"Which project best fits this role?",answer:"Your queue migration is relevant to the reliability requirements [S1]. Explain the delivery tradeoff and provide the measured outcome if available.",status:"done",sources:[{id:"source-1",kind:"document",label:"Queue migration notes",date:"2026-11-18"}]}]};
const calendarSyncTimes = new Map<string, number>();
import type { CalendarCallContext } from "../../../apps/desktop/src/CalendarEventActions";
const eventKey = (connection: string, calendar: string, instance: string) => JSON.stringify([connection, calendar, instance]);
const calendarContexts = new Map<string, CalendarCallContext>([
  [eventKey("calendar-account-1", "calendar-1", "meeting-1"), { mode: "interview", application_id: "a1" }],
  [eventKey("calendar-account-3", "calendar-3", "team-standup"), { mode: "standup", employer_id: "e1" }],
]);
const interviewStart = new Date(Date.now() + 15 * 60000).toISOString();
const interviewEnd = new Date(Date.now() + 60 * 60000).toISOString();
export function featureRest(method:string,path:string,_body?:unknown):unknown {
 const [p]=path.split("?");
 if(p==="/call-languages")return {items:languages};
 if(p==="/profile/call-preferences")return {spoken_language:"en"};
 if(p==="/ask/context-options")return {options:[{id:"app-1",label:"Acme · Backend engineer"}]};
 if(p==="/ask/conversations")return method==="GET"?{conversations:[conversation]}:conversation;
 if(p==="/ask/conversations/conversation-1")return conversation;
 if(p.startsWith("/ask/sources/"))return {content:"The team chose an outbox and idempotent queue processing. The measured impact still needs to be supplied."};
 if(p==="/practice/context")return {sources:[{id:"resume",label:"Current resume",excerpt:"Backend engineer with queue processing experience."}],notice:"Review selected profile and source records before starting."};
 if(p==="/practice/sessions")return method==="GET"?{sessions:[practice]}:practice;
 if(p==="/practice/sessions/practice-1")return practice;
 if(p==="/personal-ai/requests")return {requests:[]};
 if(p==="/personal-ai/oauth/connections")return {connections:[]};
 const calendarState = new URLSearchParams(location.search).get("calendar");
 const multiple = calendarState === "accounts";
 const connected = multiple || calendarState === "connected" || calendarState === "reauth";
 const google = { provider: "google", connection_id: "calendar-account-1", account_label: "Personal", calendar_id: "calendar-1", calendar_name: "Interviews and work" };
 const work = { provider: "google", connection_id: "calendar-account-2", account_label: "Studio", calendar_id: "calendar-2", calendar_name: "Studio team" };
 const outlook = { provider: "outlook", connection_id: "calendar-account-3", account_label: "Northwind", calendar_id: "calendar-3", calendar_name: "Product team" };
 if (p === "/calendars") {
   const connection = (account: typeof google, active: boolean, reauth = false) => ({
     provider: account.provider, connection_id: active ? account.connection_id : null, account_label: active ? account.account_label : null,
     available: connected, connected: active, status: reauth ? "reauth_required" : active ? "active" : "disconnected",
     calendars: active ? [{ id: account.calendar_id, name: account.calendar_name }] : [], selected_calendars: active ? [account.calendar_id] : [],
     last_sync_at: active ? new Date(calendarSyncTimes.get(account.connection_id) ?? Date.now() - 10 * 60000).toISOString() : null,
     next_sync_at: calendarSyncTimes.has(account.connection_id) ? new Date(calendarSyncTimes.get(account.connection_id)! + 5 * 60000).toISOString() : null,
     last_error: reauth ? "Calendar permission expired. Sign in again." : undefined,
   });
   return { items: [connection(google, connected, calendarState === "reauth"), ...(multiple ? [connection(work, true)] : []), connection(outlook, multiple)] };
 }
 if (p === "/calendars/events") {
   if (!connected || calendarState === "reauth") return { items: [] };
   const today = new Date();
   const at = (day: number, hour: number, minute = 0) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, hour, minute);
   const date = (day: number) => {
     const value = at(day, 12);
     return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, "0"), String(value.getDate()).padStart(2, "0")].join("-");
   };
   return { items: [
     { ...google, instance_id: "meeting-1", title: "Northwind — Backend engineering interview", start: interviewStart, end: interviewEnd, all_day: false },
     { ...google, instance_id: "portfolio-review", title: "Portfolio review", start: at(2, 10).toISOString(), end: at(2, 11).toISOString(), all_day: false },
     { ...google, instance_id: "interview-debrief", title: "Interview debrief", start: at(7, 15).toISOString(), end: at(7, 15, 30).toISOString(), all_day: false },
     ...(multiple ? [
       { ...work, instance_id: "design-week", title: "Design week", start: date(0), end: date(2), all_day: true },
       { ...outlook, instance_id: "team-standup", title: "Team standup", start: at(0, 9).toISOString(), end: at(0, 9, 20).toISOString(), all_day: false },
       { ...work, instance_id: "design-handoff", title: "Design handoff", start: at(0, 9, 10).toISOString(), end: at(0, 9, 45).toISOString(), all_day: false },
       { ...work, instance_id: "architecture-review", title: "Architecture review", start: at(0, 11).toISOString(), end: at(0, 12).toISOString(), all_day: false },
       { ...outlook, instance_id: "product-sync", title: "Product sync", start: at(0, 15, 30).toISOString(), end: at(0, 16).toISOString(), all_day: false },
       { ...outlook, instance_id: "release-review", title: "Release review", start: at(5, 11).toISOString(), end: at(5, 12).toISOString(), all_day: false },
     ] : []),
   ].map(event => ({ ...event, call_context: calendarContexts.get(eventKey(event.connection_id, event.calendar_id, event.instance_id)) ?? null })) };
 }
 if (/^\/calendars\/(google|outlook)\/event-details$/.test(p) && method === "GET") {
   const query = new URL(path, location.origin).searchParams;
   const outlookEvent = p.includes("/outlook/");
   const event = query.get("instance_id");
   return {
     description: event === "team-standup" ? "Check the release milestones and confirm owners for this week."
       : "Review the updated designs and agree on next steps.",
     location: outlookEvent ? "Northwind · Cedar room" : "Studio · Workshop room",
     organizer: outlookEvent ? "Alex Rivers" : "Sam Taylor", attendees: ["Alex Rivers", "Sam Taylor"],
     meeting_url: outlookEvent ? "https://teams.microsoft.com/l/meetup-join/example" : "https://meet.google.com/example",
     provider_url: outlookEvent ? "https://outlook.live.com/calendar/" : "https://calendar.google.com/calendar/",
   };
 }
 if (/^\/calendars\/(google|outlook)\/context$/.test(p) && (method === "GET" || method === "PUT")) {
   const query = new URL(path, location.origin).searchParams;
   const body = _body as {calendar_id: string; instance_id: string; call_context?: CalendarCallContext | null} | undefined;
   const calendar_id = query.get("calendar_id") ?? body?.calendar_id ?? "";
   const instance_id = query.get("instance_id") ?? body?.instance_id ?? "";
   const key = eventKey(query.get("connection_id") ?? "", calendar_id, instance_id);
   if (method === "PUT") {
     if (body?.call_context) calendarContexts.set(key, body.call_context);
     else if (body?.call_context === null) calendarContexts.delete(key);
     return { saved: true };
   }
   const call_context = calendarContexts.get(key) ?? null;
   return { calendar_id, instance_id, call_context, target_label: call_context?.mode === "interview" && call_context.application_id ? "Northwind · Senior backend engineer" : call_context?.mode !== "interview" && call_context?.employer_id ? "Fernhill Logistics" : null, material_labels: [], application_id: call_context?.mode === "interview" ? call_context.application_id : null, session_id: null, unfinished_actions: [] };
 }
 if (method === "POST" && /^\/calendars\/(google|outlook)\/sync$/.test(p)) {
   const key = new URL(path, location.origin).searchParams.get("connection_id") ?? (p.includes("outlook") ? outlook.connection_id : google.connection_id);
   const synced = Date.now();
   calendarSyncTimes.set(key, synced);
   return { next_sync_at: new Date(synced + 5 * 60000).toISOString(), event_count: 3 };
 }
 if(p==="/meeting-preparation")return connected?{items:[{meeting:{account_id:"calendar-account-1",calendar_id:"calendar-1",instance_id:"meeting-1",title:"Northwind · Backend engineering interview",start:interviewStart,end:interviewEnd},candidates:[{application_id:"a1",company:"Northwind",job_title:"Senior backend engineer"}],selected_application_id:"a1",requires_confirmation:false,overlaps:false,previous:[{notes:"Discuss the incident response ownership and request the team's reliability goals.",unfinished_actions:["Prepare the migration tradeoff example."]}],linked_session_id:"session-1"}],connections:[{connection_id:"calendar-account-1",provider:"google"}],saved_sessions:[{id:"session-1",title:"Northwind recruiter conversation",started_at:new Date(Date.now()-7*86400000).toISOString()}]}:{items:[],connections:[]};
 return undefined;
}
