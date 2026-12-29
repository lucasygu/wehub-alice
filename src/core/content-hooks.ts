import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths, AlicePolicy } from '../config.js';
import { runDisclosureGate } from './disclosure-gate.js';
import { runFactWithSourceCheck } from './fact-check.js';
import { JsonlLedger, materializeById } from './ledger.js';
import { buildPublicContextBundle, isPathInPrivateZone } from './workspace.js';

export type ContentAngleType =
  | 'regulatory'
  | 'cross_border_contrast'
  | 'supply_chain_bottleneck'
  | 'buyer_trap'
  | 'field_case';

export interface ContentHookRecord {
  id: string;
  industry: string;
  companyAngle?: string;
  title: string;
  hookSummary: string;
  angleType: ContentAngleType;
  sourceTitle?: string;
  sourceUrl?: string;
  sourceFile?: string;
  publishedDate?: string;
  sourceVerified: boolean;
  verificationWarnings: string[];
  targetBuyerPersona?: string;
  createdAt: string;
}

export interface ContentBuyerSignal {
  at: string;
  authorRole?: string;
  question: string;
  procurementRelated: boolean;
}

export type ContentDraftKind = 'linkedin_post' | 'linkedin_comment';
export type ContentDraftStatus = 'draft' | 'approved_for_manual_post' | 'published' | 'archived';

export interface ContentDraftRecord {
  id: string;
  hookId?: string;
  kind: ContentDraftKind;
  industry: string;
  targetBuyerPersona?: string;
  angleLabel: string;
  title: string;
  body: string;
  sourceRefs: string[];
  unverifiedWarnings: string[];
  disclosurePassed: boolean;
  humanReviewRequired: true;
  targetPostUrl?: string;
  status: ContentDraftStatus;
  publishedUrl?: string;
  views?: number;
  likes?: number;
  commentsCount?: number;
  buyerSignals: ContentBuyerSignal[];
  createdAt: string;
  updatedAt: string;
}

export interface AddContentHookInput {
  industry: string;
  title: string;
  hookSummary?: string;
  companyAngle?: string;
  angleType?: ContentAngleType;
  sourceTitle?: string;
  sourceUrl?: string;
  sourceFile?: string;
  publishedDate?: string;
  verified?: boolean;
  targetBuyerPersona?: string;
}

export interface GenerateContentDraftsInput {
  hookId?: string;
  industry?: string;
  topic?: string;
  companyAngle?: string;
  targetBuyerPersona?: string;
  metricDelta?: string;
  sourceTitle?: string;
  sourceUrl?: string;
  sourceFile?: string;
  variants?: 2 | 3;
}

export interface DraftLinkedInCommentInput {
  postUrl: string;
  postSummary: string;
  industry?: string;
  angle?: string;
  authorRole?: string;
  sourceUrl?: string;
  customText?: string;
}

export interface LogContentSignalInput {
  id: string;
  status?: ContentDraftStatus;
  publishedUrl?: string;
  views?: number;
  likes?: number;
  commentsCount?: number;
  buyerQuestion?: string;
  authorRole?: string;
  procurementRelated?: boolean;
}

export interface ContentSignalSummary {
  totalHooks: number;
  verifiedHooks: number;
  unverifiedHooks: number;
  totalDrafts: number;
  postDraftsPendingReview: number;
  publishedPosts: number;
  commentDrafts: number;
  draftsWithUnverifiedWarnings: number;
  vanityMetrics: {
    totalViews: number;
    totalLikes: number;
    totalComments: number;
  };
  buyerSignals: {
    totalQuestions: number;
    procurementQuestions: number;
    nonProcurementQuestions: number;
    recentProcurementSignals: Array<{
      draftId: string;
      industry: string;
      title: string;
      at: string;
      authorRole?: string;
      question: string;
    }>;
  };
  signalVerdict: string;
}

