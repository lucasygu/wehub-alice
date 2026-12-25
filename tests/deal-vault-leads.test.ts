import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { resolveAlicePaths } from '../src/config.js';
import { auditDealQuote, compareDealQuotes } from '../src/core/deal-audit.js';
import { addDealLead, findStaleDealLeads, listDealLeads, logDealLeadFollowup } from '../src/core/deal-leads.js';
import { addVaultEntry, buildBobVerificationCard, loadVault, removeVaultEntry } from '../src/core/vault.js';
import { initWorkspace } from '../src/core/workspace.js';

function mkTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'alice-vault-deal-test-'));
}

describe('Alice Local Verification Vault, Deal Quote Auditor, Lead Tracker & WorkBuddy Install', () => {
  it('stores local-only 0600 verification items, blocks U-shields/bank numbers, and builds redacted Bob cards', () => {
    const ws = mkTempWorkspace();
    const paths = resolveAlicePaths(ws);
    initWorkspace(paths);

    // 1. Hard-block U-shield / banking passwords / raw bank account numbers / NDA blocklist terms
    const blockedUShield = addVaultEntry(paths, {
      type: 'pof_redacted',
      title: 'Bank Proof',
      summary: '附带公司网银密码和U盾用于验资',
    });
    expect(blockedUShield.ok).toBe(false);

    const blockedAccount = addVaultEntry(paths, {
      type: 'pof_redacted',
      title: 'Bank Proof',
      summary: 'Account No: 6222021001123456789 balance 200M',
    });
    expect(blockedAccount.ok).toBe(false);

    const blockedNda = addVaultEntry(
      paths,
      {
        type: 'historical_contract',
        title: 'Past Contract',
        summary: 'Supplied SecretClientX in 2026',
      },
      ['SecretClientX'],
    );
    expect(blockedNda.ok).toBe(false);

    // 2. Store valid redacted verification items (0600 mode, never including localDocRef in Bob summary)
    const added1 = addVaultEntry(paths, {
      type: 'business_license',
      title: 'Operating Entity',
      summary: 'Active North American AI infrastructure company (verified status only)',
      verifiedDate: '2026-12-24',
      jurisdiction: 'CA',
      localDocRef: '/Users/private/secret-license.pdf',
    });
    expect(added1.ok).toBe(true);

    const added2 = addVaultEntry(paths, {
      type: 'po_authority',
      title: 'Board Procurement Auth',
      summary: 'Authorized direct buyer for up to 256x 8-GPU servers in 2027',
      verifiedDate: '2026-12-24',
    });
    expect(added2.ok).toBe(true);

    const store = loadVault(paths);
    expect(store.entries).toHaveLength(2);

    const card = buildBobVerificationCard(store.entries);
    expect(card.ok).toBe(true);
    if (card.ok) {
      expect(card.text).toContain('Business License (verified 2026-12-24, CA)');
      expect(card.text).toContain('Procurement Authority (verified 2026-12-24)');
      expect(card.text).not.toContain('secret-license.pdf');
    }

    if (added1.ok) {
      expect(removeVaultEntry(paths, added1.entry.id)).toBe(true);
      expect(loadVault(paths).entries).toHaveLength(1);
    }

    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('reproduces B300 Contract A vs B all-in price reversal, catches 295U shorthand, MOQ mismatch & duplicate batches', () => {
    // Exact real-world case from Jiakang's 41-record B300 survey:
    // Contract A: ¥2100w contract + ¥70w tech + ¥180w broker = ¥2350w all-in
    // Contract B: ¥2296w contract + ¥44w extra = ¥2340w all-in (B is ¥10w CHEAPER all-in despite ¥196w higher contract headline!)
    const cmp = compareDealQuotes(
      [
        {
          label: 'Shenzhen Supermicro A',
          gpuModel: 'B300',
          formFactor: 'server_8gpu',
          serverAttribution: 'oem',
          hardwareCondition: 'new',
          supplyRole: 'broker',
          supplyStatus: 'spot',
          pricingBasis: 'per_server',
          includesWarranty: true,
          oemWarrantyProof: 'available',
          systemMemoryTb: 4,
          availableQty: 256,
          splitAllowed: false,
          currency: 'RMB',
          taxIncluded: true,
          contractUnitPrice: 2100,
          techFee: 70,
          brokerFee: 180,
          commissionPayer: 'buyer',
          stockLocation: 'Shenzhen',
          lastVerifiedAt: '2026-12-24T10:00:00Z',
        },
        {
          label: 'Shenzhen Supermicro B',
          gpuModel: 'B300',
          formFactor: 'server_8gpu',
          serverAttribution: 'oem',
          hardwareCondition: 'new',
          supplyRole: 'broker',
          supplyStatus: 'spot',
          pricingBasis: 'per_server',
          includesWarranty: true,
          oemWarrantyProof: 'available',
          systemMemoryTb: 4,
          availableQty: 256,
          splitAllowed: false,
          currency: 'RMB',
          taxIncluded: true,
          contractUnitPrice: 2296,
          otherFee: 44,
          commissionPayer: 'unknown',
          stockLocation: 'Shenzhen',
          lastVerifiedAt: '2026-12-24T10:00:00Z',
        },
      ],
      { contractQty: 256, firstBatchQty: 32, requiredSystemMemoryTb: 4 },
      new Date('2026-12-24T12:00:00Z'),
    );

    expect(cmp.rankedByAllInPrice[0].label).toBe('Shenzhen Supermicro B');
    expect(cmp.rankedByAllInPrice[0].allInUnitPrice).toBe(2340);
    expect(cmp.rankedByAllInPrice[1].allInUnitPrice).toBe(2350);
    expect(cmp.priceReversalAlert).toContain('比价反转提醒');
    expect(cmp.priceReversalAlert).toContain('196');
    expect(cmp.priceReversalAlert).toContain('10');
    // Both share the exact same 256-unit Shenzhen 4T batch fingerprint -> duplicate warning!
    expect(cmp.crossQuoteWarnings.some((w) => w.includes('疑似同一批现货重复转发'))).toBe(true);

    // MOQ mismatch (256 whole lot vs buyer signing only 32) + ambiguous "295U" shorthand + 96h pickup notice
    const risky = auditDealQuote(
      {
        label: 'Risky Forward',
        rawText: '现货 B300 256台 整批不拆卖 报价295U 签约后96小时通知提货地点 仓外验资 先付全款',
      },
      { contractQty: 32, firstBatchQty: 32 },
    );
    expect(risky.verdict).toBe('mismatch');
    const codes = risky.risks.map((r) => r.code);
    expect(codes).toContain('missing_currency_or_unit');
    expect(codes).toContain('moq_split_mismatch');
    expect(codes).toContain('delivery_milestone_confusion');
    expect(codes).toContain('payment_before_test_risk');
  });

  it('tracks deal leads, detects duplicate batch forwards, logs follow-ups, and flags stale spot leads', () => {
    const ws = mkTempWorkspace();
    const paths = resolveAlicePaths(ws);
    initWorkspace(paths);

    const first = addDealLead(paths, {
      side: 'sell',
      channel: 'wechat',
      contactName: 'Broker Zhang',
      model: 'B300/4T',
      systemMemoryTb: 4,
      qty: 256,
      moq: 32,
      location: 'Shenzhen',
      allInPriceNote: '2340w RMB incl 13% VAT',
      note: 'Initial WeChat quote received',
    });
    expect(first.duplicateBatchMatches).toHaveLength(0);
    expect(first.lead.batchFingerprint).toBe('B300:4T:256:SHENZHEN');

    const dup = addDealLead(paths, {
      side: 'broker',
      channel: 'xhs',
      contactName: 'Broker Li',
      model: 'B300',
      systemMemoryTb: 4,
      qty: 256,
      location: 'Shenzhen',
    });
    expect(dup.duplicateBatchMatches).toHaveLength(1);
    expect(dup.duplicateBatchMatches[0].id).toBe(first.lead.id);

    const updated = logDealLeadFollowup(paths, first.lead.id, {
      note: 'Verified direct holder video + 32-unit split OK',
      status: 'verified',
      addVerifiedItem: 'warehouse_video',
    });
    expect(updated?.status).toBe('verified');
    expect(updated?.verifiedItems).toContain('warehouse_video');
    expect(updated?.followups).toHaveLength(2);
    expect(listDealLeads(paths)).toHaveLength(2);

    // Check stale detection 72 hours in the future
    const future = new Date(Date.now() + 72 * 3_600_000);
    expect(findStaleDealLeads(paths, 48, future)).toHaveLength(2);

    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('supports installing SKILL.md + all 5 playbooks into a custom directory (WorkBuddy / custom hosts)', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-workbuddy-skill-'));
    await runCli(['install-skill', '--dir', customDir, '--json']);
    expect(fs.existsSync(path.join(customDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'playbooks', 'compute-deals.md'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'playbooks', 'computer-use.md'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'playbooks', 'cold-email.md'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'playbooks', 'linkedin.md'))).toBe(true);
    expect(fs.existsSync(path.join(customDir, 'playbooks', 'sourcing.md'))).toBe(true);
    fs.rmSync(customDir, { recursive: true, force: true });
  });

  it('chains deal audit -> save lead -> stage anonymized Bob draft in one CLI call', async () => {
    const ws = mkTempWorkspace();
    const paths = resolveAlicePaths(ws);
    initWorkspace(paths);

    await runCli([
      'deal',
      'audit',
      '--workspace',
      ws,
      '--label',
      'Shenzhen B300',
      '--model',
      'B300',
      '--form-factor',
      'server_8gpu',
      '--ram-tb',
      '4',
      '--qty',
      '256',
      '--location',
      'Shenzhen',
      '--currency',
      'RMB',
      '--contract-price',
      '2296',
      '--broker-fee',
      '44',
      '--contract-qty',
      '256',
      '--first-batch-qty',
      '32',
      '--save-lead',
      '--stage-bob',
      '--json',
    ]);

    const leads = listDealLeads(paths);
    expect(leads).toHaveLength(1);
    expect(leads[0].batchFingerprint).toBe('B300:4T:256:SHENZHEN');

    const approvalsRaw = fs.readFileSync(path.join(paths.ledgerDir, 'approvals.jsonl'), 'utf8');
    expect(approvalsRaw).toContain('"kind":"bob_message"');
    expect(approvalsRaw).toContain('contract qty 256');

    fs.rmSync(ws, { recursive: true, force: true });
  });
});
