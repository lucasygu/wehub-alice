import type { AlicePolicy } from '../config.js';
import { listPortals } from './feedback-portal.js';
import { materializeById, type AliceLedgers } from './ledger.js';

export interface OutreachReport {
  generatedAt: string;
  windowDays: number;
  email: {
    totalSent: number;
    sentInWindow: number;
    scheduled: number;
    replied: number;
    positiveReplies: number;
    replyRatePct: number;
    positiveReplyRatePct: number;
    followupsDue: number;
    paused: number;
    optedOut: number;
    humanOpens: number;
    proxyOrSelfOpensIgnored: number;
  };
  targets: {
    total: number;
    tierA: number;
    tierB: number;
    tierC: number;
    excluded: number;
    verifiedDeliverable: number;
    blockedUndeliverableOrRisky: number;
    ndaExecuted: number;
  };
  linkedin: {
    connectsSent: number;
    commentsPosted: number;
    dmsSent: number;
    invitesWithdrawDueCount: number;
  };
  portals: {
    total: number;
    submitted: number;
    upcomingDeadlines: Array<{
      id: string;
      company: string;
      portalName: string;
      deadlineIso: string;
    }>;
  };
  meetings: {
    total: number;
    confirmed: number;
  };
  feedbackCount: number;
}

/**
 * Generates an honest outreach performance report focused on real replies,
 * qualified meetings, opt-outs, and proxy-filtered opens (ignoring Apple MPP / Gmail proxy noise).
 */
export function buildOutreachReport(
  ledgers: AliceLedgers,
  policy: AlicePolicy,
  opts: { days?: number; now?: Date } = {},
): OutreachReport {
  const now = opts.now ?? new Date();
  const windowDays = opts.days ?? 7;
  const windowStart = now.getTime() - windowDays * 24 * 60 * 60 * 1000;

  const outreach = materializeById(ledgers.outreach.readAll());
  const sentAll = outreach.filter((r) => Boolean(r.sentAt));
  const sentInWindow = sentAll.filter((r) => new Date(r.sentAt!).getTime() >= windowStart);
  const replied = outreach.filter((r) => r.status === 'replied' || Boolean(r.repliedAt));
  const positiveReplies = replied.filter((r) => r.positiveReply === true);
  const followupsDue = outreach.filter(
    (r) =>
      r.status === 'followup_due' ||
      (r.status === 'sent' &&
        r.nextFollowupAt &&
        new Date(r.nextFollowupAt).getTime() <= now.getTime()),
  );

  let humanOpens = 0;
  let proxyOrSelfOpensIgnored = 0;
  for (const r of outreach) {
    for (const ev of r.openEvents ?? []) {
      if (ev.kind === 'human') humanOpens += 1;
      else proxyOrSelfOpensIgnored += 1;
    }
  }

  const targets = materializeById(ledgers.targets.readAll());
  const liAll = materializeById(ledgers.linkedinActivity.readAll());
  const withdrawCutoffMs =
    now.getTime() - (policy.linkedin.withdrawPendingAfterDays ?? 21) * 24 * 60 * 60 * 1000;
  const invitesWithdrawDue = liAll.filter(
    (a) =>
      a.action === 'connect_note' &&
      a.status === 'executed' &&
      (a.inviteStatus === undefined || a.inviteStatus === 'pending') &&
      new Date(a.timestamp).getTime() <= withdrawCutoffMs,
  );

  const portals = listPortals(ledgers, { now });
  const upcoming = listPortals(ledgers, { upcomingDays: 30, now });
  const meetings = materializeById(ledgers.meetings.readAll());
  const feedback = ledgers.feedback.readAll();

  const denom = sentAll.length;
  return {
    generatedAt: now.toISOString(),
    windowDays,
    email: {
      totalSent: sentAll.length,
      sentInWindow: sentInWindow.length,
      scheduled: outreach.filter((r) => r.status === 'scheduled').length,
      replied: replied.length,
      positiveReplies: positiveReplies.length,
      replyRatePct: denom > 0 ? Math.round((replied.length / denom) * 1000) / 10 : 0,
      positiveReplyRatePct:
        denom > 0 ? Math.round((positiveReplies.length / denom) * 1000) / 10 : 0,
      followupsDue: followupsDue.length,
      paused: outreach.filter((r) => r.status === 'paused').length,
      optedOut: outreach.filter((r) => r.status === 'opted_out' || r.status === 'do_not_contact')
        .length,
      humanOpens,
      proxyOrSelfOpensIgnored,
    },
    targets: {
      total: targets.length,
      tierA: targets.filter((t) => t.tier === 'A').length,
      tierB: targets.filter((t) => t.tier === 'B').length,
      tierC: targets.filter((t) => t.tier === 'C').length,
      excluded: targets.filter((t) => t.tier === 'exclude' || t.fit === 'no').length,
      verifiedDeliverable: targets.filter((t) => t.emailVerificationStatus === 'deliverable')
        .length,
      blockedUndeliverableOrRisky: targets.filter(
        (t) =>
          t.emailVerificationStatus === 'undeliverable' || t.emailVerificationStatus === 'risky',
      ).length,
      ndaExecuted: targets.filter((t) => t.ndaStatus === 'executed').length,
    },
    linkedin: {
      connectsSent: liAll.filter((a) => a.action === 'connect_note' && a.status === 'executed')
        .length,
      commentsPosted: liAll.filter((a) => a.action === 'comment' && a.status === 'executed').length,
      dmsSent: liAll.filter((a) => a.action === 'dm' && a.status === 'executed').length,
      invitesWithdrawDueCount: invitesWithdrawDue.length,
    },
    portals: {
      total: portals.length,
      submitted: portals.filter((p) => p.status === 'submitted' || p.status === 'approved').length,
      upcomingDeadlines: upcoming.map((p) => ({
        id: p.id,
        company: p.company,
        portalName: p.portalName,
        deadlineIso: p.deadlineIso!,
      })),
    },
    meetings: {
      total: meetings.length,
      confirmed: meetings.filter((m) => m.status === 'confirmed').length,
    },
    feedbackCount: feedback.length,
  };
}
