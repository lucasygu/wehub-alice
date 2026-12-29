export type GpuPlatformId =
  | 'rtx_pro_6000_se'
  | 'h100_sxm_used'
  | 'h100_sxm_new'
  | 'h200_sxm_new'
  | 'h200_sxm_used';

export type InferenceWorkloadId =
  | 'llama2_70b_online'
  | 'gpt_oss_120b_online'
  | 'glm45_air_batch'
  | 'qwen3_coder_480b_batch'
  | 'glm46_fp8_batch';

export interface GpuPlatformSpec {
  id: GpuPlatformId;
  label: string;
  family: '6000_se' | 'h100' | 'h200';
  condition: 'new' | 'used';
  gpusPerServer: number;
  vramGbPerGpu: number;
  serverVramGb: number;
  dense16BitServerPflops: number;
  defaultServerPowerKw: number;
  maxRatedServerPowerKw: number;
  defaultServerPriceUsd: number | null;
  defaultOneYearLeaseMonthUsd: number | null;
  defaultOnDemandServerHourUsd: number | null;
  priceSourceNote: string;
}

export interface InferenceWorkloadSpec {
  id: InferenceWorkloadId;
  label: string;
  category: 'online_latency_bound' | 'long_context_batch';
  precisionNote: string;
  sourceNote: string;
  /** Output tokens/sec per 8-GPU server by platform family (null if no comparable published result). */
  outputTokensPerSecPerServer: Record<'6000_se' | 'h100' | 'h200', number | null>;
}

export interface InferenceEconomicsInput {
  /** Facility gross power (MW) unless isItPower=true. Default: 100 MW. */
  powerMw?: number;
  /** If true, powerMw is IT load directly (skip dividing by PUE). Default: false. */
  isItPower?: boolean;
  /** Data center Power Usage Effectiveness. Default: 1.20. */
  pue?: number;
  /** Fraction of IT power used by switches/storage/mgmt outside GPU servers. Default: 0.10. */
  externalItOverheadPct?: number;
  /** Extra CapEx fraction for switches, optics & shared storage on top of server price. Default: 0.15. */
  extraInfraCapexPct?: number;
  /** Electricity cost in USD/kWh. Default: 0.07. */
  electricityUsdPerKwh?: number;
  /** Facility / colo + ops cost per IT kW per month (ex-electricity). Default: 100. */
  coloOpsUsdPerItKwMonth?: number;
  /** Effective leased/billable utilization (0 < u <= 1). Default: 0.80. */
  utilization?: number;
  /** Idle server power as fraction of full load. Default: 0.25. */
  idlePowerRatio?: number;
  /** Straight-line depreciation years for new hardware. Default: 4. */
  depreciationYears?: number;
  /** Remaining economic life years for used hardware (defaults to depreciationYears; set e.g. 2.5 or 3 to stress-test!). */
  usedDepreciationYears?: number;
  /** CapEx budget block in USD millions for KPI #2 ("effective token capacity per $100M"). Default: 100. */
  budgetUsdMillions?: number;
  /** Workload to evaluate, or 'all'. Default: 'all'. */
  workload?: InferenceWorkloadId | 'all';
  /** Optional server power budget overrides (kW). */
  serverPowerKwOverrides?: Partial<Record<'6000_se' | 'h100' | 'h200', number>>;
  /** Optional server purchase price overrides (USD). Pass h200_sxm_used to include used H200! */
  serverPriceOverridesUsd?: Partial<Record<GpuPlatformId, number>>;
}

export interface PlatformPowerAndCapexResult {
  platformId: GpuPlatformId;
  label: string;
  condition: 'new' | 'used';
  serverPowerKw: number;
  serverPriceUsd: number;
  allInServerCapexUsd: number;
  serverCount: number;
  gpuCount: number;
  totalVramPb: number;
  totalDense16BitEflops: number;
  totalServerCapexUsd: number;
  totalAllInCapexUsd: number;
  depreciationYears: number;
  breakevenMonthlyRentAtUtilUsd: number;
  breakevenGpuHourAtUtilUsd: number;
  breakevenMonthlyRentAt100PctUsd: number;
  serversPerBudgetBlockServerOnly: number;
  serversPerBudgetBlockAllIn: number;
}

