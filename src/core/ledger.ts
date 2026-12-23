import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths } from '../config.js';

export interface TargetRecord {
  id: string;
  company: string;
  contactName: string;
  role?: string;
  email?: string;
  linkedinUrl?: string;
  region?: string;
  vertical?: string;
  priority?: 'high' | 'medium' | 'low';
  sourceUrl?: string;
  notes?: string;
  addedAt: string;
}

export type OutreachStatus =
  | 'drafted'
  | 'sent'
  | 'replied'
  | 'followup_due'
  | 'opted_out'
  | 'closed';

export interface OutreachRecord {
  id: string;
  targetId?: string;
  recipientEmail: string;
  recipientName?: string;
  company?: string;
  channel: 'gmail' | 'lark' | 'smtp';
  subject: string;
  bodyPreview: string;
  sourceUrls: string[];
  status: OutreachStatus;
  approvalId?: string;
  externalMessageId?: string;
  threadId?: string;
  createdAt: string;
  sentAt?: string;
  repliedAt?: string;
  replySnippet?: string;
  nextFollowupAt?: string;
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

export interface LinkedInActivityRecord {
  id: string;
  action: 'profile_view' | 'connect_note' | 'dm' | 'post';
  targetUrl: string;
  timestamp: string;
  status: 'drafted' | 'executed' | 'blocked';
  approvalId?: string;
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
