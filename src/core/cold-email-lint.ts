import type { AlicePolicy } from '../config.js';
import {
  extractEmailDomain,
  type NdaStatus,
  type OutreachJurisdiction,
  type OutreachRecord,
  type TargetRecord,
} from './ledger.js';

export type LintSeverity = 'block' | 'warn';

export interface ColdEmailLintFinding {
  code:
    | 'empty_body'
    | 'word_count_high'
    | 'subject_too_long'
    | 'subject_spam_punctuation'
    | 'fake_reply_prefix'
    | 'cliche_opener'
    | 'empty_bump_followup'
    | 'attachment_on_first_touch'
    | 'too_many_body_links'
    | 'unverified_reserved_wording'
    | 'missing_unsubscribe'
    | 'missing_mailing_address'
    | 'missing_email_provenance'
    | 'restricted_media_or_tender_contact'
    | 'locale_spelling_mismatch'
    | 'poor_local_send_time'
    | 'post_nda_content_before_execution'
    | 'cc_on_sensitive_existing_thread';
  severity: LintSeverity;
  message: string;
}

export interface ColdEmailLintResult {
  passed: boolean;
  wordCount: number;
  subjectWordCount: number;
  bodyUrlCount: number;
  findings: ColdEmailLintFinding[];
  suggestedSendAt?: string;
}

export interface ColdEmailLintInput {
  to: string;
  subject: string;
  body: string;
  fullBody?: string;
  step?: number;
  cc?: string[];
  attachments?: string[];
  allowAttachmentsOnFirstTouch?: boolean;
  threadId?: string;
  inReplyTo?: string;
  priorThreadRecords?: OutreachRecord[];
  target?: TargetRecord;
  jurisdiction?: OutreachJurisdiction;
  recipientTimezone?: string;
  scheduledFor?: string;
  policy: AlicePolicy;
  now?: Date;
}

const CLICHE_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\bhope\s+this\s+(?:email\s+)?finds\s+you\s+well\b/i, label: '"Hope this finds you well"' },
  { rx: /\bi['’]?m\s+impressed\s+by\s+your\s+company/i, label: 'generic flattery opener' },
  { rx: /\bleading\s+(?:global\s+)?(?:solutions?\s+)?provider\b/i, label: 'vague adjective ("leading provider")' },
  { rx: /\bbest-in-class\b/i, label: 'vague adjective ("best-in-class")' },
  { rx: /\bwe\s+have\s+been\s+following\b/i, label: 'generic "We have been following" opener (lead with a concrete change instead)' },
];

const EMPTY_BUMP_PATTERNS: RegExp[] = [
  /\bjust\s+bumping\s+this\b/i,
  /\bbumping\s+this\s+(?:up|to\s+the\s+top)\b/i,
  /\bjust\s+checking\s+in\b/i,
  /\bjust\s+circling\s+back\b/i,
];

const RESERVED_WORDING_RX = /\b(?:reserved\s+(?:for\s+us|slots?|units?)|guaranteed\s+slots?|locked\s+slots?)\b/i;

const POST_NDA_CONTENT_RX =
  /\b(?:budget\s+pricing|indicative\s+pricing|reference\s+design|unit\s+pricing|pricing\s+sheet|confidential\s+quote)\b/i;

const SENSITIVE_THREAD_RX = /\b(?:nda|non-disclosure|loi|letter\s+of\s+intent|reserved|budget\s+pricing|pricing)\b/i;

const MEDIA_LOCALPART_RX = /^(?:press|media|pr|newsroom|communications?|comms|publicrelations)@/i;

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function getLocalParts(date: Date, timeZone: string): { weekday: number; hour: number; minute: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      weekday: dowMap[map.weekday ?? ''] ?? date.getUTCDay(),
      hour: Number(map.hour ?? date.getUTCHours()),
      minute: Number(map.minute ?? date.getUTCMinutes()),
    };
  } catch {
    return { weekday: date.getUTCDay(), hour: date.getUTCHours(), minute: date.getUTCMinutes() };
  }
}