export interface WorkloadPlatformEconomics {
  platformId: GpuPlatformId;
  label: string;
  outputTokensPerSecPerServer: number | null;
  /** KPI 1a: Full-load cluster output tokens/s (M tokens/s) across the power envelope. */
  clusterPeakMillionTokensPerSec: number | null;
  /** KPI 1b: Peak output M tokens/s per facility MW (divide by facility MW). */
  peakMillionTokensPerSecPerMw: number | null;
  /** KPI 1c: Effective output M tokens/s per facility MW (multiplied by utilization). */
  effectiveMillionTokensPerSecPerMw: number | null;
  /** KPI 2: Effective output M tokens/s per $budgetUsdMillions (all-in CapEx, at utilization). */
  effectiveMillionTokensPerSecPerBudgetBlock: number | null;
  /** KPI 2 (peak): Full-load output M tokens/s per $budgetUsdMillions (server-only CapEx). */
  peakMillionTokensPerSecPerBudgetServerOnly: number | null;
  /** KPI 3a: Owner breakeven lifecycle cost ($ / 1M output tokens) at configured utilization. */
  ownedCostPerMillionTokensUsd: number | null;
  /** KPI 3b: 1-year cloud lease cost ($ / 1M output tokens) at 100% active use. */
  oneYearLeaseCostPerMillionTokensUsd: number | null;
  /** KPI 3c: On-demand cloud cost ($ / 1M output tokens) for active use. */
  onDemandCostPerMillionTokensUsd: number | null;
  /** Relative cluster throughput vs H200 (%) for this workload. */
  relativeThroughputVsH200Pct: number | null;
}

export interface WorkloadComparisonResult {
  workloadId: InferenceWorkloadId;
  label: string;
  category: InferenceWorkloadSpec['category'];
  precisionNote: string;
  sourceNote: string;
  platforms: WorkloadPlatformEconomics[];
  bestByTokensPerMw?: { platformId: GpuPlatformId; label: string; value: number };
  bestByTokensPerBudget?: { platformId: GpuPlatformId; label: string; value: number };
  bestByOwnedCostPerMillionTokens?: { platformId: GpuPlatformId; label: string; value: number };
  rtx6000ParityMonthlyLeaseVsH200Usd: number | null;
}

export interface InferenceEconomicsReport {
  assumptions: {
    powerMw: number;
    isItPower: boolean;
    pue: number;
    itPowerMw: number;
    gpuServerPowerMw: number;
    externalItOverheadPct: number;
    extraInfraCapexPct: number;
    electricityUsdPerKwh: number;
    coloOpsUsdPerItKwMonth: number;
    utilization: number;
    idlePowerRatio: number;
    depreciationYears: number;
    usedDepreciationYears: number;
    budgetUsdMillions: number;
  };
  platforms: PlatformPowerAndCapexResult[];
  hgxPeakPowerSensitivity: {
    hgxMaxPowerKw: number;
    hgxServersAtMaxPower: number;
    reductionVsBaselinePct: number;
  };
  workloads: WorkloadComparisonResult[];
  recommendationSummary: string;
  evidenceBoundaries: string[];
}

