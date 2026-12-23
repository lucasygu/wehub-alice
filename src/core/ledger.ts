import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths } from '../config.js';

export type TargetTier = 'A' | 'B' | 'C' | 'exclude';
export type TargetFit = 'yes' | 'partial' | 'no';
export type EmailVerificationStatus = 'deliverable' | 'undeliverable' | 'risky' | 'unverified';
export type NdaStatus = 'none' | 'sent' | 'markup' | 'executed';
export type OutreachJurisdiction = 'US' | 'CA' | 'AU' | 'EU' | 'OTHER';

export interface TargetRecord {
  id: string;
  company: string;
  companyDomain?: string;
  contactName: string;
  role?: string;
  email?: string;
  emailSourceUrl?: string;
  emailVerificationStatus?: EmailVerificationStatus;
  emailVerifiedAt?: string;
  linkedinUrl?: string;
  region?: string;
  jurisdiction?: OutreachJurisdiction;
  timezone?: string;
  vertical?: string;
  projectName?: string;
  companyRole?: string;
  priority?: 'high' | 'medium' | 'low';
  tier?: TargetTier;
  fit?: TargetFit;
  excludeReason?: string;
  ndaStatus?: NdaStatus;
  portalUrl?: string;
  sourceUrl?: string;
  notes?: string;
  addedAt: string;
}

export type OutreachStatus =
  | 'drafted'
  | 'scheduled'
  | 'sent'
  | 'replied'
  | 'followup_due'
  | 'paused'
  | 'opted_out'
  | 'do_not_contact'
  | 'closed';

export interface EmailOpenEvent {
  at: string;
  kind: 'human' | 'proxy' | 'self';
  userAgent?: string;
  note?: string;
}

export interface OutreachRecord {
  id: string;
  targetId?: string;
  recipientEmail: string;
  recipientName?: string;
  company?: string;
  companyDomain?: string;
  cc?: string[];
  attachments?: string[];
  channel: 'gmail' | 'lark' | 'smtp';
  subject: string;
  bodyPreview: string;
  sourceUrls: string[];
  status: OutreachStatus;
  approvalId?: string;
  externalMessageId?: string;
  rfcMessageId?: string;
  threadId?: string;
  step?: number;
  maxSteps?: number;
  jurisdiction?: OutreachJurisdiction;
  scheduledFor?: string;
  createdAt: string;
  sentAt?: string;
  repliedAt?: string;
  replySnippet?: string;
  positiveReply?: boolean;
  unsubscribedAt?: string;
  nextFollowupAt?: string;
  openEvents?: EmailOpenEvent[];
}

export interface BobThreadRecord {
  id: string;
  direction: 'outbound' | 'inbound';
  rail: 'imessage' | 'email' | 'gateway';
  externalId: string;
  sender: string;
  text: string;
  timestamp: string;
  syncedAt: string;
  approvalId?: string;
  pitchDetected?: boolean;
}

export interface MeetingRecord {
  id: string;
  title: string;
  attendeeEmail: string;
  attendeeName?: string;
  startIso: string;
  endIso: string;
  bookingUrl?: string;
  provider: 'google' | 'calcom' | 'manual';
  status: 'proposed' | 'confirmed' | 'cancelled';
  createdAt: string;
}

export interface CronRunRecord {
  id: string;
  jobId: string;
  task: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  summary: string;
  error?: string;
}

export type LinkedInInviteStatus = 'pending' | 'accepted' | 'withdrawn' | 'declined';

export interface LinkedInActivityRecord {
  id: string;
  action: 'profile_view' | 'connect_note' | 'dm' | 'post' | 'comment';
  targetUrl: string;
  company?: string;
  companyDomain?: string;
  contactName?: string;
  timestamp: string;
  status: 'drafted' | 'executed' | 'blocked';
  inviteStatus?: LinkedInInviteStatus;
  acceptedAt?: string;
  withdrawnAt?: string;
  approvalId?: string;
}

export type PortalKind = 'vendor_portal' | 'public_tender';
export type PortalStatus = 'pending' | 'submitted' | 'approved' | 'closed';

export interface PortalRecord {
  id: string;
  company: string;
  companyDomain?: string;
  portalName: string;
  portalUrl: string;
  kind: PortalKind;
  status: PortalStatus;
  projectName?: string;
  deadlineIso?: string;
  submittedAt?: string;
  notes?: string;
  updatedAt: string;
}

export interface IcpFeedbackRecord {
  id: string;
  targetId?: string;
  company: string;
  companyDomain?: string;
  contactName?: string;
  decision: 'accept' | 'partial' | 'reject';
  reason: string;
  ruleExtracted?: string;
  recordedAt: string;
}

const FREEMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
  'qq.com',
  '163.com',
  '126.com',
]);

export function extractEmailDomain(email?: string): string | undefined {
  if (!email) return undefined;
  const idx = email.lastIndexOf('@');
  if (idx < 0) return undefined;
  const domain = email.slice(idx + 1).trim().toLowerCase();
  return domain || undefined;
}

export function isCorporateDomain(domain?: string): boolean {
  if (!domain) return false;
  return !FREEMAIL_DOMAINS.has(domain.trim().toLowerCase());
}

export class JsonlLedger<T> {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  get path(): string {
    return this.filePath;
  }

  append(record: T): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, JSON.stringify(record) + '\n', 'utf8');
  }

  readAll(): T[] {
    if (!fs.existsSync(this.filePath)) return [];
    const lines = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/);
    const out: T[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as T);
      } catch {
        // Ignore malformed trailing line
      }
    }
    return out;
  }
}

export interface AliceLedgers {
  targets: JsonlLedger<TargetRecord>;
  outreach: JsonlLedger<OutreachRecord>;
  bobThreads: JsonlLedger<BobThreadRecord>;
  meetings: JsonlLedger<MeetingRecord>;
  cronRuns: JsonlLedger<CronRunRecord>;
  linkedinActivity: JsonlLedger<LinkedInActivityRecord>;
  portals: JsonlLedger<PortalRecord>;
  feedback: JsonlLedger<IcpFeedbackRecord>;
}

export function openLedgers(paths: AlicePaths): AliceLedgers {
  return {
    targets: new JsonlLedger<TargetRecord>(path.join(paths.ledgerDir, 'targets.jsonl')),
    outreach: new JsonlLedger<OutreachRecord>(path.join(paths.ledgerDir, 'outreach.jsonl')),
    bobThreads: new JsonlLedger<BobThreadRecord>(path.join(paths.ledgerDir, 'bob-threads.jsonl')),
    meetings: new JsonlLedger<MeetingRecord>(path.join(paths.ledgerDir, 'meetings.jsonl')),
    cronRuns: new JsonlLedger<CronRunRecord>(path.join(paths.ledgerDir, 'cron-runs.jsonl')),
    linkedinActivity: new JsonlLedger<LinkedInActivityRecord>(
      path.join(paths.ledgerDir, 'linkedin-activity.jsonl'),
    ),
    portals: new JsonlLedger<PortalRecord>(path.join(paths.ledgerDir, 'portals.jsonl')),
    feedback: new JsonlLedger<IcpFeedbackRecord>(path.join(paths.ledgerDir, 'icp-feedback.jsonl')),
  };
}

/**
 * Latest-state projection for append-only ledgers keyed by `id`.
 */
export function materializeById<T extends { id: string }>(records: T[]): T[] {
  const map = new Map<string, T>();
  for (const r of records) {
    map.set(r.id, r);
  }
  return Array.from(map.values());
}
