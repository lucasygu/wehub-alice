---
name: alice
description: >
  Open-source, harness-agnostic local personal assistant & B2B outreach toolkit with strict
  zero-backend isolation from Bob (bob.push.computer). Includes self-contained OAuth/token
  management, field-tested cold-email/LinkedIn/sourcing playbooks, SPF/DKIM/DMARC deliverability
  checks, CASL/CAN-SPAM/AU Spam Act & pre-NDA/partner-CC linters, same-thread follow-up sequences,
  email verification, vendor portal tracking, ICP feedback memory, CSV/Lark Bitable sync,
  general-purpose B2B export content-hooks & verified LinkedIn drafting, Bob no-match local
  outreach handoffs, bundled CUA Driver computer-use CLI/SDK (@trycua/cua-driver), "Jarvis"
  calendar slots, rate-limited LinkedIn warm outreach, opt-in WeChat search, and Bob bridging.
---

# Alice — Local Personal Assistant, B2B Outreach Engine & Visible Bob Bridge

Alice runs **100% on the user's own computer** with **zero hidden backend calls** to Bob's cloud database. Works in **Claude Code, Codex, Cursor, OpenCode, Gemini, WorkBuddy, Hermes, or Push** via the `alice` CLI (`--json` mode) or `alice install-skill --target workbuddy` / `--dir <custom-path>`.

