import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths } from '../config.js';
import { JsonlLedger, materializeById } from './ledger.js';

export type DealLeadSide = 'buy' | 'sell' | 'broker';
export type DealLeadChannel = 'wechat' | 'xhs' | 'lark' | 'linkedin' | 'email' | 'referral' | 'other';
export type DealLeadStatus =
  | 'new'
  | 'qualifying'
  | 'verified'
  | 'invited_bob'
  | 'stale'
  | 'closed';

export interface DealLeadFollowup {
  at: string;
  note: string;
  nextAction?: string;
}

export interface DealLeadRecord {
  id: string;
  side: DealLeadSide;
  channel: DealLeadChannel;
  contactName: string;
  company?: string;
  roleTier?: 'principal_owner' | 'oem_factory' | 'authorized_distro' | 'epc_integrator' | 'broker';
  vertical: string;
  model?: string;
  qty?: number;
  moq?: number;
  splitAllowed?: boolean;
  systemMemoryTb?: number;
  location?: string;
  allInPriceNote?: string;
  batchFingerprint?: string;
  verifiedItems: string[];
  missingChecks: string[];
  status: DealLeadStatus;
  lastVerifiedAt: string;
  followups: DealLeadFollowup[];
  createdAt: string;
  updatedAt: string;
}

export function resolveDealLeadsPath(paths: AlicePaths): string {
  return path.join(paths.ledgerDir, 'deal-leads.jsonl');
}

export function computeLeadBatchFingerprint(input: {
  model?: string;
  qty?: number;
  systemMemoryTb?: number;
  location?: string;
}): string | undefined {
  if (!input.model || !input.qty) return undefined;
  const m = input.model.trim().toUpperCase().replace(/\/[34]T$/i, '');
  const mem = input.systemMemoryTb ? `${input.systemMemoryTb}T` : 'anyT';
  const loc = (input.location ?? 'GLB').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 12);
  return `${m}:${mem}:${input.qty}:${loc}`;
}

function openLeadStore(paths: AlicePaths): JsonlLedger<DealLeadRecord> {
  return new JsonlLedger<DealLeadRecord>(resolveDealLeadsPath(paths));
}

export function listDealLeads(paths: AlicePaths): DealLeadRecord[] {
  return materializeById(openLeadStore(paths).readAll());
}

export function addDealLead(
  paths: AlicePaths,
  input: {
    side: DealLeadSide;
    channel?: DealLeadChannel;
    contactName: string;
    company?: string;
    roleTier?: DealLeadRecord['roleTier'];
    vertical?: string;
    model?: string;
    qty?: number;
    moq?: number;
    splitAllowed?: boolean;
    systemMemoryTb?: number;
    location?: string;
    allInPriceNote?: string;
    verifiedItems?: string[];
    missingChecks?: string[];
    note?: string;
  },
): { lead: DealLeadRecord; duplicateBatchMatches: DealLeadRecord[] } {
  const existing = listDealLeads(paths);
  const now = new Date().toISOString();
  const fp = computeLeadBatchFingerprint({
    model: input.model,
    qty: input.qty,
    systemMemoryTb: input.systemMemoryTb,
    location: input.location,
  });

  const duplicateBatchMatches = fp
    ? existing.filter(
        (l) => l.batchFingerprint === fp && l.status !== 'closed' && l.status !== 'stale',
      )
    : [];

  const lead: DealLeadRecord = {
    id: `lead_${crypto.randomBytes(4).toString('hex')}`,
    side: input.side,
    channel: input.channel ?? 'wechat',
    contactName: input.contactName.trim(),
    company: input.company?.trim() || undefined,
    roleTier: input.roleTier ?? (input.side === 'broker' ? 'broker' : 'principal_owner'),
    vertical: input.vertical ?? 'compute_gpu',
    model: input.model?.trim().toUpperCase() || undefined,
    qty: input.qty,
    moq: input.moq,
    splitAllowed: input.splitAllowed,
    systemMemoryTb: input.systemMemoryTb,
    location: input.location?.trim() || undefined,
    allInPriceNote: input.allInPriceNote?.trim() || undefined,
    batchFingerprint: fp,
    verifiedItems: input.verifiedItems ?? [],
    missingChecks: input.missingChecks ?? [],
    status: (input.verifiedItems?.length ?? 0) > 0 ? 'verified' : 'new',
    lastVerifiedAt: now,
    followups: input.note?.trim() ? [{ at: now, note: input.note.trim() }] : [],
    createdAt: now,
    updatedAt: now,
  };

  const filePath = resolveDealLeadsPath(paths);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  openLeadStore(paths).append(lead);
  return { lead, duplicateBatchMatches };
}

export function logDealLeadFollowup(
  paths: AlicePaths,
  leadId: string,
  patch: {
    note: string;
    nextAction?: string;
    status?: DealLeadStatus;
    addVerifiedItem?: string;
    refreshVerifiedAt?: boolean;
  },
): DealLeadRecord | null {
  const all = listDealLeads(paths);
  const target = all.find((l) => l.id === leadId);
  if (!target) return null;

  const now = new Date().toISOString();
  const verifiedItems = patch.addVerifiedItem
    ? [...new Set([...target.verifiedItems, patch.addVerifiedItem])]
    : target.verifiedItems;

  const updated: DealLeadRecord = {
    ...target,
    status: patch.status ?? target.status,
    verifiedItems,
    lastVerifiedAt: patch.refreshVerifiedAt === false ? target.lastVerifiedAt : now,
    followups: [
      ...target.followups,
      { at: now, note: patch.note.trim(), nextAction: patch.nextAction?.trim() || undefined },
    ],
    updatedAt: now,
  };
  openLeadStore(paths).append(updated);
  return updated;
}

export function findStaleDealLeads(
  paths: AlicePaths,
  staleHours = 48,
  now = new Date(),
): DealLeadRecord[] {
  return listDealLeads(paths).filter((l) => {
    if (l.status === 'closed') return false;
    if (l.status === 'stale') return true;
    const ts = Date.parse(l.lastVerifiedAt);
    if (!Number.isFinite(ts)) return false;
    return now.getTime() - ts > staleHours * 3_600_000;
  });
}