export const GPU_PLATFORMS: Record<GpuPlatformId, GpuPlatformSpec> = {
  rtx_pro_6000_se: {
    id: 'rtx_pro_6000_se',
    label: 'RTX PRO 6000 SE (8-GPU)',
    family: '6000_se',
    condition: 'new',
    gpusPerServer: 8,
    vramGbPerGpu: 96,
    serverVramGb: 768,
    dense16BitServerPflops: 3.7424,
    defaultServerPowerKw: 7.0,
    maxRatedServerPowerKw: 7.0,
    defaultServerPriceUsd: 169_250,
    defaultOneYearLeaseMonthUsd: 11_000,
    defaultOnDemandServerHourUsd: 39.2,
    priceSourceNote: 'ASRock Rack 8x 6000 SE Gatewell benchmark ($169,250); NodeX entry configs range $121k-$140k.',
  },
  h100_sxm_used: {
    id: 'h100_sxm_used',
    label: 'H100 SXM Used (8-GPU)',
    family: 'h100',
    condition: 'used',
    gpusPerServer: 8,
    vramGbPerGpu: 80,
    serverVramGb: 640,
    dense16BitServerPflops: 7.916,
    defaultServerPowerKw: 8.5,
    maxRatedServerPowerKw: 10.2,
    defaultServerPriceUsd: 235_000,
    defaultOneYearLeaseMonthUsd: 21_400,
    defaultOnDemandServerHourUsd: 64.56,
    priceSourceNote: 'Tested used Dell XE9680 H100 benchmark ($235,000); verify live US lot availability & remaining life.',
  },
  h100_sxm_new: {
    id: 'h100_sxm_new',
    label: 'H100 SXM New (8-GPU)',
    family: 'h100',
    condition: 'new',
    gpusPerServer: 8,
    vramGbPerGpu: 80,
    serverVramGb: 640,
    dense16BitServerPflops: 7.916,
    defaultServerPowerKw: 8.5,
    maxRatedServerPowerKw: 10.2,
    defaultServerPriceUsd: 289_500,
    defaultOneYearLeaseMonthUsd: 21_400,
    defaultOnDemandServerHourUsd: 64.56,
    priceSourceNote: 'ASRock Rack HGX H100 Gatewell benchmark ($289,500).',
  },
  h200_sxm_new: {
    id: 'h200_sxm_new',
    label: 'H200 SXM New (8-GPU)',
    family: 'h200',
    condition: 'new',
    gpusPerServer: 8,
    vramGbPerGpu: 141,
    serverVramGb: 1128,
    dense16BitServerPflops: 7.916,
    defaultServerPowerKw: 8.5,
    maxRatedServerPowerKw: 10.2,
    defaultServerPriceUsd: 301_850,
    defaultOneYearLeaseMonthUsd: 27_700,
    defaultOnDemandServerHourUsd: 65.12,
    priceSourceNote: 'ASRock Rack HGX H200 Gatewell benchmark ($301,850).',
  },
  h200_sxm_used: {
    id: 'h200_sxm_used',
    label: 'H200 SXM Used (8-GPU)',
    family: 'h200',
    condition: 'used',
    gpusPerServer: 8,
    vramGbPerGpu: 141,
    serverVramGb: 1128,
    dense16BitServerPflops: 7.916,
    defaultServerPowerKw: 8.5,
    maxRatedServerPowerKw: 10.2,
    defaultServerPriceUsd: null, // Unverified in public US lots unless caller supplies a verified quote
    defaultOneYearLeaseMonthUsd: 27_700,
    defaultOnDemandServerHourUsd: 65.12,
    priceSourceNote: 'Requires caller-supplied verified complete-server quote (do not use tray/component or OEM starting prices).',
  },
};

