import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

interface SupportProgress {
  account_scope: string;
  submission_id: string;
  phase: "preparing" | "uploading" | "sent" | "failed";
}

export interface SupportReceipt {
  account_scope: string;
  report_id: string;
}

export async function sendSupportReport(accountScope: string, onUploading?: () => void): Promise<SupportReceipt> {
  let unlisten: UnlistenFn | undefined;
  if (onUploading) {
    let submissionId: string | undefined;
    try {
      unlisten = await listen<SupportProgress>("copilot://support-report", ({ payload }) => {
        if (payload.account_scope !== accountScope) return;
        if (payload.phase === "preparing") submissionId = payload.submission_id;
        if (payload.phase === "uploading" && payload.submission_id === submissionId) onUploading();
      });
    } catch { /* The command still returns the server receipt if event delivery is unavailable. */ }
  }
  try {
    const receipt = await invoke<SupportReceipt>("send_support_report", { accountScope });
    if (!receipt?.report_id || receipt.account_scope !== accountScope) {
      throw new Error("The server receipt could not be confirmed for this account. Try sending again.");
    }
    return receipt;
  } finally {
    try { unlisten?.(); } catch { /* A disconnected event listener cannot invalidate a server receipt. */ }
  }
}

export const supportResources = {
  help: "https://xruby.tech/resources/help/",
  feedback: "https://github.com/SkyVex12/career-pilot/issues/new",
  contact: "https://xruby.tech/contact/",
} as const;