const POLICY_OR_REPORT_PATTERN =
  /\b(?:executive order|EO\b|tariff|regulation|policy|directive|report|filing|bulletin|white house|FERC\s+order|DOE\s+order|SemiAnalysis|Bloomberg|Reuters)\b|行政令|政策|关税|报告|法规/i;

const PROPOSED_RULE_PATTERN =
  /\b(?:proposed\s+rule|draft\s+rule|nprm|notice\s+of\s+proposed|federal\s+register|rulemaking)\b|拟议规则|征求意见|草案/i;

const PITCHY_COMMENT_PATTERN =
  /\b(?:DM me|book a call|check out our|visit our website|calendly\.com|cal\.com|we sell|contact us for pricing)\b|私信我|加微信|买我们的/i;

export function openContentLedgers(paths: AlicePaths): {
  hooks: JsonlLedger<ContentHookRecord>;
  drafts: JsonlLedger<ContentDraftRecord>;
} {
  return {
    hooks: new JsonlLedger<ContentHookRecord>(path.join(paths.ledgerDir, 'content-hooks.jsonl')),
    drafts: new JsonlLedger<ContentDraftRecord>(path.join(paths.ledgerDir, 'content-drafts.jsonl')),
  };
}

function isPublicHttpUrl(raw?: string): boolean {
  if (!raw?.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return false;
    return u.hostname.includes('.');
  } catch {
    return false;
  }
}

function resolvePublicSourceFile(paths: AlicePaths, sourceFile?: string): {
  resolved?: string;
  exists: boolean;
  isPrivate: boolean;
} {
  if (!sourceFile?.trim()) return { exists: false, isPrivate: false };
  const raw = sourceFile.trim();
  const isPrivate = isPathInPrivateZone(paths, raw);
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(paths.rootDir, raw);
  return {
    resolved,
    exists: fs.existsSync(resolved),
    isPrivate,
  };
}

function extractPublicCompanyIdentity(paths: AlicePaths): {
  company?: string;
  capability?: string;
  regions?: string;
} {
  const bundle = buildPublicContextBundle(paths);
  const findField = (label: string): string | undefined => {
    const rx = new RegExp(`^\\s*-\\s*${label}:\\s*(.+)$`, 'im');
    const m = bundle.text.match(rx);
    const val = m?.[1]?.trim();
    return val && val.length > 0 ? val : undefined;
  };
  return {
    company: findField('Company'),
    capability: findField('Core capability / product'),
    regions: findField('Regions served'),
  };
}

