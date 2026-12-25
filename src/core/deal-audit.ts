export interface DealQuoteInput {
  label: string;
  rawText?: string;
  gpuModel?: string;
  formFactor?: 'card' | 'server_8gpu' | 'rack_nvl72' | 'bare_metal_cluster' | 'api_relay';
  serverAttribution?: 'oem' | 'certified_partner' | 'whitebox';
  hardwareCondition?: 'new' | 'used' | 'refurbished';
  supplyRole?: 'direct_holder' | 'authorized_distro' | 'broker';
  supplyStatus?: 'spot' | 'futures';
  expectedDeliveryDate?: string;
  pricingBasis?: 'per_card' | 'per_server' | 'per_rack';
  includesWarranty?: boolean;
  oemWarrantyProof?: 'available' | 'unavailable' | 'pending';
  systemMemoryTb?: number;
  availableQty?: number;
  minOrderQty?: number;
  splitAllowed?: boolean;
  endUserOnly?: boolean;
  currency?: 'RMB' | 'USD' | 'EUR' | 'CAD' | 'AUD';
  unitScale?: 'wan' | 'unit'; // 万元 vs 元/USD
  taxIncluded?: boolean;
  contractUnitPrice?: number;
  techFee?: number;
  brokerFee?: number;
  otherFee?: number;
  commissionPayer?: 'buyer' | 'seller' | 'split' | 'unknown';
  quoteValidUntil?: string;
  pickupNoticeHours?: number;
  tradeFlowOrder?:
    | 'inspect_then_pof'
    | 'pof_then_inspect'
    | 'online_mutual_verify'
    | 'deposit_escrow'
    | 'sign_then_notify_pickup'
    | 'full_prepay_batched'
    | 'seller_counter_guarantee';
  testLocation?: 'seller_site_pay_passed' | 'buyer_site_prepay_replace';
  stockLocation?: string;
  lastVerifiedAt?: string;
}

export interface BuyerRequirement {
  contractQty?: number;
  firstBatchQty?: number;
  buyerUseCase?: 'self_use' | 'proxy_buying' | 'resale';
  requiredSystemMemoryTb?: number;
  maxAllInUnitPrice?: number;
  currency?: 'RMB' | 'USD' | 'EUR' | 'CAD' | 'AUD';
}

export interface DealRiskFlag {
  code:
    | 'missing_currency_or_unit'
    | 'unverified_extra_fees'
    | 'ram_or_spec_ambiguity'
    | 'moq_split_mismatch'
    | 'end_user_only_mismatch'
    | 'delivery_milestone_confusion'
    | 'payment_before_test_risk'
    | 'stale_or_unverified_stock'
    | 'missing_warranty_proof';
  severity: 'high' | 'medium';
  message: string;
}

export interface DealAuditReport {
  label: string;
  normalized: DealQuoteInput;
  allInUnitPrice?: number;
  extraFeeTotal: number;
  batchFingerprint?: string;
  missingBaseFields: string[];
  risks: DealRiskFlag[];
  clarifyingQuestions: string[];
  verdict: 'pass' | 'needs_clarification' | 'mismatch';
}

export interface DealComparisonResult {
  reports: DealAuditReport[];
  rankedByAllInPrice: Array<{
    label: string;
    currency: string;
    contractUnitPrice?: number;
    extraFeeTotal: number;
    allInUnitPrice?: number;
    verdict: DealAuditReport['verdict'];
  }>;
  crossQuoteWarnings: string[];
  priceReversalAlert?: string;
}

/**
 * Parses common Chinese/English compute quote shorthand (WeChat/Lark forwards) into structured fields
 * while preserving explicit caller overrides.
 */
