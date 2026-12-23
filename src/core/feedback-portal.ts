import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths } from '../config.js';
import {
  extractEmailDomain,
  materializeById,
  type AliceLedgers,
  type IcpFeedbackRecord,
  type PortalKind,
  type PortalRecord,
  type PortalStatus,
} from './ledger.js';

export function recordPortalEntry(
  ledgers: AliceLedgers,
  input: {
    id?: string;
    company: string;
    companyDomain?: string;
    portalName: string;
    portalUrl: string;
    kind?: PortalKind;
    status?: PortalStatus;
    projectName?: string;
    deadlineIso?: string;
    submittedAt?: string;
    notes?: string;
    now?: Date;
  },
): PortalRecord {
  const now = input.now ?? new Date();
  const status = input.status ?? 'pending';
  const rec: PortalRecord = {
    id: input.id ?? `prt_${crypto.randomBytes(4).toString('hex')}`,
    company: input.company.trim(),
    companyDomain: input.companyDomain?.trim().toLowerCase(),
    portalName: input.portalName.trim(),
    portalUrl: input.portalUrl.trim(),
    kind: input.kind ?? 'vendor_portal',
    status,
    projectName: input.projectName?.trim(),
    deadlineIso: input.deadlineIso?.trim(),
    submittedAt:
      input.submittedAt ?? (status === 'submitted' || status === 'approved' ? now.toISOString() : undefined),
    notes: input.notes?.trim(),
    updatedAt: now.toISOString(),
  };
  ledgers.portals.append(rec);
  return rec;
}

export function listPortals(
  ledgers: AliceLedgers,
  opts: { kind?: PortalKind; status?: PortalStatus; upcomingDays?: number; now?: Date } = {},
): PortalRecord[] {
  const now = opts.now ?? new Date();
  let rows = materializeById(ledgers.portals.readAll());
  if (opts.kind) rows = rows.filter((r) => r.kind === opts.kind);
  if (opts.status) rows = rows.filter((r) => r.status === opts.status);
  if (typeof opts.upcomingDays === 'number') {
    const cutoff = now.getTime() + opts.upcomingDays * 24 * 60 * 60 * 1000;
    rows = rows.filter(
      (r) =>
        r.deadlineIso &&
        r.status !== 'closed' &&
        new Date(r.deadlineIso).getTime() >= now.getTime() &&
        new Date(r.deadlineIso).getTime() <= cutoff,
    );
  }
  return rows.sort((a, b) => (a.deadlineIso ?? b.updatedAt).localeCompare(b.deadlineIso ?? a.updatedAt));
}

/**
 * Records a human accept/partial/reject judgment on a prospect so future sourcing batches
 * learn exact exclusion/inclusion criteria (Jiakang + Jade feedback loop).
 */
export function recordIcpFeedback(
  paths: AlicePaths,
  ledgers: AliceLedgers,
  input: {
    targetId?: string;
    company: string;
    companyDomain?: string;
    contactName?: string;
    decision: 'accept' | 'partial' | 'reject';
    reason: string;
    ruleExtracted?: string;
    now?: Date;
  },
): IcpFeedbackRecord {
  const now = input.now ?? new Date();
  const targets = materializeById(ledgers.targets.readAll());
  const matchedTarget = input.targetId
    ? targets.find((t) => t.id === input.targetId)
    : targets.find(
        (t) =>
          t.company.toLowerCase() === input.company.trim().toLowerCase() &&
          (!input.contactName ||
            t.contactName.toLowerCase() === input.contactName.trim().toLowerCase()),
      );

  const rec: IcpFeedbackRecord = {
    id: `fb_${crypto.randomBytes(4).toString('hex')}`,
    targetId: matchedTarget?.id ?? input.targetId,
    company: input.company.trim(),
    companyDomain:
      input.companyDomain?.trim().toLowerCase() ??
      matchedTarget?.companyDomain ??
      extractEmailDomain(matchedTarget?.email),
    contactName: input.contactName?.trim() ?? matchedTarget?.contactName,
    decision: input.decision,
    reason: input.reason.trim(),
    ruleExtracted: input.ruleExtracted?.trim(),
    recordedAt: now.toISOString(),
  };
  ledgers.feedback.append(rec);

  // Sync decision back onto the target record so Dedupe Gate immediately respects exclusions
  if (matchedTarget) {
    ledgers.targets.append({
      ...matchedTarget,
      fit: input.decision === 'accept' ? 'yes' : input.decision === 'partial' ? 'partial' : 'no',
      tier: input.decision === 'reject' ? 'exclude' : matchedTarget.tier,
      excludeReason: input.decision === 'reject' ? rec.reason : matchedTarget.excludeReason,
    });
  }

  // Persist learned general rules (without leaking private client PII) into public/icp-rules.md
  if (rec.ruleExtracted) {
    const rulesFile = path.join(paths.publicDir, 'icp-rules.md');
    if (!fs.existsSync(rulesFile)) {
      fs.mkdirSync(paths.publicDir, { recursive: true });
      fs.writeFileSync(
        rulesFile,
        '# Learned ICP & Qualification Rules (Outward-Safe)\n\n',
        'utf8',
      );
    }
    const tag = rec.decision.toUpperCase();
    fs.appendFileSync(
      rulesFile,
      `- [${rec.recordedAt.slice(0, 10)}] (${tag}) ${rec.ruleExtracted}\n`,
      'utf8',
    );
  }

  return rec;
}

export function summarizeIcpFeedback(ledgers: AliceLedgers): {
  total: number;
  accepted: number;
  partial: number;
  rejected: number;
  excludedDomains: string[];
  excludedCompanies: string[];
  learnedRules: Array<{ decision: string; rule: string; recordedAt: string }>;
} {
  const all = ledgers.feedback.readAll();
  const excludedDomains = new Set<string>();
  const excludedCompanies = new Set<string>();
  const learnedRules: Array<{ decision: string; rule: string; recordedAt: string }> = [];

  for (const f of all) {
    if (f.decision === 'reject') {
      if (f.companyDomain) excludedDomains.add(f.companyDomain.toLowerCase());
      excludedCompanies.add(f.company.toLowerCase());
    }
    if (f.ruleExtracted) {
      learnedRules.push({
        decision: f.decision,
        rule: f.ruleExtracted,
        recordedAt: f.recordedAt,
      });
    }
  }

  return {
    total: all.length,
    accepted: all.filter((f) => f.decision === 'accept').length,
    partial: all.filter((f) => f.decision === 'partial').length,
    rejected: all.filter((f) => f.decision === 'reject').length,
    excludedDomains: Array.from(excludedDomains),
    excludedCompanies: Array.from(excludedCompanies),
    learnedRules,
  };
}
