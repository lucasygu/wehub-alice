# Alice Project-First Sourcing & Qualification Playbook

Field-tested research workflow for turning noisy public signals into high-conversion B2B outreach targets without burning sender reputation.

---

## 1. Project-First Discovery Order (Never Start With Raw Contact Lists)
Always qualify in this exact order:
1. **Find the Project / Active Trigger:** Regulatory filings, utility interconnection queues, construction permits, public tenders, company press releases, earnings calls, conference speaker agendas, or hiring spikes (e.g., `alice source web` / `alice source search`).
2. **Verify the Concrete Need:** Check whether the primary document confirms actual demand for your offering — and note **which phase** the evidence covers.
   - *Example (On-site Power):* Check target COD date vs utility grid interconnection date. If the site is explicitly grid-connected with backup-only generators, mark **Exclude** with the phase & source date.
3. **Identify the Responsible Company Role:** Prioritize high-leverage roles:
   - **Tier 1 (Multi-Project Multipliers):** EPCs, Owner's Engineers, Engineering Consultants (one right contact covers multiple active bids).
   - **Tier 2 (Ecosystem Connectors):** Specialized advisors, brokers, project financiers, investors.
   - **Tier 3 (Direct Owners / Developers):** Project owners and facility operators with verified active windows.
4. **Find the Decision-Maker & Verify Contact Channel:** Confirm current role (watch out for job changes, retired contacts, and keyword collisions like `Power BI` vs `Power Generation`). Verify email deliverability (`alice outreach verify`) or locate the official vendor registration portal (`alice portal add`).

## 2. Strict A / B / C / Exclude Tiering Rubric
| Tier | Required Evidence | Next Action |
| --- | --- | --- |
| **A — Priority** | Verified site/scope, confirmed company role, primary-source need signal, and an actionable window (RFQ, RFP, upcoming procurement milestone). | Verify email/portal, draft personalized touch #1 with primary `--source-url`. |
| **B — Qualified, Timing TBD** | Verified company & need signal, but procurement schedule or package owner is still unclear. | Keep in pipeline; log exact next document/milestone to watch. |
| **C — Watchlist** | Early signal only (interconnection filing, job posting, company bio match) without confirmed equipment/service need. | Monitor for triggers; do **not** cold-pitch yet. |
| **Exclude** | Confirmed non-fit (wrong tech, already awarded with no next phase, cancelled, or restricted). | Record explicit `excludeReason` + source URL + date so future batches skip them automatically. |

## 3. Multi-Source Tooling Strategy
| Source Category | Best Used For | Guardrail |
| --- | --- | --- |
| **Regulatory / Utility / Public Filings** | Ground-truth project scope, phase dates, and official owners. | Always save primary URL and date. |
| **Conference Speakers & Small Summits** | Finding named practitioners actively working on the problem today. | Verify current role before outreach; distinguish confirmed speakers from unverified attendees. |
| **Job Postings (`TheirStack`)** | Spotting quiet build-outs via specialized hiring (e.g., commissioning engineers, plant operators). | Treat as a **C-tier signal** until verified against an actual project. |
| **Company & Lookalike Databases (`Coresignal`, `Bright Data`, `Clay`)** | Expanding seed companies by role (Owner vs EPC vs Developer) and enriching contacts. | Always group lookalike seeds by **role**, deduplicate against existing targets, and verify email deliverability before sending. |
| **Public Tenders & Vendor Portals** | Structured procurement channels (`ISNetworld`, utility RFPs). | Track via `alice portal add`; never send marketing emails to public-tender contacts outside official procurement rules. |

## 4. Feedback-Driven Learning Loop (`alice outreach feedback`)
Every time the human reviews a prospect batch and marks contacts **Accept**, **Partial**, or **Reject**:
- Record the **exact business reason** (`alice outreach feedback --company ... --decision reject --reason "..." --rule "..."`).
- Alice persists these learned ICP rules in `ledger/icp-feedback.jsonl` and injects them into subsequent research, `alice bob context`, and `alice source` runs so Batch 2 immediately avoids Batch 1's false positives.

## 5. Offline Spreadsheet Compatibility
Some operators prefer reviewing batches in Excel/CSV while automation uses structured ledgers:
- Export anytime with `alice ledger export --out targets.csv`.
- After offline edits (`fit`, `tier`, `excludeReason`, `notes`), merge cleanly back with `alice ledger import targets.csv` — or sync directly to Lark Bitable via `alice ledger sync-lark`.
