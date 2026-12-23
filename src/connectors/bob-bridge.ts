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

export interface BobCoalescedTurn {
  direction: 'inbound' | 'outbound';
  sender: string;
  rail: BobThreadRecord['rail'];
  startedAt: string;
  endedAt: string;
  bubbleCount: number;
  text: string;
  pitchDetected: boolean;
  externalIds: string[];
}

export interface BobThreadStatus {
  bobDisplayName: string;
  defaultRail: 'imessage' | 'email';
  bobHandle: string;
  bobEmail: string;
  totalMessages: number;
  lastOutboundAt?: string;
  lastOutboundPreview?: string;
  lastInboundAt?: string;
  lastInboundText?: string;
  bobWaitingForAnswer: boolean;
  unansweredBobQuestion?: string;
  pendingPitches: BobCoalescedTurn[];
  recentTurns: BobCoalescedTurn[];
  publicMandateFiles: string[];
}

const PITCH_FALSE_POSITIVE_PATTERNS = [
  /一旦匹配到/,
  /the moment a verified match/i,
  /ping you (?:before|the moment)/i,
  /还没有.*匹配/,
  /no verified (?:supply|match)/i,
  /don['’]?t have any verified (?:counterparties|supply|matches)/i,
  /no (?:verified )?counterparties or open matches/i,
];

const PITCH_SIGNALS = [
  /would you like (?:me )?to (?:introduce|connect)/i,
  /interested in (?:an? )?intro/i,
  /i found a (?:verified )?potential match/i,
  /spotted a (?:strong )?potential fit/i,
  /reply\s+yes\b/i,
  /reply\s+desk\b/i,
  /managed\s+desk\b.*(?:1%|close)/i,
  /both sides (?:opt in|accept)/i,
  /帮(?:你|您)匹配到(?:了|一个|一位)/,
  /已经匹配到/,
  /要不要.*(?:引荐|介绍)/,
  /是否愿意.*(?:引荐|介绍)/,
];

export function detectBobPitch(text: string): boolean {
  if (PITCH_FALSE_POSITIVE_PATTERNS.some((rx) => rx.test(text))) {
    return false;
  }
  return PITCH_SIGNALS.some((rx) => rx.test(text));
}

function normalizeTextForDedupe(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Coalesces rapid multi-bubble bursts (e.g. Bob's 2–4 split iMessage bubbles arriving
 * within 15 seconds) into clean conversational turns.
 */
export function coalesceBobTurns(
  records: BobThreadRecord[],
  windowMs = 15_000,
): BobCoalescedTurn[] {
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const turns: BobCoalescedTurn[] = [];

  for (const r of sorted) {
    const prev = turns[turns.length - 1];
    const tsMs = new Date(r.timestamp).getTime();
    const prevEndMs = prev ? new Date(prev.endedAt).getTime() : 0;

    if (
      prev &&
      prev.direction === r.direction &&
      prev.rail === r.rail &&
      Math.abs(tsMs - prevEndMs) <= windowMs
    ) {
      prev.endedAt = r.timestamp;
      prev.bubbleCount += 1;
      prev.text = `${prev.text}\n\n${r.text}`.trim();
      prev.pitchDetected = prev.direction === 'inbound' && detectBobPitch(prev.text);
      prev.externalIds.push(r.externalId);
    } else {
      turns.push({
        direction: r.direction,
        sender: r.sender,
        rail: r.rail,
        startedAt: r.timestamp,
        endedAt: r.timestamp,
        bubbleCount: 1,
        text: r.text.trim(),
        pitchDetected: r.direction === 'inbound' && detectBobPitch(r.text),
        externalIds: [r.externalId],
      });
    }
  }
  return turns;
}

function looksLikeQuestion(text: string): boolean {
  return /[?？]/.test(text);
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
   * Returns chronologically sorted, deduplicated Bob thread history.
   */
  getHistory(limit = 20): BobThreadRecord[] {
    const raw = this.ledgers.bobThreads.readAll();
    const byExt = new Map<string, BobThreadRecord>();
    for (const r of raw) {
      byExt.set(r.externalId, r);
    }
    const deduped = Array.from(byExt.values()).sort((a, b) =>
      a.timestamp.localeCompare(b.timestamp),
    );
    // Drop synthetic local `imsg_*` outbound echo if the real macOS chat.db UUID arrived within ±180s
    const cleaned: BobThreadRecord[] = [];
    for (const r of deduped) {
      if (r.direction === 'outbound' && r.externalId.startsWith('imsg_')) {
        const norm = normalizeTextForDedupe(r.text);
        const ts = new Date(r.timestamp).getTime();
        const hasNativeEcho = deduped.some(
          (other) =>
            other !== r &&
            other.direction === 'outbound' &&
            !other.externalId.startsWith('imsg_') &&
            normalizeTextForDedupe(other.text) === norm &&
            Math.abs(new Date(other.timestamp).getTime() - ts) <= 180_000,
        );
        if (hasNativeEcho) continue;
      }
      cleaned.push(r);
    }
    return limit > 0 ? cleaned.slice(-limit) : cleaned;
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
   * Drafts a clean response to Bob's two-tier double-opt-in pitch
   * (YES = Direct Free Intro, DESK = WeHub Managed Desk 1% on close, NO = Pass, or blind Q&A).
   */
  draftPitchReply(input: {
    choice: 'direct' | 'desk' | 'decline' | 'question';
    text?: string;
    rail?: 'imessage' | 'email';
  }): ApprovalItem {
    let body = '';
    if (input.choice === 'direct') {
      body = input.text?.trim()
        ? `YES — Direct intro please. ${input.text.trim()}`
        : 'YES — interested in a direct double-opt-in intro.';
    } else if (input.choice === 'desk') {
      body = input.text?.trim()
        ? `DESK — let's use WeHub Managed Desk to verify & close. ${input.text.trim()}`
        : 'DESK — interested in proceeding via WeHub Managed Desk (1% only if closed).';
    } else if (input.choice === 'decline') {
      body = input.text?.trim()
        ? `NO — passing on this one (${input.text.trim()}).`
        : 'NO — passing on this match for now, thanks.';
    } else {
      if (!input.text?.trim()) {
        throw new Error('Pass --text "..." with your blind question for Bob.');
      }
      body = input.text.trim();
    }
    return this.draftMessage({ text: body, rail: input.rail });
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
   * Reads visible replies from Bob (macOS Messages DB + Email rail when configured)
   * into ledger/bob-threads.jsonl, avoiding outbound duplicates and flagging double-opt-in pitches.
   */
  async syncReplies(limit = 30, opts: { includeEmail?: boolean } = {}): Promise<BobSyncResult> {
    const existing = this.ledgers.bobThreads.readAll();
    const seenExternalIds = new Set(existing.map((r) => r.externalId));
    const localOutboundSends = existing.filter(
      (r) => r.direction === 'outbound' && r.externalId.startsWith('imsg_'),
    );
    const newMessages: BobThreadRecord[] = [];
    const pitchesDetected: BobThreadRecord[] = [];

    const imsgEntries = await this.imessage
      .readRecentWithHandle(this.policy.bob.imessageHandle, limit)
      .catch(() => []);

    const nowIso = new Date().toISOString();
    for (const entry of imsgEntries) {
      if (seenExternalIds.has(entry.guid)) continue;
      const direction: 'inbound' | 'outbound' = entry.isFromMe ? 'outbound' : 'inbound';

      // Avoid recording duplicate outbound row when Alice just sent via AppleScript
      if (direction === 'outbound') {
        const norm = normalizeTextForDedupe(entry.text);
        const entryTs = new Date(entry.timestamp).getTime();
        const isLocalEcho = localOutboundSends.some(
          (o) =>
            normalizeTextForDedupe(o.text) === norm &&
            Math.abs(new Date(o.timestamp).getTime() - entryTs) <= 180_000,
        );
        if (isLocalEcho) {
          seenExternalIds.add(entry.guid);
          continue;
        }
      }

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

    // Poll email rail only when email is the active Bob rail (or explicitly requested) to avoid slow inbox polls during iMessage waits
    const shouldPollEmail =
      opts.includeEmail ?? this.policy.bob.defaultRail === 'email';
    if (shouldPollEmail && this.email && this.policy.bob.email) {
      const emailReplies = await this.email.listRecentInboxReplies().catch(() => []);
      const bobEmailLower = this.policy.bob.email.trim().toLowerCase();
      for (const reply of emailReplies) {
        if (reply.fromEmail.toLowerCase() !== bobEmailLower) continue;
        if (seenExternalIds.has(reply.externalMessageId)) continue;
        const text = reply.snippet.trim() || reply.subject.trim();
        if (!text) continue;
        const pitchDetected = detectBobPitch(text);
        const rec: BobThreadRecord = {
          id: `bob_${crypto.randomBytes(4).toString('hex')}`,
          direction: 'inbound',
          rail: 'email',
          externalId: reply.externalMessageId,
          sender: this.policy.bob.displayName,
          text,
          timestamp: reply.receivedAt,
          syncedAt: nowIso,
          pitchDetected,
        };
        this.ledgers.bobThreads.append(rec);
        seenExternalIds.add(reply.externalMessageId);
        newMessages.push(rec);
        if (pitchDetected) pitchesDetected.push(rec);
      }
    }

    return {
      newMessages,
      pitchesDetected,
      totalRecorded: existing.length + newMessages.length,
    };
  }

  /**
   * Waits for Bob to reply after `sinceIso` (handling Bob's debounce + multi-bubble burst),
   * then returns the coalesced inbound turn(s).
   */
  async waitForReply(opts: {
    sinceIso?: string;
    timeoutSeconds?: number;
    pollIntervalMs?: number;
    settleMs?: number;
  } = {}): Promise<{
    received: boolean;
    turns: BobCoalescedTurn[];
    rawMessages: BobThreadRecord[];
    waitedMs: number;
  }> {
    const startMs = Date.now();
    const sinceMs = opts.sinceIso ? new Date(opts.sinceIso).getTime() : startMs - 2_000;
    const timeoutMs = Math.max(1_000, (opts.timeoutSeconds ?? 90) * 1000);
    const pollMs = Math.max(250, opts.pollIntervalMs ?? 2_000);
    const settleMs = Math.max(0, opts.settleMs ?? 4_000);

    let firstArrivalMs: number | undefined;
    const collected = new Map<string, BobThreadRecord>();

    while (Date.now() - startMs < timeoutMs) {
      await this.syncReplies(25);
      const history = this.getHistory(30);
      for (const m of history) {
        if (m.direction === 'inbound' && new Date(m.timestamp).getTime() >= sinceMs) {
          if (!collected.has(m.externalId)) {
            collected.set(m.externalId, m);
            if (!firstArrivalMs) firstArrivalMs = Date.now();
          }
        }
      }
      if (firstArrivalMs && Date.now() - firstArrivalMs >= settleMs) {
        break;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }

    const rawMessages = Array.from(collected.values()).sort((a, b) =>
      a.timestamp.localeCompare(b.timestamp),
    );
    return {
      received: rawMessages.length > 0,
      turns: coalesceBobTurns(rawMessages),
      rawMessages,
      waitedMs: Date.now() - startMs,
    };
  }

  /**
   * High-level status summary of the Alice <-> Bob conversation:
   * coalesced recent turns, unanswered Bob questions, and open double-opt-in pitches.
   */
  getStatus(limitTurns = 6): BobThreadStatus {
    const history = this.getHistory(100);
    const turns = coalesceBobTurns(history);
    const recentTurns = turns.slice(-limitTurns);
    const lastOutbound = [...turns].reverse().find((t) => t.direction === 'outbound');
    const lastInbound = [...turns].reverse().find((t) => t.direction === 'inbound');

    const inboundAfterLastOutbound = turns.filter(
      (t) =>
        t.direction === 'inbound' &&
        (!lastOutbound || t.startedAt > lastOutbound.endedAt),
    );
    const latestQuestionTurn = [...inboundAfterLastOutbound]
      .reverse()
      .find((t) => looksLikeQuestion(t.text));
    const pendingPitches = inboundAfterLastOutbound.filter((t) => detectBobPitch(t.text));
    const bundle = buildPublicContextBundle(this.paths);

    return {
      bobDisplayName: this.policy.bob.displayName,
      defaultRail: this.policy.bob.defaultRail,
      bobHandle: this.policy.bob.imessageHandle,
      bobEmail: this.policy.bob.email,
      totalMessages: history.length,
      lastOutboundAt: lastOutbound?.endedAt,
      lastOutboundPreview: lastOutbound?.text.slice(0, 160),
      lastInboundAt: lastInbound?.endedAt,
      lastInboundText: lastInbound?.text,
      bobWaitingForAnswer: Boolean(latestQuestionTurn),
      unansweredBobQuestion: latestQuestionTurn?.text,
      pendingPitches,
      recentTurns,
      publicMandateFiles: bundle.sourceFiles,
    };
  }
}
