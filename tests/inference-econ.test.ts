import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateInferenceEconomics } from '../src/core/inference-econ.js';

describe('Power-to-Token Inference Economics Calculator', () => {
  it('reproduces the 100 MW baseline (PUE 1.20, 75 MW GPU load), breakeven rents, Llama 70B & GLM-4.6 KPIs, parity rents, and 10.2 kW peak sensitivity', () => {
    const report = evaluateInferenceEconomics({
      powerMw: 100,
      pue: 1.2,
      externalItOverheadPct: 0.1,
      extraInfraCapexPct: 0.15,
      electricityUsdPerKwh: 0.07,
      coloOpsUsdPerItKwMonth: 100,
      utilization: 0.8,
      idlePowerRatio: 0.25,
      depreciationYears: 4,
      budgetUsdMillions: 100,
    });

    expect(report.assumptions.itPowerMw).toBe(83.33);
    expect(report.assumptions.gpuServerPowerMw).toBe(75);
    expect(report.platforms.map((p) => p.platformId)).toEqual([
      'rtx_pro_6000_se',
      'h100_sxm_used',
      'h100_sxm_new',
      'h200_sxm_new',
    ]);

    const byId = Object.fromEntries(report.platforms.map((p) => [p.platformId, p]));

    // Server counts & total CapEx
    expect(byId.rtx_pro_6000_se.serverCount).toBe(10_714);
    expect(byId.rtx_pro_6000_se.gpuCount).toBe(85_712);
    expect(Math.round(byId.rtx_pro_6000_se.totalServerCapexUsd / 10_000) / 100).toBe(1813.34);

    expect(byId.h100_sxm_used.serverCount).toBe(8_823);
    expect(byId.h100_sxm_used.gpuCount).toBe(70_584);
    expect(Math.round(byId.h100_sxm_used.totalServerCapexUsd / 10_000) / 100).toBe(2073.41);
    expect(Math.round(byId.h100_sxm_new.totalServerCapexUsd / 10_000) / 100).toBe(2554.26);
    expect(Math.round(byId.h200_sxm_new.totalServerCapexUsd / 10_000) / 100).toBe(2663.22);

    // Owner breakeven monthly rent & GPU-hour at 80% utilization
    expect(byId.rtx_pro_6000_se.breakevenMonthlyRentAtUtilUsd).toBe(6_548);
    expect(byId.rtx_pro_6000_se.breakevenGpuHourAtUtilUsd).toBe(1.12);
    expect(byId.h100_sxm_used.breakevenMonthlyRentAtUtilUsd).toBe(8_834);
    expect(byId.h100_sxm_used.breakevenGpuHourAtUtilUsd).toBe(1.51);
    expect(byId.h100_sxm_new.breakevenMonthlyRentAtUtilUsd).toBe(10_466);
    expect(byId.h100_sxm_new.breakevenGpuHourAtUtilUsd).toBe(1.79);
    expect(byId.h200_sxm_new.breakevenMonthlyRentAtUtilUsd).toBe(10_836);
    expect(byId.h200_sxm_new.breakevenGpuHourAtUtilUsd).toBe(1.86);

    // HGX 10.2 kW peak provisioning sensitivity
    expect(report.hgxPeakPowerSensitivity.hgxServersAtMaxPower).toBe(7_352);
    expect(report.hgxPeakPowerSensitivity.reductionVsBaselinePct).toBe(16.7);

    // Llama 2 70B Online Serving
    const llama = report.workloads.find((w) => w.workloadId === 'llama2_70b_online')!;
    const llamaById = Object.fromEntries(llama.platforms.map((p) => [p.platformId, p]));
    expect(llamaById.rtx_pro_6000_se.clusterPeakMillionTokensPerSec).toBe(278.63);
    expect(llamaById.h100_sxm_new.clusterPeakMillionTokensPerSec).toBe(269.55);
    expect(llamaById.h200_sxm_new.clusterPeakMillionTokensPerSec).toBe(292.61);
    expect(llamaById.rtx_pro_6000_se.ownedCostPerMillionTokensUsd).toBe(0.096);
    expect(llamaById.h100_sxm_new.ownedCostPerMillionTokensUsd).toBe(0.13);
    expect(llamaById.h200_sxm_new.ownedCostPerMillionTokensUsd).toBe(0.124);
    expect(llama.bestByOwnedCostPerMillionTokens?.platformId).toBe('rtx_pro_6000_se');
    expect(llama.bestByTokensPerBudget?.platformId).toBe('rtx_pro_6000_se');
    expect(llama.rtx6000ParityMonthlyLeaseVsH200Usd).toBe(21_721);

    // GLM-4.6 FP8 Large MoE Long-Context Batch
    const glm46 = report.workloads.find((w) => w.workloadId === 'glm46_fp8_batch')!;
    const glmById = Object.fromEntries(glm46.platforms.map((p) => [p.platformId, p]));
    expect(glmById.rtx_pro_6000_se.clusterPeakMillionTokensPerSec).toBe(8.85);
    expect(glmById.h100_sxm_new.clusterPeakMillionTokensPerSec).toBe(12.5);
    expect(glmById.h200_sxm_new.clusterPeakMillionTokensPerSec).toBe(24.65);
    expect(glm46.bestByTokensPerMw?.platformId).toBe('h200_sxm_new');
    expect(glm46.bestByOwnedCostPerMillionTokens?.platformId).toBe('h200_sxm_new');
    expect(glm46.rtx6000ParityMonthlyLeaseVsH200Usd).toBe(8_188);
  });

  it('supports shorter used-GPU remaining life, caller-supplied verified Used H200 price, and IT-power mode', () => {
    const base = evaluateInferenceEconomics({ powerMw: 100 });
    const stressed = evaluateInferenceEconomics({
      powerMw: 100,
      isItPower: true,
      usedDepreciationYears: 2.5,
      serverPriceOverridesUsd: {
        h200_sxm_used: 220_000,
      },
    });

    // IT power mode skips PUE division -> ~20% more servers
    const baseRtx = base.platforms.find((p) => p.platformId === 'rtx_pro_6000_se')!;
    const itRtx = stressed.platforms.find((p) => p.platformId === 'rtx_pro_6000_se')!;
    expect(itRtx.serverCount).toBe(12_857);
    expect(itRtx.serverCount).toBeGreaterThan(baseRtx.serverCount);

    // Shorter used remaining life raises Used H100 monthly breakeven rent
    const baseUsedH100 = base.platforms.find((p) => p.platformId === 'h100_sxm_used')!;
    const stressUsedH100 = stressed.platforms.find((p) => p.platformId === 'h100_sxm_used')!;
    expect(stressUsedH100.depreciationYears).toBe(2.5);
    expect(stressUsedH100.breakevenMonthlyRentAtUtilUsd).toBeGreaterThan(
      baseUsedH100.breakevenMonthlyRentAtUtilUsd,
    );

    // Caller-supplied Used H200 price activates the 5th platform
    const usedH200 = stressed.platforms.find((p) => p.platformId === 'h200_sxm_used');
    expect(usedH200).toBeDefined();
    expect(usedH200?.serverPriceUsd).toBe(220_000);
  });

  it('executes `alice econ workloads` and `alice econ compare` end-to-end via built CLI', () => {
    const cliPath = path.resolve(process.cwd(), 'dist/cli.js');
    expect(fs.existsSync(cliPath)).toBe(true);

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-econ-cli-'));
    try {
      const wlRaw = execFileSync(
        process.execPath,
        [cliPath, '--workspace', tmpWs, 'econ', 'workloads', '--json'],
        { encoding: 'utf8' },
      );
      const wlJson = JSON.parse(wlRaw) as { ok: boolean; count: number };
      expect(wlJson.ok).toBe(true);
      expect(wlJson.count).toBe(5);

      const cmpRaw = execFileSync(
        process.execPath,
        [
          cliPath,
          '--workspace',
          tmpWs,
          'econ',
          'compare',
          '--mw',
          '50',
          '--workload',
          'llama2_70b_online',
          '--price-h200-used',
          '215000',
          '--used-years',
          '3',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      const cmpJson = JSON.parse(cmpRaw) as {
        ok: boolean;
        report: {
          assumptions: { powerMw: number; usedDepreciationYears: number };
          platforms: Array<{ platformId: string; serverCount: number }>;
          workloads: Array<{ workloadId: string }>;
        };
      };
      expect(cmpJson.ok).toBe(true);
      expect(cmpJson.report.assumptions.powerMw).toBe(50);
      expect(cmpJson.report.assumptions.usedDepreciationYears).toBe(3);
      expect(cmpJson.report.platforms.some((p) => p.platformId === 'h200_sxm_used')).toBe(true);
      expect(cmpJson.report.workloads).toHaveLength(1);
      expect(cmpJson.report.workloads[0].workloadId).toBe('llama2_70b_online');
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});
