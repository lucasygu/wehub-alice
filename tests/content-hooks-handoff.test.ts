import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPolicy, resolveAlicePaths } from '../src/config.js';
import {
  createBobNoMatchHandoff,
  listBobHandoffs,
  updateBobHandoffStatus,
} from '../src/core/bob-handoff.js';
import {
  addContentHook,
  draftLinkedInComment,
  generateContentDrafts,
  listContentHooks,
  logContentSignal,
  summarizeContentSignals,
} from '../src/core/content-hooks.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): { rootDir: string; paths: ReturnType<typeof resolveAlicePaths>; policy: ReturnType<typeof loadPolicy> } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-content-handoff-'));
  tempDirs.push(rootDir);
  const paths = resolveAlicePaths(rootDir);
  initWorkspace(paths);
  fs.writeFileSync(
    path.join(paths.publicDir, 'profile.md'),
    `# Public Profile\n- Name: Jade Lin\n- Role: Export BD Lead\n- Company: NorthStar Industrial Export\n- Core capability / product: UL/CSA-certified 60Hz industrial power & cooling systems\n- Regions served: Canada, United States, Australia\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(paths.privateDir, 'nda-terms.txt'),
    'Project-Secret-Titan\nConfidential-Floor-1850\n',
    'utf8',
  );
  const policy = loadPolicy(paths);
  return { rootDir, paths, policy };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('B2B Content Hooks, Verified LinkedIn Drafts & Buyer-Signal Ledger', () => {
  it('flags unverified policy/report hooks loudly and refuses to fake sourceVerified=true', () => {
    const { paths, policy } = makeTempWorkspace();

    const unverified = addContentHook(paths, policy, {
      industry: 'Industrial Power Export',
      title: 'Dec 24 US Power Executive Order Accelerates Behind-the-Meter 50MW Approvals',
      angleType: 'regulatory',
      verified: true, // passed without URL or public file!
    });

    expect(unverified.sourceVerified).toBe(false);
    expect(unverified.verificationWarnings.length).toBeGreaterThanOrEqual(2);
    expect(unverified.verificationWarnings.join(' ')).toMatch(/executive order|policy|report/i);
    expect(unverified.verificationWarnings.join(' ')).toMatch(/--verified was passed/i);

    const verified = addContentHook(paths, policy, {
      industry: 'Industrial Power Export',
      title: 'Utility Interconnection Reform Opens Faster Behind-the-Meter Permitting',
      sourceTitle: 'Official DOE Interconnection Bulletin',
      sourceUrl: 'https://www.energy.gov/oe/interconnection-bulletin',
      publishedDate: '2026-12-24',
      angleType: 'regulatory',
      targetBuyerPersona: 'EPC & DC Procurement Leads',
      verified: true,
    });

    expect(verified.sourceVerified).toBe(true);
    expect(verified.verificationWarnings).toEqual([]);
    expect(listContentHooks(paths, { verifiedOnly: true }).map((h) => h.id)).toEqual([verified.id]);
  });

  it('hard-blocks private/ source files and private NDA canary terms via Disclosure Gate', () => {
    const { paths, policy } = makeTempWorkspace();
    fs.writeFileSync(path.join(paths.privateDir, 'internal-brief.md'), 'Internal only', 'utf8');

    expect(() =>
      addContentHook(paths, policy, {
        industry: 'Liquid Cooling Export',
        title: 'Pricing breakdown from private notes',
        sourceFile: 'private/internal-brief.md',
      }),
    ).toThrow(/Disclosure Gate blocked/i);

    expect(() =>
      addContentHook(paths, policy, {
        industry: 'Liquid Cooling Export',
        title: 'Lesson from Project-Secret-Titan rollout',
        sourceUrl: 'https://example.com/public-news',
      }),
    ).toThrow(/Disclosure Gate blocked/i);
  });

  it('generates 3 verified LinkedIn draft variants, high-reach comments, and separates real procurement signals from vanity views', () => {
    const { paths, policy } = makeTempWorkspace();

    const hook = addContentHook(paths, policy, {
      industry: 'Cross-Border Robotics',
      title: 'EU CE Machinery Regulation Update Tightens Factory Safety Audits',
      sourceTitle: 'EU Official Machinery Regulation Summary',
      sourceUrl: 'https://single-market-economy.ec.europa.eu/machinery-update',
      publishedDate: '2026-12-22',
      angleType: 'regulatory',
      targetBuyerPersona: 'European Factory Automation Buyers',
      verified: true,
    });

    const gen = generateContentDrafts(paths, policy, {
      hookId: hook.id,
      variants: 3,
    });

    expect(gen.drafts).toHaveLength(3);
    expect(gen.unverifiedWarnings).toEqual([]);
    for (const d of gen.drafts) {
      expect(d.humanReviewRequired).toBe(true);
      expect(d.status).toBe('draft');
      expect(d.disclosurePassed).toBe(true);
      expect(d.body).toContain('https://single-market-economy.ec.europa.eu/machinery-update');
    }

    const comment = draftLinkedInComment(paths, policy, {
      postUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:999888777',
      postSummary: 'Why overseas integrators delay commissioning over CE safety dossiers',
      industry: 'Cross-Border Robotics',
      angle: 'pre-shipment CE safety dossier verification',
      authorRole: 'Plant Engineering Director',
    });

    expect(comment.kind).toBe('linkedin_comment');
    expect(comment.unverifiedWarnings).toEqual([]);
    expect(comment.body).not.toMatch(/https?:\/\//i);

    // Log vanity metrics first -> verdict should explicitly warn VANITY REACH ONLY
    logContentSignal(paths, {
      id: gen.drafts[0].id,
      status: 'published',
      publishedUrl: 'https://www.linkedin.com/posts/jade_ce-machinery',
      views: 3400,
      likes: 41,
      commentsCount: 5,
    });
    const vanityOnlySummary = summarizeContentSignals(paths);
    expect(vanityOnlySummary.vanityMetrics.totalViews).toBe(3400);
    expect(vanityOnlySummary.buyerSignals.procurementQuestions).toBe(0);
    expect(vanityOnlySummary.signalVerdict).toMatch(/VANITY REACH ONLY/i);

    // Log a real procurement question -> verdict upgrades to REAL BUYER SIGNAL
    logContentSignal(paths, {
      id: gen.drafts[0].id,
      buyerQuestion: 'Do your palletizing cells ship with third-party CE Type-C test reports for Germany?',
      authorRole: 'Head of Procurement, Munich Tier-1 Auto',
      procurementRelated: true,
    });
    const realSignalSummary = summarizeContentSignals(paths);
    expect(realSignalSummary.buyerSignals.procurementQuestions).toBe(1);
    expect(realSignalSummary.buyerSignals.recentProcurementSignals[0]?.authorRole).toContain('Procurement');
    expect(realSignalSummary.signalVerdict).toMatch(/REAL BUYER SIGNAL/i);
  });
});

describe('Bob -> Alice No-Match Local Outreach Handoff', () => {
  it('stages draft-only outreach under user own identity with zero Bob endorsement and hard NDA guard', () => {
    const { paths, policy } = makeTempWorkspace();

    const handoff = createBobNoMatchHandoff(paths, policy, {
      side: 'sell',
      vertical: 'power',
      regions: ['CA', 'US'],
      summary: '20MW 60Hz UL/CSA gas power packages available for Q3 2027 commissioning',
      gapNote: 'No verified in-network buyer yet',
      channel: 'both',
    });

    expect(handoff.id).toMatch(/^bh_/);
    expect(handoff.identityRule).toBe('user_own_identity_only');
    expect(handoff.bobEnrollmentRule).toBe('never_auto_enroll_cold_replies');
    expect(handoff.humanReviewRequired).toBe(true);
    expect(handoff.userIdentity.company).toBe('NorthStar Industrial Export');
    expect(handoff.linkedinDraftTemplate?.connectNoteMax200.length).toBeLessThanOrEqual(200);
    expect(handoff.linkedinDraftTemplate?.connectNoteMax200).toContain('NorthStar Industrial Export');
    // Must NEVER claim Bob endorses or introduced the prospect
    expect(handoff.linkedinDraftTemplate?.connectNoteMax200.toLowerCase()).not.toContain('bob');
    expect(handoff.linkedinDraftTemplate?.shortDm.toLowerCase()).not.toContain('bob');
    expect(handoff.coldEmailDraftTemplate?.body.toLowerCase()).not.toContain('bob');
    expect(handoff.coldEmailDraftTemplate?.body).toContain('NorthStar Industrial Export');
    expect(handoff.nextCommands.some((c) => c.includes('alice outreach draft'))).toBe(true);
    expect(handoff.nextCommands.some((c) => c.includes('alice content hooks'))).toBe(true);

    expect(listBobHandoffs(paths)).toHaveLength(1);
    const updated = updateBobHandoffStatus(paths, handoff.id, 'outreach_drafted');
    expect(updated.status).toBe('outreach_drafted');

    // Hard-blocks private NDA canaries
    expect(() =>
      createBobNoMatchHandoff(paths, policy, {
        side: 'sell',
        vertical: 'power',
        summary: 'Selling spare capacity from Project-Secret-Titan at Confidential-Floor-1850',
      }),
    ).toThrow(/Disclosure Gate blocked/i);
  });

  it('works end-to-end via built CLI (--json) for content and handoff commands', () => {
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

    const handoffOut = run([
      'handoff',
      'from-bob',
      '--side',
      'sell',
      '--vertical',
      'liquid_cooling',
      '--region',
      'EU,CA',
      '--summary',
      'CDU liquid cooling manifolds for AI clusters',
      '--gap',
      'No verified EU buyer yet',
    ]);
    expect(handoffOut.ok).toBe(true);
    expect((handoffOut.handoff as { identityRule: string }).identityRule).toBe('user_own_identity_only');

    const hookOut = run([
      'content',
      'hooks',
      '--industry',
      'Liquid Cooling Export',
      '--title',
      'ASHRAE Thermal Guidelines Update Raises Rack Inlet Temp Thresholds',
      '--source-title',
      'ASHRAE TC 9.9 Update',
      '--source-url',
      'https://www.ashrae.org/technical-resources/tc99',
      '--date',
      '2026-12-20',
      '--verified',
    ]);
    expect(hookOut.ok).toBe(true);
    const hookId = (hookOut.hook as { id: string }).id;

    const draftOut = run(['content', 'draft', '--hook', hookId, '--variants', '2']);
    expect(draftOut.ok).toBe(true);
    expect(draftOut.count).toBe(2);

    const statusOut = run(['content', 'status']);
    expect(statusOut.ok).toBe(true);
    expect((statusOut.summary as { totalHooks: number; postDraftsPendingReview: number }).totalHooks).toBe(1);
    expect((statusOut.summary as { postDraftsPendingReview: number }).postDraftsPendingReview).toBe(2);
  });
});
