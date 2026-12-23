import type { AliceSecrets } from '../config.js';
import { summarizeIcpFeedback } from '../core/feedback-portal.js';
import {
  extractEmailDomain,
  materializeById,
  type AliceLedgers,
  type TargetTier,
} from '../core/ledger.js';

export type SourcingProvider = 'coresignal' | 'theirstack' | 'brightdata' | 'clay';

export interface SourcedCandidate {
  company: string;
  companyDomain?: string;
  contactName?: string;
  role?: string;
  email?: string;
  linkedinUrl?: string;
  region?: string;
  signal: string;
  suggestedTier: TargetTier;
  sourceUrl: string;
  provider: string;
  verifiedAt: string;
  filteredReason?: string;
}

export interface WebPageExtractResult {
  sourceUrl: string;
  title?: string;
  emailsFound: string[];
  linkedinUrlsFound: string[];
  snippet: string;
  fetchedAt: string;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Built-in zero-key public page extractor for conference speaker agendas, regulatory filings,
 * and company procurement pages. Always preserves primary `sourceUrl` and `fetchedAt`.
 */
export async function extractPublicSourcePage(
  url: string,
  opts: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<WebPageExtractResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'AliceLocalResearch/1.0 (+public-source-verification)' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch public page (${res.status}): ${url}`);
  }
  const html = await res.text();
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtml(titleMatch[1]).slice(0, 160) : undefined;
  const text = stripHtml(html);

  const emailMatches = text.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) ?? [];
  const emailsFound = Array.from(
    new Set(
      emailMatches
        .map((e) => e.toLowerCase())
        .filter((e) => !/\.(?:png|jpg|jpeg|svg|webp|gif|css|js)$/i.test(e)),
    ),
  );

  const liMatches = html.match(/https?:\/\/(?:www\.)?linkedin\.com\/(?:in|company)\/[A-Za-z0-9\-_%]+/gi) ?? [];
  const linkedinUrlsFound = Array.from(new Set(liMatches.map((u) => u.replace(/\/+$/, ''))));

  return {
    sourceUrl: url,
    title,
    emailsFound,
    linkedinUrlsFound,
    snippet: text.slice(0, 1500),
    fetchedAt: now.toISOString(),
  };
}

function applyDedupeAndFeedbackFilter(
  candidates: SourcedCandidate[],
  ledgers?: AliceLedgers,
): { kept: SourcedCandidate[]; filtered: SourcedCandidate[] } {
  if (!ledgers) return { kept: candidates, filtered: [] };
  const feedback = summarizeIcpFeedback(ledgers);
  const existingTargets = materializeById(ledgers.targets.readAll());
  const existingDomains = new Set(
    existingTargets
      .map((t) => (t.companyDomain ?? extractEmailDomain(t.email))?.toLowerCase())
      .filter(Boolean),
  );
  const existingCompanies = new Set(existingTargets.map((t) => t.company.trim().toLowerCase()));
  const excludedDomains = new Set(feedback.excludedDomains);
  const excludedCompanies = new Set(feedback.excludedCompanies);

  const kept: SourcedCandidate[] = [];
  const filtered: SourcedCandidate[] = [];

  for (const c of candidates) {
    const dom = c.companyDomain?.toLowerCase();
    const comp = c.company.trim().toLowerCase();
    if ((dom && excludedDomains.has(dom)) || excludedCompanies.has(comp)) {
      filtered.push({ ...c, filteredReason: 'previously_rejected_by_icp_feedback' });
      continue;
    }
    if ((dom && existingDomains.has(dom)) || existingCompanies.has(comp)) {
      filtered.push({ ...c, filteredReason: 'already_in_targets_ledger' });
      continue;
    }
    kept.push(c);
  }
  return { kept, filtered };
}

/**
 * Pluggable prospect sourcing connector supporting Coresignal, TheirStack (job signals),
 * Bright Data, and Clay webhooks — automatically deduplicating against Alice's targets ledger
 * and ICP feedback memory (`ledger/icp-feedback.jsonl`).
 */
export async function searchSourcingProvider(opts: {
  provider: SourcingProvider;
  query: string;
  region?: string;
  limit?: number;
  secrets: AliceSecrets;
  ledgers?: AliceLedgers;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<{
  provider: SourcingProvider;
  query: string;
  candidates: SourcedCandidate[];
  filtered: SourcedCandidate[];
}> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const verifiedAt = now.toISOString();
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  let rawCandidates: SourcedCandidate[] = [];

  if (opts.provider === 'theirstack') {
    if (!opts.secrets.theirstackApiKey) {
      throw new Error('TheirStack API key missing. Run `alice auth source --provider theirstack --stdin`.');
    }
    const res = await fetchImpl('https://api.theirstack.com/v1/jobs/search', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.secrets.theirstackApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        job_title_or: [opts.query],
        job_country_code_or: opts.region ? [opts.region.toUpperCase()] : undefined,
        posted_at_max_age_days: 30,
        limit,
      }),
    });
    if (!res.ok) throw new Error(`TheirStack API failed (${res.status}): ${await res.text().catch(() => '')}`);
    const data = (await res.json()) as {
      data?: Array<{
        company?: string;
        company_domain?: string;
        job_title?: string;
        url?: string;
        location?: string;
      }>;
    };
    rawCandidates = (data.data ?? []).map((j) => ({
      company: j.company ?? 'Unknown',
      companyDomain: j.company_domain?.toLowerCase(),
      region: j.location ?? opts.region,
      signal: `Hiring signal: ${j.job_title ?? opts.query}`,
      // Hiring signals start at Tier C per sourcing playbook until verified against a project
      suggestedTier: 'C',
      sourceUrl: j.url ?? 'https://theirstack.com',
      provider: 'theirstack',
      verifiedAt,
    }));
  } else if (opts.provider === 'coresignal') {
    if (!opts.secrets.coresignalApiKey) {
      throw new Error('Coresignal API key missing. Run `alice auth source --provider coresignal --stdin`.');
    }
    const res = await fetchImpl('https://api.coresignal.com/cdapi/v2/company_multi_source/search/es_dsl', {
      method: 'POST',
      headers: {
        apikey: opts.secrets.coresignalApiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: {
          query_string: {
            query: opts.region ? `${opts.query} AND ${opts.region}` : opts.query,
          },
        },
        size: limit,
      }),
    });
    if (!res.ok) throw new Error(`Coresignal API failed (${res.status}): ${await res.text().catch(() => '')}`);
    const data = (await res.json()) as {
      hits?: Array<{
        name?: string;
        website?: string;
        linkedin_url?: string;
        country?: string;
        industry?: string;
      }>;
    };
    rawCandidates = (data.hits ?? []).map((c) => {
      const dom = c.website?.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').toLowerCase();
      return {
        company: c.name ?? 'Unknown',
        companyDomain: dom,
        linkedinUrl: c.linkedin_url,
        region: c.country ?? opts.region,
        signal: `Company match (${c.industry ?? opts.query})`,
        suggestedTier: 'C',
        sourceUrl: c.website ?? c.linkedin_url ?? 'https://coresignal.com',
        provider: 'coresignal',
        verifiedAt,
      };
    });
  } else if (opts.provider === 'brightdata') {
    if (!opts.secrets.brightdataApiKey) {
      throw new Error('Bright Data API key missing. Run `alice auth source --provider brightdata --stdin`.');
    }
    const res = await fetchImpl('https://api.brightdata.com/datasets/v3/filter', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.secrets.brightdataApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: opts.query,
        region: opts.region,
        limit,
      }),
    });
    if (!res.ok) throw new Error(`Bright Data API failed (${res.status}): ${await res.text().catch(() => '')}`);
    const data = (await res.json()) as {
      records?: Array<{
        name?: string;
        website?: string;
        linkedin_url?: string;
        country?: string;
        about?: string;
      }>;
    };
    rawCandidates = (data.records ?? []).map((r) => ({
      company: r.name ?? 'Unknown',
      companyDomain: r.website?.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').toLowerCase(),
      linkedinUrl: r.linkedin_url,
      region: r.country ?? opts.region,
      signal: (r.about ?? opts.query).slice(0, 140),
      suggestedTier: 'C',
      sourceUrl: r.linkedin_url ?? r.website ?? 'https://brightdata.com',
      provider: 'brightdata',
      verifiedAt,
    }));
  } else if (opts.provider === 'clay') {
    if (!opts.secrets.clayWebhookUrl) {
      throw new Error('Clay webhook URL missing. Run `alice auth source --provider clay --webhook-url <url> --stdin`.');
    }
    const res = await fetchImpl(opts.secrets.clayWebhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.secrets.clayApiKey ? { Authorization: `Bearer ${opts.secrets.clayApiKey}` } : {}),
      },
      body: JSON.stringify({ query: opts.query, region: opts.region, limit, action: 'source_prospects' }),
    });
    if (!res.ok) throw new Error(`Clay sourcing webhook failed (${res.status}): ${await res.text().catch(() => '')}`);
    const data = (await res.json().catch(() => ({}))) as {
      candidates?: Array<{
        company?: string;
        companyDomain?: string;
        contactName?: string;
        role?: string;
        email?: string;
        linkedinUrl?: string;
        sourceUrl?: string;
        signal?: string;
      }>;
    };
    rawCandidates = (data.candidates ?? []).map((c) => ({
      company: c.company ?? 'Unknown',
      companyDomain: c.companyDomain?.toLowerCase() ?? extractEmailDomain(c.email),
      contactName: c.contactName,
      role: c.role,
      email: c.email?.toLowerCase(),
      linkedinUrl: c.linkedinUrl,
      region: opts.region,
      signal: c.signal ?? `Clay enrichment match (${opts.query})`,
      suggestedTier: 'B',
      sourceUrl: c.sourceUrl ?? opts.secrets.clayWebhookUrl!,
      provider: 'clay',
      verifiedAt,
    }));
  }

  const { kept, filtered } = applyDedupeAndFeedbackFilter(rawCandidates, opts.ledgers);
  return {
    provider: opts.provider,
    query: opts.query,
    candidates: kept,
    filtered,
  };
}
