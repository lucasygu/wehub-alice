---
name: alice
description: >
  Open-source, harness-agnostic local personal assistant & outreach toolkit with strict
  zero-backend isolation from Bob (bob.push.computer). Use to manage public/ vs private/
  local context, draft Disclosure-Gated messages to Bob over iMessage/Email (Mode 1) or a
  visible 3-way Lark/Slack/Telegram room (Mode 2), send fact-checked cold outreach emails,
  propose "Jarvis" calendar slots, draft rate-limited LinkedIn outreach, search opt-in
  local WeChat history into private/, and run local cron/reply watchers.
---

# Alice — Local Assistant & Visible Bob Bridge

Alice runs **100% on the user's own computer** with **zero hidden backend calls** to Bob's cloud database. Works in Claude Code, Codex, Cursor, OpenCode, Hermes, or Push via the `alice` CLI (`--json` mode).

## Non-Negotiable Safety Rules

1. **Two-Zone Workspace (`public/` vs. `private/`):**
   - Only read files from `workspace/public/` when drafting messages to **Bob** or external prospects.
   - NEVER pass `workspace/private/` files, NDA client lists, pricing floors, or raw WeChat captures into outward drafts. Alice's Disclosure Gate will hard-block them.
2. **Human Approval Before Every Outbound Send:**
   - Every `draft` command creates a pending approval item (`ap_xxxx`). Show the user the exact message preview, recipient, and source URLs, and **wait for explicit user confirmation** before running `alice approve <ap_id>`.
3. **Acceptance Checks Over Self-Report:**
   - Before relying on a connector, run `alice doctor <connector> --json` and verify `state === "ok"`.
   - For cold outreach citing prospect metrics, MW/GPU counts, or dates, ALWAYS attach verifiable official `--source-url https://...` links.

## Common Workflows

### 1. First-Time Self-Contained Setup & Auth (Zero External CLIs Required)
```bash
alice setup                                 # Guided interactive onboarding wizard
alice auth status --json                    # Check locally managed tokens (redacted)
alice auth google --credentials <json> --enable-calendar   # Built-in Google PKCE OAuth + auto-refresh
alice auth smtp --preset gmail --user you@example.com --stdin
alice auth calcom --stdin                   # Auto-discovers Cal.com booking URL & eventTypeId
alice auth lark --app-id <id> --stdin       # Self-contained Lark app & user token auto-refresh
alice doctor --json
```

### 2. Mode 1 — Talk to Bob on User's Behalf (iMessage / Email)
```bash
# Draft a redacted update to Bob (+14155947399 or bob@push.computer)
alice bob draft --text "We have 50MW gas power capacity in North America for 2028 delivery; looking for verified DC developers (anonymized pitch first, double opt-in)." --json

# After user reviews and confirms:
alice approve <ap_id> --json

# Pull Bob's latest replies into ledger/bob-threads.jsonl (detects double-opt-in pitches)
alice bob sync --json
alice bob history --limit 10 --json
```

### 3. Cold Email Outreach (Fact-With-Source + NDA + Dedupe Gated)
```bash
alice outreach add-target --company "Acme DC" --contact "Alex Chen" --email "alex@acmedc.example" --source-url "https://acmedc.example/projects" --json
alice outreach draft \
  --to "alex@acmedc.example" \
  --subject "Q2 2027 50MW Gas Power Slot" \
  --body "Saw Acme DC's announced 50MW expansion targeting Q2 2027..." \
  --source-url "https://acmedc.example/projects" \
  --json
# Show preview & source URLs to user -> only send after confirmation:
alice approve <ap_id> --json
alice outreach sync --json
```

### 4. "Jarvis" Calendar Scheduling
```bash
alice calendar slots --days 7 --count 3 --json
```

### 5. LinkedIn (Rate-Limited, Quiet-Hours Guarded) & Opt-In WeChat
```bash
alice linkedin status --json
alice linkedin draft --action connect_note --target "https://www.linkedin.com/in/example" --text "Hi Alex — ..." --json

# WeChat is opt-in and captures strictly into workspace/private/
alice wechat search --query "H200" --json
alice wechat capture --query "H200" --slug "h200-notes" --json
alice wechat draft --to "Alex" --text "..." --json   # Human paste only; never auto-sends
```

### 6. Mode 2 — Local Daemon, Cron & Visible 3-Way Room (`User + Alice + Bob`)
```bash
# Starts loopback console (http://127.0.0.1:4242), cron watchers, and enabled Lark/Slack/Telegram gateways
alice daemon start
```
In the 3-way room, the user can type `/bob <message>`, `/status`, `approve <ap_id>`, or `cancel <ap_id>` (or click interactive buttons on Lark/Slack/Telegram). Alice mirrors Bob's replies verbatim into the room.
