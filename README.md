# Alice (`@wehub/alice`)

**Open-source, harness-agnostic local personal assistant & B2B outreach toolkit** with strict **zero-backend isolation** from [Bob](https://bob.push.computer).

Alice runs **100% locally on your own computer**. It represents **you** inside your own iMessage DM with Bob (`+14155947399`), manages its own credentials locally (`~/.alice/secrets.json`, mode `0600` — **zero external CLIs required**), and plugs into **Claude Code, Codex, Cursor, Antigravity/Gemini, WorkBuddy, OpenCode, or Push** via a single `SKILL.md` + `playbooks/` + `alice` CLI (or `alice install-skill --dir <custom-path>` for any custom host).

---

## 5-Minute Setup Guide (Fresh Mac / Teammate Onboarding)

### Prerequisites
- **Node.js 22+** (`node -v` — install via `brew install node@22` or `nvm install 22`)
- **macOS Messages.app** signed in to iMessage (for talking to Bob in your own DM; Linux/Windows users can use the Email rail)
- `pnpm` or `npm` (the installer supports both automatically)

---

### Step 1: Clone & One-Command Install

**macOS / Linux:**
```bash
git clone https://github.com/lucasygu/wehub-alice.git
cd wehub-alice
./scripts/install.sh
```

**Windows (PowerShell — Works with WorkBuddy, Claude Code, Codex, Cursor):**
```powershell
git clone https://github.com/lucasygu/wehub-alice.git
cd wehub-alice
npm install
npm run build
node .\bin\alice.js install-skill --target workbuddy
node .\bin\alice.js setup
```
*(Bundled `@trycua/cua-driver` automatically pulls native Windows x64/ARM64 binaries with zero Visual C++ Redistributable install needed.)*

What `./scripts/install.sh` does automatically:
1. Checks Node 22+, installs dependencies (`pnpm` or `npm`) — including the bundled **`@trycua/cua-driver`** Rust computer-use SDK (macOS/Linux/Windows) — and builds `dist/`.
2. Links `~/.local/bin/alice` onto your `PATH` (and tells you the exact shell export line if `~/.local/bin` isn't in `PATH` yet).
3. Installs `SKILL.md` + all 6 field playbooks (`content-hooks.md`, `compute-deals.md`, `computer-use.md`, `cold-email.md`, `linkedin.md`, `sourcing.md`) into Claude Code, Codex, Cursor, Gemini/Antigravity, Agents, and WorkBuddy (`~/.workbuddy/skills/alice/`).
4. Installs the optional standalone **`cua-driver`** Rust CLI / MCP binary (and disables its telemetry automatically; skip with `--no-cua-cli`).
5. Launches the interactive `alice setup` wizard.

*(Prefer to run setup later? Pass `./scripts/install.sh --no-setup`.)*

---

### Step 2: Run `alice setup` (Interactive Onboarding)
The wizard sets up your local workspace (`~/.alice/workspace/`) without needing any pre-installed external CLIs:
- **Profile & Mandate:** Your name, role, company, email, timezone, physical mailing address (for CASL/CAN-SPAM compliance), primary outreach jurisdiction (`US | CA | AU | EU`), and a one-sentence active mandate saved into `public/profile.md` and `public/mandates.md`.
- **Two-Zone Context Boundary:**
  - `~/.alice/workspace/public/` — Outward-safe bio, capabilities, standing mandates, and learned ICP rules. Only `public/` may feed messages to Bob or prospects.
  - `~/.alice/workspace/private/` — NDA client lists, pricing floors, raw call notes, and WeChat captures. **Hard-blocked** from ever leaving your machine.
- **Bob Rail:** Defaults to macOS iMessage (`+14155947399`) on Mac, or Email (`bob@push.computer`) elsewhere.
- **Optional Tools:** Connect Email, Calendar, LinkedIn human-gated drafts (`free` vs `premium` tier), and opt-in local WeChat search.

*(Re-running `alice setup` later preserves any manual edits you already made to `public/profile.md` and `public/mandates.md`.)*

---

### Step 3: Grant macOS Permissions (Mac Users — 1–2 Minutes)

| Feature | macOS Permission | How to Grant Once |
| --- | --- | --- |
| **Bob DM Read (`chat.db`)** | **Full Disk Access** | **System Settings → Privacy & Security → Full Disk Access** → enable your terminal/IDE (`Terminal`, `Warp`, `Cursor`, `Push`) and restart it |
| **Bob DM Send (`Messages.app`)** | **Automation → Messages** | Open **Messages.app** (signed in to iMessage), send `"Hi Bob"` to `+14155947399` once, then click **Allow** when `alice doctor imessage` prompts |
| **Bundled CUA Driver (Desktop/Browser)** | **Accessibility** + **Screen Recording** | Run **`cua-driver permissions grant`** once — macOS grants `/Applications/CuaDriver.app`, so **Claude Code, Codex, Cursor, WorkBuddy, and Terminal** all share the same grant automatically! *(If using embedded mode only, grant your terminal app via `alice cua permissions --request`.)* |

Verify both readiness checks:
```bash
alice doctor imessage
alice doctor cua
```
Expected outputs:
- `[OK] imessage: macOS Messages database readable (... messages indexed) & Messages.app Automation ready.`
- `[OK] cua: Bundled @trycua/cua-driver v0.86.0 ready (39 tools, ...).`

---

### Step 4: Connect Your Own Tools (Self-Contained Auth — Pick Only What You Need)
All credentials are stored locally in `~/.alice/secrets.json` (mode `0600`) and auto-refreshed by Alice. Check status anytime with `alice auth status` (redacted, never prints raw keys).

#### A. Email Outreach (Choose 1)
- **Option 1 — Fastest (1 min, Gmail App Password / Outlook / Lark Mail / Fastmail):**
  ```bash
  # For Gmail: create a 16-char App Password at https://myaccount.google.com/apppasswords
  echo "your-app-password" | alice auth smtp --preset gmail --user you@company.com --stdin
  # Also supports presets: outlook | lark | feishu | fastmail | zoho
  ```
- **Option 2 — Full Native Google OAuth (Gmail + Google Calendar with auto-refresh):**
  1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials), enable **Gmail API** + **Google Calendar API**.
  2. Create **OAuth Client ID → Desktop app** and download `client_secret.json`.
  3. Run:
     ```bash
     alice auth google --credentials /path/to/client_secret.json --enable-calendar
     ```
- **Option 3 — Lark Open API (Lark Mail + Lark Bitable Sync + Mode 2 Room):**
  ```bash
  echo "your-lark-app-secret" | alice auth lark --app-id cli_xxx --domain lark --stdin
  ```
- **Check DNS Deliverability Before Cold Emailing:**
  ```bash
  alice email check-dns yourcompany.com
  ```
  Verifies MX, SPF, aligned DKIM, and DMARC so your cold emails don't land in Outlook/M365 spam.

#### B. Calendar Scheduling ("Jarvis" Slots)
- **Cal.com (auto-discovers your username, event type & booking URL):**
  ```bash
  # Create key at https://app.cal.com/settings/developer/api-keys
  echo "cal_live_xxx" | alice auth calcom --stdin
  ```
- **Google Calendar:** Already configured if you ran `alice auth google --enable-calendar`.
- **Offline fallback:** Works out-of-the-box using your `workStartHour` / `workEndHour` in `policy.yaml`.

#### C. Email Verification & Sourcing Providers (Optional)
- Built-in free DNS MX + disposable + PR/media inbox check works with **zero keys**.
- Optional pluggable keys:
  ```bash
  echo "key" | alice auth verify --provider zerobounce|neverbounce|hunter|clay --stdin
  echo "key" | alice auth source --provider coresignal|theirstack|brightdata|clay --stdin
  ```

---

### Step 5: Verify Everything & Talk to Bob Live!
```bash
# 1. Check every connector
alice doctor

# 2. See what Bob currently knows / any open questions from Bob
alice bob status

# 3. Draft your first Disclosure-Gated message to Bob (nothing is sent yet!)
alice bob draft --text "Hey Bob — Alice here representing Alex. Here is my active mandate: ..."

# 4. Review the preview, then approve to send in your iMessage DM & wait for Bob's reply
alice approve <ap_id> --wait
```

You can also just open **Claude Code, Codex, Cursor, or Antigravity** and say:
> *"Check my status with Bob and draft a reply using my public mandate."*
Because `./scripts/install.sh` installed `SKILL.md` + `playbooks/`, your AI agent automatically knows Alice's CLI, safety rules, and cold-email/LinkedIn/sourcing playbooks.

---

## Core Daily Commands

| Workflow | Commands |
| --- | --- |
| **Talk to Bob (Mode 1 DM)** | `alice bob status` · `alice bob draft --text "..."` · `alice approve <ap_id> --wait` · `alice bob reply-pitch --choice direct\|desk\|decline\|question` · `alice bob history --coalesce` |
| **Bob No-Match Local Handoff** | `alice handoff from-bob --side ... --vertical ... --summary "..." [--region CA] [--gap "..."]` (stages draft-only outreach strictly under **your own company identity**; never auto-enrolls cold replies into Bob) · `alice handoff list` |
| **B2B Content Hooks & Buyer Signals** | `alice content hooks --industry "..." --title "..." --source-url https://... --verified` · `alice content draft --hook <hk_id>` (2–3 verified variants for human review) · `alice content comment --post-url ... --post-summary "..."` · `alice content log --id <cd_id> --views ... --buyer-question "..." --procurement-related` · `alice content status` |
| **Local Verification Vault (1+1>2)** | `alice vault add --type business_license\|po_authority\|pof_redacted ...` · `alice vault list` · `alice vault share-bob` (redacted status + dates only; zero U-shields/bank creds) |
| **Hardware Deal Audit & 3-Layer Seller Registry** | `alice deal audit --label ... --text "..." [--save-lead] [--stage-bob]` · `alice deal compare --file quotes.json` · `alice seller add\|add-listing\|add-lot\|report\|draft-enquiry` (separates Company vs Listing vs Physical Lot; excludes out-of-stock/trays/OEM starting prices) · `alice lead add\|list\|stale\|followup` |
| **Power-to-Token Inference Economics** | `alice econ workloads` · `alice econ compare [--mw 100 --pue 1.2 --electricity 0.07 --util 0.80 --used-years 3 --price-h200-used <USD>]` (evaluates `tokens/MW`, `tokens/$100M` CapEx, owned `$/1M output tokens` & parity monthly rent across RTX PRO 6000 SE, Used/New H100 & H200) |
| **Bundled CUA Computer Use (39 Tools)** | `alice cua doctor` · `alice cua tools` · `alice cua apps` · `alice cua windows --app WeChat` · `alice cua snapshot --app WeChat` · `alice cua call <tool> '<json>'` (mutating actions stage into `alice approve`) · `alice cua mcp-config` |
| **Cold Email (4-Gate Protected)** | `alice email check-dns` · `alice outreach add-target ...` · `alice outreach verify --email ...` · `alice outreach lint ...` · `alice outreach draft ... --local-morning` · `alice outreach followup --due` · `alice outreach sync` · `alice outreach report` |
| **Sourcing, Portals & Feedback** | `alice source web --url ...` · `alice source search --provider theirstack --query ...` · `alice portal add ...` · `alice outreach feedback --company ... --decision reject --reason "..." --rule "..."` |
| **Offline Excel / Lark Sync** | `alice ledger export --out targets.csv` · `alice ledger import targets.csv` · `alice ledger sync-lark --base-token ... --table-id ... --direction push\|pull` |
| **LinkedIn Warm Outreach** | `alice linkedin status` · `alice linkedin comment --target ... --text "..."` · `alice linkedin draft --action connect_note\|dm ...` · `alice linkedin withdraw-due` · `alice linkedin mark --id ... --status accepted\|withdrawn` |
| **Calendar & Opt-In WeChat** | `alice calendar slots --days 7 --count 3` · `alice wechat search --query "..."` · `alice wechat capture --query "..." --slug "..."` |
| **Mode 2 Daemon (Optional)** | `alice daemon start` (loopback console `http://127.0.0.1:4242` + cron + 3-way room) · `alice daemon install-plist` (macOS background service) |

---

## Architecture Principles

1. **Zero Backend Coupling to Bob:** Alice never connects to Bob's Postgres/Supabase database or internal APIs. Every byte shared with Bob travels strictly over **visible, human-approved messages** in your own DM thread or Email.
2. **Two-Zone Local Context (`public/` vs. `private/`):** `private/` files, NDA terms (`private/nda-terms.txt`), pricing floors, and raw credentials are hard-blocked by the Disclosure Gate.
3. **Four Deterministic Pre-Send Gates + Bundled Field Playbooks:**
   - **Disclosure Gate** (private-zone, NDA canary, secret scan, zero third-party emails in Bob messages)
   - **Fact-With-Source Gate** (numeric/date claims in cold outreach require verifiable `https://` `--source-url`)
   - **Dedupe, Verification & Multi-Channel Gate** (cooldowns, opt-outs, hard-block on `undeliverable`/`risky`/excluded targets, company staggering, portal/LinkedIn awareness)
   - **Cold-Email Quality, Compliance & Pre-NDA/Partner-CC Linter** (word count, memo subject, anti-cliché, CASL/CAN-SPAM/AU Spam Act, pre-NDA pricing lock, clean-thread partner-CC guard)
   - Followed by mandatory **Human Approval (`alice approve <ap_id>`)**.
4. **Zero Push Dependency:** Runs standalone anywhere on Node 22+; an optional `gateway:push` bridge activates only if explicitly enabled.

---

## Troubleshooting

- **`alice: command not found`:** Add `~/.local/bin` to your shell `PATH`:
  `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`
- **`Cannot read ~/Library/Messages/chat.db`:** Enable **Full Disk Access** for your terminal/IDE in **System Settings → Privacy & Security → Full Disk Access** and restart the terminal.
- **`Messages.app Automation probe failed`:** Open **Messages.app**, verify iMessage is signed in, and allow Automation in **System Settings → Privacy & Security → Automation**.
- **Cold emails landing in Outlook spam:** Run `alice email check-dns <your-domain>`. Missing DKIM alignment or brand-new lookalike domains trigger Outlook spam filters — add SPF + 2048-bit aligned DKIM + DMARC first, or use a properly authenticated subdomain of an aged company domain.
- **LinkedIn `Free connect-note cap reached`:** Free LinkedIn accounts cap personalized invites (~4/month, 200 chars). If you have LinkedIn Premium, set `linkedin.accountTier: premium` in `~/.alice/workspace/policy.yaml`.
- **CUA permissions missing after switching from Terminal to Cursor/WorkBuddy:** Install `/Applications/CuaDriver.app` via `alice cua install-cli` and run `cua-driver permissions grant` once — with `cua.mode: auto` (default), all IDEs and WorkBuddy share `CuaDriver.app`'s grant.
- **CUA `screen_locked` or blank screenshot:** Wake and unlock the Mac before running `alice cua snapshot` or UI actions. Browser automation (`browser_prepare`) defaults to a clean isolated browser; attaching to an existing logged-in browser profile always requires explicit user authorization.

---

## Testing & Verification

```bash
pnpm typecheck
pnpm build
pnpm test
```

Includes `tests/isolation.test.ts` which statically verifies zero imports from Bob's `src/` or database layer.