export function parseRawDealQuote(input: DealQuoteInput): DealQuoteInput {
  const out: DealQuoteInput = { ...input };
  const text = (input.rawText ?? '').trim();
  if (!text) return out;
  const lower = text.toLowerCase();

  if (!out.gpuModel) {
    const m = text.match(/\b(gb300|b300|gb200|b200|h200|h100|950pr|950dt|910c)\b/i);
    if (m) out.gpuModel = m[1].toUpperCase();
  }
  if (!out.formFactor) {
    if (/八卡|8卡|8-?gpu|整机|超微|戴尔|技嘉|supermicro|dell|gigabyte/i.test(lower)) {
      out.formFactor = 'server_8gpu';
    } else if (/nvl72|整柜|机柜/i.test(lower)) {
      out.formFactor = 'rack_nvl72';
    } else if (/裸卡|单卡/i.test(lower)) {
      out.formFactor = 'card';
    }
  }
  if (out.systemMemoryTb === undefined) {
    if (/4\s*t(?:b)?(?:内存)?|128\s*gb\s*[×x*]\s*32|b300\/4t/i.test(lower)) out.systemMemoryTb = 4;
    else if (/3\s*t(?:b)?(?:内存)?|96\s*gb\s*[×x*]\s*32|b300\/3t/i.test(lower)) out.systemMemoryTb = 3;
  }
  if (!out.supplyStatus) {
    if (/现货|\bspot\b/i.test(lower)) out.supplyStatus = 'spot';
    else if (/期货|远期|\bfutures?\b/i.test(lower)) out.supplyStatus = 'futures';
  }
  if (!out.supplyRole) {
    if (/货主|直出|direct\s*holder/i.test(lower)) out.supplyRole = 'direct_holder';
    else if (/授权经销|原厂|代理/i.test(lower)) out.supplyRole = 'authorized_distro';
    else if (/居间|中间人|中介|broker/i.test(lower)) out.supplyRole = 'broker';
  }
  if (out.availableQty === undefined) {
    const qm = text.match(/(\d{1,5})\s*台/);
    if (qm) out.availableQty = Number(qm[1]);
  }
  if (out.minOrderQty === undefined) {
    const mm = text.match(/(?:起订(?:量)?|moq)\s*[:：]?\s*(\d{1,5})|(\d{1,5})\s*台起/i);
    if (mm) out.minOrderQty = Number(mm[1] ?? mm[2]);
  }
  if (out.splitAllowed === undefined) {
    if (/整批|不拆卖|不可拆|no[- ]?split/i.test(lower)) out.splitAllowed = false;
    else if (/可拆卖|允许拆|一台起|1台起/i.test(lower)) out.splitAllowed = true;
  }
  if (out.endUserOnly === undefined && /限终端|仅限最终用户|end[- ]?user/i.test(lower)) {
    out.endUserOnly = true;
  }
  if (out.taxIncluded === undefined && /含(?:13%?)?税|含增值税/i.test(lower)) {
    out.taxIncluded = true;
  }
  if (!out.currency) {
    if (/美元|\busd\b|\$\s*\d/i.test(lower)) out.currency = 'USD';
    else if (/人民币|万元|\brmb\b|\bcny\b|¥|￥/i.test(lower)) out.currency = 'RMB';
  }
  if (out.pickupNoticeHours === undefined) {
    const hm = text.match(/(\d{1,3})\s*(?:小时|h)\s*内?通知提货/i);
    if (hm) out.pickupNoticeHours = Number(hm[1]);
  }
  if (!out.tradeFlowOrder) {
    if (/先付全款.*分批|先付全款/i.test(lower)) out.tradeFlowOrder = 'full_prepay_batched';
    else if (/反保函/i.test(lower)) out.tradeFlowOrder = 'seller_counter_guarantee';
    else if (/仓外验资|先验资/i.test(lower)) out.tradeFlowOrder = 'pof_then_inspect';
    else if (/先看实物|先看货/i.test(lower)) out.tradeFlowOrder = 'inspect_then_pof';
    else if (/通知提货地点|96\s*小时/i.test(lower)) out.tradeFlowOrder = 'sign_then_notify_pickup';
  }
  if (!out.testLocation) {
    if (/买方场地测试|提货后.*工作日.*更换/i.test(lower)) {
      out.testLocation = 'buyer_site_prepay_replace';
    } else if (/卖方场地测试|高负荷.*测试.*付款/i.test(lower)) {
      out.testLocation = 'seller_site_pay_passed';
    }
  }

  // Parse additive fee shorthand like "2100 + 70 + 180" or "2296+44" if prices not explicitly passed
  if (out.contractUnitPrice === undefined) {
    const plusChain = text.match(/(\d{3,5}(?:\.\d+)?)\s*[+＋]\s*(\d{1,4}(?:\.\d+)?)(?:\s*[+＋]\s*(\d{1,4}(?:\.\d+)?))?/);
    if (plusChain) {
      out.contractUnitPrice = Number(plusChain[1]);
      if (out.techFee === undefined && plusChain[2]) out.techFee = Number(plusChain[2]);
      if (out.brokerFee === undefined && plusChain[3]) out.brokerFee = Number(plusChain[3]);
    }
  }

  return out;
}

