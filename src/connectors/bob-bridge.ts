import crypto from 'node:crypto';
import type { AlicePaths, AlicePolicy } from '../config.js';
import { ApprovalQueue, type ApprovalItem } from '../core/approval.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import type { AliceLedgers, BobThreadRecord } from '../core/ledger.js';
import { buildPublicContextBundle } from '../core/workspace.js';
import type { EmailConnector } from './email.js';
import type { IMessageConnector } from './imessage.js';

export interface BobDraftInput {
  text: string;
  rail?: 'imessage' | 'email';
  subject?: string;
  sourceFiles?: string[];
  gatewayRoomId?: string;
}

export interface BobSyncResult {
  newMessages: BobThreadRecord[];
  pitchesDetected: BobThreadRecord[];
  totalRecorded: number;
}

const PITCH_SIGNALS = [
  /double[\s-]?opt[\s-]?in/i,
  /would you like (?:me )?to (?:introduce|connect)/i,
  /interested in (?:an? )?intro/i,
  /potential match/i,
  /reply yes/i,
  /引荐/,
  /撮合/,
  /匹配到/,
  /想认识/,
  /双向同意/,
];

export function detectBobPitch(text: string): boolean {
  return PITCH_SIGNALS.some((rx) => rx.test(text));
}

/**
 * Mode 1 Alice <-> Bob Bridge.
 *
 * Architectural invariant: ZERO hidden backend calls to Bob's Postgres/Supabase/API.
 * Every byte exchanged with Bob travels strictly over human-visible messaging rails
 * (user's own iMessage thread or Email) and passes Alice's Disclosure Gate + Approval Queue.
 */
export class BobBridge {
  private readonly paths: AlicePaths;
  private readonly policy: AlicePolicy;
  private readonly approvals: ApprovalQueue;
  private readonly ledgers: AliceLedgers;
  private readonly imessage: IMessageConnector;
  private readonly email?: EmailConnector;

