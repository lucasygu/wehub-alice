import crypto from 'node:crypto';
import path from 'node:path';
import type { AlicePaths, AlicePolicy } from '../config.js';
import type { ColdEmailLintResult } from './cold-email-lint.js';
import type { DedupeCheckResult } from './dedupe-gate.js';
import type { DisclosureCheckResult } from './disclosure-gate.js';
import type { FactCheckResult } from './fact-check.js';
import { JsonlLedger, materializeById } from './ledger.js';

export type ApprovalKind =
  | 'bob_message'
  | 'cold_email'
  | 'linkedin_action'
  | 'wechat_draft'
  | 'calendar_booking'
  | 'cua_action';

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'executed'
  | 'failed'
  | 'expired';

export interface ApprovalItem {
  id: string;
  kind: ApprovalKind;
  channel: string;
  recipient: string;
  subject?: string;
  body: string;
  sourceFiles: string[];
  sourceUrls: string[];
  metadata: Record<string, unknown>;
  checks: {
    disclosure: DisclosureCheckResult;
    factCheck?: FactCheckResult;
    dedupe?: DedupeCheckResult;
    coldEmailLint?: ColdEmailLintResult;
  };
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
  rejectReason?: string;
  executedAt?: string;
  executionReceipt?: Record<string, unknown>;
  error?: string;
}

export class ApprovalQueue {
  private readonly ledger: JsonlLedger<ApprovalItem>;
  private readonly policy: AlicePolicy;

  constructor(paths: AlicePaths, policy: AlicePolicy) {
    this.ledger = new JsonlLedger<ApprovalItem>(path.join(paths.ledgerDir, 'approvals.jsonl'));
    this.policy = policy;
  }

  enqueue(input: {
    kind: ApprovalKind;
    channel: string;
    recipient: string;
    subject?: string;
    body: string;
    sourceFiles?: string[];
    sourceUrls?: string[];
    metadata?: Record<string, unknown>;
    checks: ApprovalItem['checks'];
    now?: Date;
  }): ApprovalItem {
    if (!input.checks.disclosure.passed) {
      const reasons = input.checks.disclosure.findings.map((f) => f.message).join('; ');
      throw new Error(`Disclosure gate blocked draft: ${reasons}`);
    }
    if (input.checks.factCheck && !input.checks.factCheck.passed) {
      throw new Error(`Fact-with-source gate blocked draft: ${input.checks.factCheck.reason}`);
    }
    if (input.checks.dedupe && !input.checks.dedupe.passed) {
      throw new Error(`Dedupe/quota gate blocked draft: ${input.checks.dedupe.reason}`);
    }
    if (input.checks.coldEmailLint && !input.checks.coldEmailLint.passed) {
      const reasons = input.checks.coldEmailLint.findings
        .filter((f) => f.severity === 'block')
        .map((f) => f.message)
        .join('; ');
      throw new Error(`Cold-email lint gate blocked draft: ${reasons}`);
    }

    const now = input.now ?? new Date();
    const expires = new Date(
      now.getTime() + this.policy.approval.autoExpireHours * 60 * 60 * 1000,
    );
    const item: ApprovalItem = {
      id: `ap_${crypto.randomBytes(4).toString('hex')}`,
      kind: input.kind,
      channel: input.channel,
      recipient: input.recipient,
      subject: input.subject,
      body: input.body,
      sourceFiles: input.sourceFiles ?? [],
      sourceUrls: input.sourceUrls ?? [],
      metadata: input.metadata ?? {},
      checks: input.checks,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
    };
    this.ledger.append(item);
    return item;
  }

  list(status?: ApprovalStatus, now = new Date()): ApprovalItem[] {
    const items = materializeById(this.ledger.readAll()).map((item) => {
      if (item.status === 'pending' && new Date(item.expiresAt).getTime() <= now.getTime()) {
        return { ...item, status: 'expired' as const };
      }
      return item;
    });
    const filtered = status ? items.filter((i) => i.status === status) : items;
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string, now = new Date()): ApprovalItem | undefined {
    return this.list(undefined, now).find((i) => i.id === id);
  }

  approve(id: string, decidedBy = 'human', now = new Date()): ApprovalItem {
    const existing = this.get(id, now);
    if (!existing) throw new Error(`Approval item "${id}" not found.`);
    if (existing.status === 'expired') throw new Error(`Approval item "${id}" has expired.`);
    if (existing.status !== 'pending') {
      throw new Error(`Approval item "${id}" is already "${existing.status}".`);
    }
    const updated: ApprovalItem = {
      ...existing,
      status: 'approved',
      decidedAt: now.toISOString(),
      decidedBy,
    };
    this.ledger.append(updated);
    return updated;
  }

  reject(id: string, reason = 'rejected_by_user', decidedBy = 'human', now = new Date()): ApprovalItem {
    const existing = this.get(id, now);
    if (!existing) throw new Error(`Approval item "${id}" not found.`);
    if (existing.status !== 'pending' && existing.status !== 'approved') {
      throw new Error(`Cannot reject item "${id}" in status "${existing.status}".`);
    }
    const updated: ApprovalItem = {
      ...existing,
      status: 'rejected',
      decidedAt: now.toISOString(),
      decidedBy,
      rejectReason: reason,
    };
    this.ledger.append(updated);
    return updated;
  }

  markExecuted(
    id: string,
    receipt: Record<string, unknown>,
    now = new Date(),
  ): ApprovalItem {
    const existing = this.get(id, now);
    if (!existing) throw new Error(`Approval item "${id}" not found.`);
    const updated: ApprovalItem = {
      ...existing,
      status: 'executed',
      executedAt: now.toISOString(),
      executionReceipt: receipt,
    };
    this.ledger.append(updated);
    return updated;
  }

  markFailed(id: string, error: string, now = new Date()): ApprovalItem {
    const existing = this.get(id, now);
    if (!existing) throw new Error(`Approval item "${id}" not found.`);
    const updated: ApprovalItem = {
      ...existing,
      status: 'failed',
      executedAt: now.toISOString(),
      error,
    };
    this.ledger.append(updated);
    return updated;
  }
}
