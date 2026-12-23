# Alice (`@wehub/alice`)

**Open-source, harness-agnostic local personal assistant & outreach toolkit** with strict **zero-backend coupling** to [Bob](https://bob.push.computer).

Alice runs 100% locally on your own computer. It plugs into **Claude Code, Codex, Cursor, OpenCode, Hermes, or Push** via a single `SKILL.md` + `alice` CLI, and ships an optional lightweight loopback daemon (`127.0.0.1:4242`) with cron scheduling and a visible 3-way `User + Alice + Bob` MessageGateway.

---

## Architecture Principles

1. **Zero Backend Coupling to Bob:** Alice never connects to Bob's Postgres/Supabase database or internal APIs. Every byte shared with Bob travels strictly over **visible, human-approved messages** (your own iMessage thread, Email, or a visible 3-way Lark/Slack/Telegram room).
2. **Two-Zone Local Context (`public/` vs. `private/`):**
   - `public/`: Outward-safe company profile, specs, capabilities, and standing mandates.
   - `private/`: Confidential CRM, NDA lists, pricing floors, raw WeChat captures. Hard-blocked from leaving your machine.
3. **Acceptance Checks Over Self-Report:**
   - Every connector implements `alice doctor <name>` returning concrete verification evidence.
   - Every outbound action passes deterministic pre-send gates: **Disclosure Gate** (NDA/private/secret scan), **Fact-With-Source Gate** (requires official `https://` source URLs for cold-outreach numbers/dates), **Dedupe & Cooldown Gate**, and **Human Approval Queue** (`ap_xxxx`).
4. **Zero Push Dependency:** Runs standalone anywhere on Node 22+; an optional `gateway:push` bridge activates only if `push` is installed and explicitly enabled.

---

## Quickstart

```bash
pnpm install
pnpm build

# Link global `alice` CLI onto your PATH
ln -sf "$(pwd)/bin/alice.js" ~/.local/bin/alice

# 1. Guided self-contained setup (workspace, profile, email/calendar auth — zero external CLIs needed)
alice setup

# Or authenticate individual providers directly (all tokens stored in ~/.alice/secrets.json mode 0600 & auto-refreshed):
alice auth google --credentials /path/to/client_secret.json --enable-calendar   # Gmail + Google Calendar PKCE OAuth
alice auth smtp --preset gmail --user you@gmail.com --stdin                     # Gmail App Password / Outlook / Lark / Fastmail
alice auth calcom --stdin                                                       # Auto-discovers Cal.com username & event types
alice auth lark --app-id cli_xxx --stdin                                        # Auto-refreshes Lark tenant/user tokens
alice auth status

# 2. Install SKILL.md into Claude Code / Codex / Cursor / Antigravity / Agents
alice install-skill --target all

# 3. Check connector health
alice doctor

# 4. Mode 1: Draft a Disclosure-Gated message to Bob (+14155947399)
alice bob draft --text "Looking for 2027 50MW North America power slots; anonymized pitch first."
alice approve <ap_id>
alice bob sync

# 5. Mode 2: Start local loopback console (http://127.0.0.1:4242) + cron + MessageGateway
alice daemon start
```

---

## Connectors & Gateways Included

| Module | Transport / Protocol | Built-In Guardrails |
|---|---|---|
| **Bob Bridge (Mode 1)** | macOS `Messages.app` (`sqlite3 -readonly` + safe argv `osascript`) or Email | Public-only Disclosure Gate, human approval, automatic pitch detection |
| **MessageGateway (Mode 2)** | **Lark** (Open API / webhook + interactive cards), **Slack** (Socket Mode), **Telegram** (long-polling + inline buttons), **WhatsApp** (Cloud API / bridge), optional **Push** | Works behind NAT (zero public tunnel needed), mirrors Bob replies verbatim into visible room |
| **Cold Email Outreach** | Gmail REST API, Lark Mail API, or generic SMTP (`nodemailer`) | NDA Disclosure + Fact-With-Source URL check + cooldown dedupe + daily cap + reply ledger |
| **Calendar ("Jarvis")** | Google Calendar `freeBusy`, Cal.com v2 slots, or offline working-hours | Respects working hours, buffers, timezone, and local confirmed meetings |
| **LinkedIn** | Human-gated draft mode or user-hosted bridge | Hard daily quotas (`views`/`notes`/`dms`), 300-char note limit, jitter, quiet-hours guard |
| **WeChat** | Opt-in local decrypted SQLite reader | Disabled by default; captures strictly to `private/`; human paste only (never auto-sends) |
| **Local Daemon + Cron** | `node:http` (`127.0.0.1:4242`) + 5-field cron + optional macOS `launchd` plist | Loopback-only web console for approvals, zero telemetry, full JSONL run receipts |

---

## Testing & Verification

```bash
pnpm typecheck
pnpm build
pnpm test
```

Includes `tests/isolation.test.ts` which statically verifies zero imports from Bob's `src/` or database layer.
