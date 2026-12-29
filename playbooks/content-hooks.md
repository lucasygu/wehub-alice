# B2B Export Content Hooks, Verified LinkedIn Drafts & Bob No-Match Handoff Playbook

> **General-purpose across any B2B export / cross-border trade industry** (power & gas generation, liquid cooling, industrial equipment, EV/battery components, medical hardware, AI compute, etc.). Never hardcode a single vertical — feed your real industry, company capability (`public/profile.md`), and verified primary sources.

---

## 1. Core Operating Principle: Human-Reviewed Authority, Never Slop or Auto-Posting

1. **Industry News Hook → Practical Buyer Angle:**
   - Every week, collect **1–2 week fresh industry triggers**: regulatory rulings, executive orders, tariffs, utility/grid filings, trade-show announcements, or respected industry research reports.
   - Connect the news to what **overseas buyers actually run into** (lead time, certification alignment, landed cost, supplier verification, cross-border supply-chain reality) — NOT generic thought-leadership clichés.
2. **Strict Source & Document Verification (Zero Fabricated Filenames or Policy Dates):**
   - Never guess or invent an executive order title, report filename, publication date, or statistic.
   - Always attach a verified public `--source-url https://...` or an existing file inside `workspace/public/` via `--source-file public/...`, plus the exact `--source-title` and `--date YYYY-MM-DD`.
   - If a hook cites a policy/report without a verified primary link or file, Alice marks `sourceVerified: false` and prints loud `[VERIFY BEFORE POSTING]` warnings on every generated draft.
   - **Proposed Rule vs. Effective Rule:** Never write a proposed rule (e.g. DOE / Federal Register draft notice) as if it were an enacted ban. Check exact section citations against the official PDF/Federal Register publication.
   - **Lead With the Concrete Delta & Label Worked Math:** Put the surprising operational number in line 1 (`--metric-delta "Your tenant expects 15 minutes of backup. In our 50 MW example, a grid response leaves just 12."`) and explicitly label hypothetical calculations as `"Illustrative example"` so readers never confuse worked math with a regulatory rule.
3. **2–3 Draft Variants → Human Selection & Polish (Cadence: 2–3 Posts / Week):**
   - Alice generates **2–3 distinct draft angles** (*Operational & Buyer Impact*, *Cross-Border Reality Check*, *Buyer Verification Checklist*).
   - A human reviewer (founder, BD lead, or marketing editor) picks one, edits it in their own voice, verifies every cited link, and publishes manually on LinkedIn. **Alice NEVER auto-posts to a principal LinkedIn account.**
4. **Daily 30-Minute High-Reach Comment Routine:**
   - Spend ~30 minutes/day leaving **3–5 helpful, technical, zero-pitch comments** under fresh (<48h–7d) high-reach posts read by your target overseas buyers.
   - Use `alice content comment --post-url ... --post-summary "..."` to draft concise, link-free comments that invite profile views organically (never drop booking links or "DM me" pitches in comments).
5. **Measure Real Buyer Signals — Separate From Vanity Views:**
   - Likes and peer views can feel good without generating deals.
   - Track outcomes in `alice content log --id <cd_id>` and explicitly flag real procurement/technical questions with `--buyer-question "..." --author-role "..." --procurement-related`.
   - Run `alice content status` weekly: **primary KPI = real procurement-related buyer questions**, while impressions/likes stay explicitly labeled as **secondary vanity reach**.

---

## 2. Exact Command Workflow

```bash
# 1. Log a verified 1-2 week industry news hook
alice content hooks \
  --industry "North America Industrial Power" \
  --title "DOE / Utility Interconnection Queue Reform Shortens Behind-the-Meter Permitting" \
  --source-title "FERC Order / Official Release Title" \
  --source-url "https://www.energy.gov/..." \
  --date "2026-12-24" \
  --angle regulatory \
  --persona "Overseas EPC & Data Center Procurement Leads" \
  --company-angle "UL/CSA-ready 60Hz generator sets and local commissioning support" \
  --verified \
  --json

# 2. Generate 3 human-review LinkedIn draft variants (Disclosure-Gated; never auto-posted)
alice content draft --hook <hk_id> --variants 3 --json

# 3. Draft daily high-reach comments (30 min/day routine, strictly link-free & non-salesy)
alice content comment \
  --post-url "https://www.linkedin.com/feed/update/urn:li:activity:123456" \
  --post-summary "Why turbine lead times are stretching past 36 months in ERCOT" \
  --industry "North America Industrial Power" \
  --angle "factory FAT schedule and local UL/CSA certification gaps" \
  --json

# 4. Log real outcomes (separate real procurement questions from vanity views/likes)
alice content log \
  --id <cd_id> \
  --status published \
  --published-url "https://www.linkedin.com/posts/..." \
  --views 4200 \
  --likes 38 \
  --buyer-question "Do your 60Hz units carry CSA certification for Alberta sites?" \
  --author-role "Director of Procurement, EPC" \
  --procurement-related \
  --json

# 5. Weekly buyer-signal vs vanity-reach review
alice content status --json
```

---

## 3. Bob → Alice "No Match Yet" Local Outreach Handoff Guardrails

When Bob's cloud network has **no verified in-network counterparty yet** (`NO_MATCH_OFFER_ALICE` or `LEADS_UNCONFIRMED`), Bob offers handing the brief to Alice on the user's own computer:

```bash
alice handoff from-bob \
  --side sell \
  --vertical power \
  --region CA,US \
  --summary "20MW 60Hz UL/CSA gas power capacity available for Q3 2027 delivery" \
  --gap "No verified in-network buyer yet" \
  --channel both \
  --json
```

**Three Non-Negotiable Handoff Rules:**
1. **User's Own Identity Only (`identityRule: user_own_identity_only`):** First-touch cold email or LinkedIn drafts MUST go out strictly under the user's own name and company (`public/profile.md`). NEVER imply Bob or WeHub endorses, vouches for, or introduced the prospect.
2. **Human-Reviewed Drafts Only (`humanReviewRequired: true`):** `alice handoff from-bob` stages search queries, draft templates, and next commands locally in `ledger/bob-handoffs.jsonl`. Every actual outreach draft still passes Alice's 4 pre-send gates and pauses for explicit `alice approve <ap_id>`.
3. **Never Auto-Enroll Cold Replies into Bob (`bobEnrollmentRule: never_auto_enroll_cold_replies`):** Cold prospects remain strictly in Alice's local workspace. Only if a counterparty explicitly asks to join Bob's matching network later should the user manually share Bob's public link (`https://bob.push.computer`).
