# Design harness

The desktop UI runs in a plain browser with fixture data and a simulated Rust core. The dedicated
`?preview=support` page sends submitted questions to a real local CoRuby API. For automated
screenshots and interaction tests of that page use `?preview=support&support=fixture`.

The live support preview forwards visitor chat requests to the loopback CoRuby API on port 8085.
It supports conversation history, chat creation, streamed messages, typing, image attachments
and greeting state. The signed-in preview uses the development account configured on that API.
Set `XRUBY_SUPPORT_PREVIEW_PORT` on the Vite process to use another port. The Vite server reads the
API's development token from `%LOCALAPPDATA%/CoRuby/preview-support/dev-token` on Windows or
`$XDG_STATE_HOME/CoRuby/preview-support/dev-token` on Unix (default state directory `~/.local/state`).
To choose another token file outside the project, set `XRUBY_SUPPORT_PREVIEW_TOKEN_FILE`.

For a local handoff test, point the CoRuby API's `COPILOT_HUBRUBY_SUPPORT_CHAT_ORIGIN` at
the local HubRuby API. Set matching server-only credentials on CoRuby
(`COPILOT_HUBRUBY_SUPPORT_CHAT_TOKEN`) and HubRuby (`XRUBY_CORUBY_SUPPORT_CHAT_TOKEN`).
Connect the staff inbox and the marketing site's guest chat to the same test HubRuby service.

`support-handoff.mjs` drives the desktop and staff inbox in two separate browser sessions.
Set `SUPPORT_DESKTOP_URL` to the harness URL including `?preview=support`, `SUPPORT_ADMIN_URL`
to the signed-in local test operator's inbox, and `SUPPORT_MARKETING_URL` to the local marketing
service. Set `PW_DIR` to the directory containing the installed `playwright-core` dependency.
Run `node docs/design/harness/support-handoff.mjs`. The script checks a CoRuby help answer, a
staff handoff, replies in both directions, history after reload, return to XRuby, and guest
isolation. Set `SUPPORT_QA_SCREENSHOTS` to a local directory to save both chat views.

- `mock.ts` fakes the core's commands and events with Tauri's `mockIPC`, then loads the app's own
  `apps/desktop/src/main.tsx`, unchanged. The URL picks the state (see the comment at its top):
  `?data=empty`, `?data=loading`, `?data=error`, `?data=long`, `?call=midcall`, `#overlay`, …
- `fixtures.ts` is the fictional data: no real people, companies or accounts.
- `?preview=agents` opens My agents with cards for Codex, OpenCode and Gemini CLI above five project folders on this computer. Use the icons on a card to manage its agent. **Add project** opens a picker backed by the sample directories in `project-folders/`. Clicking a folder name displays its example files. **Manage connected projects** also includes two folders on a fictional Studio laptop, which offers Codex and Claude Code for chat. Add `&projects=empty` for an empty inventory, `&agents=none` for a computer without installed agents, or `&projects=legacy` for a connection with its original fixed agent. Folder edits persist for the current fixture account and project scenario in this browser tab.
- With that preview running on port 1457, run `node docs/design/harness/agent-projects.mjs` to check the desktop and narrow layouts in both themes. Set `PW_DIR` to the directory containing the installed Playwright dependency and `AGENTS_PREVIEW_ORIGIN` if using a different local port. The script writes its screenshots and results to `target/qa-computer-projects/`.
- `?preview=history` opens Session history. Choose **Project AI chats** from **Session type** to browse two fictional chats on this device and one in server History. Edits stay in the current browser tab’s fixture account and workspace. Run `node docs/design/harness/history-and-headings.mjs` to exercise the filter, source switching, and heading controls in both themes.
- `production-ui.mjs` screenshots the current screens and states into a folder and writes `metrics.json`
  (page heights, the overlay's type sizes, how far the overlay's content moves while an answer
  streams).

It lives under `docs/`, so CI treats it as documentation, and borrows the desktop app's
`node_modules`.

```sh
pnpm install                                   # once, for apps/desktop's node_modules
apps/desktop/node_modules/.bin/vite --config docs/design/harness/vite.config.mjs
# open http://127.0.0.1:1430/?call=midcall#overlay, or screenshot everything:
npm i --prefix /some/dir playwright-core      # once; drives the installed Edge (or PW_CHANNEL=chrome)
PW_DIR=/some/dir node docs/design/harness/production-ui.mjs docs/design/screens/production-ui/final
```