export function verifyContentSources(params: {
  paths: AlicePaths;
  text: string;
  sourceTitle?: string;
  sourceUrl?: string;
  sourceFile?: string;
  publishedDate?: string;
  claimedVerified?: boolean;
}): {
  sourceVerified: boolean;
  sourceRefs: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const sourceRefs: string[] = [];

  const hasValidUrl = isPublicHttpUrl(params.sourceUrl);
  if (params.sourceUrl?.trim()) {
    if (hasValidUrl) {
      sourceRefs.push(params.sourceUrl.trim());
    } else {
      warnings.push(
        `Invalid source URL "${params.sourceUrl}". Replace with an official public https:// link before publishing.`,
      );
    }
  }

  const fileCheck = resolvePublicSourceFile(params.paths, params.sourceFile);
  if (fileCheck.isPrivate) {
    throw new Error(
      `Disclosure Gate blocked content source file "${params.sourceFile}": private/ files cannot feed public LinkedIn content. Copy redacted outward-safe notes into public/ first.`,
    );
  }
  if (params.sourceFile?.trim()) {
    if (fileCheck.exists) {
      sourceRefs.push(params.sourceFile.trim());
    } else {
      warnings.push(
        `Source file "${params.sourceFile}" does not exist on disk. Verify the exact filename and original document before citing it.`,
      );
    }
  }

  const factCheck = runFactWithSourceCheck({
    text: params.text,
    sourceUrls: hasValidUrl ? [params.sourceUrl!.trim()] : [],
    requireSourceUrls: true,
  });

  const mentionsPolicyOrReport = POLICY_OR_REPORT_PATTERN.test(params.text);
  const hasAnyVerifiedArtifact = hasValidUrl || (Boolean(params.sourceFile?.trim()) && fileCheck.exists);

  if (mentionsPolicyOrReport && !hasAnyVerifiedArtifact) {
    warnings.push(
      'Hook references a policy, regulation, executive order, or industry report without a verified primary URL or local public/ file. Confirm the exact document title, date, and filename before publishing — never guess or fabricate policy names.',
    );
  } else if (mentionsPolicyOrReport && !params.sourceTitle?.trim()) {
    warnings.push(
      'Verify and record the exact primary document title (--source-title) and publication date (--date) so readers can audit the citation.',
    );
  }

  if (factCheck.detectedClaims.length > 0 && !hasAnyVerifiedArtifact) {
    warnings.push(
      `Concrete numbers/dates detected (${factCheck.detectedClaims.slice(0, 4).join(', ')}) without a verified primary source URL or public/ file.`,
    );
  }

  if (PROPOSED_RULE_PATTERN.test(params.text) && !/\b(?:not\s+yet\s+effective|proposal\s+only|illustrative\s+example|proposed\s+vs\.?\s+final)\b|尚未生效|区分提案与生效/i.test(params.text)) {
    warnings.push(
      'Proposed-rule distinction: clarify explicitly that a proposed rule is NOT yet a finalized ban/effective regulation, and verify section numbers against the Federal Register / official PDF before publishing.',
    );
  }

  if (params.publishedDate && !/^\d{4}-\d{2}-\d{2}$/.test(params.publishedDate.trim())) {
    warnings.push(
      `Publication date "${params.publishedDate}" is not YYYY-MM-DD. Verify the exact release date on the primary source.`,
    );
  }

  // Only mark sourceVerified=true when backed by a real URL or existing public/ file (and optionally explicit --verified)
  const sourceVerified = hasAnyVerifiedArtifact && warnings.length === 0 && (params.claimedVerified !== false);
  if (params.claimedVerified && !hasAnyVerifiedArtifact) {
    warnings.push(
      '--verified was passed, but no valid public --source-url or existing public/ --source-file was attached. Kept sourceVerified=false.',
    );
  }

  return { sourceVerified, sourceRefs, warnings };
}

export function addContentHook(
  paths: AlicePaths,
  policy: AlicePolicy,
  input: AddContentHookInput,
): ContentHookRecord {
  const industry = input.industry.trim();
  const title = input.title.trim();
  if (!industry) throw new Error('Required: --industry "..."');
  if (!title) throw new Error('Required: --title "..."');

  const hookSummary = (input.hookSummary ?? title).trim();
  const combinedText = [
    industry,
    input.companyAngle ?? '',
    title,
    hookSummary,
    input.sourceTitle ?? '',
    input.targetBuyerPersona ?? '',
  ]
    .filter(Boolean)
    .join('\n');

  const disclosure = runDisclosureGate({
    text: combinedText,
    destination: 'linkedin',
    sourceFiles: input.sourceFile ? [input.sourceFile] : [],
    paths,
    policy,
  });
  if (!disclosure.passed) {
    throw new Error(
      `Disclosure Gate blocked content hook: ${disclosure.findings.map((f) => f.message).join(' | ')}`,
    );
  }

  const verification = verifyContentSources({
    paths,
    text: combinedText,
    sourceTitle: input.sourceTitle,
    sourceUrl: input.sourceUrl,
    sourceFile: input.sourceFile,
    publishedDate: input.publishedDate,
    claimedVerified: input.verified,
  });

  const record: ContentHookRecord = {
    id: `hk_${crypto.randomBytes(4).toString('hex')}`,
    industry,
    companyAngle: input.companyAngle?.trim() || undefined,
    title,
    hookSummary,
    angleType: input.angleType ?? 'supply_chain_bottleneck',
    sourceTitle: input.sourceTitle?.trim() || undefined,
    sourceUrl: input.sourceUrl?.trim() || undefined,
    sourceFile: input.sourceFile?.trim() || undefined,
    publishedDate: input.publishedDate?.trim() || undefined,
    sourceVerified: verification.sourceVerified,
    verificationWarnings: verification.warnings,
    targetBuyerPersona: input.targetBuyerPersona?.trim() || undefined,
    createdAt: new Date().toISOString(),
  };

  const { hooks } = openContentLedgers(paths);
  hooks.append(record);
  return record;
}