export function buildDealBatchFingerprint(q: DealQuoteInput): string | undefined {
  if (!q.gpuModel || !q.availableQty) return undefined;
  const model = q.gpuModel.trim().toUpperCase().replace(/\/[34]T$/i, '');
  const form = q.formFactor ?? 'server_8gpu';
  const mem = q.systemMemoryTb ? `${q.systemMemoryTb}T` : 'anyT';
  const loc = (q.stockLocation ?? 'GLB').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 12);
  return `${model}:${form}:${mem}:${q.availableQty}:${loc}`;
}

/**
 * Audits a single compute/GPU quote against Zelim's 6 base fields + 5 matching conditions
 * and flags real-world B300/H200 trading traps from Jiakang's 41-case market survey.
 */
export function auditDealQuote(
  rawInput: DealQuoteInput,
  buyerReq?: BuyerRequirement,
  now = new Date(),
): DealAuditReport {
  const q = parseRawDealQuote(rawInput);
  const risks: DealRiskFlag[] = [];
  const questions: string[] = [];

  // Zelim's 6 base fields check
  const missingBaseFields: string[] = [];
  if (!q.gpuModel || !q.formFactor) missingBaseFields.push('01 芯片型号与交付形态 (GPU model & form factor)');
  if (!q.serverAttribution || !q.hardwareCondition) missingBaseFields.push('02 整机属性与新旧 (OEM/partner/whitebox & new/used)');
  if (!q.supplyRole) missingBaseFields.push('03 供给方角色 (货主/授权经销/居间人)');
  if (!q.supplyStatus) missingBaseFields.push('04 供货状态与预计交期 (现货/期货 & 交付日)');
  if (!q.pricingBasis || q.includesWarranty === undefined) missingBaseFields.push('05 报价口径与维保 (按卡/按台 & 是否含维保)');
  if (!q.oemWarrantyProof || q.oemWarrantyProof === 'pending') missingBaseFields.push('06 原厂质保凭证 (能提供/不能提供/待确认)');

  const extraFeeTotal = Number(((q.techFee ?? 0) + (q.brokerFee ?? 0) + (q.otherFee ?? 0)).toFixed(4));
  const allInUnitPrice =
    q.contractUnitPrice !== undefined
      ? Number((q.contractUnitPrice + extraFeeTotal).toFixed(4))
      : undefined;

  // Risk 1: Ambiguous shorthand currency/unit (e.g. "295U", "695", missing currency)
  const hasAmbiguousShorthand = Boolean(
    q.rawText &&
      (/\b\d{2,4}\s*u\b/i.test(q.rawText) ||
        (!q.currency && /报价\s*["“]?\d{3,4}["”]?(?!\s*(?:[+＋]|万|美元|rmb|usd))/i.test(q.rawText))),
  );
  if (!q.currency || hasAmbiguousShorthand) {
    risks.push({
      code: 'missing_currency_or_unit',
      severity: 'high',
      message: '报价缺少明确币种或计价单位（如“295U”“695”未写明万元人民币/美元及是否含税），比价和验资金额均无法确认。',
    });
    questions.push('请确认单价币种（RMB 含13%税 vs USD 境外）、计价单位（按台还是按卡）及最终到手总价。');
  }

  // Risk 2: Unverified extra fees (tech fee / brokerage / "小款")
  if (extraFeeTotal > 0 && (!q.commissionPayer || q.commissionPayer === 'unknown')) {
    risks.push({
      code: 'unverified_extra_fees',
      severity: 'high',
      message: `合同价外另有附加费 ${extraFeeTotal}（技术费/居间费/小款），未明确计费单位（按台还是按单）、收款主体、发票与承担方。`,
    });
    questions.push('请书面明确合同价之外所有技术费/居间费的计费单位（按台/按整单）、收款方、是否开票及承担方。');
  }

  // Risk 3: 3T vs 4T system RAM or spec ambiguity
  if (q.formFactor === 'server_8gpu' && q.systemMemoryTb === undefined) {
    risks.push({
      code: 'ram_or_spec_ambiguity',
      severity: 'medium',
      message: '八卡整机未标明系统内存规格（3T = 96GB×32 vs 4T = 128GB×32 相差 1,024GB），无法直接比价。',
    });
    questions.push('请提供本批实装配置单，确认系统内存为 3T 还是 4T、硬盘及网卡配置。');
  }
  if (
    buyerReq?.requiredSystemMemoryTb &&
    q.systemMemoryTb &&
    q.systemMemoryTb < buyerReq.requiredSystemMemoryTb
  ) {
    risks.push({
      code: 'ram_or_spec_ambiguity',
      severity: 'high',
      message: `配置不匹配：买方要求 ${buyerReq.requiredSystemMemoryTb}T 系统内存，本批报价仅 ${q.systemMemoryTb}T。`,
    });
  }

  // Risk 4: Split-batch / MOQ hard mismatch
  let hardMismatch = false;
  const effectiveMoq = q.minOrderQty ?? (q.splitAllowed === false ? q.availableQty : undefined);
  if (buyerReq?.contractQty && effectiveMoq && buyerReq.contractQty < effectiveMoq) {
    hardMismatch = true;
    risks.push({
      code: 'moq_split_mismatch',
      severity: 'high',
      message: `拆批不匹配：卖方起订量/整批要求 ${effectiveMoq} 台，而买方本次仅签约 ${buyerReq.contractQty} 台（不推荐继续推进，除非确认可拆卖）。`,
    });
    questions.push(`确认卖方是否接受 ${buyerReq.contractQty} 台单独签约，或必须整批 ${effectiveMoq} 台签约分批提货？`);
  } else if (buyerReq?.contractQty && q.availableQty && q.splitAllowed === undefined && q.minOrderQty === undefined && buyerReq.contractQty < q.availableQty) {
    questions.push(`库存 ${q.availableQty} 台、买方拟签 ${buyerReq.contractQty} 台：请先确认最低起订量及是否允许拆批。`);
  }

  // Risk 5: End-user-only vs resale
  if (q.endUserOnly && buyerReq?.buyerUseCase === 'resale') {
    hardMismatch = true;
    risks.push({
      code: 'end_user_only_mismatch',
      severity: 'high',
      message: '渠道冲突：该货源明确限最终用户（不支持转售），与买方转售用途不匹配。',
    });
  }

  // Risk 6: 3-stage delivery confusion (pickup notice ≠ power-on test ≠ delivery)
  if (q.pickupNoticeHours || q.tradeFlowOrder === 'sign_then_notify_pickup') {
    risks.push({
      code: 'delivery_milestone_confusion',
      severity: 'medium',
      message: `注意交期口径：${q.pickupNoticeHours ?? 96} 小时通常仅指签约后“通知提货地点”，不等同于可上电验机或首批交付日期。`,
    });
    questions.push('请分开确认三个时间节点：① 通知提货点时间 ② 可上电高负荷压测时间 ③ 首批实际交付与货权转移日期。');
  }

  // Risk 7: Payment before power-on test / full prepay
  if (q.tradeFlowOrder === 'full_prepay_batched' || q.testLocation === 'buyer_site_prepay_replace') {
    risks.push({
      code: 'payment_before_test_risk',
      severity: 'high',
      message: '资金敞口较高：涉及“先付全款再分批交货”或“先付款后在买方场地测试换机”，签约前必须明确逾期退款期限、违约赔付与换货周期。',
    });
    questions.push('请明确未交付或测试不合格设备的更换周期、逾期退款金额/日期以及保证金退还条件。');
  }

  // Risk 8: Stale spot stock (>72h) or unverified broker claim
  if (q.supplyStatus === 'spot') {
    if (!q.lastVerifiedAt) {
      risks.push({
        code: 'stale_or_unverified_stock',
        severity: 'medium',
        message: '现货未标注最近一次库存核实时间（热门批次可能当天售罄），转发或比价前需先向有权锁货方复核余量。',
      });
      questions.push('请确认本批当前剩余可售量、谁有权锁货安排验机，以及报价有效期。');
    } else {
      const ts = Date.parse(q.lastVerifiedAt);
      if (Number.isFinite(ts) && now.getTime() - ts > 72 * 3_600_000) {
        risks.push({
          code: 'stale_or_unverified_stock',
          severity: 'high',
          message: `现货信息已过期（上次核实 ${q.lastVerifiedAt.slice(0, 10)}，超过 72 小时），不可按有效现货直接推进。`,
        });
      }
    }
  }

  // Risk 9: Missing OEM warranty proof
  if (q.oemWarrantyProof === 'unavailable') {
    risks.push({
      code: 'missing_warranty_proof',
      severity: 'medium',
      message: '卖方无法提供原厂质保凭证，三年维保及售后风险需折算进总成本。',
    });
  }

  const verdict: DealAuditReport['verdict'] = hardMismatch
    ? 'mismatch'
    : risks.some((r) => r.severity === 'high') || missingBaseFields.length >= 3
      ? 'needs_clarification'
      : 'pass';

  return {
    label: q.label,
    normalized: q,
    allInUnitPrice,
    extraFeeTotal,
    batchFingerprint: buildDealBatchFingerprint(q),
    missingBaseFields,
    risks,
    clarifyingQuestions: [...new Set(questions)],
    verdict,
  };
}

