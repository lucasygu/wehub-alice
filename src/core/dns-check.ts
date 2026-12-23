import dns from 'node:dns/promises';
import { extractEmailDomain } from './ledger.js';

export interface DnsResolverLike {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>;
}

export interface EmailDnsCheckResult {
  domain: string;
  status: 'pass' | 'warn' | 'fail';
  mx: {
    present: boolean;
    records: Array<{ exchange: string; priority: number }>;
  };
  spf: {
    present: boolean;
    record?: string;
    strict?: boolean;
  };
  dkim: {
    present: boolean;
    matchedSelector?: string;
    recordPreview?: string;
    checkedSelectors: string[];
  };
  dmarc: {
    present: boolean;
    record?: string;
    policy?: 'none' | 'quarantine' | 'reject' | 'unknown';
  };
  issues: string[];
  nextSteps: string[];
}

function normalizeDomain(domainOrEmail: string): string {
  const trimmed = domainOrEmail.trim().toLowerCase();
  if (trimmed.includes('@')) {
    return extractEmailDomain(trimmed) ?? trimmed;
  }
  return trimmed.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

async function safeResolveTxt(resolver: DnsResolverLike, host: string): Promise<string[]> {
  try {
    const chunks = await resolver.resolveTxt(host);
    return chunks.map((parts) => parts.join(''));
  } catch {
    return [];
  }
}

async function safeResolveMx(
  resolver: DnsResolverLike,
  host: string,
): Promise<Array<{ exchange: string; priority: number }>> {
  try {
    const rows = await resolver.resolveMx(host);
    return rows.sort((a, b) => a.priority - b.priority);
  } catch {
    return [];
  }
}

/**
 * Self-contained deliverability preflight using Node's native DNS resolver:
 * checks MX, SPF, DKIM (aligned with sender domain), and DMARC before sending cold emails.
 */
export async function checkEmailDomainDns(
  domainOrEmail: string,
  opts: {
    dkimSelectors?: string[];
    resolver?: DnsResolverLike;
  } = {},
): Promise<EmailDnsCheckResult> {
  const domain = normalizeDomain(domainOrEmail);
  const resolver: DnsResolverLike = opts.resolver ?? dns;
  const checkedSelectors = Array.from(
    new Set(
      (opts.dkimSelectors?.length ? opts.dkimSelectors : ['google', 'selector1', 'selector2', 'default'])
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );

  const [mxRecords, rootTxt, dmarcTxt] = await Promise.all([
    safeResolveMx(resolver, domain),
    safeResolveTxt(resolver, domain),
    safeResolveTxt(resolver, `_dmarc.${domain}`),
  ]);

  const spfRecord = rootTxt.find((t) => /^v=spf1\b/i.test(t.trim()));
  const spfStrict = spfRecord ? /[~-]all\b|redirect=/i.test(spfRecord) : false;

  const dmarcRecord = dmarcTxt.find((t) => /^v=DMARC1\b/i.test(t.trim()));
  let dmarcPolicy: EmailDnsCheckResult['dmarc']['policy'];
  if (dmarcRecord) {
    const m = dmarcRecord.match(/\bp=(none|quarantine|reject)\b/i);
    dmarcPolicy = (m?.[1]?.toLowerCase() as 'none' | 'quarantine' | 'reject') ?? 'unknown';
  }

  const MANAGED_FREEMAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'icloud.com']);
  const isManagedFreemail = MANAGED_FREEMAIL.has(domain);

  let matchedSelector: string | undefined;
  let dkimPreview: string | undefined;
  for (const sel of checkedSelectors) {
    const recs = await safeResolveTxt(resolver, `${sel}._domainkey.${domain}`);
    const hit = recs.find((t) => /v=DKIM1|p=/i.test(t));
    if (hit) {
      matchedSelector = sel;
      dkimPreview = hit.length > 72 ? `${hit.slice(0, 72)}...` : hit;
      break;
    }
  }
  if (!matchedSelector && isManagedFreemail) {
    matchedSelector = 'provider_managed';
    dkimPreview = `DKIM managed automatically by ${domain}`;
  }

  const issues: string[] = [];
  const nextSteps: string[] = [];

  if (mxRecords.length === 0) {
    issues.push(`No MX records found for ${domain}.`);
    nextSteps.push(`Configure MX records for ${domain} so replies can be received.`);
  }
  if (!spfRecord) {
    issues.push(`Missing SPF TXT record on ${domain}.`);
    nextSteps.push(`Add an SPF TXT record on ${domain} authorizing your mail provider (e.g. v=spf1 include:_spf.google.com ~all).`);
  } else if (!spfStrict) {
    issues.push(`SPF record lacks ~all or -all qualifier (${spfRecord}).`);
    nextSteps.push(`Tighten SPF on ${domain} to end with ~all or -all.`);
  }
  if (!matchedSelector) {
    issues.push(
      `No DKIM TXT record found on ${domain} (checked selectors: ${checkedSelectors.join(', ')}). Unaligned fallback signing frequently lands in Outlook/M365 spam.`,
    );
    nextSteps.push(
      `Generate a 2048-bit DKIM key in your mail admin console (e.g. google._domainkey.${domain}), publish the TXT record in DNS, and enable DKIM authentication.`,
    );
  }
  if (!dmarcRecord) {
    issues.push(`Missing DMARC TXT record at _dmarc.${domain}.`);
    nextSteps.push(`Add TXT _dmarc.${domain} with "v=DMARC1; p=none;" (then monitor and graduate to quarantine/reject).`);
  }
  if (isManagedFreemail) {
    issues.push(`Using consumer domain (${domain}); for high-volume B2B cold outreach, prefer a dedicated company domain with aligned SPF/DKIM/DMARC.`);
  }

  let status: 'pass' | 'warn' | 'fail' = 'pass';
  if (!spfRecord || !matchedSelector || mxRecords.length === 0) {
    status = 'fail';
  } else if (!dmarcRecord || !spfStrict || isManagedFreemail) {
    status = 'warn';
  }

  return {
    domain,
    status,
    mx: { present: mxRecords.length > 0, records: mxRecords },
    spf: { present: Boolean(spfRecord), record: spfRecord, strict: spfStrict },
    dkim: {
      present: Boolean(matchedSelector),
      matchedSelector,
      recordPreview: dkimPreview,
      checkedSelectors,
    },
    dmarc: {
      present: Boolean(dmarcRecord),
      record: dmarcRecord,
      policy: dmarcPolicy,
    },
    issues,
    nextSteps,
  };
}
