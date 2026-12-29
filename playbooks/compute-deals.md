# Compute & Hardware Deal Audit Playbook (B300 / B200 / H200 / Ascend 950)

Distilled from 41 real-world WeChat/Xiaohongshu trading conversations, 103 quote screenshots, and 7 contract/LOI documents.

## 1. The 6 Base Fields (Extract First)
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

## 4. US Used GPU Servers & Cross-Border Hardware Verification (H100 / H200 / RTX PRO 6000 SE)
When researching overseas used/refurbished 8-GPU servers (e.g. Dell PowerEdge XE9680, Supermicro SYS-821GE, HGX/DGX H100/H200, RTX PRO 6000 Server Edition):
1. **Separate 3 Objects (`alice seller add` → `add-listing` → `add-lot`):**
   - **Company/Seller:** Deduplicate by domain/legal entity. Never equate stated team years or historical volume with current on-hand stock.
   - **Product Listing:** Record exact model, deliverable scope (`complete_server` vs `gpu_tray_sled` vs `bare_card`), condition (`new` / `new_surplus` / `used_refurbished`), stock status, price basis (`firm` / `indicative` / `starting_price`), and missing specs (`unconfirmed`, never copied across pages).
   - **Physical Lot:** Track warehouse city/state, physical custody (`owned` vs `consigned` vs `source_to_order`), powered-for-testing status, and lot-level inspection/release dates. Never mistake generic store `"ships in 1–2 business days"` policies for a physical GPU lot delivery date.
2. **Never Average Apples-and-Oranges (`alice seller report`):**
   - Exclude out-of-stock / zero-inventory pages, GPU trays/sleds lacking host CPUs/RAM/chassis, and OEM new starting prices from used complete-server averages.
   - Deduplicate multiple config pages from the same merchant so one seller never gets double weight.
3. **Disclosed Representative & Compliance Discipline (`alice seller draft-enquiry`):**
   - Without a signed buyer mandate, explicitly state **no authority to bind a buyer, place an order, or receive funds** (`--mode disclosed_rep`).
   - Separate commercial sourcing from export-control & end-use review: deploying US-origin advanced GPUs outside China (e.g., Southeast Asia) does NOT automatically clear US BIS end-use/parent rules. Confirm legal buyer entity, ultimate parent, site, and counsel clearance before any binding offer.
4. **Pre-Funding Evidence & Independent Powered Inspection:**
   - Verify chain of title / lien release / custodian release + live timestamped video with buyer-selected phrase & serials before funding escrow.
   - Require powered diagnostics (**NVIDIA DCGM**, **NVLink/NVSwitch**, **8-GPU NCCL all-reduce**, BMC/ECC/Xid logs) and clear escrow holdback vs. DOA window (aligning FCA vs. EXW loading responsibility).

## 5. Power-to-Token Inference Economics (`alice econ compare`)
Never compare GPU platforms by GPU sticker price or datasheet TFLOPS alone. On a fixed data center power envelope (e.g. `100 MW` gross, `PUE 1.20`, `10%` non-GPU IT overhead → `75 MW` net GPU load), evaluate every compute deal across **3 investment KPIs**:
1. **Deliverable Qualified Tokens/sec per MW (`tokens/MW`):** Accounts for chassis power density (`7.0 kW` RTX PRO 6000 SE → `10,714` servers vs. `8.5 kW` HGX H100/H200 → `8,823` servers, or `7,352` servers if provisioned to `10.2 kW` DGX peak power).
2. **Effective Token Capacity per `$100M` All-In CapEx (`tokens/$100M`):** Includes `+15%` external networking/optics/storage CapEx and billable utilization (default `80%`).
3. **Lifecycle Cost per 1M Output Tokens (`$/1M`):** Owner breakeven rent (straight-line depreciation + `$100/IT-kW-mo` colo/ops + `$0.07/kWh` power at 25% idle draw, divided by utilization) compared against 1-year cloud lease and on-demand rates, plus the RTX PRO 6000 SE parity monthly lease threshold vs. H200.

**Workload Decision Split (Verified Benchmarks):**
- **Quantized 70B single-GPU online serving (MLPerf Server):** RTX PRO 6000 SE belongs on the shortlist — lowest owned `$/1M` output tokens (`~$0.096` vs. `$0.130` new H100 / `$0.124` new H200) and highest `tokens/$100M` CapEx, while cutting 100 MW server CapEx by `~$741M` vs. new H100 (`~$260M` vs. used H100). Verify FP4 task accuracy on real buyer data before procurement.
- **Long-context large MoE (GLM-4.6 FP8 / Qwen3-Coder 480B, 8K/8K) & multi-node pretraining:** Prioritize **HGX H200 SXM** (`141 GB` HBM3e + `900 GB/s` NVLink/NVSwitch delivers `~2x–2.8x` cluster tokens/MW and lowest owned `$/1M` tokens).
- **Used hardware guardrails:** Never fabricate an unverified used H200 price — pass `--price-h200-used <USD>` only when backed by a verified complete-server quote, and stress-test remaining economic life with `--used-years 2.5` or `3`. Before committing CapEx, measure real wall-plug rack power + qualified output tokens/s on identical customer prompts and latency SLAs.
