import * as Dialog from "@radix-ui/react-dialog";
import * as Tabs from "@radix-ui/react-tabs";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { inTauri, rest, type WorkspaceRequestScope } from "./api";
import { copyText } from "./follow";
import { SupportAssistant } from "./SupportAssistant";
import { XRubyMark } from "./SupportChatMessage";
import { useSupportWorkspace } from "./useSupportWorkspace";
import { sendSupportReport, supportResources } from "./supportReports";
import { Button } from "./ui";
import { Icon, type IconName } from "./ui/Icon";
import "./supportPanel.css";

interface SupportProps {
  accountScope?: string | null;
  chatScope?: WorkspaceRequestScope | null;
  accountId?: string | null;
  onSignIn?: () => void;
  onGuide?: () => void;
}

type ReportState =
  | { phase: "idle" | "preparing" | "uploading" }
  | { phase: "sent"; reportId: string }
  | { phase: "failed"; message: string };

function CopyIdentifier({ label, value }: { label: string; value: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  return <div className="support-id">
    <div className="support-id-value"><span>{label}</span><code title={value}>{value}</code></div>
    <button className="support-copy" type="button" aria-label={"Copy " + label.toLowerCase()}
      title={"Copy " + label.toLowerCase()} onClick={async () => setResult(await copyText(value) ? "copied" : "failed")}>
      <Icon name={result === "copied" ? "check" : "copy"} size={15} />
    </button>
    {result && <small role="status" className={result === "copied" ? "ui-visually-hidden" : undefined}>
      {result === "copied" ? "Copied." : "Select the ID to copy it manually."}
    </small>}
  </div>;
}

function SupportResource({ icon, label, href, detail, onOpen, onError }: {
  icon: IconName; label: string; href?: string; detail?: string; onOpen?: () => void; onError?: (message: string) => void;
}) {
  const content = <><Icon name={icon} size={17} /><span>{label}{detail && <small>{detail}</small>}</span>
    <Icon name={href ? "externalLink" : "chevronRight"} size={13} /></>;
  if (!href) return <button type="button" className="support-resource" onClick={onOpen}>{content}</button>;
  return <a className="support-resource" href={href} target="_blank" rel="noopener noreferrer" onClick={event => {
    if (!inTauri) return;
    event.preventDefault();
    onError?.("");
    void invoke("plugin:opener|open_url", { url: href }).catch(() => onError?.("Could not open " + label + " in your browser."));
  }}>{content}</a>;
}

// Account and delegated profile changes clear local drafts and in-flight UI state.
export function SupportPanel(props: SupportProps) {
  return <AccountSupport key={JSON.stringify([props.accountScope, props.chatScope?.accountScope, props.chatScope?.profile])} {...props} />;
}

function AccountSupport({ accountScope, accountId, chatScope, onSignIn, onGuide }: SupportProps) {
  const [open, setOpen] = useState(false);
  const chatAvailable = !!chatScope && chatScope.accountScope === accountScope;
  const [tab, setTab] = useState("ask");
  const activeTab = chatAvailable ? tab : "resources";
  const [expanded, setExpanded] = useState(false);
  const workspace = useSupportWorkspace(chatAvailable ? chatScope : undefined, open && activeTab === "ask");
  const panel = useRef<HTMLDivElement>(null);
  const afterClose = useRef<(() => void) | null>(null);
  const [report, setReport] = useState<ReportState>({ phase: "idle" });
  const [fetchedId, setFetchedId] = useState<string | null>(null);
  const [linkError, setLinkError] = useState("");
  const sending = useRef(false);
  const id = accountId ?? fetchedId;
  useEffect(() => () => { afterClose.current = null; }, []);
  useEffect(() => {
    if (!open || activeTab !== "resources" || !accountScope || id) return;
    let active = true;
    void rest.me(accountScope).then(me => { if (active && me?.id) setFetchedId(me.id); }).catch(() => {});
    return () => { active = false; };
  }, [open, activeTab, accountScope, id]);

  async function send() {
    if (!accountScope || sending.current) return;
    sending.current = true;
    setReport({ phase: "preparing" });
    try {
      const result = await sendSupportReport(accountScope, () => setReport({ phase: "uploading" }));
      setReport({ phase: "sent", reportId: result.report_id });
    } catch (error) {
      const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      setReport({ phase: "failed", message: message || "CoRuby couldn’t send this report. Try again." });
    } finally {
      sending.current = false;
    }
  }

  const busy = report.phase === "preparing" || report.phase === "uploading";
  const changeOpen = (value: boolean) => { setOpen(value); if (!value) setLinkError(""); };
  function dismissThen(action: () => void) {
    afterClose.current = action;
    changeOpen(false);
  }
  const resources = (
    <div className="support-body">
      <nav className="support-resources" aria-label="Support resources">
        <SupportResource icon="notebook" label="Help center" href={supportResources.help} onError={setLinkError} />
        {onGuide && <SupportResource icon="compass" label="Workspace tour" onOpen={() => dismissThen(onGuide)} />}
        <SupportResource icon="support" label="Contact support" detail="support@xruby.tech" href={supportResources.contact} onError={setLinkError} />
        <SupportResource icon="supportChat" label="Share feedback" detail="Public GitHub issue" href={supportResources.feedback} onError={setLinkError} />
      </nav>
      {linkError && <p className="support-error" role="alert">{linkError}</p>}
      <section className="support-report" aria-label="Error report">
        {report.phase === "sent" ? <>
          <p className="support-sent" role="status"><Icon name="check" size={17} />Error logs sent</p>
          <CopyIdentifier key={report.reportId} label="Report ID" value={report.reportId} />
          <button className="support-another" type="button" onClick={() => void send()}>Send another report</button>
        </> : <>
          <h3>Error logs</h3>
          <p>{accountScope ? "Shares the app version, platform, and recent error codes. On macOS, this also includes the OS version and audio permission status." : "Sign in to send app diagnostics to CoRuby support."}</p>
          {report.phase === "failed" && <p className="support-error" role="alert">{report.message}</p>}
          {accountScope ? <Button size="sm" icon={busy ? undefined : <Icon name="upload" size={15} />}
            loading={busy} onClick={() => void send()}>
            {report.phase === "preparing" ? "Preparing report…" : report.phase === "uploading" ? "Sending error logs…" : report.phase === "failed" ? "Retry sending logs" : "Send error logs"}
          </Button> : onSignIn && <Button size="sm" onClick={() => dismissThen(onSignIn)}>Go to sign in</Button>}
          {busy && <div className="support-progress">
            <progress aria-label={report.phase === "preparing" ? "Preparing error logs" : "Uploading error logs"} />
            <span className="ui-visually-hidden" role="status">{report.phase === "preparing" ? "Preparing error logs" : "Uploading error logs"}</span>
          </div>}
        </>}
      </section>
      {accountScope && id && <CopyIdentifier key={id} label="Account ID" value={id} />}
    </div>
  );
  return <Dialog.Root modal={false} open={open} onOpenChange={changeOpen}>
    <Dialog.Trigger asChild><button type="button" className="support-launcher" aria-label="Open Support" title="Support">
      <Icon name="circleHelp" size={17} />
    </button></Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Content ref={panel} className="ui-dialog support-panel" data-expanded={expanded} aria-describedby={undefined}
        onOpenAutoFocus={event => {
          const input = panel.current?.querySelector("textarea");
          if (input) { event.preventDefault(); input.focus({ preventScroll: true }); }
        }}
        onCloseAutoFocus={event => {
          const action = afterClose.current;
          if (action) {
            afterClose.current = null;
            event.preventDefault();
            action();
          }
        }}>
        <Tabs.Root className="support-tabs" value={activeTab} onValueChange={setTab}>
          <header className="support-header">
            <Dialog.Title className={chatAvailable ? "ui-visually-hidden" : "support-title"}>Support</Dialog.Title>
            {chatAvailable && <Tabs.List className="support-tablist" aria-label="Support options">
              <Tabs.Trigger value="ask"><XRubyMark />Ask XRuby</Tabs.Trigger>
              <Tabs.Trigger value="resources"><Icon name="notebook" size={16} />Help &amp; contact</Tabs.Trigger>
            </Tabs.List>}
            {chatAvailable && <button type="button" className="support-expand ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost"
              aria-label={expanded ? "Restore support window" : "Expand support window"} title={expanded ? "Restore" : "Expand"}
              onClick={() => setExpanded(value => !value)}><Icon name={expanded ? "compact" : "expand"} size={14} /></button>}
            <Dialog.Close className="support-close ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost" aria-label="Close Support"><Icon name="close" size={16} /></Dialog.Close>
          </header>
          {chatAvailable ? <>
            <Tabs.Content className="support-view" value="ask"><SupportAssistant workspace={workspace} /></Tabs.Content>
            <Tabs.Content className="support-view" value="resources">{resources}</Tabs.Content>
          </> : resources}
        </Tabs.Root>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
