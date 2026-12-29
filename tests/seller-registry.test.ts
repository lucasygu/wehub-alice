import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPolicy, resolveAlicePaths } from '../src/config.js';
import { addContentHook, generateContentDrafts } from '../src/core/content-hooks.js';
import { auditDealQuote } from '../src/core/deal-audit.js';
import {
  addPhysicalLot,
  addSeller,
  addSellerListing,
  buildSellerVerificationReport,
  draftSellerEnquiry,
} from '../src/core/seller-registry.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function makeTempWorkspace() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-seller-reg-'));
  tempDirs.push(rootDir);
  const paths = resolveAlicePaths(rootDir);
  initWorkspace(paths);
  fs.writeFileSync(
    path.join(paths.publicDir, 'profile.md'),
    `# Public Profile\n- Name: Alex Chen\n- Role: Sourcing Lead\n- Company: NorthStar Hardware Advisory\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(paths.privateDir, 'nda-terms.txt'), 'Secret-Buyer-Delta\n', 'utf8');
  const policy = loadPolicy(paths);
  return { rootDir, paths, policy };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('3-Layer Seller / Listing / Physical-Lot Verification Registry (Dec 29 Discipline)', () => {
  it('reproduces the 4-listing / 3-merchant H100 & H200 tray/OEM traps without fabricating a cross-merchant average', () => {
    const { paths, policy } = makeTempWorkspace();

    // Layer 1: 3 distinct merchants + duplicate domain deduplication
    const spd = addSeller(paths, {
      name: 'ServerPartDeals',
      website: 'https://serverpartdeals.com',
      email: 'sales@serverpartdeals.com',
      location: 'Florida, US',
      role: 'refurbisher',
    });
    const no1 = addSeller(paths, {
      name: 'Network Outlet',
      website: 'https://networkoutlet.com',
      email: 'questions@networkoutlet.com',
      location: 'Atlanta, GA',
      role: 'refurbisher',
    });
    const noDup = addSeller(paths, {
      name: 'Network Outlet Inc.',
      website: 'https://www.networkoutlet.com',
    });
    expect(noDup.deduplicated).toBe(true);
    expect(noDup.seller.id).toBe(no1.seller.id);

    const cn = addSeller(paths, {
      name: 'Cloud Ninjas LLC',
      website: 'https://cloudninjas.com',
      email: 'sales@cloudninjas.com',
      location: 'Houston, TX',
      role: 'refurbisher',
    });
    const ecs = addSeller(paths, {
      name: 'Express Computer Systems',
      website: 'https://expresscomputersystems.com',
      role: 'refurbisher',
    });
    const smci = addSeller(paths, {
      name: 'Supermicro US Store',
      website: 'https://store.supermicro.com',
      role: 'oem',
    });

    // Layer 2: 4 H100 XE9680 pages -> 2 out of stock, 2 variants from the SAME merchant
    const lSpd = addSellerListing(paths, {
      sellerId: spd.seller.id,
      model: 'Dell XE9680 8x H100 80GB',
      deliverableScope: 'complete_server',
      condition: 'used_refurbished',
      stockStatus: 'out_of_stock',
      priceUsd: 180_000,
      listingUrl: 'https://serverpartdeals.com/xe9680-h100',
    });
    expect(lSpd.comparableForUsedCompleteAvg).toBe(false);
    expect(lSpd.exclusionReasons[0]).toMatch(/out_of_stock_excluded/);

    const lNoStd = addSellerListing(paths, {
      sellerId: no1.seller.id,
      model: 'Dell XE9680 8x H100 80GB',
      deliverableScope: 'complete_server',
      condition: 'used_refurbished',
      stockStatus: 'in_stock',
      priceUsd: 260_000,
      specsSummary: '2048GB RAM, 1x ConnectX-7',
      listingUrl: 'https://networkoutlet.com/xe9680-std',
    });
    expect(lNoStd.comparableForUsedCompleteAvg).toBe(true);

    const lNoNet = addSellerListing(paths, {
      sellerId: no1.seller.id,
      model: 'Dell XE9680 8x H100 80GB',
      deliverableScope: 'complete_server',
      condition: 'used_refurbished',
      stockStatus: 'in_stock',
      priceUsd: 269_000,
      specsSummary: '8x ConnectX-7',
      listingUrl: 'https://networkoutlet.com/xe9680-net',
    });
    expect(lNoNet.sameMerchantVariantWarning).toMatch(/Same merchant.*Network Outlet/);

    const lCn = addSellerListing(paths, {
      sellerId: cn.seller.id,
      model: 'Dell XE9680 8x H100 80GB',
      deliverableScope: 'complete_server',
      condition: 'used_refurbished',
      stockStatus: 'out_of_stock',
      priceUsd: 375_000,
      listingUrl: 'https://cloudninjas.com/xe9680-h100',
    });
    expect(lCn.comparableForUsedCompleteAvg).toBe(false);

    // H100 report: must refuse to average across 1 distinct seller!
    const h100Report = buildSellerVerificationReport(paths, { model: 'H100' });
    expect(h100Report.totals.distinctComparableSellers).toBe(1);
    expect(h100Report.totals.excludedListings).toBe(2);
    expect(h100Report.comparableAverageUsd).toBeNull();
    expect(h100Report.comparableAverageNote).toMatch(/Insufficient cross-merchant sample/);
    expect(h100Report.sameMerchantVariantWarnings).toHaveLength(1);

    // H200: GPU tray/sled + OEM starting price both excluded!
    const lEcs = addSellerListing(paths, {
      sellerId: ecs.seller.id,
      model: '8x H200 141GB Liquid-Cooled Tray',
      deliverableScope: 'gpu_tray_sled',
      condition: 'used_refurbished',
      stockStatus: 'quote_only',
      listingUrl: 'https://expresscomputersystems.com/h200-tray',
    });
    const lSmci = addSellerListing(paths, {
      sellerId: smci.seller.id,
      model: 'Supermicro SYS-821GE-TNHR 8x H200',
      deliverableScope: 'complete_server',
      condition: 'new',
      stockStatus: 'in_stock',
      priceUsd: 339_668,
      priceBasis: 'starting_price',
      listingUrl: 'https://store.supermicro.com/sys-821ge',
    });
    expect(lEcs.comparableForUsedCompleteAvg).toBe(false);
    expect(lSmci.comparableForUsedCompleteAvg).toBe(false);

    const h200Report = buildSellerVerificationReport(paths, { model: 'H200' });
    expect(h200Report.totals.distinctComparableSellers).toBe(0);
    expect(h200Report.comparableAverageUsd).toBeNull();

    // Layer 3: Physical Lot keeps unverified dates explicitly "unconfirmed"
    const lot = addPhysicalLot(paths, {
      sellerId: no1.seller.id,
      listingId: lNoStd.id,
      model: 'Dell XE9680 8x H100 80GB',
      warehouseLocation: 'Atlanta, GA',
      custody: 'unknown',
    });
    expect(lot.earliestInspectionDate).toBe('unconfirmed');
    expect(lot.earliestReleaseDate).toBe('unconfirmed');

    // Disclosed representative enquiry includes non-binding / no-authority notice and passes Disclosure Gate
    const repDraft = draftSellerEnquiry(paths, policy, {
      sellerId: no1.seller.id,
      model: '8-GPU H100',
      mode: 'disclosed_rep',
    });
    expect(repDraft.disclosurePassed).toBe(true);
    expect(repDraft.body).toContain('do not currently have authority to bind a buyer');
    expect(repDraft.body).toContain('DCGM / NCCL');

    // Disclosure Gate hard-blocks NDA canary in enquiry model/location
    expect(() =>
      draftSellerEnquiry(paths, policy, {
        sellerId: no1.seller.id,
        model: '8-GPU H100 for Secret-Buyer-Delta',
        mode: 'direct_buyer',
      }),
    ).toThrow(/Disclosure Gate blocked/i);
  });

  it('catches US used GPU traps in deal-audit and proposed-rule + metric-delta checks in content-hooks', () => {
    const { paths, policy } = makeTempWorkspace();

    const audit = auditDealQuote({
      label: 'Used H200 Tray Page',
      rawText:
        'Refurbished 8x H200 GPU tray compatible with XE9680L, out of stock, starting at $200,000 USD for overseas DC in Southeast Asia.',
      currency: 'USD',
    });
    const riskCodes = audit.risks.map((r) => r.code);
    expect(audit.verdict).toBe('mismatch');
    expect(riskCodes).toContain('out_of_stock_listing');
    expect(riskCodes).toContain('component_not_complete_server');
    expect(riskCodes).toContain('custody_or_inspection_unverified');
    expect(riskCodes).toContain('export_compliance_review_required');

    // Dec 28 LinkedIn editorial check: proposed rule triggers distinction warning + metric-delta opener works
    const hook = addContentHook(paths, policy, {
      industry: 'US Grid & Data Center Backup Power',
      title: 'DOE Proposed Rule on Bulk-Power System Backup Equipment',
      sourceTitle: 'DOE Proposed Rule 10 CFR Part 964',
      sourceUrl: 'https://www.energy.gov/ceser/articles/proposed-rule-securing-united-states-bulk-power-system',
      publishedDate: '2026-12-23',
      angleType: 'regulatory',
      verified: true,
    });
    expect(hook.verificationWarnings.some((w) => /Proposed-rule distinction/i.test(w))).toBe(true);

    const drafts = generateContentDrafts(paths, policy, {
      hookId: hook.id,
      metricDelta: 'Your tenant expects 15 minutes of backup. In our 50 MW example, a grid response leaves just 12.',
      variants: 2,
    });
    expect(drafts.drafts[0].body).toContain('Illustrative example');
    expect(drafts.drafts[0].body).toContain('leaves just 12');
  });

  it('works end-to-end via built CLI (--json) for seller add / add-listing / add-lot / report / draft-enquiry', () => {
    const { rootDir } = makeTempWorkspace();
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliEntry = path.resolve(currentDir, '../dist/cli.js');
    if (!fs.existsSync(cliEntry)) return;

    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliEntry, '--workspace', rootDir, '--json', ...args], {
          encoding: 'utf8',
        }),
      ) as Record<string, unknown>;

    const s1 = run([
      'seller',
      'add',
      '--name',
      'Alta Technologies',
      '--website',
      'https://altatechnologies.com',
      '--email',
      'sales@altatechnologies.com',
      '--location',
      'Minneapolis, MN',
      '--role',
      'refurbisher',
    ]);
    const s2 = run([
      'seller',
      'add',
      '--name',
      'Network Outlet',
      '--website',
      'https://networkoutlet.com',
      '--location',
      'Atlanta, GA',
      '--role',
      'refurbisher',
    ]);
    const id1 = (s1.seller as { id: string }).id;
    const id2 = (s2.seller as { id: string }).id;

    run([
      'seller',
      'add-listing',
      '--seller',
      id1,
      '--model',
      'Dell XE9680 8x H100',
      '--url',
      'https://altatechnologies.com/xe9680',
      '--scope',
      'complete_server',
      '--condition',
      'used_refurbished',
      '--stock',
      'in_stock',
      '--price-usd',
      '270000',
    ]);
    run([
      'seller',
      'add-listing',
      '--seller',
      id2,
      '--model',
      'Dell XE9680 8x H100',
      '--url',
      'https://networkoutlet.com/xe9680',
      '--scope',
      'complete_server',
      '--condition',
      'used_refurbished',
      '--stock',
      'in_stock',
      '--price-usd',
      '260000',
    ]);
    run([
      'seller',
      'add-lot',
      '--seller',
      id1,
      '--model',
      'Dell XE9680 8x H100',
      '--qty',
      '8',
      '--warehouse',
      'Minneapolis, MN',
      '--custody',
      'owned',
      '--powered',
      'yes',
    ]);

    const rep = run(['seller', 'report', '--model', 'H100']);
    expect(rep.ok).toBe(true);
    expect((rep.report as { comparableAverageUsd: number }).comparableAverageUsd).toBe(265000);
    expect((rep.report as { totals: { ownedPhysicalLots: number } }).totals.ownedPhysicalLots).toBe(1);

    const enq = run(['seller', 'draft-enquiry', '--seller', id1, '--model', '8-GPU H100', '--mode', 'disclosed_rep']);
    expect(enq.ok).toBe(true);
    expect((enq.draft as { nonBindingNoticeIncluded: boolean }).nonBindingNoticeIncluded).toBe(true);
  });
});