/**
 * Computes the next optimal B2B local-morning send timestamp (Tue–Thu 08:30 recipient local time)
 * avoiding Friday afternoons and weekends.
 */
export function computeNextLocalBusinessSlot(timeZone: string, now = new Date()): string {
  // Scan forward in 30-minute increments up to 8 days to hit Tue(2), Wed(3), or Thu(4) at 08:30 local
  const startMs = Math.ceil(now.getTime() / (30 * 60 * 1000)) * (30 * 60 * 1000);
  for (let i = 1; i <= 8 * 48; i += 1) {
    const candidate = new Date(startMs + i * 30 * 60 * 1000);
    const local = getLocalParts(candidate, timeZone);
    if ((local.weekday === 2 || local.weekday === 3 || local.weekday === 4) && local.hour === 8 && local.minute === 30) {
      return candidate.toISOString();
    }
  }
  return new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
}

export function isOptOutReply(text: string): boolean {
  return /\b(?:unsubscribe|opt[\s-]?out|remove\s+me|stop\s+emailing|do\s+not\s+contact|take\s+me\s+off)\b/i.test(
    text,
  );
}

const PROXY_UA_PATTERNS: RegExp[] = [
  /GoogleImageProxy/i,
  /YahooMailProxy/i,
  /AppleWebKit.*(?:Mail|Privacy)/i,
  /Mozilla\/5\.0\s*$/i,
  /Barracuda/i,
  /Proofpoint/i,
  /Mimecast/i,
  /Outlook-iOS-Android-Proxy/i,
];

/**
 * Classifies email tracker pixel hits so Alice reports honest human opens vs proxy/self-opens.
 */
export function classifyOpenEvent(input: {
  userAgent?: string;
  ip?: string;
  senderIps?: string[];
  elapsedSecondsSinceSend?: number;
}): 'human' | 'proxy' | 'self' {
  if (input.ip && input.senderIps?.includes(input.ip)) {
    return 'self';
  }
  if (
    typeof input.elapsedSecondsSinceSend === 'number' &&
    input.elapsedSecondsSinceSend >= 0 &&
    input.elapsedSecondsSinceSend < 20
  ) {
    return 'self';
  }
  const ua = (input.userAgent ?? '').trim();
  if (!ua || PROXY_UA_PATTERNS.some((rx) => rx.test(ua))) {
    return 'proxy';
  }
  return 'human';
}

