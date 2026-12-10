import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRequestScope } from "./api";
import { Button } from "./ui";

export type ChatDestination = "local" | "server";

export function useProjectChatStorage(scope?: WorkspaceRequestScope) {
  const [destination, setDestination] = useState<ChatDestination>("local");
  const [error, setError] = useState("");
  const [writing, setWriting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const accountScope = scope?.accountScope, profile = scope?.profile ?? null;
  useEffect(() => {
    let active = true, latest = 0;
    setDestination("local"); setError("");
    if (!accountScope) return;
    const workspaceScope = { accountScope, profile };
    const read = () => {
      if (!active) return;
      const request = ++latest;
      void invoke<ChatDestination>("project_chat_preference", { workspaceScope }).then(value => {
        if (active && request === latest) { setDestination(value === "server" ? "server" : "local"); setError(""); }
      }, () => {
        if (active && request === latest) { setDestination("local"); setError("Couldn’t read chat storage preferences. New questions use device storage."); }
      });
    };
    const sub = listen("project-chat-preference-changed", () => {
      if (active) { setDestination("local"); read(); }
    });
    void sub.then(read, read);
    return () => { active = false; void sub.then(stop => stop(), () => {}); };
  }, [accountScope, profile, refresh]);

  async function change(next: ChatDestination) {
    if (!scope || writing || next === destination) return;
    setWriting(true);
    try {
      await invoke("project_chat_set_preference", { workspaceScope: scope, destination: next });
      setDestination(next); setError("");
    } catch { setError("Couldn’t save your storage choice. Try again."); }
    finally { setWriting(false); }
  }
  return { destination, error, writing, change, reload: () => setRefresh(n => n + 1) };
}

export function ProjectChatStorageSetting({ workspaceScope }: { workspaceScope?: WorkspaceRequestScope }) {
  const pref = useProjectChatStorage(workspaceScope);
  return <section className="agents-chat-storage" aria-label="Project AI chat storage">
    <h2>Project AI chat storage</h2>
    {workspaceScope ? <>
      <fieldset className="chat-storage-choices" disabled={pref.writing}>
        <legend>Save new local-agent questions and answers</legend>
        <label><input type="radio" name="project-ai-storage" checked={pref.destination === "local"}
          onChange={() => void pref.change("local")} /> On this device</label>
        <label><input type="radio" name="project-ai-storage" checked={pref.destination === "server"}
          onChange={() => void pref.change("server")} /> In my server History and knowledge</label>
      </fieldset>
      <p className="ui-field-hint">Server storage sends new Project AI questions, answers, and their project and agent details to your workspace. You can review them on other devices. After an eligible work meeting, your workspace’s configured post-meeting model can compare these server-saved chats with existing facts and suggest additions or corrections for you to review. Existing device chats stay here.</p>
      {pref.error && <p role="alert">{pref.error} <Button size="sm" onClick={pref.reload}>Refresh</Button></p>}
    </> : <p className="ui-field-hint">Sign in to choose where to save Project AI chats.</p>}
  </section>;
}