## Bundled Field Playbooks (Read Before Drafting, Sourcing, or Auditing Quotes!)
Whenever drafting cold emails, warming up LinkedIn prospects, researching targets, or auditing B300/GPU/hardware quotes, follow the bundled playbooks installed alongside this skill:
- **`playbooks/content-hooks.md`**: General-purpose B2B export "Industry News Hook + Verified LinkedIn Draft" workflow (1–2 week triggers, strict primary source/filename verification, 2–3 human-reviewed draft variants, daily 30-min high-reach comment routine, real buyer-signal vs. vanity-view tracking) plus Bob→Alice no-match local handoff guardrails (user's own identity only, draft-only, never auto-enroll cold replies into Bob).
- **`playbooks/compute-deals.md`**: 6 base fields + 5 matching conditions, all-in unit cost comparison (contract + tech/brokerage fees + tax/currency), MOQ split-batch rules (total contract qty vs first-batch qty), 3-stage delivery separation, 7 inspect/POF/payment flows, batch deduplication, zero-U-shield local vault privacy boundary, 3-layer US used GPU seller/listing/lot verification, and power-to-token inference economics (`tokens/MW`, `tokens/$100M`, `$/1M output tokens`).
- **`playbooks/computer-use.md`**: Bundled CUA Driver (`@trycua/cua-driver`) API-first rules, non-focus-stealing background workflow, `private/cua-captures/` screenshot isolation, human approval before Send/Submit, and zero-CAPTCHA guardrail.
- **`playbooks/cold-email.md`**: Single-goal reply craft (50–125 words, plain text, 3–6 word memo subject, verifiable delta opener without over-inferring, yes/no ask + referral escape hatch, engineer-grade accuracy, non-binding wording, locale spelling, Tue–Thu 08:30 local morning timing, Day 3→7→14 same-thread value-add follow-ups, CASL/AU Spam Act/CAN-SPAM compliance, pre-NDA vs post-NDA & clean-thread partner-CC etiquette).
- **`playbooks/linkedin.md`**: Comment-first warm-up (3–5/day on <48h–7d posts), Free (4 notes/mo, 200 chars) vs Premium (300 chars) limits, 21-day pending invite withdrawal, link-free DM #1, same-company multi-channel downgrade rule, zero automation on principal accounts.
- **`playbooks/sourcing.md`**: Project-first discovery (Project → Need Signal → Company Role → Decision-Maker → Public Contact Channel), strict A/B/C/Exclude tiering, EPC/Advisor/Owner leverage order, conference/tender sourcing, and feedback-driven ICP memory.

## Cross-Skill Orchestration Playbook (Intent → Coordinated Pipeline)
Never treat Alice's commands as isolated silos. When a user gives a high-level goal, chain the bundled skills in this exact order:

| User Goal | Coordinated Multi-Skill Chain |
| --- | --- |
| **Bob has no verified match yet (`NO_MATCH_OFFER_ALICE`)** | `alice handoff from-bob --side ... --vertical ... --summary "..." --gap "..."` → runs 100% locally under **user's own identity** (never claiming Bob endorsement) → `alice source web` + `alice outreach draft` / `alice linkedin draft` → pause at `alice approve <ap_id>` (never auto-enroll cold replies into Bob) |
| **Build overseas LinkedIn authority for any B2B export vertical** | `alice content hooks --industry "..." --title "..." --source-url https://... --verified` → `alice content draft --hook <hk_id>` (2–3 Disclosure-Gated drafts for human selection) + daily `alice content comment` → log real buyer procurement questions via `alice content log` & review `alice content status` |
| **Verify US used GPU / hardware sellers without double-counting** | `alice seller add` (Layer 1: deduplicated company) → `alice seller add-listing` (Layer 2: auto-flags out-of-stock, GPU trays/sleds, OEM starting prices & same-merchant config variants) → `alice seller add-lot` (Layer 3: owned vs. source-to-order physical lot & verified release dates) → `alice seller report` → `alice seller draft-enquiry --mode disclosed_rep` |
| **Audit a WeChat / Xiaohongshu hardware quote** | `alice cua snapshot --app WeChat` (captured safely into `private/`) → read specs/price → `alice deal audit ... --save-lead` (check all-in price, MOQ split, duplicate batch) → optionally `--stage-bob` → `alice approve <ap_id>` |
| **Compare 2+ server/GPU quotes** | `alice deal compare --file quotes.json --contract-qty <n>` → flag headline-vs-all-in reversal & duplicate batches → send clarifying questions or stage anonymized Bob brief |
| **Evaluate 100 MW GPU inference economics (`RTX PRO 6000 SE` vs `H100`/`H200`)** | `alice econ compare --mw 100 --util 0.80 --electricity 0.07` (pass `--used-years 2.5` or `--price-h200-used <USD>` for verified quotes) → compare `tokens/MW`, `tokens/$100M` CapEx, owned `$/1M output tokens` & parity rent before committing CapEx |
| **Bob asks for company / buyer verification** | `alice vault list` → `alice vault share-bob` (redacted status + dates only; zero U-shields/bank creds) → `alice approve <ap_id> --wait` |
| **Register on a vendor portal or tender (no API)** | `alice portal add` → `alice cua` background browser (`browser_prepare` / `get_window_state`) + `public/profile.md` + `vault` → pre-fill fields and **pause before Submit** for human review |
| **Warm up a LinkedIn prospect / clean stale invites** | `alice linkedin status` & `withdraw-due` → `alice cua` inspect recent posts/sent invites → `alice linkedin comment\|draft` → `alice approve <ap_id>` |
| **Cold email with no OAuth / SMTP configured** | Run all 4 gates (`email check-dns` → `outreach verify` → `outreach lint` → `outreach draft` → `approve`) → if no email API configured, use `alice cua` to compose into user's open Gmail/Outlook/Lark Mail window and pause before Send |
| **Research JS-heavy site / conference / registry** | Try `alice source web --url ...` first → if JS-walled, fall back to `alice cua` (`browser_cdp` / `get_browser_state`) → record target or `alice lead add` |

## Non-Negotiable Safety Rules

1. **Two-Zone Workspace (`public/` vs. `private/`):**
   - Only read files from `workspace/public/` when drafting messages to **Bob** or external prospects.
   - NEVER pass `workspace/private/` files, NDA client lists, pricing floors, or raw WeChat captures into outward drafts. Alice's Disclosure Gate hard-blocks them.
2. **Human Approval Before Every Outbound Send:**
   - Every `draft` / `followup` / `comment` command creates a pending approval item (`ap_xxxx`). Show the user the exact message preview, recipient, lint findings, warnings, and source URLs, and **wait for explicit user confirmation** before running `alice approve <ap_id>`.
3. **Deliverability & Verification First:**
   - Before any cold-email campaign, run `alice email check-dns` (confirm SPF + DKIM alignment + DMARC) and `alice outreach verify --email <addr>` (Alice hard-blocks `undeliverable` and `risky` emails).
   - For cold outreach citing prospect metrics, capacities, or dates, ALWAYS attach verifiable official `--source-url https://...` links.

## Common Workflows

### 1. First-Time Self-Contained Setup & Auth (Zero External CLIs Required)
```bash
alice setup                                 # Guided interactive onboarding wizard
alice auth status --json                    # Check locally managed tokens (redacted)
alice auth google --credentials <json> --enable-calendar   # Built-in Google PKCE OAuth + auto-refresh
alice auth smtp --preset gmail --user you@example.com --stdin
alice auth calcom --stdin                   # Auto-discovers Cal.com booking URL & eventTypeId
alice auth lark --app-id <id> --stdin       # Self-contained Lark app & user token auto-refresh
alice auth verify --provider zerobounce|neverbounce|hunter|clay --stdin
alice auth source --provider coresignal|theirstack|brightdata|clay --stdin
alice email check-dns                       # Preflight SPF / DKIM / DMARC alignment on sender domain
alice doctor --json
```

### 2. Mode 1 — Talk to Bob on User's Behalf (iMessage / Email)
```bash
alice bob status --json                     # See coalesced recent turns, open Bob questions & pending pitches
alice bob draft --text "We have 50MW gas power capacity in North America for 2028 delivery; looking for verified DC developers (anonymized pitch first, double opt-in)." --json
alice approve <ap_id> --wait --json         # Only after user confirms! Sends & waits for Bob's multi-bubble reply
alice bob reply-pitch --choice direct|desk|decline|question [--text "..."] --json
alice bob wait --timeout 45 --json          # Poll until Bob finishes replying & coalesce bubbles
alice bob sync --json
alice bob history --limit 10 --coalesce --json
```

### 3. Cold Email Outreach (4-Gate Protected + Same-Thread Sequences + Local Timing)
```bash
# 1. Qualify & verify prospect first
alice outreach add-target --company "Acme DC" --contact "Alex Chen" --email "alex@acmedc.example" --tier A --jurisdiction CA --timezone "America/Edmonton" --source-url "https://acmedc.example/projects" --json
alice outreach verify --email "alex@acmedc.example" --json

# 2. Lint & draft (4 gates: Disclosure + Fact-Source + Dedupe/Verification/Stagger + Cold-Email/CASL/NDA/CC Lint)
alice outreach draft \
  --to "alex@acmedc.example" \
  --subject "Site X 2028 power supply" \
  --body "Saw Acme DC's filing expanded Site X from 25 MW to 64 MW..." \
  --source-url "https://acmedc.example/projects" \
  --local-morning \
  --json

# 3. Show preview & warnings -> send/schedule only after confirmation:
alice approve <ap_id> --json

# 4. Manage same-thread Day 3 -> 7 -> 14 follow-ups, replies & auto-opt-outs
alice outreach sync --json
alice outreach followup --due --json
alice outreach followup --id <out_id> --body "One extra data point on lead times..." --json
alice outreach report --days 7 --json
```

### 4. Sourcing, Vendor Portals, Feedback Loop & CSV/Lark Sync
```bash
# Public conference/filing extraction or pluggable provider search (auto-dedupes & applies ICP rejections)
alice source web --url "https://conference.example/speakers" --json
alice source search --provider theirstack --query "gas turbine commissioning" --region CA --json

# Record accept/reject reasoning so future batches get smarter
alice outreach feedback --company "GridOnly Corp" --decision reject --reason "Grid-connected + diesel backup only" --rule "Exclude grid-only sites with diesel backup" --json

# Track vendor portals & public tenders (prevents double-registration & tender-rule violations)
alice portal add --company "Acme DC" --name "ISNetworld" --url "https://isnetworld.com" --kind vendor_portal --status submitted --json
alice portal list --upcoming-days 30 --json

# Two-way offline Excel/CSV review & self-contained Lark Bitable sync
alice ledger export --out targets.csv
alice ledger import targets.csv
alice ledger sync-lark --base-token <tok> --table-id <tbl> --direction push
```

### 5. LinkedIn Warm Outreach (Comment-First, Tier-Aware, 21-Day Invite Hygiene)
```bash
alice linkedin status --json
alice linkedin comment --target "https://www.linkedin.com/feed/update/..." --text "..." --json
alice linkedin draft --action connect_note --target "https://www.linkedin.com/in/example" --company "Acme DC" --text "Hi Alex — ..." --json
alice linkedin withdraw-due --json           # Pending invites older than 21 days
alice linkedin mark --id <li_id> --status accepted|withdrawn --json
```

### 5b. B2B Export Content Hooks, Verified LinkedIn Drafts & Bob No-Match Handoff
General-purpose for ANY B2B cross-border export industry. Enforces primary source/filename verification (never fabricates policy dates or filenames), Disclosure Gate protection, human selection/editing (zero auto-posting), and separates real procurement buyer questions from vanity views/likes.
```bash
# Collect verified 1-2 week industry news hooks & draft 2-3 human-reviewed LinkedIn variants
alice content hooks --industry "Industrial Power Export" --title "..." --source-title "..." --source-url "https://..." --date "2026-12-24" --verified --json
alice content draft --hook <hk_id> --variants 3 --json
alice content comment --post-url "https://www.linkedin.com/feed/update/..." --post-summary "..." --industry "Industrial Power Export" --json
alice content log --id <cd_id> --status published --views 2800 --likes 24 --buyer-question "Can you supply CSA-certified 60Hz units?" --author-role "EPC Procurement" --procurement-related --json
alice content status --json

# Take over locally when Bob has no verified in-network counterparty yet (strictly user's own identity)
alice handoff from-bob --side sell --vertical power --region CA --summary "20MW 60Hz UL/CSA gas power capacity for 2027" --gap "No verified buyer in pool yet" --channel both --json
alice handoff list --json
```

### 6. Local Verification Vault (1+1>2 Bridge to Bob — Zero Auto-Upload)
Store itemized verification status & dates strictly on your machine (`~/.alice/vault.json`, mode `0600`). Alice hard-blocks bank U-shields (U盾), online banking credentials, and raw bank account numbers.
```bash
alice vault add --type business_license --title "Company Entity" --summary "Active Canadian AI DC developer entity" --jurisdiction CA --json
alice vault add --type pof_redacted --title "Q1 Liquidity Check" --summary "Redacted POF reviewed for 32-unit initial tranche" --json
alice vault list --json
alice vault share-bob --json                # Stages redacted status+dates summary -> requires `alice approve <ap_id>`!
```

### 7. Standalone Free Deal Quote Auditor, 3-Layer Seller/Listing/Lot Registry & Lead Tracker (Works Without Bob!)
```bash
# Audit any domestic or cross-border US GPU quote (B300 / H200 / H100 / RTX PRO 6000 SE)
alice deal audit --label "Shenzhen Supermicro A" --model B300 --form-factor server_8gpu --ram-tb 4 --qty 256 --split-allowed false --currency RMB --tax-included --contract-price 2100 --tech-fee 70 --broker-fee 180 --contract-qty 32 --json
alice deal compare --file quotes.json --contract-qty 256 --require-ram-tb 4 --json

# 3-Layer Seller / Listing / Physical-Lot Verification (excludes out-of-stock, GPU trays, OEM starting prices & duplicate merchant variants)
alice seller add --name "Alta Technologies" --website "https://altatechnologies.com" --location "Minneapolis, MN" --role refurbisher --json
alice seller add-listing --seller <slr_id> --model "Dell XE9680 8x H100" --url "https://..." --scope complete_server --condition used_refurbished --stock in_stock --price-usd 260000 --json
alice seller add-lot --seller <slr_id> --model "Dell XE9680 8x H100" --qty 8 --warehouse "Minneapolis, MN" --custody owned --powered yes --json
alice seller report --model H100 --json
alice seller draft-enquiry --seller <slr_id> --model "8-GPU H100 / H200" --mode disclosed_rep --json

# Track WeChat/Xiaohongshu/Lark deal leads with batch deduplication & 48h spot freshness alerts
alice lead add --side sell --channel wechat --contact "Broker Lin" --model B300 --ram-tb 4 --qty 256 --moq 32 --location Shenzhen --price "2340w RMB all-in" --json
alice lead list --json
alice lead stale --hours 48 --json
alice lead followup <lead_id> --note "Confirmed 32-unit split OK; requested OEM warranty proof" --status qualifying --json

# Power-to-Token Inference Economics Calculator (RTX PRO 6000 SE vs Used/New H100 vs H200)
alice econ workloads --json
alice econ compare --mw 100 --pue 1.20 --electricity 0.07 --util 0.80 --json
alice econ compare --mw 50 --workload glm46_fp8_batch --used-years 2.5 --price-h200-used 220000 --json
```

### 8. Bundled CUA Driver Computer Use (`@trycua/cua-driver` Base Tool Dependency)
Alice bundles the native Rust `@trycua/cua-driver` SDK (39 background desktop & browser tools — no focus-stealing required) and optionally installs the standalone `cua-driver` CLI/MCP binary.
- Use for non-focus-stealing desktop/browser inspection, vendor portal lookup, or workflow automation.
- NEVER use CUA to auto-send outbound messages/emails/WeChat texts without explicit user approval, and NEVER solve/bypass CAPTCHAs or login walls.
```bash
alice cua doctor --json                     # Verify bundled native SDK, macOS Accessibility/Screen Recording & CLI
alice cua tools --json                      # List all 39 bundled CUA computer-use & browser tools
alice cua describe get_window_state --json  # Inspect JSON input schema for any tool
alice cua apps --json                       # List running desktop applications
alice cua windows --app "Chrome" --json     # List windows with exact bigint window IDs
alice cua snapshot --app "WeChat" --json    # Capture screenshot safely into private/cua-captures/
alice cua call get_desktop_state '{}' --save-images ~/.alice/workspace/private/cua-captures --json
alice cua call get_window_state '{"pid":1234,"window_id":5678}' --json
alice cua call type_text '{"text":"..."}'   # Mutating UI actions stage into `alice approve <ap_id>` by default!
alice cua mcp-config --json                 # Print MCP server config for Claude/Codex/Cursor/WorkBuddy
alice cua permissions --request             # Trigger macOS Accessibility / Screen Recording permission prompt
alice cua install-cli                       # Optional: install standalone cua-driver CLI/MCP binary
alice cua exec doctor                       # Forward directly to standalone cua-driver CLI if installed
```

### 9. "Jarvis" Calendar Slots, Opt-In WeChat & Mode 2 Local Daemon
```bash
alice calendar slots --days 7 --count 3 --json
alice wechat search --query "H200" --json
alice wechat capture --query "H200" --slug "h200-notes" --json
alice wechat draft --to "Alex" --text "..." --json   # Human paste only; never auto-sends
alice daemon start
```