Main-window checks include the native default 920×720 and larger 1080×780 windows.
The legacy `shoot.mjs` also has 760×620 overlay scenarios over a busy stand-in for a video
call, since the overlay window is transparent; its older navigation selectors may need
updating when checking those historical scenarios.

## Sharing and Windows regression scenarios

Use the real React screens with local media fixtures:

- `?call=assisting&screen=waiting`, `on`, `control`, `error`, or `denied` shows the assistant workspace states.
- `?call=assisting&screen=on#overlay` opens the assistant overlay. Select **Leave assistance** to return to the main window, then select **Rejoin** to return to the session. `?call=assistance-left` opens the main window in that state directly.
- Add `#overlay` and open Shared screen to inspect the receiver in the overlay.
- `?call=midcall&assistants=1#overlay` shows an admitted assistant, an invitation, access selectors, and the screen-source picker.
- `?call=ended` must open Start call, without requesting the previous review.
- `?call=midcall&summary=empty`, then `window.__harness.end()`, shows the unavailable-summary state.

`assistance.ts` creates a labeled canvas desktop and mock room. It never reads a real screen,
opens a microphone, connects to LiveKit, or sends remote input. These fixtures validate
rendering and interaction only; native resizing, actual capture visibility and two-device
media delivery require the desktop build.

## Production UI review

`production-ui.mjs` audits the current navigation, call setup and live view, all Settings
sections, calendar states, the searchable language catalog, Interview prep, Work context, Ask,
Practice, and Past calls. It captures 1080×780, the default 920×720, 720×520, 390×780, and the
native minimum 400×240, in light and dark themes. Each state runs axe WCAG A/AA checks
and records horizontal overflow, clipped controls, nested page scroll chains, call-footer
reachability, page errors, and blocked external requests in `metrics.json`.

```sh
PW_DIR=/folder/containing/node_modules node docs/design/harness/production-ui.mjs docs/design/screens/production-ui/after
PW_DIR=/folder/containing/node_modules node docs/design/harness/production-interactions.mjs docs/design/screens/production-ui/interactions
PW_DIR=/folder/containing/node_modules node docs/design/harness/production-notifications.mjs docs/design/screens/production-ui/notifications
PW_DIR=/folder/containing/node_modules node docs/design/harness/production-overlay.mjs docs/design/screens/production-ui/overlay-final
PW_DIR=/folder/containing/node_modules node docs/design/harness/language-switching.mjs docs/design/screens/production-ui/language-switching
```

The screenshot script accepts a comma-separated scene filter as its second argument and
runs two isolated pages at a time (`UI_WORKERS=1` runs sequentially).
Keep product source stable during an audit; Vite hot reload can invalidate the fixture's
native-event callbacks. Rerun any state interrupted by a source reload.
`UI_SIZES=1080x780,400x240` and `UI_SCHEMES=light,dark` restrict the matrix. `PW_CHANNEL` defaults
to installed Edge. The interaction script verifies keyboard popover dismissal, all configured
language options, native-name search, modal focus trapping/restoration, and a 200% CSS zoom layout simulation.
That simulation is not certification of native WebView/browser zoom.
The notification checks emit fictional server/update events and verify fixed positioning,
unchanged page dimensions, dismissal across progress updates, and visibility of the call footer.
Every stacked notice action is also scrolled into view, focused, and hit-tested at each size.
The standalone overlay smoke audits live-call rendering in both themes at 760×620 and 400×520,
including accessible contrast after the fictional live session has finished initializing.
The language-switching checks exercise server-acknowledged changes, native-name search, RTL
options and Escape focus restoration in the main live screen, overlay and compact overlay,
at 920px and 400px widths in both themes. A fictional IPC acknowledgement changes only the
displayed language; it does not open audio or contact a speech provider.

`production.ts` provides fictional background/Hushed statuses. `?calendar=connected`
adds one fictional meeting and connected Google Calendar. The bundled desktop language catalog mirrors the
supported language catalog for rendering only. `?calendar=reauth` shows an expired calendar
authorization with cached meeting data. These fixtures never execute ADB, access
real calendars, start audio, or contact a production server. Native OS detection and
notifications require separate validation.
