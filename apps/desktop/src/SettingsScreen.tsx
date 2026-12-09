// Settings (docs/design/ui-proposal.md, "Settings"): General, Account, Audio, Overlay & hotkeys,
// Advanced. Toggles, choices and devices save the moment they change, and a recorded hotkey
// when it is valid; free-text fields (a development build's URLs and token) keep a Save button.
import { useEffect, useState, type ComponentProps } from "react";
import { BackgroundSettings } from "./BackgroundSettings";
import { WorkConnectorSettings } from "./WorkConnectorSettings";
import { CalendarSettings } from "./CalendarSettings";
import { isMac } from "./platform";
import { api, inTauri, rest, type Settings, type SettingsView, type UpdateState } from "./api";
import { cloudUrlsFor } from "./urls";
import { ago, settingsLine } from "./updates";
import { CareerOsSettings } from "./CareerOs";
import { AccountUsage } from "./Usage";
import { useWallet } from "./Wallet";
import { DevicePickers } from "./AudioDevices";
import { MacAudioAccessHint } from "./MacAudioPermissions";
import { HOTKEYS, clashWith } from "./hotkeys";
import { accountOf } from "./profiles";
import { SignIn, signInWays } from "./SignIn";
import { HotkeyInput } from "./ui/HotkeyInput";
import { READING_COLORS, useAnswerAppearance } from "./viewPreferences";
import { Icon, type IconName } from "./ui/Icon";
import { Banner, Button, Card, ConfirmDialog, Field as BaseField, Input, PageHeader, SegmentedControl, Select, Switch as BaseSwitch, useTheme, useToast } from "./ui";

function Field(props: ComponentProps<typeof BaseField>) {
  return <BaseField {...props} className={`settings-field ${props.className ?? ""}`} hintMode="tooltip" />;
}
function Switch(props: ComponentProps<typeof BaseSwitch>) {
  return <BaseSwitch {...props} hintMode="tooltip" />;
}

type Section = "general" | "account" | "calendar" | "audio" | "background" | "overlay" | "work-laptop" | "advanced";
const SECTIONS: [Section, string][] = [
  ["general", "General"],
  ["account", "Account"],
  ["calendar", "Calendar"],
  ["work-laptop", "Work laptop"],
  ["audio", "Audio"],
  ["background", "Background"],
  ["overlay", "Shortcuts"],
  ["advanced", "Advanced"],
];

const sectionIcons = {
  general: "sliders", account: "user", calendar: "calendar", audio: "headphones",
  background: "activity", overlay: "keyboard", "work-laptop": "monitor", advanced: "code",
} as const satisfies Record<string, IconName>;

function SectionIcon({ section }: { section: Section }) {
  return <Icon name={sectionIcons[section]} size={19} />;
}

const themeOptions = [["system", "System"], ["light", "Light"], ["dark", "Dark"]] as const;

function ThemeWindow({ mode }: { mode: "light" | "dark" }) {
  return <span className={`prefs-mini-window prefs-mini-${mode}`}>
    <span className="prefs-mini-rail" />
    <span className="prefs-mini-body"><span /><span /></span>
  </span>;
}

function ThemeOption({ mode, label }: { mode: "system" | "light" | "dark"; label: string }) {
  return <span className={`prefs-choice prefs-choice-${mode}`}>
    <span className="prefs-sample" aria-hidden="true">
      <ThemeWindow mode={mode === "dark" ? "dark" : "light"} />
      {mode === "system" && <ThemeWindow mode="dark" />}
    </span>
    <span className="prefs-choice-name">{label}<Icon name="check" size={14} /></span>
  </span>;
}