export function runColdEmailLint(input: ColdEmailLintInput): ColdEmailLintResult {
  const step = input.step ?? 1;
  const body = input.body.trim();
  const fullBody = (input.fullBody ?? input.body).trim();
  const subject = input.subject.trim();
  const findings: ColdEmailLintFinding[] = [];
  const jurisdiction =
    input.jurisdiction ?? input.target?.jurisdiction ?? input.policy.outreach.defaultJurisdiction;
  const now = input.scheduledFor ? new Date(input.scheduledFor) : (input.now ?? new Date());
  const targetTz = input.recipientTimezone ?? input.target?.timezone;

  const wordCount = countWords(body);
  const subjectWordCount = countWords(subject);
  const bodyUrls = body.match(/https?:\/\/[^\s)>"']+/gi) ?? [];

  if (wordCount === 0) {
    findings.push({
      code: 'empty_body',
      severity: 'block',
      message: 'Email body is empty.',
    });
  }

  // 1. Word count discipline (cold #1 ideally 50–125 words)
  if (step === 1 && wordCount > 125) {
    findings.push({
      code: 'word_count_high',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `Cold email #1 is ${wordCount} words (recommended 50–125 words so it fits on one phone screen).`,
    });
  }

  // 2. Subject line hygiene
  const hasPriorConversation = Boolean(
    input.threadId ||
      input.inReplyTo ||
      (input.priorThreadRecords ?? []).some((r) => Boolean(r.sentAt || r.repliedAt)),
  );
  if (step === 1 && !hasPriorConversation && /^(?:re|fwd)\s*:/i.test(subject)) {
    findings.push({
      code: 'fake_reply_prefix',
      severity: 'block',
      message: `Subject "${subject}" uses a fake Re:/Fwd: prefix on touch #1. Remove it.`,
    });
  }
  if (subjectWordCount > 7) {
    findings.push({
      code: 'subject_too_long',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `Subject has ${subjectWordCount} words (recommended 3–6 words, internal-memo tone).`,
    });
  }
  if (/!/.test(subject)) {
    findings.push({
      code: 'subject_spam_punctuation',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: 'Avoid exclamation marks in cold-email subject lines.',
    });
  }

  // 3. Clichés & empty follow-up bumps
  for (const { rx, label } of CLICHE_PATTERNS) {
    if (rx.test(body)) {
      findings.push({
        code: 'cliche_opener',
        severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
        message: `Detected weak cold-email phrasing: ${label}. Lead with a specific verifiable public fact instead.`,
      });
    }
  }
  if (step > 1 && wordCount < 35 && EMPTY_BUMP_PATTERNS.some((rx) => rx.test(body))) {
    findings.push({
      code: 'empty_bump_followup',
      severity: 'block',
      message:
        'Follow-up reads like an empty "just bumping" ping. Add a net-new fact, sharper question, or clear breakup line.',
    });
  }

  // 4. Attachments & links on touch #1
  if (step === 1 && (input.attachments?.length ?? 0) > 0 && !input.allowAttachmentsOnFirstTouch) {
    findings.push({
      code: 'attachment_on_first_touch',
      severity: 'block',
      message:
        'Do not send attachments on cold email #1 (hurts deliverability and signals bulk outreach). Wait for a reply or pass --allow-attachments explicitly.',
    });
  }
  if (step === 1 && bodyUrls.length > 1) {
    findings.push({
      code: 'too_many_body_links',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `Cold email #1 contains ${bodyUrls.length} URLs in the body. Keep touch #1 plain text with at most one URL (ideally website in signature only).`,
    });
  }

  // 5. Non-binding wording guard ("reserved" / "locked slots")
  if (!input.policy.outreach.allowReservedWording && RESERVED_WORDING_RX.test(body)) {
    findings.push({
      code: 'unverified_reserved_wording',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message:
        'Draft claims "reserved/locked/guaranteed" capacity. Use contractually precise phrasing (e.g. "priority under LOI" or "planned delivery window") unless binding.',
    });
  }

  // 6. Restricted contacts (PR / media addresses should not be pitched)
  if (MEDIA_LOCALPART_RX.test(input.to.trim())) {
    findings.push({
      code: 'restricted_media_or_tender_contact',
      severity: 'block',
      message: `Recipient ${input.to} appears to be a PR/media inbox. Do not send sales pitches to media contacts.`,
    });
  }

  // 7. Compliance checks (CASL / AU Spam Act / CAN-SPAM)
  const hasUnsubscribe = /\b(?:unsubscribe|opt[\s-]?out|stop\s+hearing|won['’]?t\s+(?:email|follow\s+up)\s+(?:you\s+)?again)\b/i.test(
    fullBody,
  );
  if (!hasUnsubscribe && (jurisdiction === 'CA' || jurisdiction === 'AU' || input.policy.outreach.strictColdEmailLint)) {
    findings.push({
      code: 'missing_unsubscribe',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `Compliance (${jurisdiction}): include a plain-text opt-out line (e.g. 'Reply "unsubscribe" and we will remove you within 5 business days.').`,
    });
  }

  const configuredAddress = input.policy.outreach.mailingAddress.trim();
  const hasAddress = configuredAddress
    ? fullBody.toLowerCase().includes(configuredAddress.toLowerCase())
    : /\b(?:street|st\.|ave\.|avenue|road|rd\.|plaza|suite|floor|blvd|hong kong|toronto|calgary|sydney|new york|san francisco)\b/i.test(
        fullBody,
      );
  if (!hasAddress && (jurisdiction === 'CA' || jurisdiction === 'AU' || input.policy.outreach.strictColdEmailLint)) {
    findings.push({
      code: 'missing_mailing_address',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `Compliance (${jurisdiction}): include your physical mailing address in the signature (configure outreach.mailingAddress in policy.yaml).`,
    });
  }

  if (
    (jurisdiction === 'CA' || jurisdiction === 'AU') &&
    input.target &&
    !input.target.emailSourceUrl &&
    !input.target.sourceUrl
  ) {
    findings.push({
      code: 'missing_email_provenance',
      severity: input.policy.outreach.strictColdEmailLint ? 'block' : 'warn',
      message: `CASL/AU Spam Act provenance: record the public URL where ${input.to} was published (emailSourceUrl / sourceUrl) to support conspicuous-publication implied consent.`,
    });
  }

  // 8. Regional spelling check (CA/AU use "data centre")
  if ((jurisdiction === 'CA' || jurisdiction === 'AU') && /\bdata\s+centers?\b/i.test(body)) {
    findings.push({
      code: 'locale_spelling_mismatch',
      severity: 'warn',
      message: `Target jurisdiction is ${jurisdiction}; prefer Commonwealth spelling ("data centre") over "data center".`,
    });
  }

  // 9. Recipient local send-time check (avoid Friday afternoons & weekends)
  let suggestedSendAt: string | undefined;
  if (targetTz) {
    const local = getLocalParts(now, targetTz);
    const isWeekend = local.weekday === 0 || local.weekday === 6;
    const isFridayAfternoon = local.weekday === 5 && local.hour >= 14;
    const isOffHours = local.hour < 7 || local.hour >= 19;
    if (isWeekend || isFridayAfternoon || isOffHours) {
      suggestedSendAt = computeNextLocalBusinessSlot(targetTz, now);
      findings.push({
        code: 'poor_local_send_time',
        severity: 'warn',
        message: `Current/scheduled time is outside prime business hours in ${targetTz} (${isFridayAfternoon ? 'Friday afternoon' : isWeekend ? 'weekend' : `${local.hour}:00 local`}). Consider scheduling for ${suggestedSendAt}.`,
      });
    }
  }

  // 10. Pre-NDA vs Post-NDA guard
  const ndaStatus: NdaStatus = input.target?.ndaStatus ?? 'none';
  if (
    input.target &&
    ndaStatus !== 'executed' &&
    (POST_NDA_CONTENT_RX.test(body) ||
      (input.attachments ?? []).some((a) => /pricing|quote|reference[-_]?design/i.test(a)))
  ) {
    findings.push({
      code: 'post_nda_content_before_execution',
      severity: 'block',
      message: `Target "${input.target.company}" NDA status is "${ndaStatus}" (not executed). Do not send pricing or reference designs until NDA is countersigned.`,
    });
  }

  // 11. Partner-CC clean-thread guard (never CC a new external domain onto an existing NDA/LOI/pricing thread)
  const ccList = (input.cc ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (ccList.length > 0 && (input.threadId || input.inReplyTo)) {
    const senderDomain = extractEmailDomain(
      input.policy.outreach.fromEmail || input.policy.profile.email,
    );
    const recipientDomain = extractEmailDomain(input.to);
    const newExternalCc = ccList.filter((addr) => {
      const dom = extractEmailDomain(addr);
      return dom && dom !== senderDomain && dom !== recipientDomain;
    });
    const priorHasSensitive = (input.priorThreadRecords ?? []).some((r) =>
      SENSITIVE_THREAD_RX.test(`${r.subject} ${r.bodyPreview}`),
    );
    if (newExternalCc.length > 0 && (priorHasSensitive || SENSITIVE_THREAD_RX.test(`${subject} ${body}`))) {
      findings.push({
        code: 'cc_on_sensitive_existing_thread',
        severity: 'block',
        message: `Refusing to CC new external party (${newExternalCc.join(', ')}) onto an existing thread mentioning NDA/LOI/pricing. Start a brand-new email thread for the partner introduction.`,
      });
    }
  }

  const hasBlock = findings.some((f) => f.severity === 'block');
  return {
    passed: !hasBlock,
    wordCount,
    subjectWordCount,
    bodyUrlCount: bodyUrls.length,
    findings,
    suggestedSendAt,
  };
}
