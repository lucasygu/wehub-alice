import crypto from 'node:crypto';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import type { ApprovalItem, ApprovalQueue } from '../core/approval.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import {
  extractEmailDomain,
  isCorporateDomain,
  materializeById,
  type AliceLedgers,
  type LinkedInActivityRecord,
  type LinkedInInviteStatus,
} from '../core/ledger.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';
import { buildPublicContextBundle } from '../core/workspace.js';

export type LinkedInActionType = 'profile_view' | 'connect_note' | 'dm' | 'post' | 'comment';

export interface LinkedInRateCheck {
  allowed: boolean;
  reason?: string;
  usedToday: number;
  dailyCap: number;
  usedThisWeek?: number;
  weeklyCap?: number;
  freeNotesUsedThisMonth?: number;
  freeNotesMonthlyCap?: number;
  inQuietHours: boolean;
  suggestedDelaySeconds: number;
}

function getLocalHour(date: Date, timeZone: string): number {
  try {
    const str = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(date);
    return Number(str);
  } catch {
    return date.getUTCHours();
  }
}

export function isInQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  if (start > end) {
    // Wraps midnight, e.g. 22:00 -> 07:00
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

/**
 * Rate-limited LinkedIn Outreach Connector:
 * enforces hard daily + weekly caps, Free vs Premium connect-note caps, 21-day pending invite
 * withdrawal tracking, comment warm-up quotas, quiet hours, same-company collision warnings,
 * Disclosure Gate, and mandatory human approval before any outbound action.
 */
export class LinkedInConnector implements VerifiableConnector {
  readonly name = 'linkedin';
  private readonly paths: AlicePaths;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly approvals: ApprovalQueue;
  private readonly ledgers: AliceLedgers;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: {
    paths: AlicePaths;
    policy: AlicePolicy;
    secrets: AliceSecrets;
    approvals: ApprovalQueue;
    ledgers: AliceLedgers;
    fetchImpl?: typeof fetch;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.approvals = deps.approvals;
    this.ledgers = deps.ledgers;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private dailyCapFor(action: LinkedInActionType): number {
    const li = this.policy.linkedin;
    switch (action) {
      case 'profile_view':
        return li.maxDailyProfileViews;
      case 'connect_note':
        return li.maxDailyConnectNotes;
      case 'dm':
        return li.maxDailyMessages;
      case 'comment':
        return li.maxDailyComments;
      case 'post':
        return 3;
    }
  }

  checkRateLimit(action: LinkedInActionType, now = new Date()): LinkedInRateCheck {
    const li = this.policy.linkedin;
    const tz = this.policy.profile.timezone || 'America/Toronto';
    const hour = getLocalHour(now, tz);
    const inQuietHours = isInQuietHours(hour, li.quietHoursStart, li.quietHoursEnd);

    const allExecuted = materializeById(this.ledgers.linkedinActivity.readAll()).filter(
      (r) => r.status === 'executed',
    );
    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    const executedToday = allExecuted.filter(
      (r) => r.action === action && new Date(r.timestamp).getTime() >= dayStart.getTime(),
    );

    const weekStartMs = now.getTime() - 7 * 24 * 60 * 60 * 1000;
    const connectsThisWeek = allExecuted.filter(
      (r) => r.action === 'connect_note' && new Date(r.timestamp).getTime() >= weekStartMs,
    ).length;

    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const connectsThisMonth = allExecuted.filter(
      (r) => r.action === 'connect_note' && new Date(r.timestamp).getTime() >= monthStart.getTime(),
    ).length;

    const dailyCap = this.dailyCapFor(action);
    const usedToday = executedToday.length;
    const span = Math.max(1, li.maxDelaySeconds - li.minDelaySeconds);
    const suggestedDelaySeconds = li.minDelaySeconds + Math.floor(Math.random() * span);

    const base: LinkedInRateCheck = {
      allowed: true,
      usedToday,
      dailyCap,
      usedThisWeek: action === 'connect_note' ? connectsThisWeek : undefined,
      weeklyCap: action === 'connect_note' ? li.maxWeeklyConnects : undefined,
      freeNotesUsedThisMonth:
        action === 'connect_note' && li.accountTier === 'free' ? connectsThisMonth : undefined,
      freeNotesMonthlyCap:
        action === 'connect_note' && li.accountTier === 'free'
          ? li.maxMonthlyFreeConnectNotes
          : undefined,
      inQuietHours,
      suggestedDelaySeconds,
    };

    if (!li.enabled) {
      return {
        ...base,
        allowed: false,
        reason: 'LinkedIn connector is disabled in policy.yaml (linkedin.enabled = false).',
      };
    }

    if (inQuietHours) {
      return {
        ...base,
        allowed: false,
        reason: `LinkedIn quiet-hours guard active (${li.quietHoursStart}:00–${li.quietHoursEnd}:00 ${tz}). Try again during daytime hours.`,
      };
    }

    if (usedToday >= dailyCap) {
      return {
        ...base,
        allowed: false,
        reason: `LinkedIn daily cap reached for ${action} (${usedToday}/${dailyCap}). Cooling down until tomorrow.`,
      };
    }

    if (action === 'connect_note' && connectsThisWeek >= li.maxWeeklyConnects) {
      return {
        ...base,
        allowed: false,
        reason: `LinkedIn weekly connect cap reached (${connectsThisWeek}/${li.maxWeeklyConnects}). Wait until older invites roll off.`,
      };
    }

    if (
      action === 'connect_note' &&
      li.accountTier === 'free' &&
      connectsThisMonth >= li.maxMonthlyFreeConnectNotes
    ) {
      return {
        ...base,
        allowed: false,
        reason: `Free LinkedIn personalized connect-note cap reached (${connectsThisMonth}/${li.maxMonthlyFreeConnectNotes} this month). Upgrade to Premium (set linkedin.accountTier: premium) or connect without a note.`,
      };
    }

    const latestExecuted = allExecuted.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    if (latestExecuted) {
      const elapsedSec = (now.getTime() - new Date(latestExecuted.timestamp).getTime()) / 1000;
      if (elapsedSec < li.minDelaySeconds) {
        return {
          ...base,
          allowed: false,
          reason: `LinkedIn cooldown active: wait ${Math.ceil(li.minDelaySeconds - elapsedSec)}s before next action.`,
        };
      }
    }

    return base;
  }

  /**
   * Lists pending invitations older than `withdrawPendingAfterDays` (default 21 days)
   * so the user can withdraw them before LinkedIn restricts the account.
   */
  listWithdrawDueInvites(now = new Date()): LinkedInActivityRecord[] {
    const cutoffDays = this.policy.linkedin.withdrawPendingAfterDays ?? 21;
    const cutoffMs = now.getTime() - cutoffDays * 24 * 60 * 60 * 1000;
    return materializeById(this.ledgers.linkedinActivity.readAll())
      .filter(
        (r) =>
          r.action === 'connect_note' &&
          r.status === 'executed' &&
          (r.inviteStatus === undefined || r.inviteStatus === 'pending') &&
          new Date(r.timestamp).getTime() <= cutoffMs,
      )
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  markInviteStatus(
    activityId: string,
    inviteStatus: LinkedInInviteStatus,
    now = new Date(),
  ): LinkedInActivityRecord {
    const existing = materializeById(this.ledgers.linkedinActivity.readAll()).find(
      (r) => r.id === activityId,
    );
    if (!existing) throw new Error(`LinkedIn activity "${activityId}" not found.`);
    const updated: LinkedInActivityRecord = {
      ...existing,
      inviteStatus,
      acceptedAt: inviteStatus === 'accepted' ? now.toISOString() : existing.acceptedAt,
      withdrawnAt: inviteStatus === 'withdrawn' ? now.toISOString() : existing.withdrawnAt,
    };
    this.ledgers.linkedinActivity.append(updated);
    return updated;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    const li = this.policy.linkedin;
    if (!li.enabled) {
      return makeDoctorResult(
        this.name,
        'disabled',
        'LinkedIn connector is disabled (linkedin.enabled = false).',
        { caps: { views: li.maxDailyProfileViews, notes: li.maxDailyConnectNotes, dms: li.maxDailyMessages, comments: li.maxDailyComments } },
        'Set linkedin.enabled: true in policy.yaml to turn on rate-limited LinkedIn drafting.',
      );
    }

    const dmCheck = this.checkRateLimit('dm');
    const noteCheck = this.checkRateLimit('connect_note');
    const commentCheck = this.checkRateLimit('comment');
    const withdrawDue = this.listWithdrawDueInvites();

    if (li.bridgeEndpoint) {
      try {
        const res = await this.fetchImpl(`${li.bridgeEndpoint.replace(/\/+$/, '')}/health`, {
          headers: this.secrets.linkedinBridgeToken
            ? { Authorization: `Bearer ${this.secrets.linkedinBridgeToken}` }
            : undefined,
        });
        if (!res.ok) {
          return makeDoctorResult(
            this.name,
            'failed',
            `LinkedIn local bridge returned HTTP ${res.status}.`,
            { bridgeEndpoint: li.bridgeEndpoint },
          );
        }
        return makeDoctorResult(
          this.name,
          'ok',
          `LinkedIn bridge healthy (${noteCheck.usedToday}/${noteCheck.dailyCap} notes, ${commentCheck.usedToday}/${commentCheck.dailyCap} comments, ${dmCheck.usedToday}/${dmCheck.dailyCap} DMs; tier=${li.accountTier}, withdrawDue=${withdrawDue.length}).`,
          { bridgeEndpoint: li.bridgeEndpoint, inQuietHours: dmCheck.inQuietHours, withdrawDue: withdrawDue.length },
        );
      } catch (err) {
        return makeDoctorResult(
          this.name,
          'failed',
          `LinkedIn bridge unreachable at ${li.bridgeEndpoint}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return makeDoctorResult(
      this.name,
      'ok',
      `LinkedIn human-gated draft mode ready (${noteCheck.usedToday}/${noteCheck.dailyCap} notes, ${commentCheck.usedToday}/${commentCheck.dailyCap} comments, ${dmCheck.usedToday}/${dmCheck.dailyCap} DMs used today; tier=${li.accountTier}${withdrawDue.length ? `, ${withdrawDue.length} invite(s) due for 21d withdrawal` : ''}).`,
      {
        mode: 'human_gated_draft',
        accountTier: li.accountTier,
        inQuietHours: dmCheck.inQuietHours,
        withdrawDueCount: withdrawDue.length,
      },
    );
  }

  draftAction(input: {
    action: LinkedInActionType;
    targetUrl: string;
    body: string;
    company?: string;
    companyDomain?: string;
    contactName?: string;
    sourceFiles?: string[];
    now?: Date;
  }): ApprovalItem {
    const rate = this.checkRateLimit(input.action, input.now);
    if (!rate.allowed) {
      throw new Error(rate.reason ?? 'LinkedIn rate limit blocked action.');
    }

    const maxChars = this.policy.linkedin.accountTier === 'free' ? 200 : 300;
    if (input.action === 'connect_note' && input.body.trim().length > maxChars) {
      throw new Error(
        `LinkedIn connection note exceeds ${maxChars} characters for "${this.policy.linkedin.accountTier}" tier (${input.body.trim().length}). Shorten it first.`,
      );
    }

    // CASL / AU Spam Act & zero-pitch DM #1 hygiene check
    const warnings: string[] = [];
    if (input.action === 'dm' && /https?:\/\//i.test(input.body)) {
      warnings.push(
        'LinkedIn DM contains a URL. Keep DM #1 link-free and non-promotional (CASL / AU Spam Act compliance & higher reply rate).',
      );
    }

    // Same-company multi-channel collision check (Jade's rule: if company already engaged, use light non-pitch connect)
    const domain = input.companyDomain?.trim().toLowerCase();
    const companyLower = input.company?.trim().toLowerCase();
    const priorEmail = materializeById(this.ledgers.outreach.readAll()).find(
      (r) =>
        Boolean(r.sentAt) &&
        ((domain && isCorporateDomain(domain) && (r.companyDomain ?? extractEmailDomain(r.recipientEmail)) === domain) ||
          (companyLower && r.company?.toLowerCase() === companyLower)),
    );
    if (priorEmail) {
      warnings.push(
        `Company "${priorEmail.company ?? domain}" was already emailed (${priorEmail.recipientEmail} on ${priorEmail.sentAt?.slice(0, 10)}). Keep this LinkedIn touch light and non-pitch.`,
      );
    }

    const bundle = buildPublicContextBundle(this.paths);
    const sourceFiles = input.sourceFiles ?? bundle.sourceFiles;
    const disclosure = runDisclosureGate({
      text: input.body,
      destination: 'linkedin',
      sourceFiles,
      paths: this.paths,
      policy: this.policy,
    });

    const activityId = `li_${crypto.randomBytes(4).toString('hex')}`;
    const approval = this.approvals.enqueue({
      kind: 'linkedin_action',
      channel: `linkedin:${input.action}`,
      recipient: input.targetUrl,
      body: input.body.trim(),
      sourceFiles,
      metadata: {
        activityId,
        linkedinAction: input.action,
        targetUrl: input.targetUrl,
        company: input.company,
        companyDomain: domain,
        contactName: input.contactName,
        suggestedDelaySeconds: rate.suggestedDelaySeconds,
        warnings: warnings.length ? warnings : undefined,
      },
      checks: { disclosure },
      now: input.now,
    });

    this.ledgers.linkedinActivity.append({
      id: activityId,
      action: input.action,
      targetUrl: input.targetUrl,
      company: input.company,
      companyDomain: domain,
      contactName: input.contactName,
      timestamp: (input.now ?? new Date()).toISOString(),
      status: 'drafted',
      inviteStatus: input.action === 'connect_note' ? 'pending' : undefined,
      approvalId: approval.id,
    });

    return approval;
  }

  async executeApproved(approvalId: string, now = new Date()): Promise<{
    approval: ApprovalItem;
    activity: LinkedInActivityRecord;
    mode: 'bridge' | 'human_copy_paste';
  }> {
    const item = this.approvals.get(approvalId, now);
    if (!item) throw new Error(`Approval "${approvalId}" not found.`);
    if (item.kind !== 'linkedin_action') {
      throw new Error(`Approval "${approvalId}" is kind "${item.kind}", expected "linkedin_action".`);
    }
    if (item.status !== 'approved') {
      throw new Error(`Refusing unapproved LinkedIn action "${approvalId}" (status: ${item.status}).`);
    }

    const action = (item.metadata.linkedinAction as LinkedInActionType) ?? 'dm';
    const rate = this.checkRateLimit(action, now);
    if (!rate.allowed) {
      this.approvals.markFailed(approvalId, rate.reason ?? 'rate_limited', now);
      throw new Error(rate.reason ?? 'LinkedIn rate limit blocked execution.');
    }

    let mode: 'bridge' | 'human_copy_paste' = 'human_copy_paste';
    const receipt: Record<string, unknown> = {
      action,
      targetUrl: item.recipient,
      suggestedDelaySeconds: rate.suggestedDelaySeconds,
    };

    if (this.policy.linkedin.bridgeEndpoint) {
      const res = await this.fetchImpl(
        `${this.policy.linkedin.bridgeEndpoint.replace(/\/+$/, '')}/execute`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.secrets.linkedinBridgeToken
              ? { Authorization: `Bearer ${this.secrets.linkedinBridgeToken}` }
              : {}),
          },
          body: JSON.stringify({
            action,
            targetUrl: item.recipient,
            body: item.body,
          }),
        },
      );
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        this.approvals.markFailed(approvalId, `LinkedIn bridge failed (${res.status}): ${errTxt}`, now);
        throw new Error(`LinkedIn bridge failed (${res.status}): ${errTxt}`);
      }
      mode = 'bridge';
      receipt.bridgeDispatched = true;
    } else {
      receipt.instructions = 'Approved for manual paste into LinkedIn (no auto-click bridge configured).';
    }

    const activityId =
      typeof item.metadata.activityId === 'string'
        ? item.metadata.activityId
        : `li_${crypto.randomBytes(4).toString('hex')}`;
    const activity: LinkedInActivityRecord = {
      id: activityId,
      action,
      targetUrl: item.recipient,
      company: item.metadata.company as string | undefined,
      companyDomain: item.metadata.companyDomain as string | undefined,
      contactName: item.metadata.contactName as string | undefined,
      timestamp: now.toISOString(),
      status: 'executed',
      inviteStatus: action === 'connect_note' ? 'pending' : undefined,
      approvalId: item.id,
    };
    this.ledgers.linkedinActivity.append(activity);
    const executed = this.approvals.markExecuted(item.id, receipt, now);
    return { approval: executed, activity, mode };
  }
}