export function listContentHooks(
  paths: AlicePaths,
  filter?: { industry?: string; verifiedOnly?: boolean },
): ContentHookRecord[] {
  const { hooks } = openContentLedgers(paths);
  return materializeById(hooks.readAll()).filter((h) => {
    if (filter?.industry && !h.industry.toLowerCase().includes(filter.industry.toLowerCase())) {
      return false;
    }
    if (filter?.verifiedOnly && !h.sourceVerified) {
      return false;
    }
    return true;
  });
}

export function getContentHook(paths: AlicePaths, id: string): ContentHookRecord | undefined {
  const { hooks } = openContentLedgers(paths);
  return materializeById(hooks.readAll()).find((h) => h.id === id);
}

function buildSourceLine(sourceTitle?: string, sourceUrl?: string, publishedDate?: string): string {
  if (sourceUrl && sourceTitle) {
    return `Source: ${sourceTitle}${publishedDate ? ` (${publishedDate})` : ''} — ${sourceUrl}`;
  }
  if (sourceUrl) {
    return `Source: ${sourceUrl}`;
  }
  if (sourceTitle) {
    return `[VERIFY PRIMARY LINK BEFORE POSTING] Cited document: ${sourceTitle}${publishedDate ? ` (${publishedDate})` : ''}`;
  }
  return '[VERIFY PRIMARY SOURCE BEFORE POSTING] Add exact report / filing / official link before publishing.';
}

