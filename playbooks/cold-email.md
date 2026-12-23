# Alice Cold Email & B2B Outreach Playbook

Distilled from real-world high-ticket B2B outbound campaigns. Apply these rules whenever drafting or reviewing outbound emails with `alice outreach draft` and `alice outreach followup`.

---

## 1. The Single Job of Cold Email #1
A cold email has **one job**: earn a reply. It does not close the deal, recite company history, or send brochures. Every sentence must quickly answer four questions for a busy decision-maker:
1. **Why me?**
2. **Why now?**
3. **Who are you?**
4. **What is the lowest-friction next step?**

## 2. Format & Structural Rules
- **Length:** **50–125 words** (readable in one phone screen).
- **Plain text only:** Zero attachments, zero embedded decks, zero tracking links in the body. Put your website in the signature only.
- **Subject line:** **3–6 words**, internal-memo tone (e.g., `Site X power supply`, `Q3 turbine delivery window`). Never use exclamation marks, hype adjectives, or fake `Re:` / `Fwd:` prefixes on touch #1.
- **Delta ("Why Now") opener:** Open with one verifiable, recent public **change** (expansion, permit filing, PPA, funding round, tender, or key hire) — **never** *"Hope this finds you well"* or *"We have been following your impressive growth"*.
- **No over-inference:** State the public fact, then ask a question. Never tell the recipient what their internal shortfall or procurement plan is; leave agency with them.
- **One low-friction ask + referral escape hatch:**
  - Prefer a yes/no question (*"Is supply for the added capacity still open?"*) over asking for a 30-minute call on email #1.
  - Always include a graceful referral pointer (*"If someone else on your team leads this, a pointer would be much appreciated."*).

## 3. Engineer-Grade Accuracy & Wording Discipline
- **Re-verify every number on send day** via an official primary URL (`--source-url`). One inaccurate figure destroys credibility with technical buyers.
- **Avoid non-binding over-claims:** Never write *"reserved"*, *"locked"*, or *"guaranteed slots"* unless backed by an executed binding contract. Use precise terms such as *"priority under an LOI"* or *"planned capacity"*.
- **Cut adjectives:** Replace *"leading provider"* with verifiable facts (*"50 MW-class units, 2028 delivery"*).

## 4. Timing, Locale & Cultural Polish
- **Send window:** Schedule for **08:00–09:30 recipient local time, Tuesday–Thursday** (`--local-morning`). Avoid Friday afternoons (low response / office-party hours) and weekends.
- **Regional spelling:** Use Commonwealth spelling (`data centre`, `programme`) for Canada, Australia, and the UK; US spelling (`data center`) for the United States.
- **Name verification:** Double-check titles, honorifics, and surname romanization before sending.

## 5. Multi-Touch Same-Thread Follow-Up Sequence
Most replies come from follow-ups, not email #1:
- **Cadence:** Follow up **3–4 times** in the **same email thread** (`alice outreach followup`), stretching intervals: **Day 3 → Day 7 → Day 14**.
- **Net-new value every touch:** Each follow-up must add a concrete new data point, sharper question, or alternate angle. **Never** write *"just bumping this up"* or *"circling back"*.
- **Clean breakup:** On the final touch, state clearly: *"If this isn't on your agenda, just let me know and I won't follow up again."* After 2–3 unanswered follow-ups, mark status `paused` until a new public trigger occurs.

## 6. Deliverability & DNS Hygiene
- **Check DNS before sending:** Run `alice email check-dns <domain>` and verify **SPF + DKIM + DMARC** all pass with domain alignment (DKIM must sign with your own domain, not a generic host fallback).
- **Domain reputation:** Brand-new lookalike domains frequently land in Outlook/M365 spam even when SPF/DKIM pass. Prefer an aged primary domain or a properly authenticated subdomain (`connect.<company-domain>`) warmed up gradually.
- **Verify addresses first:** Run `alice outreach verify --email <addr>` before sending. Never send to `undeliverable` or `risky` addresses.
- **Do not trust raw open rates:** Apple Mail Privacy Protection, Gmail image proxies, and sender self-opens inflate open counts. Optimize for **human reply rate** and **qualified conversations**.

## 7. Legal Compliance (CASL / AU Spam Act / CAN-SPAM)
- **Public-source provenance (CA / AU strict):** In Canada (CASL) and Australia (Spam Act), implied consent requires the business email to be **conspicuously published** by the recipient (company site, filing, exchange announcement) without a no-solicitation notice, AND the message must directly relate to their official role. Do not email guessed addresses in strict jurisdictions.
- **Mandatory footer:** Include sender name, company, physical mailing address, contact info, and a working plain-text opt-out (*`Reply "unsubscribe" and we will remove you within 5 business days.`*).
- **5-business-day opt-out SLA:** Immediately mark opted-out recipients `opted_out` so Alice hard-blocks any future outreach.
- **Never pitch restricted channels:** Public tenders/RFPs must go through the official procurement contact only. Never send sales pitches to PR / media contacts.

## 8. Pre-NDA, Post-NDA & Partner-CC Thread Etiquette
- **Pre-NDA boundary:** Share only concise, public capability overviews. Budget pricing, reference designs, and confidential terms wait until a **countersigned mutual NDA** is on file (`ndaStatus: executed`).
- **Partner / OEM CC rule:**
  1. Pre-clear exact wording and the partner's exact English title privately first.
  2. Frame the intro as a low-pressure business opportunity (often *"no reply required unless you'd like to add anything"*).
  3. **Start a brand-new email thread** when CC'ing a partner — NEVER reply-all onto an older thread containing NDA markups, pricing discussions, or draft phrasing the partner shouldn't see.
  4. Keep NDA exchanges and technical follow-up questions in a separate thread without the partner CC'd.

## 9. Multi-Person Same-Company Coordination
- Never blast identical templates to multiple people at the same company at once.
- Stagger touches across days and tailor each angle to the recipient's role (e.g., engineering vs procurement vs executive).
- Before sending an email, check whether your team already engaged that company via LinkedIn or submitted a vendor registration portal (`alice portal list`).
