import crypto from 'node:crypto';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import type { ApprovalItem, ApprovalQueue } from '../core/approval.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import type { AliceLedgers, LinkedInActivityRecord } from '../core/ledger.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';
import { buildPublicContextBundle } from '../core/workspace.js';

export type LinkedInActionType = 'profile_view' | 'connect_note' | 'dm' | 'post';

export interface LinkedInRateCheck {
  allowed: boolean;
  reason?: string;
  usedToday: number;
  dailyCap: number;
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
 * enforces hard daily caps, quiet hours, jittered spacing, Disclosure Gate,
 * and mandatory human approval before any connect note, DM, or post.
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
      case 'post':
        return 3;
    }
  }

  checkRateLimit(action: LinkedInActionType, now = new Date()): LinkedInRateCheck {
    const li = this.policy.linkedin;
    const tz = this.policy.profile.timezone || 'America/Toronto';
    const hour = getLocalHour(now, tz);
    const inQuietHours = isInQuietHours(hour, li.quietHoursStart, li.quietHoursEnd);

    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    const executedToday = this.ledgers.linkedinActivity
      .readAll()
      .filter(
        (r) =>
          r.status === 'executed' &&
          r.action === action &&
          new Date(r.timestamp).getTime() >= dayStart.getTime(),
      );

    const dailyCap = this.dailyCapFor(action);
    const usedToday = executedToday.length;
    const span = Math.max(1, li.maxDelaySeconds - li.minDelaySeconds);
    const suggestedDelaySeconds = li.minDelaySeconds + Math.floor(Math.random() * span);

    if (!li.enabled) {
      return {
        allowed: false,
        reason: 'LinkedIn connector is disabled in policy.yaml (linkedin.enabled = false).',
        usedToday,
        dailyCap,
        inQuietHours,
        suggestedDelaySeconds,
      };
    }

    if (inQuietHours) {
      return {
        allowed: false,
        reason: `LinkedIn quiet-hours guard active (${li.quietHoursStart}:00–${li.quietHoursEnd}:00 ${tz}). Try again during daytime hours.`,
        usedToday,
        dailyCap,
        inQuietHours,
        suggestedDelaySeconds,
      };
    }

    if (usedToday >= dailyCap) {
      return {
        allowed: false,
        reason: `LinkedIn daily cap reached for ${action} (${usedToday}/${dailyCap}). Cooling down until tomorrow.`,
        usedToday,
        dailyCap,
        inQuietHours,
        suggestedDelaySeconds,
      };
    }

    const latestExecuted = this.ledgers.linkedinActivity
      .readAll()
      .filter((r) => r.status === 'executed')
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    if (latestExecuted) {
      const elapsedSec = (now.getTime() - new Date(latestExecuted.timestamp).getTime()) / 1000;
      if (elapsedSec < li.minDelaySeconds) {
        return {
          allowed: false,
          reason: `LinkedIn cooldown active: wait ${Math.ceil(li.minDelaySeconds - elapsedSec)}s before next action.`,
          usedToday,
          dailyCap,
          inQuietHours,
          suggestedDelaySeconds,
        };
      }
    }

    return {
      allowed: true,
      usedToday,
      dailyCap,
      inQuietHours,
      suggestedDelaySeconds,
    };
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    const li = this.policy.linkedin;
    if (!li.enabled) {
      return makeDoctorResult(
        this.name,
        'disabled',
        'LinkedIn connector is disabled (linkedin.enabled = false).',
        { caps: { views: li.maxDailyProfileViews, notes: li.maxDailyConnectNotes, dms: li.maxDailyMessages } },
        'Set linkedin.enabled: true in policy.yaml to turn on rate-limited LinkedIn drafting.',
      );
    }

    const dmCheck = this.checkRateLimit('dm');
    const noteCheck = this.checkRateLimit('connect_note');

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
          `LinkedIn bridge healthy (${noteCheck.usedToday}/${noteCheck.dailyCap} notes, ${dmCheck.usedToday}/${dmCheck.dailyCap} DMs used today).`,
          { bridgeEndpoint: li.bridgeEndpoint, inQuietHours: dmCheck.inQuietHours },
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
      `LinkedIn human-gated draft mode ready (${noteCheck.usedToday}/${noteCheck.dailyCap} notes, ${dmCheck.usedToday}/${dmCheck.dailyCap} DMs used today).`,
      { mode: 'human_gated_draft', inQuietHours: dmCheck.inQuietHours },
    );
  }

  draftAction(input: {
    action: LinkedInActionType;
    targetUrl: string;
    body: string;
    sourceFiles?: string[];
    now?: Date;
  }): ApprovalItem {
    const rate = this.checkRateLimit(input.action, input.now);
    if (!rate.allowed) {
      throw new Error(rate.reason ?? 'LinkedIn rate limit blocked action.');
    }

    if (input.action === 'connect_note' && input.body.trim().length > 300) {
      throw new Error(
        `LinkedIn connection note exceeds 300 characters (${input.body.trim().length}). Shorten it first.`,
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

    const approval = this.approvals.enqueue({
      kind: 'linkedin_action',
      channel: `linkedin:${input.action}`,
      recipient: input.targetUrl,
      body: input.body.trim(),
      sourceFiles,
      metadata: {
        linkedinAction: input.action,
        targetUrl: input.targetUrl,
        suggestedDelaySeconds: rate.suggestedDelaySeconds,
      },
      checks: { disclosure },
      now: input.now,
    });

    this.ledgers.linkedinActivity.append({
      id: `li_${crypto.randomBytes(4).toString('hex')}`,
      action: input.action,
      targetUrl: input.targetUrl,
      timestamp: (input.now ?? new Date()).toISOString(),
      status: 'drafted',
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

    const activity: LinkedInActivityRecord = {
      id: `li_${crypto.randomBytes(4).toString('hex')}`,
      action,
      targetUrl: item.recipient,
      timestamp: now.toISOString(),
      status: 'executed',
      approvalId: item.id,
    };
    this.ledgers.linkedinActivity.append(activity);
    const executed = this.approvals.markExecuted(item.id, receipt, now);
    return { approval: executed, activity, mode };
  }
}