export function generateContentDrafts(
  paths: AlicePaths,
  policy: AlicePolicy,
  input: GenerateContentDraftsInput,
): {
  hook?: ContentHookRecord;
  drafts: ContentDraftRecord[];
  unverifiedWarnings: string[];
} {
  let hook: ContentHookRecord | undefined;
  if (input.hookId) {
    hook = getContentHook(paths, input.hookId);
    if (!hook) {
      throw new Error(`Content hook "${input.hookId}" not found. Run \`alice content hooks --list\`.`);
    }
  }

  const industry = (input.industry ?? hook?.industry ?? '').trim();
  const topic = (input.topic ?? hook?.title ?? '').trim();
  if (!industry || !topic) {
    throw new Error('Provide --hook <hk_id> OR both --industry "..." and --topic "...".');
  }

  const identity = extractPublicCompanyIdentity(paths);
  const companyAngle =
    input.companyAngle?.trim() ||
    hook?.companyAngle ||
    identity.capability ||
    `cross-border ${industry} delivery & compliance`;
  const persona =
    input.targetBuyerPersona?.trim() ||
    hook?.targetBuyerPersona ||
    `${industry} procurement and engineering teams`;
  const hookSummary = hook?.hookSummary ?? topic;
  const sourceTitle = input.sourceTitle?.trim() || hook?.sourceTitle;
  const sourceUrl = input.sourceUrl?.trim() || hook?.sourceUrl;
  const sourceFile = input.sourceFile?.trim() || hook?.sourceFile;
  const publishedDate = hook?.publishedDate;

  const verification = verifyContentSources({
    paths,
    text: `${industry}\n${topic}\n${hookSummary}\n${companyAngle}\n${sourceTitle ?? ''}`,
    sourceTitle,
    sourceUrl,
    sourceFile,
    publishedDate,
    claimedVerified: hook?.sourceVerified,
  });

  const sourceLine = buildSourceLine(sourceTitle, sourceUrl, publishedDate);
  const variantCount = input.variants === 2 ? 2 : 3;
  const metricLead = input.metricDelta?.trim();
  const metricLeadBlock = metricLead
    ? `${metricLead} (Illustrative example — separate worked math from regulatory mandates.)`
    : `${topic}`;

  const variantSpecs: Array<{ angleLabel: string; title: string; body: string }> = [
    {
      angleLabel: 'Operational & Buyer Impact',
      title: `${topic} — What Changes for Buyers`,
      body: [
        metricLeadBlock,
        '',
        `Across ${industry}, the headline gets attention, but the real friction for ${persona} usually shows up two layers deeper: lead-time risk, regional compliance, and hidden handoff costs.`,
        '',
        `Working on ${companyAngle}, three practical things stand out right now:`,
        `1. Lead time vs. spec lock: lock non-negotiable standards and inspection scope before chasing a headline quote.`,
        `2. Total landed execution: compare all-in delivery, warranty accountability, and commissioning support rather than FOB/headline numbers.`,
        `3. Direct accountability: verify who actually controls allocation and delivery milestones.`,
        '',
        `For teams procuring in ${industry} right now — where are you seeing the biggest bottleneck: compliance sign-off, delivery schedule, or supplier verification?`,
        '',
        sourceLine,
      ].join('\n'),
    },
    {
      angleLabel: 'Cross-Border Reality Check',
      title: `Cross-Border Reality Check: ${topic}`,
      body: [
        `There is a widening gap between what industry headlines assume about ${topic.toLowerCase()} and what cross-border buyers actually run into on the ground.`,
        '',
        `Context: ${hookSummary}`,
        '',
        `On the supply side, capacity and engineering capability often move faster than overseas buyers expect. On the buyer side (${persona}), the real blocker is rarely price alone — it is trust, certification alignment, and predictable after-sales support (${companyAngle}).`,
        '',
        `Teams that close this gap early usually do two simple things: ask for verifiable documentation up front, and separate technical validation from commercial noise.`,
        '',
        `Curious how other ${industry} operators are structuring supplier qualification this quarter.`,
        '',
        sourceLine,
      ].join('\n'),
    },
    {
      angleLabel: 'Buyer Verification Checklist',
      title: `3 Checks Before Acting on ${topic}`,
      body: [
        `If ${topic.toLowerCase()} affects your upcoming ${industry} sourcing plan, here is a quick 3-point checklist worth running before committing budget:`,
        '',
        `• Spec & certification fit: confirm exact regional standards and compatibility up front (avoid surprises after deposit).`,
        `• MOQ & phased delivery: align initial trial batch vs. total project volume so a split-order mismatch does not stall commissioning.`,
        `• Verifiable track record: ask for redacted historical delivery evidence and clear milestone terms (${companyAngle}).`,
        '',
        `What is the one requirement that disqualifies a vendor fastest in your ${industry} RFPs?`,
        '',
        sourceLine,
      ].join('\n'),
    },
  ];

  const selected = variantSpecs.slice(0, variantCount);
  const { drafts: draftsLedger } = openContentLedgers(paths);
  const now = new Date().toISOString();
  const createdDrafts: ContentDraftRecord[] = [];

  for (const spec of selected) {
    const disclosure = runDisclosureGate({
      text: `${spec.title}\n${spec.body}`,
      destination: 'linkedin',
      sourceFiles: sourceFile ? [sourceFile] : [],
      paths,
      policy,
    });
    if (!disclosure.passed) {
      throw new Error(
        `Disclosure Gate blocked generated LinkedIn draft ("${spec.angleLabel}"): ${disclosure.findings.map((f) => f.message).join(' | ')}`,
      );
    }

    const record: ContentDraftRecord = {
      id: `cd_${crypto.randomBytes(4).toString('hex')}`,
      hookId: hook?.id,
      kind: 'linkedin_post',
      industry,
      targetBuyerPersona: persona,
      angleLabel: spec.angleLabel,
      title: spec.title,
      body: spec.body,
      sourceRefs: verification.sourceRefs,
      unverifiedWarnings: verification.warnings,
      disclosurePassed: true,
      humanReviewRequired: true,
      status: 'draft',
      buyerSignals: [],
      createdAt: now,
      updatedAt: now,
    };
    draftsLedger.append(record);
    createdDrafts.push(record);
  }

  return {
    hook,
    drafts: createdDrafts,
    unverifiedWarnings: verification.warnings,
  };
}

