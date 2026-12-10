# Context from my AI implementation

## Using a project on this computer

Open **Agents → My agents**. Use the **+** button labeled **Add project** beside **Projects on this computer**, pick a folder, and select **Connect project**. Repeat for each folder you want to use. You can connect folders before installing an agent. Click a folder name to open it in your file manager.

In **Project AI**, select a folder under **This computer**, then choose a **Chat agent** available on that computer. You can switch agents while keeping the same project. Questions and streaming replies go directly between CoRuby and the chosen agent, which uses its own provider connection. Signing back in restores the projects that account authorized. An older connection can keep its original agent. To enable other agents for that folder, choose **Allow agent switching** beside it and confirm.

## Using a work laptop during a meeting

Install the CoRuby desktop app on both laptops and sign in to the same account on the same CoRuby deployment. The work laptop needs a configured agent, such as Codex, Claude Code, or a compatible Agent Client Protocol (ACP) agent. The meeting laptop only needs CoRuby.

1. On the work laptop, open **Agents → My agents** and use the **+** beside **Projects on this computer**. Choose a folder, turn on **Also allow my other computers**, and select **Connect project**. Repeat for each folder you want to share. The **Connect a work laptop** shortcut in Work opens project setup with sharing selected. You can set the laptop name when connecting a shared folder.
2. Keep CoRuby running on the work laptop. It connects out to the CoRuby API, so the laptops can use different networks.
3. On the meeting laptop, click **Ask Project AI** on a question card or type in **Project AI**. Select a project and agent. Where supported, you can also choose the model and reasoning effort. Enable **Auto-send project questions** to forward questions that need evidence from the project or connected work tools. For example, “What’s a retry queue?” stays with the regular assistant. “Has our retry-queue fix merged?” can go to the project agent. You can always send a question yourself.
4. The agent’s card shows a reply you can say aloud. **Copy answer** copies those words. Expand **Supporting evidence** when the agent supplies details, or choose **Follow up** to continue.
5. To withdraw access to one folder, open **Projects on this computer**, select the disconnect button beside that folder, and confirm **Disconnect project**. You can continue using the other projects. On another signed-in computer, open **My agents → Manage connected projects** to test a project question or revoke the shared project from a lost or offline laptop.

Each live Project AI question includes the discussion CoRuby has captured in the current meeting up to that point, with speaker labels. The question is the part shown on the card and saved in Project AI chat history. For long discussions, the agent initially sees the opening and most recent remarks and can search or read any part of the supplied transcript. If the discussion exceeds 512,000 characters, CoRuby reports the limit before sending. Update CoRuby on both computers to use this feature with a shared project.

Detected questions and typed replies continue the selected project's conversation. CoRuby sends up to three recent completed exchanges. As the conversation grows, it extracts the opening topic, earlier answers and cited files into a bounded summary on the meeting computer. This takes no extra model call. **Usage** shows when a request includes this summary. Choose **Follow up** on an older answer to return to that point. Use `/new` to start a fresh Project AI conversation. Questions asked during the same meeting still include the discussion so far.

During a meeting, Project AI drafts a reply you can say aloud. When a colleague asks “Did you open the PR?”, it can compare the PR author with the GitHub account signed in on the project computer. If they match, it can say “My connected GitHub account opened it” and give the PR link. It can say “I opened it” when the evidence also ties the action to you personally. You can identify your GitHub login in a typed question. If the account check fails, Project AI can still report the verified PR and its listed author. Standalone project chat answers you directly.

Project AI starts the selected agent in the folder chosen on the project computer. It supplies initial excerpts, and the agent can list files, search text, read specific lines, and inspect the Git checkout during its answer. For example, it can follow an integration from its documentation to its implementation or check the current branch. The same folder is used when the question comes from a paired computer. The relay carries questions and answers between the laptops. If the work laptop sleeps or loses connectivity, queued questions wait up to five minutes for it to reconnect.

