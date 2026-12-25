# Computer Use Playbook (Bundled CUA Driver — `@trycua/cua-driver`)

Alice bundles `@trycua/cua-driver` (MIT, Rust-backed native SDK + optional standalone `cua-driver` CLI/MCP) as its **last-mile desktop and browser hand**.

## 1. API-First Decision Rule
Always prefer Alice's structured APIs/CLIs first — they are faster, deterministic, and use zero vision tokens:
- **Bob iMessage/Email**: `alice bob status|draft|reply-pitch`
- **Cold Email & Follow-ups**: `alice email check-dns`, `alice outreach verify|lint|draft|followup`
- **Calendar**: `alice calendar slots`
- **Quote Audits & Deal Leads**: `alice deal audit|compare`, `alice lead add|list|stale|followup`
- **Lark Sync**: `alice ledger sync-lark`

Drop down to **CUA Driver (`alice cua ...`)** when the target app or website has **no API**:
- Chinese / desktop messaging & sourcing apps (WeChat desktop, Xiaohongshu web/app, Douyin)
- Vendor portals & procurement tenders (ISNetworld, Ariba, utility portals, government bidding portals)
- Desktop apps/browsers the user is already logged into (zero-OAuth fallback for non-technical users)

## 2. Background, Non-Focus-Stealing Workflow
1. **Discover exact target** (never guess coordinates or PIDs):
   ```bash
   alice cua apps --json
   alice cua windows --app "WeChat" --json
   ```
2. **Capture fresh state & screenshot into `private/`** (protected from Bob by Alice's Two-Zone Disclosure Gate):
   ```bash
   alice cua snapshot --app "WeChat" --json
   # or target a specific window:
   alice cua call get_window_state '{"pid":1234,"window_id":5678}' --save-images ~/.alice/workspace/private/cua-captures --json
   ```
3. **Prefer background delivery & virtual display (`agent_display`)**:
   - Use `element_token` from the fresh AX tree snapshot instead of blind screen coordinates.
   - Use `agent_display` to keep user focus uninterrupted while working in parallel windows.
   - Verify state after actions with `verify_state` or a fresh `get_window_state`.

## 3. Non-Negotiable Safety Guardrails & Runtime Mode
- **Auto Runtime Mode (`cua.mode: auto`)**: On macOS, Alice automatically uses `/Applications/CuaDriver.app` when installed so a single `cua-driver permissions grant` works across Claude Code, Codex, Cursor, WorkBuddy, and Terminal — and falls back seamlessly to the bundled in-process Rust SDK otherwise. Standalone CLI telemetry is disabled automatically on install.
- **Unified Approval Gate for Mutations (`cua.requireApprovalForMutations: true`)**: Read-only perception tools (`list_apps`, `list_windows`, `get_window_state`, `get_desktop_state`, `get_browser_state`, `verify_state`) run immediately. Mutating UI tools (`click`, `type_text`, `press_key`, `set_value`, `drag`, `invoke_menu`, `clipboard_write`) automatically run Alice's **Disclosure Gate** (blocking private NDA terms!) and stage into `alice approve <ap_id>` before executing.
- **Browser Profile Choice (`browser_prepare`)**: By default CUA opens a clean isolated browser. Attaching to an existing logged-in Chrome/Arc/Edge profile requires explicit host authorization — zero silent cookie scraping.
- **Two-Zone Privacy**: Keep all desktop/WeChat/portal captures under `workspace/private/cua-captures/`. Never pass raw screenshots or unredacted captures to Bob without explicit human redaction and approval.
- **Human-in-the-Loop for Outbound Sends & Submissions**: CUA may read, navigate, fill draft fields, and prepare forms, but MUST pause and ask the user before clicking **Send**, **Post**, **Connect**, **Submit**, or any irreversible payment/contract action (especially on personal LinkedIn or WeChat accounts).
- **Zero CAPTCHA / Auth Bypass**: Never attempt to solve CAPTCHAs, anti-bot gates, 2FA prompts, or login walls — stop and hand the window to the human.