export const INFERENCE_WORKLOADS: Record<InferenceWorkloadId, InferenceWorkloadSpec> = {
  llama2_70b_online: {
    id: 'llama2_70b_online',
    label: 'Llama 2 70B Online Serving (Latency-Bound)',
    category: 'online_latency_bound',
    precisionNote: '6000 SE uses FP4; H100/H200 use FP8 (MLPerf v5.1 Server 99: TTFT <=2s, TPOT <=200ms). Verify FP4 accuracy on buyer workload.',
    sourceNote: 'MLPerf Inference v5.1 Server 99 (HPE 6000 SE / Cisco H100x16/2 / HPE H200).',
    outputTokensPerSecPerServer: {
      '6000_se': 26_005.9,
      h100: 30_550.66,
      h200: 33_164.39,
    },
  },
  gpt_oss_120b_online: {
    id: 'gpt_oss_120b_online',
    label: 'GPT-OSS 120B Online Serving (Latency-Bound)',
    category: 'online_latency_bound',
    precisionNote: '6000 SE FP4 vs H200 MXFP4 (MLPerf v6.0 Server: TTFT <=3s, TPOT <=80ms). No comparable H100 submission.',
    sourceNote: 'MLPerf Inference v6.0 Server (HPE 6000 SE / RedHat 8x H200).',
    outputTokensPerSecPerServer: {
      '6000_se': 14_258.88,
      h100: null,
      h200: 24_103.19,
    },
  },
  glm45_air_batch: {
    id: 'glm45_air_batch',
    label: 'GLM-4.5-Air Long-Context Batch (8K in / 8K out)',
    category: 'long_context_batch',
    precisionNote: 'AWQ 4-bit, 8 independent replicas, output-only throughput recalculated from raw CSV (batch TTFT tens-to-hundreds of seconds).',
    sourceNote: 'CloudRift vLLM 8-GPU benchmarks on GCP G4 / A3 High / A3 Ultra.',
    outputTokensPerSecPerServer: {
      '6000_se': 1_145.35,
      h100: 1_278.01,
      h200: 2_731.66,
    },
  },
  qwen3_coder_480b_batch: {
    id: 'qwen3_coder_480b_batch',
    label: 'Qwen3-Coder 480B Long-Context Batch (8K in / 8K out)',
    category: 'long_context_batch',
    precisionNote: 'AWQ, 2x 4-GPU groups, output-only throughput recalculated from raw CSV.',
    sourceNote: 'CloudRift vLLM 8-GPU benchmarks on GCP G4 / A3 High / A3 Ultra.',
    outputTokensPerSecPerServer: {
      '6000_se': 801.48,
      h100: 1_164.31,
      h200: 2_131.44,
    },
  },
  glm46_fp8_batch: {
    id: 'glm46_fp8_batch',
    label: 'GLM-4.6 FP8 Large MoE Long-Context Batch (8K in / 8K out)',
    category: 'long_context_batch',
    precisionNote: 'FP8 single 8-GPU group; heavily sensitive to NVLink/NVSwitch inter-GPU bandwidth & KV-cache VRAM.',
    sourceNote: 'CloudRift vLLM 8-GPU benchmarks on GCP G4 / A3 High / A3 Ultra.',
    outputTokensPerSecPerServer: {
      '6000_se': 825.83,
      h100: 1_416.88,
      h200: 2_793.77,
    },
  },
};

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function calcBreakevenMonthlyRent(params: {
  serverPriceUsd: number;
  serverPowerKw: number;
  externalItOverheadPct: number;
  extraInfraCapexPct: number;
  depreciationYears: number;
  pue: number;
  electricityUsdPerKwh: number;
  coloOpsUsdPerItKwMonth: number;
  utilization: number;
  idlePowerRatio: number;
}): number {
  const allocatedItKw = params.serverPowerKw / (1 - params.externalItOverheadPct);
  const monthlyDep = (params.serverPriceUsd * (1 + params.extraInfraCapexPct)) / (params.depreciationYears * 12);
  const monthlyColoOps = allocatedItKw * params.coloOpsUsdPerItKwMonth;
  const effectivePowerFactor = params.utilization + params.idlePowerRatio * (1 - params.utilization);
  const monthlyElec = allocatedItKw * params.pue * 730 * params.electricityUsdPerKwh * effectivePowerFactor;
  return (monthlyDep + monthlyColoOps + monthlyElec) / params.utilization;
}

function costPerMillionTokens(hourlyServerUsd: number, outputTokensPerSecPerServer: number): number {
  return (hourlyServerUsd * 1_000_000) / (3_600 * outputTokensPerSecPerServer);
}

