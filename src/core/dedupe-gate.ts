import type { AlicePolicy } from '../config.js';
import {
  extractEmailDomain,
  isCorporateDomain,
  materializeById,
  type LinkedInActivityRecord,
  type OutreachRecord,
  type PortalRecord,
  type TargetRecord,
} from './ledger.js';

export interface DedupeCheckResult {
  passed: boolean;
  reason?: string;
  warnings?: string[];
  sentTodayCount: number;
  lastSentAt?: string;
}

export function runDedupeAndQuotaCheck(input: {
  recipientEmail: string;
  records: OutreachRecord[];
  policy: AlicePolicy;
  targets?: TargetRecord[];
  portals?: PortalRecord[];
  linkedinActivity?: LinkedInActivityRecord[];
  company?: string;
  now?: Date;
  allowFollowup?: boolean;
}): DedupeCheckResult {
  const now = input.now ?? new Date();
  const normalized = input.recipientEmail.trim().toLowerCase();
  const domain = extractEmailDomain(normalized);
  const latest = materializeById(input.records);
  const warnings: string[] = [];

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

  // Target-level hard-blocks: excluded targets & undeliverable/risky verified emails
  if (input.targets?.length) {
    const latestTargets = materializeById(input.targets);
    const target = latestTargets.find((t) => t.email?.trim().toLowerCase() === normalized);
    if (target) {
      if (target.tier === 'exclude' || target.fit === 'no') {
        return {
          passed: false,
          sentTodayCount,
          reason: `Target "${target.company}" (${normalized}) is marked excluded${target.excludeReason ? `: ${target.excludeReason}` : ''}. Do not contact.`,
        };
      }
      if (
        target.emailVerificationStatus === 'undeliverable' ||
        target.emailVerificationStatus === 'risky'
      ) {
        return {
          passed: false,
          sentTodayCount,
          reason: `Email ${normalized} verification status is "${target.emailVerificationStatus}". Find a verified alternative address before sending.`,
        };
      }
    }
  }

  // Multi-channel collision awareness (vendor portals, public tenders, LinkedIn)
  if (input.portals?.length) {
    const latestPortals = materializeById(input.portals);
    const companyLower = input.company?.trim().toLowerCase();
    const matchedPortals = latestPortals.filter(
      (p) =>
        (domain && isCorporateDomain(domain) && p.companyDomain?.toLowerCase() === domain) ||
        (companyLower && p.company.toLowerCase() === companyLower),
    );
    for (const p of matchedPortals) {
      if (p.kind === 'public_tender' && p.status !== 'closed') {
        warnings.push(
          `Company "${p.company}" has an active public tender (${p.portalName}${p.deadlineIso ? `, due ${p.deadlineIso.slice(0, 10)}` : ''}). Follow official procurement rules rather than cold marketing.`,
        );
      } else if (p.status === 'submitted' || p.status === 'approved') {
        warnings.push(
          `Vendor portal "${p.portalName}" already ${p.status} for "${p.company}" (${p.submittedAt?.slice(0, 10) ?? 'recorded'}). Reference it rather than duplicating registration.`,
        );
      }
    }
  }

  if (input.linkedinActivity?.length && domain && isCorporateDomain(domain)) {
    const liMatches = input.linkedinActivity.filter(
      (a) => a.status === 'executed' && a.companyDomain?.toLowerCase() === domain,
    );
    if (liMatches.length > 0) {
      warnings.push(
        `Team already has ${liMatches.length} executed LinkedIn touch(es) at @${domain}. Coordinate messaging so you do not send duplicate pitches.`,
      );
    }
  }

  // Company-level staggering check (prevent blasting multiple people at the same company on the same day)
  const companyCooldown = input.policy.outreach.sameCompanyCooldownDays ?? 3;
  if (!input.allowFollowup && companyCooldown > 0 && domain && isCorporateDomain(domain)) {
    const colleagueRecent = latest
      .filter((r) => {
        if (r.recipientEmail.trim().toLowerCase() === normalized) return false;
        const rDom = r.companyDomain ?? extractEmailDomain(r.recipientEmail);
        return rDom === domain && Boolean(r.sentAt);
      })
      .sort((a, b) => (b.sentAt ?? '').localeCompare(a.sentAt ?? ''))[0];
    if (colleagueRecent?.sentAt) {
      const elapsedDays =
        (now.getTime() - new Date(colleagueRecent.sentAt).getTime()) / (24 * 60 * 60 * 1000);
      if (elapsedDays < companyCooldown) {
        const remaining = Math.ceil(companyCooldown - elapsedDays);
        warnings.push(
          `Same-company stagger warning: colleague ${colleagueRecent.recipientEmail} at @${domain} was emailed on ${colleagueRecent.sentAt.slice(0, 10)} (${remaining}d left in ${companyCooldown}d stagger window). Vary the angle or stagger timing.`,
        );
      }
    }
  }

  const matching = latest
    .filter((r) => r.recipientEmail.trim().toLowerCase() === normalized)
    .sort((a, b) => (b.sentAt ?? b.createdAt).localeCompare(a.sentAt ?? a.createdAt));

  const recent = matching[0];
  if (!recent) {
    return {
      passed: true,
      sentTodayCount,
      warnings: warnings.length ? warnings : undefined,
    };
  }

  if (recent.status === 'opted_out' || recent.status === 'do_not_contact') {
    return {
      passed: false,
      sentTodayCount,
      lastSentAt: recent.sentAt,
      reason: `Recipient ${normalized} is marked "${recent.status}". Do not contact again.`,
    };
  }

  if (recent.status === 'replied') {
    return {
      passed: true,
      sentTodayCount,
      lastSentAt: recent.sentAt,
      warnings: warnings.length ? warnings : undefined,
    };
  }

  if (
    input.allowFollowup &&
    recent.nextFollowupAt &&
    new Date(recent.nextFollowupAt).getTime() <= now.getTime()
  ) {
    return {
      passed: true,
      sentTodayCount,
      lastSentAt: recent.sentAt,
      warnings: warnings.length ? warnings : undefined,
    };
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

  return {
    passed: true,
    sentTodayCount,
    lastSentAt: recent.sentAt,
    warnings: warnings.length ? warnings : undefined,
  };
}
