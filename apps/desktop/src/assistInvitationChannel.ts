/** The main window polls for invitations. The overlay can request the current list when it opens. */
export const ASSIST_INVITATION_CHANNEL = "copilot-assist-invitations";

export type AssistInvitationNotice = { seatId: string; hostName: string };
export type AssistInvitationMessage =
  | { type: "request" }
  | { type: "snapshot"; requests: AssistInvitationNotice[] }
  | { type: "dismiss"; seatId: string };