/**
 * Compares 2+ quotes on an apples-to-apples ALL-IN unit cost basis.
 * Automatically detects the classic "lower contract headline, higher all-in cost" reversal!
 */
export function compareDealQuotes(
  quotes: DealQuoteInput[],
  buyerReq?: BuyerRequirement,
  now = new Date(),
): DealComparisonResult {
  const reports = quotes.map((q) => auditDealQuote(q, buyerReq, now));
  const crossQuoteWarnings: string[] = [];

  // Check currency / tax / RAM / duplicate batch alignment
  const currencies = new Set(reports.map((r) => r.normalized.currency).filter(Boolean));
  if (currencies.size > 1) {
    crossQuoteWarnings.push(
      `混合币种警告（${[...currencies].join(' vs ')}）：境外 USD 报价与境内含 13% 增值税 RMB 报价不可直接按数字排序，需先统一税费与运输口径。`,
    );
  }
  const rams = new Set(reports.map((r) => r.normalized.systemMemoryTb).filter(Boolean));
  if (rams.size > 1) {
    crossQuoteWarnings.push(
      `内存配置不一致（${[...rams].map((t) => `${t}T`).join(' vs ')}）：请先对齐系统内存再比单价。`,
    );
  }
  const fps = new Map<string, string[]>();
  for (const r of reports) {
    if (r.batchFingerprint) {
      const arr = fps.get(r.batchFingerprint) ?? [];
      arr.push(r.label);
      fps.set(r.batchFingerprint, arr);
    }
  }
  for (const [fp, labels] of fps.entries()) {
    if (labels.length > 1) {
      crossQuoteWarnings.push(
        `疑似同一批现货重复转发（批次指纹 ${fp}，出现在：${labels.join('、')}）：不可将库存数量直接相加！`,
      );
    }
  }

  const rankedByAllInPrice = reports
    .map((r) => ({
      label: r.label,
      currency: r.normalized.currency ?? 'UNKNOWN',
      contractUnitPrice: r.normalized.contractUnitPrice,
      extraFeeTotal: r.extraFeeTotal,
      allInUnitPrice: r.allInUnitPrice,
      verdict: r.verdict,
    }))
    .sort((a, b) => (a.allInUnitPrice ?? Infinity) - (b.allInUnitPrice ?? Infinity));

  // Detect headline-vs-all-in reversal among same-currency quotes
  let priceReversalAlert: string | undefined;
  const comparable = rankedByAllInPrice.filter(
    (x) => x.contractUnitPrice !== undefined && x.allInUnitPrice !== undefined && x.currency !== 'UNKNOWN',
  );
  if (comparable.length >= 2 && currencies.size === 1) {
    const cheapestAllIn = comparable[0];
    const cheapestContract = [...comparable].sort(
      (a, b) => (a.contractUnitPrice ?? Infinity) - (b.contractUnitPrice ?? Infinity),
    )[0];
    if (
      cheapestContract.label !== cheapestAllIn.label &&
      cheapestContract.allInUnitPrice! > cheapestAllIn.allInUnitPrice!
    ) {
      const contractDiff = Number(
        (cheapestAllIn.contractUnitPrice! - cheapestContract.contractUnitPrice!).toFixed(2),
      );
      const allInDiff = Number(
        (cheapestContract.allInUnitPrice! - cheapestAllIn.allInUnitPrice!).toFixed(2),
      );
      priceReversalAlert = `比价反转提醒：「${cheapestContract.label}」合同单价表面比「${cheapestAllIn.label}」低 ${contractDiff}，但计入附加费后综合到手价反而高 ${allInDiff}（${cheapestContract.allInUnitPrice} vs ${cheapestAllIn.allInUnitPrice} ${cheapestAllIn.currency}）！`;
    }
  }

  return {
    reports,
    rankedByAllInPrice,
    crossQuoteWarnings,
    priceReversalAlert,
  };
}