Connecting a project makes the agent's authorized read-only work tools available alongside CoRuby's meeting context. For example, Project AI can check which unfinished Jira tickets are assigned to the connected user, find a recent Slack mention, or search a saved Claude Code or Codex chat about this checkout. It retrieves saved chats on demand. Answers follow the meeting's Project AI history storage setting.

Connect work services in the agent on the project computer. Those services use that computer's sign-in and organization permissions. Available reads depend on the agent, its version, and the tools each MCP server exposes. Custom ACP agents handle their own integration discovery.

**Automatically approve read-only work tools** starts checked when you add a project. On the project computer, you can change it under **Agents → Behavior → Project permissions** for each folder and agent. Turn it off to review eligible tool requests on the meeting computer. **Allow once** approves one invocation. **Allow for this meeting** also approves later requests from the same tool, agent and project until the meeting ends. Standalone chats offer **Allow once** and **Deny**.

For live pull requests, Project AI uses the project computer's GitHub CLI sign-in and the checkout's verified `github.com` origin. It can find open, closed or merged PRs by issue key, feature title or branch. If the origin changes, reconnect the folder to authorize the new repository. Projects without a GitHub origin still support local project questions.

Signing out pauses remote sharing. If the work laptop appears offline, wake it, open CoRuby, and sign in to the account that shared the project. In **Agents → My agents → Projects on this computer**, check that the folder is labeled **Shared**.

## Project AI history and meeting knowledge

On the meeting laptop, open **Agents → Behavior → Project AI chat storage**. **On this device** is the default. In **History**, choose **Project AI chats** in the **Session type** filter to find questions and replies, including standalone conversations. A meeting’s History also has a Project AI chat view alongside its recordings. With updated clients, the connector relays the exchange through short-lived encrypted memory and keeps chat content out of its delivery database.

Choose **In my server History and knowledge** to archive new local-agent exchanges in your account’s server History. Changing this setting applies to future questions. Earlier device-only conversations stay on that device. Regular meeting assistant replies and transcripts follow the meeting’s existing retention settings.

At the end of a company meeting or standup with post-meeting processing enabled, your workspace’s post-meeting model compares the saved transcript from your microphone and the other speakers, and text you entered in the meeting’s Ask box, with saved company facts. Completed Project AI exchanges archived for that meeting can supply additional evidence, including a reply that finishes after the meeting ends. In **Work → select the company → Saved facts**, review the quoted evidence, edit the proposed text if needed, and approve a new fact or a correction. You can also dismiss a suggestion.

Self-hosted deployments need a separate, loopback or private-network Valkey for project delivery. Set `COPILOT_PROJECT_DELIVERY_URL` if its address differs from `redis://127.0.0.1:6380/0`. The included Docker Compose and GCP configurations disable snapshots, append-only persistence and slow-query logging for this service.

## Managing agents and MCP

Open **Agents** in the sidebar on the work laptop.