export function draftLinkedInComment(
  paths: AlicePaths,
  policy: AlicePolicy,
  input: DraftLinkedInCommentInput,
): ContentDraftRecord {
  const postUrl = input.postUrl.trim();
  const postSummary = input.postSummary.trim();
  if (!isPublicHttpUrl(postUrl)) {
    throw new Error('Required: valid public --post-url <https://www.linkedin.com/...>');
  }
  if (!postSummary) {
    throw new Error('Required: --post-summary "..."');
  }

  const industry = input.industry?.trim() || 'Cross-Border B2B';
  const angle = input.angle?.trim() || 'execution and buyer verification';

  const body =
    input.customText?.trim() ||
    [
      `Strong point on ${postSummary}.`,
      `In ${industry}, we keep seeing the same friction around ${angle} — teams that separate technical spec validation from headline pricing early save weeks of rework.`,
      `Are you seeing buyers push harder on delivery milestones or regional certification sign-off right now?`,
    ].join(' ');

  const disclosure = runDisclosureGate({
    text: `${postUrl}\n${body}`,
    destination: 'linkedin',
    paths,
    policy,
  });
  if (!disclosure.passed) {
    throw new Error(
      `Disclosure Gate blocked LinkedIn comment draft: ${disclosure.findings.map((f) => f.message).join(' | ')}`,
    );
  }

  const verification = verifyContentSources({
    paths,
    text: body,
    sourceUrl: input.sourceUrl,
  });

  const warnings = [...verification.warnings];
  if (PITCHY_COMMENT_PATTERN.test(body)) {
    warnings.push(
      'Comment looks promotional or includes a sales CTA. Keep high-reach comments purely technical/helpful (zero links, zero hard pitch) so buyers view your profile organically.',
    );
  }
  if (/https?:\/\//i.test(body)) {
    warnings.push('Comment contains a URL. LinkedIn comment warm-up works best completely link-free.');
  }

  const now = new Date().toISOString();
  const record: ContentDraftRecord = {
    id: `cd_${crypto.randomBytes(4).toString('hex')}`,
    kind: 'linkedin_comment',
    industry,
    targetBuyerPersona: input.authorRole?.trim() || undefined,
    angleLabel: 'High-Reach Technical Comment (Daily 30-Min Routine)',
    title: `Comment on ${postSummary.slice(0, 70)}`,
    body,
    sourceRefs: [postUrl, ...verification.sourceRefs],
    unverifiedWarnings: warnings,
    disclosurePassed: true,
    humanReviewRequired: true,
    targetPostUrl: postUrl,
    status: 'draft',
    buyerSignals: [],
    createdAt: now,
    updatedAt: now,
  };

  const { drafts } = openContentLedgers(paths);
  drafts.append(record);
  return record;
}

export function listContentDrafts(
  paths: AlicePaths,
  filter?: { kind?: ContentDraftKind; status?: ContentDraftStatus },
): ContentDraftRecord[] {
  const { drafts } = openContentLedgers(paths);
  return materializeById(drafts.readAll()).filter((d) => {
    if (filter?.kind && d.kind !== filter.kind) return false;
    if (filter?.status && d.status !== filter.status) return false;
    return true;
  });
}

