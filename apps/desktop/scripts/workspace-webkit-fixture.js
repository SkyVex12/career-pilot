// Injected only by the WebKit smoke test into the production workspace bundle.
(() => {
  const signedIn = new URLSearchParams(location.search).get("account") === "signed-in";
  const account = "layout-user";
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
        case "snapshot": return [[], false, 0];
        case "overlay_prefs": return { opacity: 1, compact: false, click_through: false, on_top: true, hotkeys: {} };
        case "coding_shots": return [];
        case "get_settings": return settingsView;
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
      if (stage === "audio-source" || stage === "microphone-recovery") {
        const bridge = window.__TAURI_INTERNALS__;
        const invoke = bridge.invoke;
        const attempts = [];
        let microphoneRequested;
        const microphoneStart = new Promise(resolve => { microphoneRequested = resolve; });
        bridge.invoke = async (command, args) => {
          if (command !== "start_session") return invoke(command, args);
          const request = args.request;
          attempts.push(request);
          if (request.microphone_only) {
            microphoneRequested();
            return;
          }
          if (request.choose_audio_source) {
            if (stage === "audio-source") throw new Error("macos_audio_picker:cancelled Audio source selection canceled.");
            throw new Error("audio device error: macos_audio_picker:permission_failed macOS blocked call audio after you selected a display.");
          }
          throw new Error("macos_audio_permission:system_audio macos_audio_picker:system_audio Choose a display to share its audio.");
        };
        try {
          (await waitFor(".ss-launcher .session-start:not(:disabled)")).click();
          const action = await waitFor('.audio-privacy-actions button[title="Choose a display to capture its audio"]');
          bounds.chooseDisplay = rect(action);
          check(within(bounds.chooseDisplay, viewport), "Choose display is outside the window");
          action.click();
          await waitFor(".ss-launcher .session-start:not(:disabled)");
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          check(attempts.length === 2 && !attempts[0].choose_audio_source && attempts[1].choose_audio_source, "Expected exactly one explicit picker retry");
          check(attempts.every(request => !request.microphone_only), "Capture switched to the microphone without a click");
          check(!visible('.audio-privacy-actions button[title="Choose a display to capture its audio"]'), "A spent picker action remained visible");
          if (stage === "microphone-recovery") {
            const mic = await waitFor(".audio-privacy-actions button", el => el.textContent.trim() === "Use microphone only");
            bounds.microphoneOnly = rect(mic);
            check(within(bounds.microphoneOnly, viewport), "The microphone recovery action is outside the window");
            mic.click();
            await Promise.race([microphoneStart, new Promise(resolve => setTimeout(resolve, 4000))]);
            await waitFor(".ss-launcher .session-start:not(:disabled)");
            check(attempts.length === 3, "Expected one microphone session start");
            const recovery = attempts[2];
            if (recovery) {
              check(recovery.microphone_only === true && !recovery.choose_audio_source && recovery.no_call === false,
                "The explicit microphone action sent an incorrect capture mode");
              check(recovery.mode === attempts[0].mode && recovery.store_transcript === attempts[0].store_transcript,
                "The microphone retry changed the meeting mode or transcript consent");
            }
          }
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
      if (["agents", "history", "settings"].includes(stage)) {
        (await waitFor('[data-destination="' + stage + '"]')).click();
        const selector = { agents: ".agents-workspace [role=tablist]", history: '[data-tour="history-filters"]', settings: "[data-tour-replay]" }[stage];
        await waitFor('.desktop-workspace[data-page="' + stage + '"] ' + selector);
      }
      if (stage === "account") {
        (await waitFor(".rd-account-trigger")).click();
        await waitFor(".ui-menu [role=menuitem]");
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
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
      const idle = await measure("empty", ".ov-pane-answers .ov-empty");
      if (!idle.textContent.includes("No session running")) problems.push("Idle session message is missing");
      if (bounds.header.bottom > bounds.body.top + 1 || bounds.body.bottom > bounds.composer.top + 1) {
        problems.push("Overlay header, conversation and composer overlap");
      }
      if (bounds.status.right > bounds.actions.left + 1) problems.push("Window controls overlap the call status");
      const gear = await measure("settingsButton", 'button[aria-label="Quick settings"]');
      gear.click();
      await waitFor('.ov-quick-settings[data-rd-open="true"]');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await measure("settingsDialog", ".ov-quick-settings");
      const closeButton = await measure("closeSettings", 'button[aria-label="Close quick settings"]');
      closeButton.click();
      if (gear.getAttribute("aria-expanded") === "true") {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (gear.getAttribute("aria-expanded") === "true") problems.push("Quick settings stayed open");
      }
    } catch (error) { problems.push(String(error)); }
    return { stage: "overlay", viewport: [innerWidth, innerHeight], bounds, problems };
  };

})();
