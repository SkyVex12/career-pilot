import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, ConfirmDialog, Dialog, Field, IconButton, Input, Tabs, Textarea, Tooltip } from "./ui";
import { Icon, type IconName } from "./ui/Icon";
import { AgentMcpServers } from "./AgentMcpServers";
import { AgentApprovalSetting } from "./AgentApprovalSetting";
import { MyAgentList, type ProjectSetupRequest } from "./MyAgentList";
import { AgentCatalog } from "./AgentCatalog";
import type { AgentProfile as Profile, CatalogEntry as Entry } from "./agentProviders";
import type { WorkspaceRequestScope } from "./api";
import { ProjectChatStorageSetting } from "./ProjectChatStorage";
import "./agents.css";

type HubTab = "agents" | "catalog" | "behavior" | "mcp";
interface Hub {
  profiles: Profile[];
  default_id: string;
  behavior: string;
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
  accountLabel,
  projectRequest,
  mcp,
}: {
  initialTab?: HubTab;
  workspaceScope?: WorkspaceRequestScope;
  accountLabel?: string | null;
  projectRequest?: ProjectSetupRequest;
  mcp: ReactNode;
}) {
  const [tab, setTab] = useState<HubTab>(projectRequest ? "agents" : initialTab);
  const [hub, setHub] = useState<Hub | null>();
  const [handledProjectRequest, setHandledProjectRequest] = useState<ProjectSetupRequest>();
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
  const workspace = useRef<HTMLElement>(null);
  const catalogFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setTab(projectRequest ? "agents" : initialTab);
  }, [initialTab, projectRequest]);
  useEffect(() => {
    let active = true;
    void invoke<Hub>("agent_hub_state")
      .then((r) => {
        if (!r || !Array.isArray(r.profiles)) throw new Error("Local agents are unavailable.");
        if (active) setHub(r);
      })
      .catch((err) => {
        if (active) {
          setHub(previous => previous ?? null);
          setError(String(err));
        }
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
  function browseCatalog() {
    setTab("catalog");
    requestAnimationFrame(() => workspace.current?.querySelector<HTMLInputElement>(".agent-search input")?.focus());
  }
  const local = (
    <>
      {hub === undefined && <p className="work-connector-note" role="status">Checking available agents…</p>}
      <MyAgentList key={projectRequest?.id ?? 0} profiles={hub?.profiles} defaultId={hub?.default_id}
        workspaceScope={workspaceScope} accountLabel={accountLabel} refreshKey={reload}
        request={projectRequest === handledProjectRequest ? undefined : projectRequest}
        onRequestHandled={setHandledProjectRequest} onBrowseCatalog={browseCatalog}
        toolbar={<div className="agents-actions">
          <IconButton
            label="Refresh agents"
            disabled={!!busy}
            icon={<Icon name="refresh" size={15} />}
            onClick={refresh}
          />
          <Tooltip content="Add custom agent">
            <IconButton label="Add custom agent" title="" icon={<Icon name="plus" size={17} />}
              disabled={!!busy} onClick={() => setEdit({})} />
          </Tooltip>
        </div>}
        actions={profile => <>
          {profile.id !== hub?.default_id && <AgentCardAction icon="star" hint="Make default" label={"Set " + profile.name + " as default"}
            disabled={!!busy} onClick={() => void perform(profile.id, "agent_hub_default", { id: profile.id })} />}
          {profile.provider === "acp" ? <>
            <AgentCardAction icon="edit" hint="Edit agent" label={"Edit " + profile.name} disabled={!!busy} onClick={() => setEdit({ profile })} />
            <AgentCardAction icon="trash" hint="Remove agent" label={"Remove " + profile.name} disabled={!!busy} onClick={() => setRemoving(profile)} />
          </> : <AgentCardAction icon="externalLink" hint="Setup guide" label={"Open " + profile.name + " setup guide"}
            disabled={!!busy} onClick={() => openGuide(profile.id)} />}
        </>} />
    </>
  );
  const catalogPage = <AgentCatalog entries={catalog} profiles={hub?.profiles} defaultId={hub?.default_id}
    returnFocus={catalogFocus} busy={Boolean(busy)} error={error} search={search} setSearch={setSearch} guide={openGuide}
    makeDefault={profile => void perform(profile.id, "agent_hub_default", { id: profile.id })}
    edit={profile => setEdit({ profile })} remove={setRemoving}
    install={(entry, existing) => {
      if (entry.method === "manual") setEdit({ profile: existing, catalog: entry });
      else setInstalling(entry);
    }} />;
  const instructions = note ?? hub?.behavior ?? "";
  const behaviorPage = (
    <section className="agents-behavior">
      <h2>Meeting instructions</h2>
      <p>
        These instructions apply when an agent on this computer answers a project question.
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
        accountScope={workspaceScope?.accountScope} profiles={hub?.profiles ?? []}
        defaultAgentId={hub?.default_id} onProjectSettings={() => setTab("agents")} />
      <ProjectChatStorageSetting workspaceScope={workspaceScope} />
    </section>
  );
  return (
    <section ref={workspace} className="agents-workspace" aria-label="Agent settings">
      <header className="agents-header">
        <h1>Agents</h1>
        <p>Local agents and MCP connections</p>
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
          if (projectRequest) setHandledProjectRequest(projectRequest);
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
          returnFocusRef={tab === "catalog" ? catalogFocus : undefined}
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
          returnFocusRef={catalogFocus}
          secondaryAction={{ label: "Provider guide", onConfirm: () => invoke("agent_hub_open_guide", { id: installing.id }) }}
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
          The agent runs with your user permissions. Sign in with the provider to use it in Project AI.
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
          This removes the agent from this computer’s choices in Project AI.
        </ConfirmDialog>
      )}
    </section>
  );
}

function AgentCardAction({ icon, hint, label, disabled, onClick }: {
  icon: IconName; hint: string; label: string; disabled: boolean; onClick: () => void;
}) {
  return <Tooltip content={hint}>
    <IconButton icon={<Icon name={icon} size={15} />} label={label} title="" disabled={disabled} size="sm" onClick={onClick} />
  </Tooltip>;
}

function ProfileEditor({
  profile,
  catalog,
  returnFocusRef,
  onClose,
  onSaved,
}: {
  profile?: Profile;
  catalog?: Entry;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSaved: (state: Hub) => void;
}) {
  const [name, setName] = useState(profile?.name ?? catalog?.name ?? "");
  const [program, setProgram] = useState(profile?.program ?? "");
  const [args, setArgs] = useState(profile?.args.join("\n") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function guide() {
    if (!catalog) return;
    setBusy(true);
    setError("");
    try {
      await invoke("agent_hub_open_guide", { id: catalog.id });
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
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
      returnFocusRef={returnFocusRef}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={catalog ? "Install " + catalog.name : profile ? "Edit agent" : "Add custom agent"}
      description={catalog ? "Install the agent using the provider’s guide, then choose its local ACP executable to use it in CoRuby."
        : "Choose a trusted agent that supports the Agent Client Protocol over stdio. It runs with your local user permissions."}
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
            {catalog ? "Add to My agents" : "Save agent"}
          </Button>
        </>
      }
    >
      <div className="agents-editor">
        {catalog && <div><Button size="sm" icon={<Icon name="externalLink" size={14} />} disabled={busy} onClick={() => void guide()}>
          Open installation guide
        </Button></div>}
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
            Saving approves this executable and its launch arguments for use on this computer.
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