export function logContentSignal(paths: AlicePaths, input: LogContentSignalInput): ContentDraftRecord {
  const { drafts } = openContentLedgers(paths);
  const existing = materializeById(drafts.readAll()).find((d) => d.id === input.id);
  if (!existing) {
    throw new Error(`Content draft "${input.id}" not found. Run \`alice content status\`.`);
  }

  const nextSignals = [...existing.buyerSignals];
  if (input.buyerQuestion?.trim()) {
    nextSignals.push({
      at: new Date().toISOString(),
      authorRole: input.authorRole?.trim() || undefined,
      question: input.buyerQuestion.trim(),
      procurementRelated: Boolean(input.procurementRelated),
    });
  }

  const updated: ContentDraftRecord = {
    ...existing,
    status: input.status ?? (input.publishedUrl || input.views !== undefined ? 'published' : existing.status),
    publishedUrl: input.publishedUrl?.trim() || existing.publishedUrl,
    views: input.views !== undefined ? input.views : existing.views,
    likes: input.likes !== undefined ? input.likes : existing.likes,
    commentsCount: input.commentsCount !== undefined ? input.commentsCount : existing.commentsCount,
    buyerSignals: nextSignals,
    updatedAt: new Date().toISOString(),
  };

  drafts.append(updated);
  return updated;
}

export function summarizeContentSignals(paths: AlicePaths): ContentSignalSummary {
  const hooks = listContentHooks(paths);
  const drafts = listContentDrafts(paths);

  const verifiedHooks = hooks.filter((h) => h.sourceVerified).length;
  const unverifiedHooks = hooks.length - verifiedHooks;

  let totalViews = 0;
  let totalLikes = 0;
  let totalComments = 0;
  let totalQuestions = 0;
  let procurementQuestions = 0;
  const recentProcurementSignals: ContentSignalSummary['buyerSignals']['recentProcurementSignals'] = [];

  for (const d of drafts) {
    totalViews += d.views ?? 0;
    totalLikes += d.likes ?? 0;
    totalComments += d.commentsCount ?? 0;
    for (const sig of d.buyerSignals) {
      totalQuestions++;
      if (sig.procurementRelated) {
        procurementQuestions++;
        recentProcurementSignals.push({
          draftId: d.id,
          industry: d.industry,
          title: d.title,
          at: sig.at,
          authorRole: sig.authorRole,
          question: sig.question,
        });
      }
    }
  }

  const publishedPosts = drafts.filter((d) => d.kind === 'linkedin_post' && d.status === 'published').length;
  const postDraftsPendingReview = drafts.filter((d) => d.kind === 'linkedin_post' && d.status === 'draft').length;
  const commentDrafts = drafts.filter((d) => d.kind === 'linkedin_comment').length;
  const draftsWithUnverifiedWarnings = drafts.filter((d) => d.unverifiedWarnings.length > 0).length;

  let signalVerdict: string;
  if (procurementQuestions > 0) {
    signalVerdict = `REAL BUYER SIGNAL: ${procurementQuestions} procurement-related buyer question(s) logged across ${publishedPosts} published post(s) (separate from ${totalViews} views / ${totalLikes} likes). Double down on these exact buyer topics.`;
  } else if (publishedPosts > 0 && (totalViews > 0 || totalLikes > 0)) {
    signalVerdict = `VANITY REACH ONLY SO FAR: ${totalViews} views and ${totalLikes} likes across ${publishedPosts} post(s), but 0 procurement-related buyer questions yet. Tighten hooks toward concrete buyer bottlenecks + keep running daily high-reach comments.`;
  } else {
    signalVerdict = `STAGING PHASE: ${postDraftsPendingReview} post draft(s) awaiting human review and ${commentDrafts} comment draft(s). Target 2-3 human-reviewed posts/week + 30 min/day high-reach comments.`;
  }

  return {
    totalHooks: hooks.length,
    verifiedHooks,
    unverifiedHooks,
    totalDrafts: drafts.length,
    postDraftsPendingReview,
    publishedPosts,
    commentDrafts,
    draftsWithUnverifiedWarnings,
    vanityMetrics: {
      totalViews,
      totalLikes,
      totalComments,
    },
    buyerSignals: {
      totalQuestions,
      procurementQuestions,
      nonProcurementQuestions: totalQuestions - procurementQuestions,
      recentProcurementSignals: recentProcurementSignals.slice(-10),
    },
    signalVerdict,
  };
}
