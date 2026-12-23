# Alice LinkedIn Warm-Outreach Playbook

Human-first, ban-safe LinkedIn operating rules for B2B principals and BD teams. Works alongside `alice linkedin status`, `alice linkedin comment`, `alice linkedin draft`, and `alice linkedin withdraw-due`.

---

## 1. Non-Negotiable Account Safety Rules
- **Never run scraping or click-automation on a principal's personal LinkedIn account.** LinkedIn aggressively restricts accounts with abnormal profile-view rates, unauthorized extensions, or pending-invite buildup.
- **Human-gated execution:** Alice drafts, rate-limits, checks disclosure/compliance, and tracks quotas locally; the human reviews and posts manually (or uses an explicitly authorized personal bridge).
- **Quiet hours & pacing:** Respect daytime working hours in the account's timezone, daily caps, weekly invite caps (`<=100/week`, ideal `<=15–20/workday`), and natural spacing between actions.

## 2. Warm-Up Sequence (Highest Acceptance & Reply Rates)
Do not cold-connect blindly when you can warm the path first:
1. **Profile as landing page:** Before adding strangers, make sure headline, About, Featured items, and company page clearly communicate what you deliver (no vague slogans, no unverified capacity promises).
2. **Comment first:** Follow target decision-makers and industry voices. Leave **3–5 substantive comments/day** on posts published within the last **48 hours to 7 days** (add a concrete number or operational insight; never write generic *"Great post!"*).
3. **Connect 2–7 days later:** Send a short, specific connection note referencing their project or post — zero sales pitch, zero links.
   - **Account tier awareness:** Free LinkedIn accounts cap personalized connection notes at roughly **3–5 per month** (200 chars max). LinkedIn Premium removes the monthly note cap and allows **300 chars**. Set `linkedin.accountTier` in `policy.yaml` so Alice enforces the right limit.
4. **Withdraw stale invites after 21 days:** Run `alice linkedin withdraw-due` weekly and withdraw unanswered invitations older than 21 days to avoid LinkedIn's pending-invite restriction.

## 3. First DM Rules (Zero-Pitch & Legally Compliant)
- **Timing:** Send DM #1 within **1–3 days** after acceptance (or the day after they engage with your post/comment).
- **Goal:** Start a peer conversation or earn a 20-minute call — not dump a brochure.
- **No links, no pricing, no attachments in DM #1:** Both Canada's CASL and Australia's Spam Act treat LinkedIn direct messages as electronic commercial messages. Keep DM #1 relevant to their role, identify who you are, omit promotional links/prices until they respond, and give an easy opt-out in follow-ups.
- **Follow-up:** Wait 5–7 days, send **at most one** value-add follow-up with a single market data point and a polite exit line.

## 4. Same-Company Multi-Channel Coordination
- Check Alice's unified ledger (`targets.jsonl`, `outreach.jsonl`, `portals.jsonl`) before drafting:
  - If a more senior or directly responsible colleague at the same company is already engaged by email or vendor portal, send only a **light non-pitch connection note** (never duplicate a sales pitch to the same team).
  - Never have two teammates send connection requests to the exact same person.

## 5. Content-to-Outreach Flywheel
- **Three content value pillars:**
  1. **News value:** Fresh market event with concrete operational implications.
  2. **Analytical value:** Original calculation, map, or lead-time breakdown practitioners haven't calculated themselves.
  3. **Commercial value:** Practical buyer checklist or timeline back-calculation showing why early decisions matter.
- **Distribution hygiene:** Keep external links out of the main post body (put citations in the graphic or first comment); avoid engagement-bait endings (*"What do you think?"*); stay online for the first 60 minutes after posting to reply to real comments.
- **Warm lead handoff:** When a prospect asks about pricing, timing, or specs in public comments, answer briefly and move to DM/email — log the lead immediately in Alice's target ledger.
