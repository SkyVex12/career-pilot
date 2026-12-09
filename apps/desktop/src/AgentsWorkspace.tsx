import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, ConfirmDialog, Dialog, Field, IconButton, Input, Tabs, Textarea } from "./ui";
import { Icon, type IconName } from "./ui/Icon";
import { AgentMcpServers } from "./AgentMcpServers";
import { AgentIcon } from "./AgentIcon";
import { AgentApprovalSetting } from "./AgentApprovalSetting";
import type { WorkspaceRequestScope } from "./api";
import { ProjectChatStorageSetting } from "./ProjectChatStorage";
import "./agents.css";

type HubTab = "agents" | "catalog" | "behavior" | "mcp";
interface Profile {
  id: string;
  name: string;
  provider: "codex" | "claude" | "acp";
  available: boolean;
  program: string | null;
  args: string[];
  catalog_id: string | null;
}
interface Hub {
  profiles: Profile[];
  default_id: string;
  behavior: string;
}
interface Entry {
  id: string;
  name: string;
  version: string;
  source: string;
  method: "binary" | "npm" | "manual";
}
const tabLabel = (icon: IconName, text: string) => (
  <span className="agents-tab-label">
    <Icon name={icon} size={15} />
    {text}
  </span>
);

export function AgentsWorkspace({
  initialTab = "agents",
  workspaceScope,
  mcp,
  onPair,
}: {
  initialTab?: HubTab;
  workspaceScope?: WorkspaceRequestScope;
  mcp: ReactNode;
  onPair: (destination: "local-project" | "work-laptop") => void;
}) {
  const [tab, setTab] = useState<HubTab>(initialTab);
  const [hub, setHub] = useState<Hub | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [catalog, setCatalog] = useState<Entry[] | null>(null);
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState<{ profile?: Profile; catalog?: Entry } | null>(null);
  const [removing, setRemoving] = useState<Profile | null>(null);
  const [installing, setInstalling] = useState<Entry | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);
  const mounted = useRef(false);
  const lock = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    let active = true;
    void invoke<Hub>("agent_hub_state")
      .then((r) => {
        if (!r || !Array.isArray(r.profiles)) throw new Error("Local agents are unavailable.");
        if (active) setHub(r);
      })
      .catch((err) => {
        if (active) setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [reload]);
  useEffect(() => {
    if (tab !== "catalog" || catalog) return;
    let active = true;
    void invoke<Entry[]>("agent_hub_catalog")
      .then((r) => {
        if (!Array.isArray(r)) throw new Error("The agent catalog is unavailable.");
        if (active) setCatalog(r);
      })
      .catch((err) => {
        if (active) setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [tab, catalog, reload]);
  async function perform(
    key: string,
    command: string,
    args: Record<string, unknown>,
    mode: "update" | "guide" | "dialog" = "update",
  ) {
    if (lock.current) return false;
    const update = mode !== "guide";
    lock.current = true;
    setBusy(key);
    setError("");
    try {
      const next = await invoke<Hub | undefined>(command, args);
      if (update && (!next || !Array.isArray(next.profiles))) throw new Error("Could not update local agents.");
      if (mounted.current && update && next) setHub(next);
      return true;
    } catch (err) {
      if (mounted.current) setError(String(err));
      if (mode === "dialog") throw err instanceof Error ? err : new Error(String(err));
      return false;
    } finally {
      lock.current = false;
      if (mounted.current) setBusy("");
    }
  }
  const openGuide = (id: string) => void perform(id, "agent_hub_open_guide", { id }, "guide");
  function refresh() {
    setError("");
    setReload((r) => r + 1);
  }
  const rows =
    catalog?.filter((item) =>
      [item.name, item.id].some((s) => s.toLowerCase().includes(search.trim().toLowerCase())),
    ) ?? [];
  const count = hub?.profiles.filter((p) => p.available).length;
  const installed = new Set(hub?.profiles.filter((p) => p.available && p.catalog_id).map((p) => p.catalog_id));
  const local = (
    <>
      <div className="agents-section-head">
        <div>
          <h2>On this computer</h2>
          <p>
            {count === undefined
              ? "Local agent profiles"
              : count === 1
                ? "1 agent available"
                : count + " agents available"}
          </p>
        </div>
        <div className="agents-actions">
          <IconButton
            label="Refresh agents"
            disabled={!!busy}
            icon={<Icon name="refresh" size={15} />}
            onClick={refresh}
          />
          <Button size="sm" disabled={!!busy} onClick={() => setEdit({})}>
            Add custom agent
          </Button>
        </div>
      </div>
      {hub && (
        <ul className="agents-list">
          {hub.profiles.map((profile) => (
            <li key={profile.id}>
              <span className={"agent-mark agent-" + profile.provider}>
                <AgentIcon id={profile.catalog_id ?? profile.provider} />
              </span>
              <div className="agent-row-text">
                <div>
                  <strong>{profile.name}</strong>
                  {profile.id === hub.default_id && <span className="agent-default">Default</span>}
                </div>
                <small title={profile.program ?? undefined}>
                  {profile.available
                    ? profile.provider === "acp"
                      ? "Custom ACP agent"
                      : profile.program ?? "Detected on this computer"
                    : "Executable not found"}
                </small>
              </div>
              <div className="agents-actions">
                {profile.available && profile.id !== hub.default_id && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!!busy}
                    aria-label={"Set " + profile.name + " as default"}
                    onClick={() => void perform(profile.id, "agent_hub_default", { id: profile.id })}
                  >
                    Make default
                  </Button>
                )}
                {profile.provider === "acp" ? (
                  <>
                    <IconButton
                      label={"Edit " + profile.name}
                      disabled={!!busy}
                      icon={<Icon name="edit" size={14} />}
                      onClick={() => setEdit({ profile })}
                    />
                    <IconButton
                      label={"Remove " + profile.name}
                      disabled={!!busy}
                      icon={<Icon name="close" size={14} />}
                      onClick={() => setRemoving(profile)}
                    />
                  </>
                ) : (
                  <IconButton
                    label={"Open " + profile.name + " setup guide"}
                    disabled={!!busy}
                    icon={<Icon name="externalLink" size={14} />}
                    onClick={() => openGuide(profile.id)}
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="agents-pair">
        <span className="agent-mark">
          <Icon name="monitor" size={18} />
        </span>
        <div>
          <h3>Meeting project</h3>
          <p>Choose the folder your agent can read during a meeting.</p>
        </div>
        <Button size="sm" onClick={() => onPair("local-project")}>Choose project folder</Button>
        <Button size="sm" onClick={() => onPair("work-laptop")}>
          Connect a work laptop
        </Button>
      </div>
    </>
  );
  const catalogPage = (
    <>
      <div className="agents-section-head">
        <div>
          <h2>Agent catalog</h2>
          <p>Install a compatible agent on this computer or open its provider’s setup guide.</p>
        </div>
      </div>
      <label className="agent-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          aria-label="Find an agent"
          placeholder="Find an agent"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      {!catalog && !error && <p role="status">Loading catalog…</p>}
      {catalog && !rows.length && <p role="status">No agents match your search.</p>}
      <ul className="agents-list catalog-list">
        {rows.map((item) => (
          <li key={item.id}>
            <span className="agent-mark">
              <AgentIcon id={item.id} />
            </span>
            <div className="agent-row-text">
              <strong>{item.name}</strong>
              <small>
                {item.version} ·{" "}
                {item.method === "binary"
                  ? "Verified download"
                  : item.method === "npm"
                    ? "Requires Node.js"
                    : "Provider setup"}
              </small>
            </div>
            <div className="agents-actions">
              <IconButton
                label={"Open " + item.name + " provider guide"}
                disabled={!!busy}
                icon={<Icon name="externalLink" size={14} />}
                onClick={() => openGuide(item.id)}
              />
              {installed.has(item.id) ? (
                <span className="agent-installed">
                  <Icon name="check" size={14} />
                  Configured
                </span>
              ) : item.method !== "manual" ? (
                <Button
                  size="sm"
                  loading={busy === item.id}
                  disabled={!!busy}
                  aria-label={"Install " + item.name}
                  onClick={() => setInstalling(item)}
                >
                  Install
                </Button>
              ) : (
                <Button size="sm" disabled={!!busy} onClick={() => setEdit({
                  profile: hub?.profiles.find((profile) => profile.catalog_id === item.id),
                  catalog: item,
                })}>
                  Add installed agent
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
  const instructions = note ?? hub?.behavior ?? "";
  const behaviorPage = (
    <section className="agents-behavior">
      <h2>Meeting instructions</h2>
      <p>
        Tell your work laptop’s agent how to answer. CoRuby includes these instructions with the next project
        question.
      </p>
      <Field label="Instructions for project answers">
        <Textarea
          rows={6}
          maxLength={3000}
          value={instructions}
          disabled={!hub}
          placeholder="I lead the payments team. Answer in one sentence first, then cite the source."
          onChange={(event) => {
            setNote(event.target.value);
            setSaved(false);
          }}
        />
      </Field>
      <div className="agents-behavior-save">
        <small>Saved on this computer</small>
        <Button
          variant="primary"
          size="sm"
          loading={busy === "behavior"}
          disabled={!hub || !!busy || instructions === hub.behavior}
          onClick={async () => {
            if (await perform("behavior", "agent_hub_behavior", { instructions })) {
              setNote(null);
              setSaved(true);
            }
          }}
        >
          Save instructions
        </Button>
      </div>
      {saved && <p role="status">Meeting instructions saved.</p>}
      <AgentApprovalSetting key={workspaceScope?.accountScope ?? "signed-out"}
        accountScope={workspaceScope?.accountScope} onProjectSettings={() => onPair("work-laptop")} />
      <ProjectChatStorageSetting workspaceScope={workspaceScope} />
    </section>
  );
  return (
    <section className="agents-workspace" aria-label="Agent settings">
      <header className="agents-header">
        <span className="agents-title-mark">
          <Icon name="bot" size={22} />
        </span>
        <div>
          <h1>Agents</h1>
          <p>Local agents and MCP connections</p>
        </div>
      </header>
      {error && (
        <div className="agents-error" role="alert">
          {error}
          <Button variant="link" size="sm" onClick={refresh}>
            Refresh
          </Button>
        </div>
      )}
      <Tabs
        value={tab}
        onChange={(v) => {
          setTab(v as HubTab);
          setError("");
        }}
        label="Agent settings sections"
        items={[
          { value: "agents", label: tabLabel("bot", "My agents"), content: local },
          { value: "catalog", label: tabLabel("layers", "Catalog"), content: catalogPage },
          { value: "behavior", label: tabLabel("sliders", "Behavior"), content: behaviorPage },
          {
            value: "mcp",
            label: tabLabel("plug", "MCP"),
            content: (
              <div className="agents-mcp">
                <AgentMcpServers />
                {mcp}
              </div>
            ),
          },
        ]}
      />
      {edit && (
        <ProfileEditor
          key={edit.profile?.id ?? edit.catalog?.id ?? "new"}
          profile={edit.profile}
          catalog={edit.catalog}
          onClose={() => setEdit(null)}
          onSaved={setHub}
        />
      )}
      {installing && (
        <ConfirmDialog
          open
          title={"Install " + installing.name + "?"}
          danger={false}
          confirmLabel="Install agent"
          onOpenChange={(open) => {
            if (!open) setInstalling(null);
          }}
          onConfirm={async () => {
            if (!(await perform(installing.id, "agent_hub_install", { id: installing.id }, "dialog")))
              throw new Error("Installation did not finish. Check the error in Agents.");
            setInstalling(null);
          }}
        >
          CoRuby will install version {installing.version} in its private applications folder on this computer.
          The agent runs with your user permissions. Sign in with the provider before pairing it with a project.
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          open
          title={"Remove " + removing.name + "?"}
          confirmLabel="Remove profile"
          onOpenChange={(open) => {
            if (!open) setRemoving(null);
          }}
          onConfirm={async () => {
            if (!(await perform(removing.id, "agent_hub_remove", { id: removing.id }, "dialog")))
              throw new Error("Could not remove this agent profile.");
            setRemoving(null);
          }}
        >
          Projects paired with this profile will need another agent.
        </ConfirmDialog>
      )}
    </section>
  );
}

function ProfileEditor({
  profile,
  catalog,
  onClose,
  onSaved,
}: {
  profile?: Profile;
  catalog?: Entry;
  onClose: () => void;
  onSaved: (state: Hub) => void;
}) {
  const [name, setName] = useState(profile?.name ?? catalog?.name ?? "");
  const [program, setProgram] = useState(profile?.program ?? "");
  const [args, setArgs] = useState(profile?.args.join("\n") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function choose() {
    setBusy(true);
    setError("");
    try {
      const path = await invoke<string | null>("agent_hub_choose");
      if (path) setProgram(path);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      const next = await invoke<Hub>("agent_hub_save", {
        id: profile?.id ?? null,
        ...(catalog && { catalogId: catalog.id }),
        name: name.trim(),
        program,
        args: args.split(/\r?\n/).filter(Boolean),
      });
      if (!next?.profiles) throw new Error("Could not save this profile.");
      onSaved(next);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={profile ? "Edit agent" : "Add custom agent"}
      description="Choose a trusted agent that supports the Agent Client Protocol over stdio. It runs with your local user permissions."
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!program || !name.trim() || busy}
            onClick={() => void save()}
          >
            Save agent
          </Button>
        </>
      }
    >
      <div className="agents-editor">
        <Field label="Agent name">
          <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="agents-program">
          <Button size="sm" disabled={busy} onClick={() => void choose()}>
            Choose executable
          </Button>
          {program && <code>{program}</code>}
        </div>
        <Field
          label="Launch arguments"
          hint="One argument per line. Sign in through the agent so credentials stay out of the profile."
        >
          <Textarea rows={3} value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--acp" />
        </Field>
        {profile && (
          <p className="ui-field-hint">
            Pair the project again to use a different executable or launch arguments.
          </p>
        )}
        {error && (
          <p role="alert" className="agents-error">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