  constructor(deps: {
    paths: AlicePaths;
    policy: AlicePolicy;
    approvals: ApprovalQueue;
    ledgers: AliceLedgers;
    imessage: IMessageConnector;
    email?: EmailConnector;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.approvals = deps.approvals;
    this.ledgers = deps.ledgers;
    this.imessage = deps.imessage;
    this.email = deps.email;
  }

  /**
   * Builds a safe draft from public/ context, enforces Disclosure Gate,
   * and queues it for explicit human approval. NEVER sends automatically.
   */
  draftMessage(input: BobDraftInput): ApprovalItem {
    const rail = input.rail ?? this.policy.bob.defaultRail;
    const bundle = buildPublicContextBundle(this.paths);
    const sourceFiles = input.sourceFiles ?? bundle.sourceFiles;

    const disclosure = runDisclosureGate({
      text: input.text,
      destination: 'bob',
      sourceFiles,
      paths: this.paths,
      policy: this.policy,
    });

    const recipient =
      rail === 'imessage' ? this.policy.bob.imessageHandle : this.policy.bob.email;

    return this.approvals.enqueue({
      kind: 'bob_message',
      channel: rail,
      recipient,
      subject:
        rail === 'email'
          ? input.subject || `Mandate update for ${this.policy.bob.displayName}`
          : undefined,
      body: input.text.trim(),
      sourceFiles,
      metadata: {
        bobDisplayName: this.policy.bob.displayName,
        bobWebsite: this.policy.bob.website,
        ...(input.gatewayRoomId ? { gatewayRoomId: input.gatewayRoomId } : {}),
      },
      checks: { disclosure },
    });
  }

  /**
   * Executes an explicitly approved Bob message over the chosen visible rail.
   */
  async executeApproved(approvalId: string): Promise<{
    approval: ApprovalItem;
    record: BobThreadRecord;
  }> {
    const item = this.approvals.get(approvalId);
    if (!item) throw new Error(`Approval "${approvalId}" not found.`);
    if (item.kind !== 'bob_message') {
      throw new Error(`Approval "${approvalId}" is kind "${item.kind}", expected "bob_message".`);
    }
    if (item.status !== 'approved') {
      throw new Error(
        `Refusing to send unapproved draft "${approvalId}" (current status: "${item.status}"). Approve it first.`,
      );
    }

    // Re-run disclosure gate right before transmission (defense-in-depth)
    const recheck = runDisclosureGate({
      text: item.body,
      destination: 'bob',
      sourceFiles: item.sourceFiles,
      paths: this.paths,
      policy: this.policy,
    });
    if (!recheck.passed) {
      const reason = recheck.findings.map((f) => f.message).join('; ');
      this.approvals.markFailed(approvalId, reason);
      throw new Error(`Pre-send disclosure recheck failed: ${reason}`);
    }

    try {
      let externalId = `local_${crypto.randomUUID()}`;
      let receipt: Record<string, unknown> = {};

      if (item.channel === 'imessage') {
        const sent = await this.imessage.send(item.recipient, item.body);
        externalId = `imsg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        receipt = { rail: 'imessage', handle: sent.handle, sentAt: sent.sentAt };
      } else if (item.channel === 'email') {
        if (!this.email) {
          throw new Error('Email connector is not configured for Bob email rail.');
        }
        const sent = await this.email.sendRaw({
          to: item.recipient,
          subject: item.subject || `Update for ${this.policy.bob.displayName}`,
          text: item.body,
        });
        externalId = sent.messageId;
        receipt = { rail: 'email', to: item.recipient, messageId: sent.messageId };
      } else {
        throw new Error(`Unsupported Bob rail: ${item.channel}`);
      }

      const nowIso = new Date().toISOString();
      const record: BobThreadRecord = {
        id: `bob_${crypto.randomBytes(4).toString('hex')}`,
        direction: 'outbound',
        rail: item.channel === 'email' ? 'email' : 'imessage',
        externalId,
        sender: this.policy.profile.displayName || 'User',
        text: item.body,
        timestamp: nowIso,
        syncedAt: nowIso,
        approvalId: item.id,
      };
      this.ledgers.bobThreads.append(record);
      const executed = this.approvals.markExecuted(item.id, receipt);
      return { approval: executed, record };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.approvals.markFailed(item.id, msg);
      throw err;
    }
  }

  /**
   * Reads visible replies from Bob (local macOS Messages DB) into ledger/bob-threads.jsonl
   * and flags any incoming double-opt-in pitches.
   */
  async syncReplies(limit = 30): Promise<BobSyncResult> {
    const existing = this.ledgers.bobThreads.readAll();
    const seenExternalIds = new Set(existing.map((r) => r.externalId));
    const newMessages: BobThreadRecord[] = [];
    const pitchesDetected: BobThreadRecord[] = [];

    const imsgEntries = await this.imessage
      .readRecentWithHandle(this.policy.bob.imessageHandle, limit)
      .catch(() => []);

    const nowIso = new Date().toISOString();
    for (const entry of imsgEntries) {
      if (seenExternalIds.has(entry.guid)) continue;
      const direction: 'inbound' | 'outbound' = entry.isFromMe ? 'outbound' : 'inbound';
      const pitchDetected = direction === 'inbound' && detectBobPitch(entry.text);
      const rec: BobThreadRecord = {
        id: `bob_${crypto.randomBytes(4).toString('hex')}`,
        direction,
        rail: 'imessage',
        externalId: entry.guid,
        sender: direction === 'inbound' ? this.policy.bob.displayName : this.policy.profile.displayName,
        text: entry.text,
        timestamp: entry.timestamp,
        syncedAt: nowIso,
        pitchDetected,
      };
      this.ledgers.bobThreads.append(rec);
      seenExternalIds.add(entry.guid);
      newMessages.push(rec);
      if (pitchDetected) pitchesDetected.push(rec);
    }

    return {
      newMessages,
      pitchesDetected,
      totalRecorded: existing.length + newMessages.length,
    };
  }
}
