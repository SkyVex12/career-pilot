// Injected only by the WebKit smoke test into the production workspace bundle.
(() => {
  const signedIn = new URLSearchParams(location.search).get("account") === "signed-in";
  const account = "layout-user";
  const reading = new URLSearchParams(location.search).has("reading");
  let floatingOpacity = 0.1;
  const readingEvents = [
    { kind: "connection", state: { state: "live", session_id: "fixture-session", resumed: false } },
    ...[
      { type: "transcript.final", channel: "them", seg_id: 1, text: "Which update went out?", start_ms: 0, end_ms: 900 },
      { type: "question.detected", question_id: "q1", text: "Which update went out?", question_type: "other", confidence: 1, speculative: false },
      { type: "answer.delta", question_id: "q1", pass: "fast", text: "The calendar update shipped." },
    ].map((message, i) => ({ kind: "server", message: { ...message, seq: i + 1 } })),
  ].map((event, n) => ({ event, n }));
  const settings = {
    environment: "cloud", cloud_api_url: "https://layout.example.test/v1",
    profile: null, layouts: {}, display_name: "CoRuby", coding_mode: "interview",
    hubruby_accounts: true, echo_cancellation: true, hotkey: "CommandOrControl+Shift+Space",
  };
  const settingsView = {
    settings, ready: signedIn, signed_in_as: signedIn ? "fixture@example.test" : null,
    signed_in_with: signedIn ? "browser" : null, account_scope: "1", version: "0.0.0-layout",
    release: { stage: "stage0", api_url: settings.cloud_api_url }, warnings: [],
    updates: { enabled: true, checked_at: Date.now() }, hotkey_review: { invalid: [], conflicts: [] },
  };
  const responses = {
    "/profiles": { items: [{ id: account, name: "Fixture User", me: true, career_os_user_id: null }] },
    "/career-os/connection": { connected: true, available: true, account_type: "user" },
    "/profile/call-preferences": { spoken_language: "en" },
    "/applications": { applications: [] }, "/interviews": { interviews: [] },
    "/employers": { employers: [] }, "/sessions/live": { sessions: [] },
    "/sessions": { sessions: [], next_before: null }, "/resumes": { base: null, versions: [] },
    "/usage/wallet": { mode: "paid", available_rubies: 30, estimated_minutes: 90, rubies_per_hour: 20 },
    "/seats": { seats: [] }, "/oauth/connections": { connections: [] },
    "/work-connectors": { connectors: [] },
  };
  let callback = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: location.hash === "#overlay" ? "overlay" : "main" },
      currentWebview: { label: location.hash === "#overlay" ? "overlay" : "main" },
    },
    transformCallback() { return ++callback; }, unregisterCallback() {},
    async invoke(command, args) {
      switch (command) {
        case "plugin:event|listen": return args.handler;
        case "plugin:window|inner_size": return { width: innerWidth, height: innerHeight };
        case "plugin:window|inner_position": return { x: 0, y: 0 };
        case "plugin:window|cursor_position": return { x: 1000, y: 1000 };
        case "plugin:window|scale_factor": return 1;
        case "plugin:window|is_focused":
        case "plugin:window|is_resizable":
        case "set_compact_window_shape": return true;
        case "snapshot": return reading ? [readingEvents, true, readingEvents.length] : [[], false, 0];
        case "window_prefs":
        case "overlay_prefs": return { opacity: floatingOpacity, compact: false, click_through: false, on_top: true, hotkeys: {} };
        case "set_overlay_opacity": floatingOpacity = args.value; return null;
        case "coding_shots": return [];
        case "get_settings": return settingsView;
        case "work_connector_locals": return [];
        case "get_audio_permissions": return { microphone: "granted", system_audio: "granted" };
        case "list_devices": return { inputs: [], outputs: [] };
        case "audio_check": throw new Error("The fixture audio device is unavailable.");
        case "update_status": return { state: "none" };
        case "api_call": return responses[args.path.split("?")[0]] ?? { items: [], next_cursor: null };
        default: return null;
      }
    },
  };
  try { localStorage.removeItem("coruby.sessionTutorial.v1." + JSON.stringify(["cloud", settings.cloud_api_url, account])); } catch {}

  function visible(selector, matches = () => true) {
    return Array.from(document.querySelectorAll(selector)).find(el => el.getBoundingClientRect().width > 0 && matches(el));
  }
  async function waitFor(selector, matches) {
    for (let i = 0; i < 150; i++) {
      const node = visible(selector, matches);
      if (node) return node;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error("Timed out waiting for " + selector + ". Visible UI: " + document.body.innerText.slice(0, 350));
  }
  // Resolve computed CSS colors through the engine, including its CSS Color 4 serializations.
  const alpha = element => {
    const pixel = document.createElement("canvas").getContext("2d");
    pixel.fillStyle = getComputedStyle(element).backgroundColor;
    pixel.fillRect(0, 0, 1, 1);
    return pixel.getImageData(0, 0, 1, 1).data[3] / 255;
  };
  const rect = element => {
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  };
  window.inspectWorkspace = async (stage) => {
    const problems = [];
    const bounds = {};
    const check = (condition, problem) => { if (!condition) problems.push(problem); };
    const get = (name, selector) => {
      const el = visible(selector);
      if (!el) throw new Error("Missing visible " + selector);
      return bounds[name] = rect(el);
    };
    const close = (a, b) => Math.abs(a - b) <= 2;
    const within = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    try {
      if (stage === "onboarding") await waitFor(".setup-start");
      if (stage === "tour") await waitFor(".guided-tour[data-ready]");
      if (stage === "session") {
        (await waitFor(".guided-tour-skip")).click();
        await waitFor(".ss-launcher .ss-footer");
      }
      if (stage === "direct-audio-start" || stage === "microphone-recovery") {
        const bridge = window.__TAURI_INTERNALS__;
        const invoke = bridge.invoke;
        const attempts = [];
        let settingsOpened = 0;
        bridge.invoke = async (command, args) => {
          if (command === "open_audio_privacy_settings") settingsOpened++;
          if (command !== "start_session") return invoke(command, args);
          attempts.push(args.request);
          if (stage === "microphone-recovery" && !args.request.microphone_only)
            throw new Error("macos_audio_permission:system_audio macOS declined system audio capture for CoRuby.");
        };
        const clickAndWaitForStart = async button => {
          const before = attempts.length;
          button.click();
          for (let i = 0; i < 100 && attempts.length === before; i++)
            await new Promise(resolve => setTimeout(resolve, 40));
          await waitFor(".ss-launcher .session-start:not(:disabled)");
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          check(attempts.length === before + 1, "Expected exactly one session start per click");
        };
        try {
          await clickAndWaitForStart(await waitFor(".ss-launcher .session-start:not(:disabled)"));
          const [original] = attempts;
          check(original && original.no_call === false && !("choose_audio_source" in original) && !("microphone_only" in original),
            "Ordinary Start must request direct call audio and microphone without recovery flags");
          check(!visible("button", el => /choose display/i.test(el.textContent)), "Audio setup offered display sharing");
          if (stage === "direct-audio-start") {
            check(!visible(".ss-launcher .audio-privacy-actions"), "Granted audio access showed repair actions");
          } else {
            const mic = await waitFor(".ss-launcher .audio-recovery-notice button", el => el.textContent.trim() === "Use microphone only");
            bounds.microphoneOnly = rect(mic);
            check(within(bounds.microphoneOnly, viewport), "The microphone recovery action is outside the window");
            const details = mic.closest(".audio-privacy-actions").querySelector("details");
            check(details && !details.open, "Repair instructions should start collapsed");
            await clickAndWaitForStart(mic);
            const recovery = attempts[1];
            check(recovery?.microphone_only === true && !("choose_audio_source" in recovery), "Unexpected microphone recovery route");
            if (original && recovery) {
              const { microphone_only, ...rest } = recovery;
              check(JSON.stringify(rest) === JSON.stringify(original), "Microphone recovery changed the original session choices");
            }
          }
          check(settingsOpened === 0, "Opening a session must not open System Settings automatically");
          check(!document.body.innerText.includes("macos_audio_"), "Native permission marker appeared in the UI");
        } finally {
          bridge.invoke = invoke;
        }
      }
      if (stage === "audio") {
        document.documentElement.style.setProperty("--app-text-scale", "2");
        for (let i = 1; i <= 2; i++) {
          const field = ".ss-launcher .ss-audio .devices-inline > .ui-field:nth-child(" + i + ")";
          (await waitFor(field + " .device-row .ui-btn")).click();
          await waitFor(field + " .device-status.is-bad");
        }
      }
      if (["calendar", "agents", "history", "settings"].includes(stage)) {
        (await waitFor('[data-destination="' + stage + '"]')).click();
        const selector = { calendar: '[data-tour="calendar-tools"]', agents: ".agents-workspace [role=tablist]", history: '[data-tour="history-filters"]', settings: "[data-tour-replay]" }[stage];
        await waitFor('.desktop-workspace[data-page="' + stage + '"] ' + selector);
      }
      if (stage === "support") {
        const launcher = await waitFor('button[aria-label="Open Support"]');
        launcher.click();
        const panel = await waitFor(".support-panel[role=dialog]");
        const box = bounds.support = rect(panel);
        check(within(box, viewport), "The Support panel is clipped");
        check(within(rect(launcher), viewport), "The Support button is clipped");
        await waitFor('.support-panel [role="tab"][aria-selected="true"]', el => el.textContent.trim() === "Ask XRuby");
        await waitFor('.support-panel [role="tabpanel"] textarea[aria-label="Your question"]');
        const help = await waitFor('.support-panel [role="tab"]', el => el.textContent.trim() === "Help & contact");
        help.focus();
        help.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await waitFor('.support-panel [role="tab"][aria-selected="true"]', el => el === help);
        const send = await waitFor(".support-panel button", el => el.textContent.trim() === "Send error logs");
        let submits = 0;
        const bridge = window.__TAURI_INTERNALS__;
        const invoke = bridge.invoke;
        bridge.invoke = async (command, args) => {
          if (command !== "send_support_report") return invoke(command, args);
          submits++;
          check(args.accountScope === settingsView.account_scope, "Support attempted to send for another account");
          return { account_scope: settingsView.account_scope, report_id: "87a54a13-7c7c-46c6-b96c-72d73d70132b" };
        };
        try {
          send.click();
          await waitFor('.support-panel button[aria-label="Copy report id"]');
          check(submits === 1, "One click must submit exactly one diagnostic report");
          check(panel.textContent.includes("87a54a13-7c7c-46c6-b96c-72d73d70132b"), "Server receipt is missing");
        } finally {
          bridge.invoke = invoke;
        }
      }
      if (stage === "account") {
        (await waitFor(".rd-account-trigger")).click();
        await waitFor(".ui-menu [role=menuitem]");
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      check(alpha(visible(".desktop-workspace")) === 0, "A solid workspace backing obscures the desktop at Clear");
      for (const selector of [".workspace-card-header", ".workspace-card-body", ".workspace-version"]) {
        check(Math.abs(alpha(visible(selector)) - floatingOpacity) <= 0.01, selector + " does not follow the workspace transparency setting");
      }
      const header = get("header", ".workspace-card-header");
      const body = get("body", ".workspace-card-body");
      const version = get("version", ".workspace-version");
      check(within(header, viewport) && within(body, viewport) && within(version, viewport), "Workspace exceeds the viewport");
      check(close(version.bottom, innerHeight), "Version footer is above or below the window edge");
      check(close(header.bottom, body.top) && close(body.bottom, version.top), "Workspace rows leave a gap or overlap");
      if (innerWidth >= 720) {
        const rail = get("rail", ".rd-sidebar");
        const nav = get("nav", ".rd-sidebar .shell-side");
        const first = get("firstLink", ".rd-sidebar .shell-link");
        const accountBox = get("account", ".rd-sidebar .rd-account");
        check(close(rail.top, header.bottom) && close(rail.bottom, version.bottom), "Sidebar does not span the workspace");
        check(close(rail.right, body.left) && close(nav.left, accountBox.left) && close(nav.right, accountBox.right), "Navigation and Account occupy different columns");
        check(first.width >= 44 && within(first, nav), "First navigation link was clipped");
        check(close(nav.bottom, accountBox.top) && close(accountBox.bottom, rail.bottom), "Account is not anchored below the navigation");
        for (const label of document.querySelectorAll(".rd-sidebar .shell-link-text")) {
          const box = rect(label);
          check(box.width > 0 && box.left >= nav.left && box.right <= nav.right + 1, "Clipped navigation label " + label.textContent);
        }
      } else {
        check(!visible(".rd-sidebar") && !!visible(".rd-page-jump > summary"), "Compact navigation is unavailable");
      }
      if (["tour", "session"].includes(stage)) {
        const scroll = get("sessionScroll", ".ss-launcher .ss-scroll");
        const actions = get("sessionActions", ".ss-launcher .ss-footer");
        check(close(scroll.left, actions.left) && close(scroll.right, actions.right), "Session actions are offset from the form");
        check(close(scroll.bottom, actions.top) && close(actions.bottom, version.top), "Session actions are not docked below the form");
        if (bounds.account) check(close(bounds.account.top, actions.top), "Account and session action rows are misaligned");
      }
      if (stage === "audio") {
        for (let i = 1; i <= 2; i++) {
          const field = ".ss-launcher .ss-audio .devices-inline > .ui-field:nth-child(" + i + ")";
          const label = visible(field + " .rd-device-label");
          const text = document.createRange();
          text.selectNodeContents(label);
          const labelBounds = bounds["audioLabel" + i] = rect(text);
          const status = get("audioResult" + i, field + " .device-status");
          const test = get("audioTest" + i, field + " .device-row .ui-btn");
          const picker = get("audioPicker" + i, field + " .ui-select");
          check(labelBounds.right + 2 <= status.left && status.bottom <= Math.min(test.top, picker.top),
            label.textContent + " overlaps the audio test result or controls at 200% text size");
        }
      }
      if (stage === "tour") {
        const target = get("tourTarget", "[data-tour=workspace-navigation]");
        const ring = get("tourRing", ".guided-tour-ring");
        const card = get("tourDialog", ".guided-tour-card");
        check(within(card, viewport) && Math.abs(ring.left - target.left) <= 12 && Math.abs(ring.right - target.right) <= 12
          && Math.abs(ring.top - target.top) <= 12 && Math.abs(ring.bottom - target.bottom) <= 12, "Tour does not highlight workspace navigation");
      }
      if (stage === "account") {
        const menu = get("accountMenu", ".ui-menu");
        check(within(menu, viewport), "Account menu opens outside the window");
      }
    } catch (error) { problems.push(String(error)); }
    return { stage, signedIn, viewport: [innerWidth, innerHeight], bounds, problems };
  };
  window.inspectOverlay = async () => {
    const bounds = {};
    const problems = [];
    const measure = async (name, selector) => {
      const element = await waitFor(selector);
      const box = bounds[name] = rect(element);
      if (!box.height || box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1) {
        problems.push(name + " extends outside the overlay");
      }
      return element;
    };
    try {
      await measure("header", ".ov-call-head");
      await measure("body", ".ov-conversation-workarea > .ov-body");
      await measure("composer", ".ov-composer");
      await measure("status", ".ov-head-status");
      await measure("actions", ".ov-window-actions");
      // WebKit can expose the new custom property a frame before the background transition paints.
      const waitForBackground = async value => {
        try {
          await waitFor(".ov", el => el.style.getPropertyValue("--ov-alpha") === String(value) &&
            Math.abs(alpha(el) - value) <= 0.01);
        } catch {
          throw new Error("The floating background did not reach " + value * 100 + "% opacity");
        }
      };
      await waitForBackground(0.1);
      for (const selector of [".ov-head", ".ov-composer", ".ov-ask-input", ".ov-pane-head",
        ...(reading ? [".card.is-now", ".tx"] : [".ov-pane-answers .ov-empty"])]) {
        const element = await waitFor(selector);
        if (alpha(element) !== 1 || getComputedStyle(element).opacity !== "1") {
          problems.push("Unreadable surface at Clear: " + selector);
        }
      }
      if (reading) {
        if (!(await waitFor(".card.is-now")).textContent.includes("The calendar update shipped.")) problems.push("Answer is missing");
      } else {
        const idle = await measure("empty", ".ov-pane-answers .ov-empty");
        if (!idle.textContent.includes("No session running")) problems.push("Idle session message is missing");
      }
      if (bounds.header.bottom > bounds.body.top + 1 || bounds.body.bottom > bounds.composer.top + 1) {
        problems.push("Overlay header, conversation and composer overlap");
      }
      if (bounds.status.right > bounds.actions.left + 1) problems.push("Window controls overlap the call status");
      const record = await measure("recordAction", ".ov-recording-primary");
      const options = await measure("recordOptions", ".ov-recording-arrow");
      const recordBox = bounds.recordAction, optionsBox = bounds.recordOptions;
      if (Math.abs(recordBox.top - optionsBox.top) > 1 || Math.abs(recordBox.bottom - optionsBox.bottom) > 1 ||
          Math.abs(recordBox.right - optionsBox.left) > 1) {
        problems.push("The recording buttons do not share aligned adjoining edges");
      }
      const actionPaint = getComputedStyle(record), optionsPaint = getComputedStyle(options);
      if (actionPaint.backgroundColor !== optionsPaint.backgroundColor || actionPaint.color !== optionsPaint.color) {
        problems.push("The recording options button does not match the recording action");
      }
      let projectSurfaces, projectInput;
      if (reading) {
        (await waitFor(".ov-project-toggle")).click();
        projectSurfaces = await Promise.all([".project-chat-panel", ".project-chat-panel-header", ".project-chat-panel-header h2",
          ".project-chat-feed", ".project-chat-compose"].map(selector => waitFor(selector)));
        projectInput = await waitFor(".project-chat-input");
      }
      const gear = await measure("settingsButton", 'button[aria-label="Quick settings"]');
      gear.click();
      await waitFor('.ov-quick-settings[data-rd-open="true"]');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await measure("settingsDialog", ".ov-quick-settings");
      const slider = await waitFor('.ov-quick-settings input[type="range"]');
      for (const value of [100, 50, 10]) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(slider, String(value));
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        await waitForBackground(value / 100);
        if (floatingOpacity !== value / 100) problems.push("The transparency setting was not saved at " + value);
        if (alpha(document.querySelector(".ov-ask-input")) !== 1) problems.push("The composer followed the background slider");
        if (projectSurfaces?.some(el => alpha(el) !== 0 || getComputedStyle(el).opacity !== "1") ||
            (projectInput && alpha(projectInput) > 0.1 * value / 100 + 0.01)) {
          problems.push("Project AI adds a backing over the window transparency at " + value);
        }
      }
      const closeButton = await measure("closeSettings", 'button[aria-label="Close quick settings"]');
      closeButton.click();
      if (gear.getAttribute("aria-expanded") === "true") {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (gear.getAttribute("aria-expanded") === "true") problems.push("Quick settings stayed open");
      }
    } catch (error) { problems.push(String(error)); }
    return { stage: reading ? "overlay-reading" : "overlay", viewport: [innerWidth, innerHeight], bounds, problems };
  };

})();
