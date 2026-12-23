import type { AlicePolicy } from '../config.js';
import { materializeById, type OutreachRecord } from './ledger.js';

export interface DedupeCheckResult {
  passed: boolean;
  reason?: string;
  sentTodayCount: number;
  lastSentAt?: string;
}

export function runDedupeAndQuotaCheck(input: {
  recipientEmail: string;
  records: OutreachRecord[];
  policy: AlicePolicy;
  now?: Date;
  allowFollowup?: boolean;
}): DedupeCheckResult {
  const now = input.now ?? new Date();
  const normalized = input.recipientEmail.trim().toLowerCase();
  const latest = materializeById(input.records);

  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const sentTodayCount = latest.filter(
    (r) => r.sentAt && new Date(r.sentAt).getTime() >= dayStart.getTime(),
  ).length;

  if (sentTodayCount >= input.policy.outreach.maxDailyEmails) {
    return {
      passed: false,
      sentTodayCount,
      reason: `Daily email cap reached (${sentTodayCount}/${input.policy.outreach.maxDailyEmails}). Wait until tomorrow or adjust policy.outreach.maxDailyEmails.`,
    };
  }

  const matching = latest
    .filter((r) => r.recipientEmail.trim().toLowerCase() === normalized)
    .sort((a, b) => (b.sentAt ?? b.createdAt).localeCompare(a.sentAt ?? a.createdAt));

  const recent = matching[0];
  if (!recent) {
    return { passed: true, sentTodayCount };
  }

  if (recent.status === 'opted_out') {
    return {
      passed: false,
      sentTodayCount,
      lastSentAt: recent.sentAt,
      reason: `Recipient ${normalized} previously opted out. Do not contact again.`,
    };
  }

  if (recent.status === 'replied') {
    return { passed: true, sentTodayCount, lastSentAt: recent.sentAt };
  }

  if (
    input.allowFollowup &&
    recent.nextFollowupAt &&
    new Date(recent.nextFollowupAt).getTime() <= now.getTime()
  ) {
    return { passed: true, sentTodayCount, lastSentAt: recent.sentAt };
  }

  if (recent.sentAt) {
    const elapsedDays = (now.getTime() - new Date(recent.sentAt).getTime()) / (24 * 60 * 60 * 1000);
    if (elapsedDays < input.policy.outreach.cooldownDays) {
      const remaining = Math.ceil(input.policy.outreach.cooldownDays - elapsedDays);
      return {
        passed: false,
        sentTodayCount,
        lastSentAt: recent.sentAt,
        reason: `Already emailed ${normalized} on ${recent.sentAt.slice(0, 10)} (${remaining}d left in ${input.policy.outreach.cooldownDays}d cooldown).`,
      };
    }
  }

  return { passed: true, sentTodayCount, lastSentAt: recent.sentAt };
}
