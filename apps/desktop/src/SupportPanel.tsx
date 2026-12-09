import * as Dialog from "@radix-ui/react-dialog";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { inTauri, rest } from "./api";
import { copyText } from "./follow";
import { sendSupportReport, supportResources } from "./supportReports";
import { Button } from "./ui";
import { Icon, type IconName } from "./ui/Icon";
import "./supportPanel.css";

interface SupportProps {
  accountScope?: string | null;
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
    <div><span>{label}</span><code>{value}</code></div>
    <button className="support-copy" type="button" aria-label={"Copy " + label.toLowerCase()}
      title={"Copy " + label.toLowerCase()} onClick={async () => setResult(await copyText(value) ? "copied" : "failed")}>
      <Icon name={result === "copied" ? "check" : "copy"} size={15} />
    </button>
    {result && <small role="status">{result === "copied" ? "Copied." : "Select the ID to copy it manually."}</small>}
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

/** A login change clears this account's receipt and any in-flight UI. */
export function SupportPanel(props: SupportProps) {
  return <AccountSupport key={props.accountScope ?? "signed-out"} {...props} />;
}

function AccountSupport({ accountScope, accountId, onSignIn, onGuide }: SupportProps) {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<ReportState>({ phase: "idle" });
  const [fetchedId, setFetchedId] = useState<string | null>(null);
  const [linkError, setLinkError] = useState("");
  const sending = useRef(false);
  const id = accountId ?? fetchedId;
  useEffect(() => {
    if (!open || !accountScope || id) return;
    let active = true;
    void rest.me(accountScope).then(me => { if (active && me?.id) setFetchedId(me.id); }).catch(() => {});
    return () => { active = false; };
  }, [open, accountScope, id]);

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
  return <Dialog.Root open={open} onOpenChange={changeOpen}>
    <Dialog.Trigger asChild><button type="button" className="support-launcher" aria-label="Open Support" title="Support">
      <Icon name="support" size={17} />
    </button></Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="ui-scrim support-scrim" />
      <Dialog.Content className="ui-dialog support-panel" aria-describedby={undefined}>
        <header className="support-header">
          <span className="support-symbol"><Icon name="support" size={21} /></span>
          <Dialog.Title>Support</Dialog.Title>
          <Dialog.Close className="ui-icon-btn ui-icon-btn-sm ui-icon-btn-ghost" aria-label="Close Support"><Icon name="close" size={17} /></Dialog.Close>
        </header>
        <div className="support-body">
          <section className="support-report" aria-label="Error report">
            {report.phase === "sent" ? <>
              <p className="support-sent" role="status"><Icon name="check" size={17} />Error logs sent</p>
              <CopyIdentifier key={report.reportId} label="Report ID" value={report.reportId} />
              <button className="support-another" type="button" onClick={() => void send()}>Send another report</button>
            </> : <>
              <h3>Error logs</h3>
              <p>{accountScope ? "Shares the app version, platform, and recent error codes. On macOS, this also includes the OS version and audio permission status." : "Sign in to send app diagnostics to CoRuby support."}</p>
              {report.phase === "failed" && <p className="support-error" role="alert">{report.message}</p>}
              {accountScope ? <Button variant="primary" size="sm" icon={busy ? undefined : <Icon name="upload" size={15} />}
                loading={busy} onClick={() => void send()}>
                {report.phase === "preparing" ? "Preparing report…" : report.phase === "uploading" ? "Sending error logs…" : report.phase === "failed" ? "Retry sending logs" : "Send error logs"}
              </Button> : onSignIn && <Button size="sm" onClick={() => { changeOpen(false); onSignIn(); }}>Go to sign in</Button>}
              {busy && <div className="support-progress">
                <progress aria-label={report.phase === "preparing" ? "Preparing error logs" : "Uploading error logs"} />
                <span className="ui-visually-hidden" role="status">{report.phase === "preparing" ? "Preparing error logs" : "Uploading error logs"}</span>
              </div>}
            </>}
          </section>
          <nav className="support-resources" aria-label="Support resources">
            {onGuide && <SupportResource icon="compass" label="Workspace tour" onOpen={() => { changeOpen(false); onGuide(); }} />}
            <SupportResource icon="notebook" label="Help center" href={supportResources.help} onError={setLinkError} />
            <SupportResource icon="message" label="Share feedback" detail="Public GitHub issue" href={supportResources.feedback} onError={setLinkError} />
            <SupportResource icon="support" label="Contact support" detail="support@xruby.tech" href={supportResources.contact} onError={setLinkError} />
          </nav>
          {linkError && <p className="support-error" role="alert">{linkError}</p>}
          {accountScope && id && <CopyIdentifier key={id} label="Account ID" value={id} />}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