export function SettingsScreen({
  view,
  running,
  onSaved,
  update,
  check,
  section: initial,
  localProject = false,
  onReplayTour,
}: {
  view: SettingsView;
  running: boolean;
  onSaved: () => void;
  update: UpdateState;
  check: { busy: boolean; error: string | null; start: () => void };
  /** The section to open on (the Career-OS lock opens Account). */
  section?: Section;
  localProject?: boolean;
  /** Remount private settings data when the active account or profile changes. */
  profileScope?: string;
  onReplayTour?: () => void;
}) {
  const [section, setSection] = useState<Section>(initial ?? "general");
  useEffect(() => {
    if (initial) setSection(initial);
  }, [initial]);
  const toast = useToast();
  const settings = view.settings;

  /** Saves one change at once, with the rest of the settings as they are. */
  const save = async (patch: Partial<Settings>, done = "Saved.") => {
    try {
      await api.saveSettings({ ...settings, ...patch }, null);
      onSaved();
      toast({ tone: "success", text: done });
    } catch (e) {
      toast({ tone: "error", text: String(e) });
      throw e;
    }
  };

  return (
    <>
      <PageHeader title="Settings" hideTitle />
      <div className="settings prefs-workspace" data-section={section}>
        <nav className="settings-nav" aria-label="Settings sections" data-tour="settings-sections">
          <div className="prefs-compact-index">
            <Select aria-label="Settings section" value={section} onChange={event => setSection(event.target.value as Section)}
              displayValue={<span className="prefs-compact-value"><SectionIcon section={section} />{SECTIONS.find(([key]) => key === section)?.[1]}</span>}>
              {SECTIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </Select>
          </div>
          <ul>
            {SECTIONS.map(([s, label]) => (
              <li key={s}>
                <button type="button" className="settings-link" aria-current={section === s ? "true" : undefined} onClick={() => setSection(s)}>
                  <SectionIcon section={s} /><span>{label}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="settings-body">
          {section === "general" && <>
            <General view={view} save={save} update={update} check={check} />
            {inTauri && view.ready && <Card title="Local recordings">
              <Button onClick={() => api.openRecordingsFolder().catch(error => toast({ tone: "error", text: String(error) }))}>Open recordings folder</Button>
            </Card>}
            {onReplayTour && <Card title="Workspace tour" actions={<Button size="sm" data-tour-replay
              icon={<Icon name="compass" size={15} />} onClick={onReplayTour}>Replay tour</Button>}>
              <p className="ui-field-hint">Explore the main pages and session controls with a guided tour.</p>
            </Card>}
          </>}
          {section === "calendar" && (view.ready && view.account_scope
            ? <CalendarSettings key={view.account_scope} accountScope={view.account_scope} />
            : <Card title="Session materials"><p className="ui-field-hint">{view.ready
              ? "Calendar settings are unavailable for this connection."
              : "Sign in to manage calendar settings."}</p></Card>)}
          {section === "work-laptop" && (
            <Card title={localProject ? "Project on this computer" : "Work laptop"}>
              <WorkConnectorSettings key={JSON.stringify([view.account_scope ?? accountOf(view), localProject])} initialLocalOnly={localProject} accountReady={view.ready && !view.account_changing && view.account_scope != null} accountScope={view.account_scope ?? undefined} accountLabel={view.signed_in_as} profile={view.settings.profile} />
            </Card>
          )}
          {section === "background" && <BackgroundSettings />}
          {section === "account" && <Account view={view} onSaved={onSaved} />}
          {section === "audio" && (
            <Card title="Audio">
              <DevicePickers settings={settings} running={running} onSaved={onSaved} showEcho />
              <MacAudioAccessHint active={!running} />
            </Card>
          )}
          {section === "overlay" && <Hotkeys view={view} save={save} />}
          {section === "advanced" && <Advanced view={view} save={save} onSaved={onSaved} />}
        </div>
      </div>
    </>
  );
}

type Save = (patch: Partial<Settings>, done?: string) => Promise<void>;

function General({ view, save, update, check }: { view: SettingsView; save: Save; update: UpdateState; check: { busy: boolean; error: string | null; start: () => void } }) {
  const [theme, setTheme] = useTheme();
  const appearance = useAnswerAppearance();
  const updates = view.updates;
  const line = settingsLine(update);
  const [displayName, setDisplayName] = useState(view.settings.display_name);
  const [nameError, setNameError] = useState<string | null>(null);
  useEffect(() => setDisplayName(view.settings.display_name), [view.settings.display_name]);
  const commitName = () => {
    const next = displayName.trim();
    if (next === view.settings.display_name) {
      setNameError(null);
      return;
    }
    save({ display_name: next }, "Saved. Quit and start the app again for Task Manager to show this name.").catch((e) => setNameError(String(e)));
  };
  return (
    <>
      <Card title="Appearance" className="prefs-appearance">
        <div className="ui-stack">
          <Field className="prefs-theme" label="Theme" hint="System follows Windows. The overlay stays dark.">
            <SegmentedControl
              label="Theme"
              value={theme}
              onChange={setTheme}
              options={themeOptions.map(([mode, label]) => [mode, <ThemeOption key={mode} mode={mode} label={label} />] as const)}
            />
          </Field>
          <Field label="Answer text color">
            <SegmentedControl label="Answer text color" value={appearance.text} options={READING_COLORS} onChange={appearance.setText} />
          </Field>
          <Field label="Highlight color">
            <SegmentedControl label="Highlight color" value={appearance.highlight} options={READING_COLORS} onChange={appearance.setHighlight} />
          </Field>
          <Switch label="High-contrast reading" checked={appearance.contrast} onChange={appearance.setContrast} />
        </div>
      </Card>
      <Card title="Stealth">
        <div className="ui-stack">
          <Switch
            label={isMac() ? "Stealth mode (experimental)" : "Stealth mode"}
            hint={isMac() ? "Hides the Dock icon and attempts to exclude windows from capture. Experimental: verify from another participant's view before relying on it." : "Excludes windows from supported screen captures and hides the taskbar button. Some capture tools may still show the app."}
            checked={view.settings.stealth}
            onChange={(on) => save({ stealth: on }).catch(() => undefined)}
          />
          <Field
            label={isMac() ? "Window name" : "Task Manager name"}
            error={nameError}
            hint={isMac() ? "Changes window titles; Activity Monitor keeps the signed app name." : "The app name shown in Task Manager after restart. The program file keeps its name."}
          >
            <Input
              value={displayName}
              spellCheck={false}
              maxLength={64}
              onChange={(e) => {
                setDisplayName(e.target.value);
                setNameError(null);
              }}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
          </Field>
        </div>
      </Card>
      <Card title="Updates">
        <div className="ui-stack">
          <div className="ui-row-inline">
            <span>Version {view.version}</span>
            {updates.enabled && (
              <Button size="sm" onClick={check.start} loading={check.busy} disabled={update.state === "downloading" || update.state === "installing"}>
                {check.busy ? "Checking…" : "Check now"}
              </Button>
            )}
          </div>
          {updates.enabled ? (
            <p className={check.error || update.state === "check_failed" ? "ui-field-error" : "ui-field-hint"} aria-live="polite">
              {check.busy
                ? "Checking…"
                : (check.error ?? line ?? `Last checked ${updates.checked_at ? ago(updates.checked_at) : "not yet"}.`)}
            </p>
          ) : (
            <p className="ui-field-hint">A development build: it does not update itself.</p>
          )}
          {updates.enabled && (
            <Field label="Install updates" hint="Automatic updates install after two idle minutes and restart the app. Updates wait until your session ends.">
              <Select value={view.settings.update_mode} onChange={(e) => save({ update_mode: e.target.value as Settings["update_mode"] }).catch(() => undefined)}>
                <option value="auto">By themselves</option>
                <option value="ask">Ask me first</option>
              </Select>
            </Field>
          )}
        </div>
      </Card>
    </>
  );
}

function Account({ view, onSaved }: { view: SettingsView; onSaved: () => void }) {
  const wallet = useWallet();
  const toast = useToast();
  const settings = view.settings;
  const browser = Boolean(view.release) || settings.environment === "cloud";
  const separateSignInMethods = !browser || settings.hubruby_accounts === false;
  const signedIn = (email: string) => {
    onSaved();
    toast({ tone: "success", text: `Signed in${email ? ` as ${email}` : ""}.` });
  };
  return (
    <>
      <Card title={browser && view.signed_in_as !== null ? "Signed in" : "Sign-in"}>
        {browser ? (
          view.signed_in_as !== null ? (
            <div className="ui-stack-tight">
              <div className="prefs-identity">
                <span className="prefs-identity-mark"><Icon name="user" size={21} /></span>
                <strong>{view.signed_in_as || "Current account"}</strong>
              </div>
              {view.session_only_login && <p className="ui-field-hint">This Mac could not save your sign-in. You’ll need to sign in again after quitting CoRuby.</p>}
              {separateSignInMethods && <SignInMethods offered={settings.career_os_sign_in} onChanged={onSaved} />}
            </div>
          ) : (
            <div className="ui-stack-tight">
              <p className="ui-text-2">
                {signInWays(
                  settings.email_sign_in,
                  settings.career_os_sign_in,
                  "CoRuby uses your computer’s secure storage to keep you signed in.",
                  settings.hubruby_accounts ?? null,
                )}
              </p>
              <SignIn
                key={settings.cloud_api_url}
                browserName={settings.oauth?.provider === "cognito" ? null : "Google"}
                emailOffered={settings.email_sign_in}
                careerOsOffered={settings.career_os_sign_in}
                hubrubyAccounts={settings.hubruby_accounts ?? null}
                disabled={!settings.cloud_api_url}
                disabledHint={<span className="ui-field-hint">Set the cloud URLs under Advanced first.</span>}
                onSignedIn={signedIn}
              />
            </div>
          )
        ) : (
          <p className="ui-text-2">
            A development build on the local stack signs in with the dev token ({view.dev_token_set ? "set" : "not set"}). Change it under Advanced.
          </p>
        )}
      </Card>
      {view.ready && <Card title="Usage"><AccountUsage key={accountOf(view)} showAssignment={!wallet || wallet.data?.mode === "legacy"} /></Card>}
      {separateSignInMethods && <Card title="HubRuby">
        <CareerOsSettings key={accountOf(view)} ready={view.ready} />
      </Card>}
      {view.ready && <DeleteAccount />}
    </>
  );
}

function Hotkeys({ view, save }: { view: SettingsView; save: Save }) {
  const settings = view.settings;
  return (
    <Card title="Hotkeys">
      <p className="ui-field-hint hotkeys-intro">Press Change, then the shortcut keys. Shortcuts work while the overlay is hidden.</p>
      <div className="hotkey-list">
        {HOTKEYS.map(({ key, action, label, hint, fallback }) => {
          const invalid = view.hotkey_review.invalid.find((i) => i.action === action);
          return (
            <HotkeyInput
              key={key}
              label={label}
              hint={hint}
              value={String(settings[key] ?? "")}
              clearable={!fallback}
              error={invalid ? `Not a valid key (${invalid.error}).` : null}
              onChange={async (accel) => {
                const clash = accel ? clashWith(settings, accel, key) : null;
                if (clash) throw `“${clash.label}” already uses that key. Pick another, or change that one first.`;
                await save({ [key]: accel } as Partial<Settings>, accel ? "Hotkey saved." : "Hotkey cleared.");
              }}
            />
          );
        })}
      </div>
    </Card>
  );
}

function Advanced({ view, save, onSaved }: { view: SettingsView; save: Save; onSaved: () => void }) {
  const settings = view.settings;
  const release = view.release;
  const [draft, setDraft] = useState(settings);
  const [token, setToken] = useState("");
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => setDraft(settings), [settings]);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const fields: (keyof Settings)[] = ["environment", "gateway_url", "api_url", "cloud_gateway_url", "cloud_api_url"];
  const dirty = Boolean(token) || fields.some((k) => draft[k] !== settings[k]);
  const saveConnection = async () => {
    setBusy(true);
    try {
      const next = { ...settings };
      for (const k of fields) (next as Record<string, unknown>)[k] = draft[k];
      await api.saveSettings(next, token || null);
      setToken("");
      onSaved();
      toast({ tone: "success", text: "Saved." });
    } catch (e) {
      toast({ tone: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Card title="Developer">
        <Switch
          label="Debug panel"
          hint="Audio levels, latency per question and the connection log. Also Ctrl+Shift+D."
          checked={settings.show_debug}
          onChange={(on) => save({ show_debug: on }).catch(() => undefined)}
        />
      </Card>
      {!release && (
        <Card
          title="Connection (development build)"
          footer={
            <Button variant="primary" disabled={!dirty} loading={busy} onClick={saveConnection}>
              Save
            </Button>
          }
        >
          <div className="ui-stack">
            {view.warnings.map((w) => (
              <Banner key={w} tone="warning">
                {w}
              </Banner>
            ))}
            <Field label="Environment">
              <SegmentedControl
                label="Environment"
                value={draft.environment}
                onChange={(v) => set("environment", v)}
                options={[
                  ["local", "Local (dev token)"],
                  ["cloud", "Cloud (browser sign-in)"],
                ]}
              />
            </Field>
            {draft.environment === "local" ? (
              <>
                <Field label="Gateway URL">
                  <Input value={draft.gateway_url} onChange={(e) => set("gateway_url", e.target.value)} spellCheck={false} />
                </Field>
                <Field label="API URL" hint="The API's /v1 address, for example http://127.0.0.1:8080/v1. Uses the same token as the gateway.">
                  <Input value={draft.api_url} onChange={(e) => set("api_url", e.target.value)} spellCheck={false} />
                </Field>
                <Field label="Dev token" hint="Stored in Windows Credential Manager. Works with local services only.">
                  <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={view.dev_token_set ? "Saved (type to replace)" : "COPILOT_DEV_TOKEN from the .env"} autoComplete="off" />
                </Field>
              </>
            ) : (
              <>
                <Field label="Cloud host" hint="The VM's address (terraform output external_ip); fills both URLs.">
                  <div className="ui-row-inline">
                    <Input value={host} onChange={(e) => setHost(e.target.value)} spellCheck={false} />
                    <Button
                      onClick={() => {
                        const urls = cloudUrlsFor(host);
                        if (urls) setDraft((d) => ({ ...d, ...urls }));
                      }}
                    >
                      Fill URLs
                    </Button>
                  </div>
                </Field>
                <Field label="Gateway URL">
                  <Input value={draft.cloud_gateway_url} onChange={(e) => set("cloud_gateway_url", e.target.value)} spellCheck={false} />
                </Field>
                <Field label="API URL">
                  <Input value={draft.cloud_api_url} onChange={(e) => set("cloud_api_url", e.target.value)} spellCheck={false} />
                </Field>
              </>
            )}
          </div>
        </Card>
      )}
    </>
  );
}

const METHOD_NAME: Record<string, string> = { google: "Google", email: "Email code", career_os: "HubRuby" };

/** The account's sign-in methods, and adding Career-OS while signed in another way. */
function SignInMethods({ offered, onChanged }: { offered: boolean | null; onChanged: () => void }) {
  const toast = useToast();
  const [methods, setMethods] = useState<{ provider: string; label: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = () => {
    rest.me().then((m) => setMethods(m.sign_in_methods ?? [])).catch(() => setMethods([]));
  };
  useEffect(reload, []);
  const hasCareerOs = methods?.some((m) => m.provider === "career_os");
  return (
    <div className="ui-stack-tight">
      {methods && methods.length > 0 && (
        <ul className="ui-text-2">
          {methods.map((m) => (
            <li key={m.provider}>
              {METHOD_NAME[m.provider] ?? m.provider}
              {m.label ? ` · ${m.label}` : ""}
            </li>
          ))}
        </ul>
      )}
      {offered !== false && methods !== null && !hasCareerOs && (
        <Button
          size="sm"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const out = await api.careerOsSignIn(true);
              if (out.status === "added" || out.status === "signed_in") {
                toast({ tone: "success", text: "HubRuby sign-in added." });
                reload();
                onChanged();
              } else {
                toast({ tone: "error", text: "Sign out and use Continue with HubRuby to choose an account." });
              }
            } catch (e) {
              const code = e && typeof e === "object" && "code" in e ? String((e as { code: string }).code) : "";
              toast({
                tone: "error",
                text: code === "career_os_unavailable"
                  ? "HubRuby isn't answering. Your current sign-in still works."
                  : code === "only_sign_in_method" || String(e).includes("only_sign_in_method")
                    ? "HubRuby is the only way you sign in. Add another sign-in first."
                    : String(e),
              });
            } finally {
              setBusy(false);
            }
          }}
        >
          Add HubRuby sign-in
        </Button>
      )}
    </div>
  );
}

/** The whole account, behind a typed confirmation. */
function DeleteAccount() {
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div className="ui-card account-danger">
      <div className="ui-card-body ui-row-inline account-danger-row">
        <div className="ui-stack-tight">
          <h3 className="ui-card-title">Delete account</h3>
          <p className="ui-field-hint">Deletes your sessions, transcripts, documents, memory and encryption keys. It also removes recordings for all your profiles on this device.</p>
        </div>
        <Button variant="danger-ghost" onClick={() => setConfirming(true)}>
          Delete my account…
        </Button>
      </div>
      {message && (
        <div className="ui-card-body">
          <Banner tone="info">{message}</Banner>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Delete your account?"
        typed="delete"
        confirmLabel="Delete everything"
        onConfirm={async () => {
          const result = await api.deleteAccount();
          const message = "Account deletion has started. Your recordings on this device have been removed.";
          setMessage(result.sign_out_error ? message + " Device sign-out failed. " + result.sign_out_error : message);
        }}
      >
        Recordings for all your profiles on this device are removed first. Your sessions, transcripts, documents, memory and encryption keys will be deleted. This cannot be undone.
      </ConfirmDialog>
    </div>
  );
}
