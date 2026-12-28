import crypto from 'node:crypto';
import path from 'node:path';
import type { AlicePaths, AlicePolicy } from '../config.js';
import { runDisclosureGate } from './disclosure-gate.js';
import { JsonlLedger, materializeById } from './ledger.js';
import { buildPublicContextBundle } from './workspace.js';

export type HandoffSide = 'buy' | 'sell' | 'partner';
export type HandoffChannel = 'linkedin' | 'email' | 'both';
export type BobHandoffStatus = 'staged' | 'outreach_drafted' | 'closed';

export interface BobHandoffRecord {
  id: string;
  source: 'bob_no_match';
  side: HandoffSide;
  vertical: string;
  regions: string[];
  summary: string;
  gapNote?: string;
  channel: HandoffChannel;
  userIdentity: {
    name?: string;
    role?: string;
    company?: string;
  };
  /** Guardrail from 2026-12-28 alignment: always reach out strictly under user's own identity, never implying Bob endorsement. */
  identityRule: 'user_own_identity_only';
  /** Guardrail from 2026-12-28 alignment: never auto-enroll cold outreach respondents into Bob's pool. */
  bobEnrollmentRule: 'never_auto_enroll_cold_replies';
  humanReviewRequired: true;
  suggestedSearchQueries: string[];
  linkedinDraftTemplate?: {
    connectNoteMax200: string;
    shortDm: string;
  };
  coldEmailDraftTemplate?: {
    subject: string;
    body: string;
  };
  nextCommands: string[];
  status: BobHandoffStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBobHandoffInput {
  side: HandoffSide;
  vertical: string;
  regions?: string[];
  summary: string;
  gapNote?: string;
  channel?: HandoffChannel;
  persona?: string;
}

function openBobHandoffsLedger(paths: AlicePaths): JsonlLedger<BobHandoffRecord> {
  return new JsonlLedger<BobHandoffRecord>(path.join(paths.ledgerDir, 'bob-handoffs.jsonl'));
}

function extractUserPublicIdentity(paths: AlicePaths, policy: AlicePolicy): {
  name?: string;
  role?: string;
  company?: string;
} {
  const bundle = buildPublicContextBundle(paths);
  const pick = (label: string): string | undefined => {
    const m = bundle.text.match(new RegExp(`^\\s*-\\s*${label}:\\s*(.+)$`, 'im'));
    const v = m?.[1]?.trim();
    return v || undefined;
  };
  return {
    name: pick('Name') ?? (policy.profile.displayName || undefined),
    role: pick('Role') ?? (policy.profile.role || undefined),
    company: pick('Company') ?? (policy.profile.company || undefined),
  };
}

function sanitizeBrief(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function inferCounterpartyRole(side: HandoffSide, vertical: string): string {
  const cleanVertical = vertical.replace(/_/g, ' ');
  if (side === 'sell') return `${cleanVertical} procurement or operations lead`;
  if (side === 'buy') return `${cleanVertical} direct OEM / factory / authorized supplier`;
  return `${cleanVertical} project partner or EPC lead`;
}

/**
 * Accepts a local handoff brief when Bob has no verified in-network counterparty yet.
 * Strictly zero backend coupling to Bob:
 *  - Runs 100% locally in Alice's workspace
 *  - Drafts outreach strictly under the user's OWN company/personal identity (zero Bob endorsement claims)
 *  - Passes every generated template through Alice's Disclosure Gate
 *  - Stops at human-reviewed draft templates and concrete next CLI commands (never auto-sends)
 */
export function createBobNoMatchHandoff(
  paths: AlicePaths,
  policy: AlicePolicy,
  input: CreateBobHandoffInput,
): BobHandoffRecord {
  const side: HandoffSide =
    input.side === 'buy' || input.side === 'sell' || input.side === 'partner'
      ? input.side
      : 'partner';
  const vertical = sanitizeBrief(input.vertical || 'other');
  const summary = sanitizeBrief(input.summary);
  if (!summary) {
    throw new Error('Required: --summary "..." describing your outward-safe brief.');
  }

  const regions = (input.regions ?? [])
    .flatMap((r) => r.split(','))
    .map((r) => r.trim())
    .filter(Boolean);
  const regionLabel = regions.length > 0 ? regions.join(' / ') : 'target markets';
  const gapNote = input.gapNote ? sanitizeBrief(input.gapNote) : undefined;
  const channel: HandoffChannel = input.channel ?? 'both';
  const userIdentity = extractUserPublicIdentity(paths, policy);

  const senderSig = [userIdentity.name, userIdentity.company].filter(Boolean).join(' · ') || 'Your Name / Company';
  const companyRef = userIdentity.company || 'our team';
  const targetPersona = input.persona?.trim() || inferCounterpartyRole(side, vertical);
  const verticalLabel = vertical.replace(/_/g, ' ');

  const suggestedSearchQueries = [
    `"${verticalLabel}" ${regions[0] ? `"${regions[0]}"` : ''} (${side === 'sell' ? '"procurement" OR "sourcing" OR "RFP"' : '"manufacturer" OR "OEM" OR "distributor"'})`,
    `site:linkedin.com/in ("${verticalLabel}" OR "${targetPersona}") ${regions[0] ? `"${regions[0]}"` : ''}`.trim(),
    `"${verticalLabel}" ${regions[0] ?? ''} trade show exhibitor OR directory OR public tender`.replace(/\s+/g, ' ').trim(),
  ];

  // Strictly user's own identity — NEVER mentions Bob endorsement or Bob's network!
  const shortBriefSnippet = summary.slice(0, 95);
  const linkedinConnectRaw = `Hi [Name] — I'm ${userIdentity.name || '[Your Name]'} at ${companyRef}. Working on ${shortBriefSnippet} (${regionLabel}). Would love to connect and compare notes if relevant.`;
  const linkedinConnectNote =
    linkedinConnectRaw.length <= 200
      ? linkedinConnectRaw
      : `Hi [Name] — ${userIdentity.name || '[Your Name]'} at ${companyRef}. Working on ${verticalLabel} in ${regionLabel}. Open to connecting?`.slice(
          0,
          199,
        );

  const linkedinShortDm = [
    `Hi [Name],`,
    `Reaching out directly from ${companyRef} regarding ${summary}.`,
    `Is this in your scope for ${regionLabel}, or is there a better colleague on your team I should speak with?`,
  ].join(' ');

  const emailSubject = `${verticalLabel} ${regionLabel} question`.split(/\s+/).slice(0, 6).join(' ');
  const emailBody = [
    `Hi [Name],`,
    ``,
    `I saw your team's work on [insert verified public project or product URL] and wanted to reach out directly from ${companyRef}.`,
    ``,
    `We are actively working on: ${summary} (${regionLabel}).`,
    ``,
    `Would it make sense to share a brief technical overview, or is there someone else on your team who handles ${verticalLabel} evaluation?`,
    ``,
    `Best,`,
    senderSig,
  ].join('\n');

  const linkedinDraftTemplate =
    channel === 'linkedin' || channel === 'both'
      ? { connectNoteMax200: linkedinConnectNote, shortDm: linkedinShortDm }
      : undefined;
  const coldEmailDraftTemplate =
    channel === 'email' || channel === 'both'
      ? { subject: emailSubject, body: emailBody }
      : undefined;

  // Hard Disclosure Gate check on all outward text (both cold_email & linkedin destinations)
  const textToCheck = [
    summary,
    gapNote ?? '',
    linkedinDraftTemplate?.connectNoteMax200 ?? '',
    linkedinDraftTemplate?.shortDm ?? '',
    coldEmailDraftTemplate?.subject ?? '',
    coldEmailDraftTemplate?.body ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  for (const dest of ['linkedin', 'cold_email'] as const) {
    const gate = runDisclosureGate({
      text: textToCheck,
      destination: dest,
      paths,
      policy,
    });
    if (!gate.passed) {
      throw new Error(
        `Disclosure Gate blocked Bob->Alice handoff (${dest}): ${gate.findings.map((f) => f.message).join(' | ')}`,
      );
    }
  }

  const nextCommands: string[] = [
    `alice source web --url "https://<public-directory-or-conference-page>" --json`,
    `alice outreach add-target --company "<Company>" --contact "<Name>" --email "<email>" --vertical "${vertical}" ${regions[0] ? `--region "${regions[0]}" ` : ''}--source-url "https://<verified-source>" --json`,
  ];
  if (channel === 'email' || channel === 'both') {
    nextCommands.push(
      `alice outreach verify --email "<email>" --json`,
      `alice outreach draft --to "<email>" --subject "${emailSubject}" --body "<edited body with verified fact>" --source-url "https://<verified-source>" --local-morning --json`,
    );
  }
  if (channel === 'linkedin' || channel === 'both') {
    nextCommands.push(
      `alice linkedin status --json`,
      `alice linkedin draft --action connect_note --target "https://www.linkedin.com/in/<slug>" --company "<Company>" --text "<edited note>" --json`,
    );
  }
  nextCommands.push(
    `alice content hooks --industry "${verticalLabel}" --title "<recent 1-2 week industry news hook>" --source-url "https://<official-source>" --json`,
  );

  const now = new Date().toISOString();
  const record: BobHandoffRecord = {
    id: `bh_${crypto.randomBytes(4).toString('hex')}`,
    source: 'bob_no_match',
    side,
    vertical,
    regions,
    summary,
    gapNote,
    channel,
    userIdentity,
    identityRule: 'user_own_identity_only',
    bobEnrollmentRule: 'never_auto_enroll_cold_replies',
    humanReviewRequired: true,
    suggestedSearchQueries,
    linkedinDraftTemplate,
    coldEmailDraftTemplate,
    nextCommands,
    status: 'staged',
    createdAt: now,
    updatedAt: now,
  };

  const ledger = openBobHandoffsLedger(paths);
  ledger.append(record);
  return record;
}

export function listBobHandoffs(paths: AlicePaths): BobHandoffRecord[] {
  return materializeById(openBobHandoffsLedger(paths).readAll());
}

export function updateBobHandoffStatus(
  paths: AlicePaths,
  id: string,
  status: BobHandoffStatus,
): BobHandoffRecord {
  const ledger = openBobHandoffsLedger(paths);
  const existing = materializeById(ledger.readAll()).find((r) => r.id === id);
  if (!existing) {
    throw new Error(`Bob handoff "${id}" not found. Run \`alice handoff list\`.`);
  }
  const updated: BobHandoffRecord = {
    ...existing,
    status,
    updatedAt: new Date().toISOString(),
  };
  ledger.append(updated);
  return updated;
}
