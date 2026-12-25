# Compute & Hardware Deal Audit Playbook (B300 / B200 / H200 / Ascend 950)

Distilled from 41 real-world WeChat/Xiaohongshu trading conversations, 103 quote screenshots, and 7 contract/LOI documents.

## 1. Zelim's 6 Base Fields (Extract First)
1. **Chip & Form Factor**: e.g. B300 / B200 / H200 / Ascend 950PR / 950DT — bare card vs 8-GPU server vs NVL72 rack. Always check VRAM per GPU (H200 141GB / B200 180GB / B300 288GB) AND system RAM (`3T = 96GB×32` vs `4T = 128GB×32`).
2. **Server Attribution & Condition**: OEM (Supermicro / Dell / Gigabyte) vs certified partner vs whitebox; new vs used.
3. **Supply Role**: direct stock holder vs authorized distributor vs intermediary/broker — and who has authority to lock inventory, confirm final price, and schedule inspection.
4. **Supply Status & Delivery**: spot vs futures; expected delivery date.
5. **Pricing Basis**: per-card vs per-server; whether 3-year OEM warranty is included.
6. **OEM Warranty Proof**: available, unavailable, or pending confirmation.

## 2. Five Matching Conditions Beyond the 6 Base Fields
1. **Who is negotiating**: Buyer use case (`self_use` / `proxy_buying` / `resale`) vs Seller restriction (`endUserOnly`, e.g. Ascend 950PR blocks resellers).
2. **Volume & Split-Batch (拆批)**: Separate buyer's **total contract qty** vs **first-batch delivery qty** vs seller's **available qty / MOQ / split policy**. Example: 256-unit whole-lot seller vs 32-unit buyer is a hard mismatch (`moq_mismatch`); 256-unit total contract with 32-unit first batch is compatible if batched delivery is agreed.
3. **All-In Unit Cost (Never Compare Headline Contract Price Alone!)**:
   - Separate `contractUnitPrice` + `techFee` + `brokerFee` ("小款/居间费") + `currency` (RMB incl. 13% VAT vs HK USD) + `commissionPayer` + `quoteValidUntil`.
   - Real-world reversal: Contract A looked ¥1.96M/server cheaper than Contract B (¥21.00M vs ¥22.96M), but after adding ¥0.70M tech fee + ¥1.80M brokerage fee vs ¥0.44M extra, A's all-in cost (¥23.50M) was actually ¥0.10M MORE expensive than B (¥23.40M).
   - Reject unitless shorthand (`"295U"`, `"695"`, `"2296+44"`) until currency, unit basis, tax, and invoice issuer are confirmed.
4. **Three Delivery Milestones**: Never conflate ① pickup-location notice (e.g. `96h after signing`) with ② power-on stress-test date or ③ actual delivery & title transfer (`货权转移单`).
5. **Seven Inspection / POF / Payment Flows & Test Site**:
   - Clarify order before meeting: inspect-then-POF vs POF-then-inspect vs online video serial check vs mutual deposit vs seller 55% counter-guarantee.
   - Clarify test site: seller-site stress test (pay for passed units) vs buyer-site test (prepay full batch, replace failed units within 7 business days).

## 3. Privacy & Anti-Duplicate Rules
- **Local Vault Redline**: Never store or send bank U-shields (U盾), online banking passwords, corporate seals, or raw unredacted bank statements. Share itemized verification outcomes & dates only (`alice vault share-bob`), always gated by `alice approve`.
- **Inventory Dedupe & Freshness TTL**: Forwarded spot stock degrades fast (batches sell out same day). Deduplicate by batch fingerprint (`MODEL:FORM:RAM:QTY:LOC`) and re-confirm any spot quote older than 48–72 hours before pitching.