/**
 * Deterministic Power-to-Token Inference Economics Calculator.
 * Answers the 3 core AI infrastructure investment KPIs for any power envelope:
 *   1. Deliverable qualified tokens/sec per MW
 *   2. Effective token capacity per $100M CapEx (or custom budget block)
 *   3. Lifecycle cost per 1M output tokens (owned breakeven vs 1-yr lease vs on-demand)
 */
export function evaluateInferenceEconomics(input: InferenceEconomicsInput = {}): InferenceEconomicsReport {
  const powerMw = input.powerMw && input.powerMw > 0 ? input.powerMw : 100;
  const isItPower = Boolean(input.isItPower);
  const pue = input.pue && input.pue >= 1 ? input.pue : 1.2;
  const externalItOverheadPct =
    input.externalItOverheadPct !== undefined && input.externalItOverheadPct >= 0 && input.externalItOverheadPct < 0.5
      ? input.externalItOverheadPct
      : 0.1;
  const extraInfraCapexPct =
    input.extraInfraCapexPct !== undefined && input.extraInfraCapexPct >= 0 ? input.extraInfraCapexPct : 0.15;
  const electricityUsdPerKwh =
    input.electricityUsdPerKwh !== undefined && input.electricityUsdPerKwh >= 0 ? input.electricityUsdPerKwh : 0.07;
  const coloOpsUsdPerItKwMonth =
    input.coloOpsUsdPerItKwMonth !== undefined && input.coloOpsUsdPerItKwMonth >= 0
      ? input.coloOpsUsdPerItKwMonth
      : 100;
  const utilization =
    input.utilization !== undefined && input.utilization > 0 && input.utilization <= 1 ? input.utilization : 0.8;
  const idlePowerRatio =
    input.idlePowerRatio !== undefined && input.idlePowerRatio >= 0 && input.idlePowerRatio <= 1
      ? input.idlePowerRatio
      : 0.25;
  const depreciationYears =
    input.depreciationYears !== undefined && input.depreciationYears > 0 ? input.depreciationYears : 4;
  const usedDepreciationYears =
    input.usedDepreciationYears !== undefined && input.usedDepreciationYears > 0
      ? input.usedDepreciationYears
      : depreciationYears;
  const budgetUsdMillions =
    input.budgetUsdMillions !== undefined && input.budgetUsdMillions > 0 ? input.budgetUsdMillions : 100;
  const budgetUsd = budgetUsdMillions * 1_000_000;

  const itPowerMw = isItPower ? powerMw : powerMw / pue;
  const gpuServerPowerMw = itPowerMw * (1 - externalItOverheadPct);
  const gpuServerPowerKw = gpuServerPowerMw * 1_000;

  const orderedIds: GpuPlatformId[] = [
    'rtx_pro_6000_se',
    'h100_sxm_used',
    'h100_sxm_new',
    'h200_sxm_new',
    'h200_sxm_used',
  ];

  const activePlatforms: PlatformPowerAndCapexResult[] = [];
  for (const id of orderedIds) {
    const spec = GPU_PLATFORMS[id];
    const price = input.serverPriceOverridesUsd?.[id] ?? spec.defaultServerPriceUsd;
    if (price === null || price === undefined || price <= 0) continue;

    const serverPowerKw = input.serverPowerKwOverrides?.[spec.family] ?? spec.defaultServerPowerKw;
    const serverCount = Math.floor(gpuServerPowerKw / serverPowerKw);
    const gpuCount = serverCount * spec.gpusPerServer;
    const totalVramPb = round((serverCount * spec.serverVramGb) / 1_000_000, 2);
    const totalDense16BitEflops = round((serverCount * spec.dense16BitServerPflops) / 1_000, 1);
    const allInServerCapexUsd = Math.round(price * (1 + extraInfraCapexPct));
    const depYrs = spec.condition === 'used' ? usedDepreciationYears : depreciationYears;

    const breakevenAtUtil = calcBreakevenMonthlyRent({
      serverPriceUsd: price,
      serverPowerKw,
      externalItOverheadPct,
      extraInfraCapexPct,
      depreciationYears: depYrs,
      pue,
      electricityUsdPerKwh,
      coloOpsUsdPerItKwMonth,
      utilization,
      idlePowerRatio,
    });
    const breakevenAt100 = calcBreakevenMonthlyRent({
      serverPriceUsd: price,
      serverPowerKw,
      externalItOverheadPct,
      extraInfraCapexPct,
      depreciationYears: depYrs,
      pue,
      electricityUsdPerKwh,
      coloOpsUsdPerItKwMonth,
      utilization: 1,
      idlePowerRatio,
    });

    activePlatforms.push({
      platformId: id,
      label: spec.label,
      condition: spec.condition,
      serverPowerKw,
      serverPriceUsd: price,
      allInServerCapexUsd,
      serverCount,
      gpuCount,
      totalVramPb,
      totalDense16BitEflops,
      totalServerCapexUsd: serverCount * price,
      totalAllInCapexUsd: serverCount * allInServerCapexUsd,
      depreciationYears: depYrs,
      breakevenMonthlyRentAtUtilUsd: Math.round(breakevenAtUtil),
      breakevenGpuHourAtUtilUsd: round(breakevenAtUtil / (730 * spec.gpusPerServer), 2),
      breakevenMonthlyRentAt100PctUsd: Math.round(breakevenAt100),
      serversPerBudgetBlockServerOnly: Math.floor(budgetUsd / price),
      serversPerBudgetBlockAllIn: Math.floor(budgetUsd / allInServerCapexUsd),
    });
  }

  const hgxBaseCount = Math.floor(gpuServerPowerKw / (input.serverPowerKwOverrides?.h200 ?? 8.5));
  const hgxMaxPowerKw = 10.2;
  const hgxServersAtMaxPower = Math.floor(gpuServerPowerKw / hgxMaxPowerKw);
  const hgxPeakPowerSensitivity = {
    hgxMaxPowerKw,
    hgxServersAtMaxPower,
    reductionVsBaselinePct:
      hgxBaseCount > 0 ? round(((hgxBaseCount - hgxServersAtMaxPower) / hgxBaseCount) * 100, 1) : 0,
  };

  const selectedWorkloadIds: InferenceWorkloadId[] =
    !input.workload || input.workload === 'all'
      ? (Object.keys(INFERENCE_WORKLOADS) as InferenceWorkloadId[])
      : [input.workload];

  const workloads: WorkloadComparisonResult[] = [];
  for (const wid of selectedWorkloadIds) {
    const wSpec = INFERENCE_WORKLOADS[wid];
    const h200ServerTps = wSpec.outputTokensPerSecPerServer.h200;
    const h200Platform = activePlatforms.find((p) => p.platformId === 'h200_sxm_new');
    const h200ClusterPeakM =
      h200ServerTps && h200Platform ? (h200Platform.serverCount * h200ServerTps) / 1_000_000 : null;

    const rows: WorkloadPlatformEconomics[] = activePlatforms.map((plat) => {
      const pSpec = GPU_PLATFORMS[plat.platformId];
      const serverTps = wSpec.outputTokensPerSecPerServer[pSpec.family];
      if (!serverTps) {
        return {
          platformId: plat.platformId,
          label: plat.label,
          outputTokensPerSecPerServer: null,
          clusterPeakMillionTokensPerSec: null,
          peakMillionTokensPerSecPerMw: null,
          effectiveMillionTokensPerSecPerMw: null,
          effectiveMillionTokensPerSecPerBudgetBlock: null,
          peakMillionTokensPerSecPerBudgetServerOnly: null,
          ownedCostPerMillionTokensUsd: null,
          oneYearLeaseCostPerMillionTokensUsd: null,
          onDemandCostPerMillionTokensUsd: null,
          relativeThroughputVsH200Pct: null,
        };
      }

      const clusterPeakM = (plat.serverCount * serverTps) / 1_000_000;
      const peakMPerMw = clusterPeakM / powerMw;
      const effectiveMPerMw = peakMPerMw * utilization;
      const effectiveMPerBudget = (plat.serversPerBudgetBlockAllIn * serverTps * utilization) / 1_000_000;
      const peakMPerBudgetServerOnly = (plat.serversPerBudgetBlockServerOnly * serverTps) / 1_000_000;

      const ownedHourly = plat.breakevenMonthlyRentAtUtilUsd / 730;
      const ownedPerM = costPerMillionTokens(ownedHourly, serverTps);
      const leasePerM =
        pSpec.defaultOneYearLeaseMonthUsd !== null
          ? costPerMillionTokens(pSpec.defaultOneYearLeaseMonthUsd / 730, serverTps)
          : null;
      const onDemandPerM =
        pSpec.defaultOnDemandServerHourUsd !== null
          ? costPerMillionTokens(pSpec.defaultOnDemandServerHourUsd, serverTps)
          : null;

      return {
        platformId: plat.platformId,
        label: plat.label,
        outputTokensPerSecPerServer: serverTps,
        clusterPeakMillionTokensPerSec: round(clusterPeakM, 2),
        peakMillionTokensPerSecPerMw: round(peakMPerMw, 3),
        effectiveMillionTokensPerSecPerMw: round(effectiveMPerMw, 3),
        effectiveMillionTokensPerSecPerBudgetBlock: round(effectiveMPerBudget, 3),
        peakMillionTokensPerSecPerBudgetServerOnly: round(peakMPerBudgetServerOnly, 3),
        ownedCostPerMillionTokensUsd: round(ownedPerM, 3),
        oneYearLeaseCostPerMillionTokensUsd: leasePerM !== null ? round(leasePerM, 3) : null,
        onDemandCostPerMillionTokensUsd: onDemandPerM !== null ? round(onDemandPerM, 3) : null,
        relativeThroughputVsH200Pct:
          h200ClusterPeakM && h200ClusterPeakM > 0 ? round((clusterPeakM / h200ClusterPeakM) * 100, 1) : null,
      };
    });

    const withMw = rows.filter((r) => r.effectiveMillionTokensPerSecPerMw !== null);
    const bestMw = [...withMw].sort(
      (a, b) => (b.effectiveMillionTokensPerSecPerMw ?? 0) - (a.effectiveMillionTokensPerSecPerMw ?? 0),
    )[0];

    const withBudget = rows.filter((r) => r.effectiveMillionTokensPerSecPerBudgetBlock !== null);
    const bestBudget = [...withBudget].sort(
      (a, b) => (b.effectiveMillionTokensPerSecPerBudgetBlock ?? 0) - (a.effectiveMillionTokensPerSecPerBudgetBlock ?? 0),
    )[0];

    const withOwned = rows.filter((r) => r.ownedCostPerMillionTokensUsd !== null);
    const bestOwned = [...withOwned].sort(
      (a, b) => (a.ownedCostPerMillionTokensUsd ?? Infinity) - (b.ownedCostPerMillionTokensUsd ?? Infinity),
    )[0];

    const tps6000 = wSpec.outputTokensPerSecPerServer['6000_se'];
    const h200MonthlyLease = GPU_PLATFORMS.h200_sxm_new.defaultOneYearLeaseMonthUsd;
    const rtx6000ParityMonthlyLeaseVsH200Usd =
      tps6000 && h200ServerTps && h200MonthlyLease
        ? Math.round(h200MonthlyLease * (tps6000 / h200ServerTps))
        : null;

    workloads.push({
      workloadId: wid,
      label: wSpec.label,
      category: wSpec.category,
      precisionNote: wSpec.precisionNote,
      sourceNote: wSpec.sourceNote,
      platforms: rows,
      bestByTokensPerMw: bestMw
        ? {
            platformId: bestMw.platformId,
            label: bestMw.label,
            value: bestMw.effectiveMillionTokensPerSecPerMw!,
          }
        : undefined,
      bestByTokensPerBudget: bestBudget
        ? {
            platformId: bestBudget.platformId,
            label: bestBudget.label,
            value: bestBudget.effectiveMillionTokensPerSecPerBudgetBlock!,
          }
        : undefined,
      bestByOwnedCostPerMillionTokens: bestOwned
        ? {
            platformId: bestOwned.platformId,
            label: bestOwned.label,
            value: bestOwned.ownedCostPerMillionTokensUsd!,
          }
        : undefined,
      rtx6000ParityMonthlyLeaseVsH200Usd,
    });
  }

  const rtx = activePlatforms.find((p) => p.platformId === 'rtx_pro_6000_se');
  const h100New = activePlatforms.find((p) => p.platformId === 'h100_sxm_new');
  const h100Used = activePlatforms.find((p) => p.platformId === 'h100_sxm_used');
  const capexSavingsVsNewH100M =
    rtx && h100New ? Math.round((h100New.totalServerCapexUsd - rtx.totalServerCapexUsd) / 1_000_000) : null;
  const capexSavingsVsUsedH100M =
    rtx && h100Used ? Math.round((h100Used.totalServerCapexUsd - rtx.totalServerCapexUsd) / 1_000_000) : null;

  const recommendationSummary = [
    `On a ${powerMw} MW ${isItPower ? 'IT' : `gross (PUE ${pue})`} envelope (${round(gpuServerPowerMw, 2)} MW net for GPU servers):`,
    `- Quantized 70B single-GPU online inference: RTX PRO 6000 SE belongs on the shortlist (lowest owned $/M tokens and highest tokens/$${budgetUsdMillions}M CapEx${capexSavingsVsNewH100M !== null ? `; saves ~$${capexSavingsVsNewH100M}M vs new H100` : ''}${capexSavingsVsUsedH100M !== null ? ` or ~$${capexSavingsVsUsedH100M}M vs used H100` : ''} in server CapEx).`,
    `- Long-context large MoE inference (GLM-4.6 / Qwen3-Coder 480B) or multi-node pretraining: prioritize HGX H200 SXM (NVLink 900 GB/s + 141 GB HBM3e delivers ~2x-2.8x tokens/MW and lowest owned $/M tokens).`,
  ].join(' ');

  return {
    assumptions: {
      powerMw,
      isItPower,
      pue,
      itPowerMw: round(itPowerMw, 2),
      gpuServerPowerMw: round(gpuServerPowerMw, 2),
      externalItOverheadPct,
      extraInfraCapexPct,
      electricityUsdPerKwh,
      coloOpsUsdPerItKwMonth,
      utilization,
      idlePowerRatio,
      depreciationYears,
      usedDepreciationYears,
      budgetUsdMillions,
    },
    platforms: activePlatforms,
    hgxPeakPowerSensitivity,
    workloads,
    recommendationSummary,
    evidenceBoundaries: [
      'No direct 100 MW cluster head-to-head benchmark exists; cluster totals scale published 8-GPU server benchmarks assuming independent replicas.',
      'RTX PRO 6000 SE Llama 2 70B uses FP4 vs H100/H200 FP8 — validate task accuracy on buyer data before procurement.',
      `HGX peak power sensitivity: provisioning ${hgxMaxPowerKw} kW/server (DGX max) instead of ${input.serverPowerKwOverrides?.h200 ?? 8.5} kW reduces HGX server count by ${hgxPeakPowerSensitivity.reductionVsBaselinePct}% (to ${hgxServersAtMaxPower.toLocaleString()} servers).`,
      'Owner breakeven excludes financing, taxes, sales/SG&A, and investor return; shorter remaining economic life on used GPUs raises required rent.',
      'Before committing CapEx, measure real wall-plug rack power + qualified output tokens/s on identical customer prompts and latency SLAs.',
    ],
  };
}