- **My agents** shows a card for each available tool under **Installed agents**. CoRuby detects Codex and Claude Code. Each card has controls for choosing the default agent and opening the detected tool’s setup guide or managing an ACP profile. Use the **+** labeled **Add custom agent** to add a trusted local executable that speaks the Agent Client Protocol (ACP) over stdio. Enter its launch arguments one per line. An ACP program runs with your operating-system user permissions. The work laptop chooses its executable and arguments. Below the cards, **Projects on this computer** lists each connected folder, its path, and whether it is local or shared.
- **Catalog** searches a bundled snapshot of the [official ACP registry](https://github.com/agentclientprotocol/registry/releases/tag/v2026.12.08-3d05896). CoRuby installs supported packages into its own folder. It checks published file hashes for binary downloads and pins npm installs to the listed version. Entries with provider-specific installation requirements link to the provider’s guide. Sign in to the agent on the work laptop before using it in a meeting.
- **Behavior** saves local instructions for answering project questions. Changes apply to the next question, including on an existing pairing.
- **MCP** manages machine-local HTTP and stdio server profiles. Copy their Claude Code or Codex configuration into the client you want to use. The same page also contains CoRuby’s OAuth connections for external AI clients and the existing private brief workflow.

Open **Usage** next to the chat composer to see the context used by the selected request and the account limits the provider last reported. Reset times and percentages appear when available. API-key and custom-agent sessions can expose fewer metrics. A regional restriction refers to the computer running the agent. Check that computer’s network or VPN settings. An access-denied error without a region-specific explanation is shown as a permissions problem.

## Syncing company work context

Users can ask their connected AI to update the company memory and knowledge documents they already manage in Work. The AI can use the current conversation, a supplied file, or another source the user has made available in that AI host.

1. Connect the AI host to the deployment's `/v1/personal-ai/mcp` endpoint using its registered OAuth client. Request `work:read` to find companies and read current context, `work:write` to add or update facts, and `work:documents` to add documents. Existing brief-only connections need fresh consent for these permissions.
2. In the AI host, try “Sync this conversation to Acme in CoRuby. Update the rollout status using today's decision and add these release notes to company knowledge.”
3. The host uses `list_work_context_targets` to identify the profile and company and `get_work_context` to read the saved facts before making changes. If the company is ambiguous, the host should ask which one the user means.
4. The host uses `sync_work_facts` to add facts or update identified records. It can use `get_work_document` to read an existing source document in pages and `upload_work_document` to add Markdown or plain text. To replace a file with the same name, supply the document ID read from CoRuby. A stale update should trigger a fresh read before the host retries. Users can inspect the results in Work under **Saved facts** and **Documents**.

Changes to company work context follow the selected workspace's existing visibility. Private preparation briefs still use their own request and publication workflow. Work sync requires no preparation request.

Fact updates carry the saved fact ID, the revision the host read, and a source label identifying the evidence or user report. A stale revision rejects the batch. Retrying the same write with the same idempotency key returns its original receipt.

Document uploads take a filename and either UTF-8 text or base64-encoded original file bytes. The default document limit is 10 MiB. The host can read the saved original immediately. The normal company knowledge job indexes it for search and extracts facts asynchronously.

### Connect Claude on another computer

In Claude Desktop or claude.ai, open **Customize → Connectors → Add → Add custom connector**. Enter the name **CoRuby** and the remote URL `https://coruby.xruby.tech/v1/personal-ai/mcp`. Choose **Sign in now** and **Use your own OAuth client**. Use the public client ID `claude` and leave the client secret blank. Sign in to CoRuby with your linked HubRuby account and select the work permissions you want. Team and Enterprise workspaces may require an owner to add the connector. [Claude connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

For a first read, ask “Use CoRuby to list the companies I have access to. Read the current status of the rollout in the company I select.” To test a change, name the company and fact, give Claude the new status, and ask it to read the saved result back.

## Private preparation briefs

Codex CLI 0.152.1 completed local HTTP MCP read/publish/refresh runs for private briefs against a fictional account and migrated disposable database, including a scoped OAuth-issued token. Remote consumer-host/browser onboarding remains deployment verification.

## Contract and authorization

The API router `/v1/personal-ai` authenticates each request. A work-sync tool requires its OAuth permission and checks current access to the selected profile and company. Fact updates and document uploads require workspace editor access. The authenticated account supplies the actor identity.

For private briefs, REST request creation uses the selected profile header and verifies company or application ownership. Private tables use account-level row security and seal request and version payloads with the account data key. The brief tools derive the profile and target from the saved preparation request and recheck profile membership.

`POST /requests` accepts title, purpose (`call`, `practice`, `ask`), one optional employer_id/job_id, questions and an ordered date_from/date_to range of at most 366 days. `GET /requests` returns context cards and active briefs; `GET /requests/{id}` includes the preparation contract. `POST /requests/{id}/refresh` accepts expected_revision and produces a new request revision while preserving the usable brief. `POST /requests/{id}/publish` is the visibly attributed `paste` fallback using the same Publication validator. `PATCH /requests/{id}/items/{item_id}` accepts expected_version_id and text (null removes); `DELETE /requests/{id}` removes the request and all encrypted versions.

Brief items have stable IDs, category, text, provenance (`sourced`, `user_report`, `inference`) and source IDs. Sources preserve title, attribution, optional HTTP(S) link and source date. Preparation time and coverage gaps are separate. Sourced items require known sources, but schema/URL validity does not certify truth. Text is data, never execution authority. The brief is limited to 32 KiB, 40 items and 30 sources; account requests and per-request versions are bounded. Corrections survive replacement with the same item ID, including explicit removals. Correction text is a user report, not retroactively sourced evidence.

Row locks serialize publication and correction. Obsolete request revisions and conflicting idempotency keys fail without replacing active content. Exact duplicate submissions return their original version. Current retrieval only exposes active versions; deleted/replaced versions are unavailable as citations. Refresh performs no external research or paid model call.

## MCP transport

`POST /v1/personal-ai/mcp` supports stateless Streamable HTTP JSON responses with the **2025-11-25 compatibility protocol**, initialize, ping, tools/list and tools/call. The private brief tools are `get_context_request(request_id)` and `publish_context_brief(request_id, request_revision, idempotency_key, brief)`. Tools are advertised according to the permissions on the connection. The server validates browser origins and authenticates each message.

Current [MCP transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) and [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) were checked during implementation. The newer revision changes per-request metadata; this implementation deliberately advertises the earlier compatibility revision documented in [2025 tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). Do not advertise native 2026 protocol support. Remote deployment requires a stable HTTPS endpoint reachable while the host invokes tools. Existing bearer-token configuration can support a compatible client; A bounded OAuth authorization server supports pre-registered public clients, explicit email sign-in/consent, PKCE S256 and MCP-only scopes. It does not advertise DCR or client metadata URL fetching. Use the copy request / paste brief workflow when no authenticated compatible host is configured.

## Live and historical privacy

Set `COPILOT_PERSONAL_AI_API_URL` to the trusted API origin to enable gateway reuse. The gateway calls the normal account-authenticated API with the selected profile, using the current bearer token in memory only. Each answer revalidates active briefs within a 350 ms default budget; it never waits for external AI preparation or reuses a stale brief on API failure. Direct prepared/cache reuse is disabled on this configured path. Ask/practice use the same private retrieval helpers and account boundary.

Before returning private content, the API durably creates/marks the session with private_context_account_id, and mirrors a sticky sharing-off marker. It serializes against new guest invites; existing admitted guests prevent private loading. The gateway disables guest sharing and guest snapshots, rejects a different account on resume/token refresh, and reports active version IDs through memory status. Deleting a brief removes future retrieval; it never clears the privacy marker on already generated artifacts. History detail/transcript/replay/notes/list/delete enforce account access; private standup outputs do not automatically create shared-company commitments.

## Verification and release gaps

Deterministic tests exercise bounds, provenance/citation preservation, correction survival, idempotency, stale/conflicting publications, encryption owner, wrong-profile/account denial, MCP authentication/envelopes/discovery/successful publication, sticky live privacy, guest exclusion and historical privacy. The real-stack test `apps/api/tests/test_personal_ai_stack.py` covers the complete authenticated request/publish/refresh/correct/remove path against migrated PostgreSQL/RLS and encryption. It passed against the local Docker stack on 2026-11-19 after PostgreSQL/Valkey became available. The focused combined personal-AI unit, private live context, call language and worker session-log run passed 58 tests. Desktop `tests/personal-ai.test.tsx` passed three fallback/retry, correction/removal and failed-refresh flows; desktop typecheck passed. The real local Codex host run and scoped-token validation described below passed; remote ChatGPT onboarding remains unverified.

Release verification still requires remote host browser consent and deployment reachability/sleep-wake checks, private connector/source access and provider-specific confirmation/retention review. The local public-source→host→Ask check below is complete; it does not establish private connector access. No host plan is claimed free or unlimited; host preparation and Career Pilot live usage remain separate costs.


## OAuth deployment and client setup

Configure `COPILOT_PERSONAL_AI_OAUTH_ISSUER` as the canonical externally reachable HTTPS API origin, with no path, query or fragment. Empty disables OAuth discovery/authorization. The deployment must support a browser sign-in method. Production uses linked HubRuby accounts. Email sign-in requires `COPILOT_EMAIL_SIGN_IN=true` and a working email sender. The existing API verifier/authentication remains unchanged; MCP opaque tokens cannot authenticate ordinary application routes. The MCP router separately enforces the existing required Career-OS link policy.

`COPILOT_PERSONAL_AI_OAUTH_CLIENTS` is a JSON object mapping administrator-approved client IDs to redirect URI arrays. For example:

```json
{"codex-desktop":["http://127.0.0.1/callback"]}
```

Only HTTPS redirects match exactly. Literal `127.0.0.1`/`[::1]` HTTP loopback callbacks permit the listener port to vary as RFC 8252 requires; scheme, literal host, path and query must match registration. There are no wildcard hosts, redirect prefixes, arbitrary metadata fetches or dynamic registration. Register ChatGPT's exact callback shown in its MCP connection management page, under the chosen pre-registered public client ID. Do not guess a ChatGPT callback or claim the remote connection is configured before registration and reachable deployment exist.

For Codex, add the MCP URL with `--oauth-client-id codex-desktop` and register the callback the CLI prints. This example requests company work sync. To use private preparation briefs as well, include `context:read` and `context:publish` in the scopes and authorize them in the consent page.

```toml
[mcp_servers.career_pilot]
url = "https://YOUR_API_ORIGIN/v1/personal-ai/mcp"
scopes = ["work:read", "work:write", "work:documents"]

[mcp_servers.career_pilot.oauth]
client_id = "codex-desktop"
callback_url = "http://127.0.0.1/callback"
```

`context:read` permits the request-reading tool; `context:publish` permits publication. Discovery includes protected-resource metadata and an RFC 8414 authorization-server document; 401 and insufficient-scope responses identify metadata/scopes. Browser consent displays the client and scopes after account sign-in. It uses a nonce CSP, no framing, same-origin consent checks, memory-only app credentials, and explicit Allow/Deny. The temporary sign-in refresh credential is revoked after consent. Authorization responses include `iss` and the client's state.

Pending consent expires in 10 minutes, authorization codes in 120 seconds, and opaque access tokens after `COPILOT_PERSONAL_AI_OAUTH_TOKEN_TTL_S` (default 1,200 seconds; allowed 60–3,600). There are no OAuth refresh tokens; reauthorize when expired. Codes are single-use via atomic compare/delete after PKCE/client/redirect/resource verification. Only token hashes are stored in Valkey. Issuance is limited to 20 active grants per account with expired-reference cleanup; authorization/consent/token requests also have per-peer minute limits. Proxies should preserve intended peer isolation when configuring deployment rate limits.

Context from my AI → Connected AI clients lists account-owned grants and disconnects them immediately. Disconnecting does not remove previously published briefs. The RFC 7009-style revocation endpoint also accepts the opaque token and matching public client ID. Token expiry, client removal, account deletion, wrong audience and revocation fail closed. Loss of Valkey state invalidates these short-lived grants.

Official references checked 2026-11-19: [Codex MCP authentication and callbacks](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth), and [MCP authorization 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

## Real local AI-host evidence

Run `.venv/Scripts/python.exe scripts/validate_personal_ai_host.py` with the local Docker stack and an already authenticated installed Codex CLI. This opt-in script creates a temporary fully migrated database and fictional account, serves the actual API on a random loopback port, and supplies only the fixture's scoped OAuth token through a child-process environment variable. It uses ephemeral CLI configuration, does not inspect credential files, and does not persist an MCP registration. It drops the database on exit.

The 2026-11-19 run passed with Codex CLI 0.152.1: real `get_context_request` and `publish_context_brief` calls published version 1; application retrieval returned that private brief; refresh revision 2 led to a second real-host publication; removal made future retrieval empty and detail unavailable. The durable redacted summary is [personal-ai-host-2026-11-19.json](evidence/personal-ai-host-2026-11-19.json). Raw redacted tool evidence and result JSON are in ignored `target/personal-ai-host/{publish,refresh}.jsonl` and `result.json`. The initial ordinary fixture-bearer run also passed before the OAuth-token run. No external source research, real personal data, ChatGPT web connection or production email delivery is claimed.

The focused personal-AI/OAuth backend run passed 35 tests. Global Ruff and Pyright passed. Focused backend validation includes `test_personal_ai_oauth_stack.py`: discovery, same-origin consent, deny, malformed redirect/PKCE/scope/resource, code expiry/reuse/concurrent redemption, tool scopes, ordinary-API rejection, hash-only storage, account isolation/deletion, grant capacity/cleanup, access expiry, client removal, wrong audience and both revocation paths. Independent security review found no blocking bypass. Six desktop PersonalAI tests cover import/correction/removal, grant disconnection, stale grant responses and close-during-load.


## Real consent-page browser validation

`python scripts/validate_personal_ai_consent.py` serves the actual API and nonce-CSP consent page on loopback with a disposable migrated database and the existing `MemoryMailer`; no email leaves the process. Headless Edge drives the real email-code start/verify endpoints, rejects a bad code, signs in with the captured fictional code, and clicks Allow. It checks the browser's actual Origin and bearer headers plus the one-time consent handle, the callback state/issuer/code, successful PKCE exchange and both MCP tools. A second fictional account clicks Deny and receives `access_denied` with no code. The issued test token is revoked.

The browser test requests all five permissions on the denial path and checks that every permission and both decisions fit at 1536×730, 1280×640, and 390×844. At 320×568 it checks that vertical scrolling brings each control into view. The run also checks for horizontal overflow, page and CSP errors, and axe violations. [Measured results](../design/screens/personal-ai-consent/validation.json), [desktop review](../design/screens/personal-ai-consent/deny-review.png), and [phone review](../design/screens/personal-ai-consent/deny-mobile.png).

The browser test exposes its guarded mail endpoint only inside the validation process. External provider email delivery and remote host browser integration remain deployment checks.

## Sourced local host-to-Ask validation (2026-11-20)

The optional `--sourced` mode of `scripts/validate_personal_ai_host.py` completes the actual gather→publish→use path. With the local Docker stack, configured answer provider and authenticated Codex CLI, run:

```powershell
.venv/Scripts/python.exe scripts/validate_personal_ai_host.py --sourced --output target/personal-ai-host/sourced/result.json
```

This opt-in check makes two real host runs and one genuine Ask generation. It supplies only a hash-pinned, 24-word public MCP specification excerpt through an ephemeral read-only source tool. The tool accepts no path, URL or other input; it is mounted only in the disposable validation process and is absent from the product API. The host explicitly retrieves the excerpt before using the existing `get_context_request` and `publish_context_brief` tools. The harness rejects non-loopback storage, keeps the child sandbox unchanged, redacts credentials, and drops its temporary database on exit. It does not inspect host credential files or persist MCP configuration.

The real run passed: Ask retained the source URL and S1 citation in its 3,797 ms answer. Cross-account source/conversation access returned denial; refreshing the brief invalidated the old source; deletion removed future retrieval while the saved answer remained until its conversation was deleted. No approved facts or resumes were created. The grant was revoked and disposable storage cleaned. The [sanitized evidence receipt](evidence/personal-ai-sourced-host-2026-11-20.json) distinguishes actual results from the 56 focused deterministic checks and records the earlier private-payload rejection and blocked shell attempt. Neither blocked attempt is presented as successful source gathering.

This establishes one local public-source integration. It does not certify private connectors, remote ChatGPT onboarding, production HTTPS sleep/wake, or general answer quality.
