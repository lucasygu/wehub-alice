import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LarkTokenProvider } from '../auth/providers.js';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import {
  extractEmailDomain,
  materializeById,
  type AliceLedgers,
  type EmailVerificationStatus,
  type NdaStatus,
  type OutreachJurisdiction,
  type TargetFit,
  type TargetRecord,
  type TargetTier,
} from './ledger.js';

const CSV_COLUMNS = [
  'id',
  'company',
  'companyDomain',
  'contactName',
  'role',
  'email',
  'emailVerificationStatus',
  'emailSourceUrl',
  'linkedinUrl',
  'region',
  'jurisdiction',
  'timezone',
  'projectName',
  'companyRole',
  'tier',
  'fit',
  'excludeReason',
  'ndaStatus',
  'portalUrl',
  'sourceUrl',
  'notes',
  'outreachStatus',
  'linkedinStatus',
] as const;

function escapeCsvCell(val: unknown): string {
  const s = val == null ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * RFC 4180 compliant CSV parser (handles quoted commas, escaped quotes, CRLF/LF).
 */
export function parseCsv(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (raw[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

export function exportTargetsCsv(ledgers: AliceLedgers, outPath?: string): {
  csv: string;
  rowCount: number;
  outPath?: string;
} {
  const targets = materializeById(ledgers.targets.readAll());
  const outreach = materializeById(ledgers.outreach.readAll());
  const linkedin = ledgers.linkedinActivity.readAll();

  const outreachByEmail = new Map<string, string>();
  for (const o of outreach) {
    outreachByEmail.set(o.recipientEmail.toLowerCase(), o.status);
  }
  const liByUrl = new Map<string, string>();
  for (const a of linkedin) {
    liByUrl.set(a.targetUrl.toLowerCase(), a.inviteStatus ?? `${a.action}:${a.status}`);
  }

  const lines: string[] = [CSV_COLUMNS.join(',')];
  for (const t of targets) {
    const emailKey = t.email?.trim().toLowerCase();
    const liKey = t.linkedinUrl?.trim().toLowerCase();
    const rowMap: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      id: t.id,
      company: t.company,
      companyDomain: t.companyDomain ?? extractEmailDomain(t.email) ?? '',
      contactName: t.contactName,
      role: t.role ?? '',
      email: t.email ?? '',
      emailVerificationStatus: t.emailVerificationStatus ?? 'unverified',
      emailSourceUrl: t.emailSourceUrl ?? '',
      linkedinUrl: t.linkedinUrl ?? '',
      region: t.region ?? '',
      jurisdiction: t.jurisdiction ?? '',
      timezone: t.timezone ?? '',
      projectName: t.projectName ?? '',
      companyRole: t.companyRole ?? '',
      tier: t.tier ?? '',
      fit: t.fit ?? '',
      excludeReason: t.excludeReason ?? '',
      ndaStatus: t.ndaStatus ?? 'none',
      portalUrl: t.portalUrl ?? '',
      sourceUrl: t.sourceUrl ?? '',
      notes: t.notes ?? '',
      outreachStatus: emailKey ? (outreachByEmail.get(emailKey) ?? '') : '',
      linkedinStatus: liKey ? (liByUrl.get(liKey) ?? '') : '',
    };
    lines.push(CSV_COLUMNS.map((c) => escapeCsvCell(rowMap[c])).join(','));
  }

  const csv = lines.join('\n') + '\n';
  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, csv, 'utf8');
    return { csv, rowCount: targets.length, outPath: resolved };
  }
  return { csv, rowCount: targets.length };
}

function asEnum<T extends string>(val: string | undefined, allowed: readonly T[]): T | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  return allowed.find((a) => a.toLowerCase() === trimmed.toLowerCase());
}

/**
 * Merges offline CSV/Excel edits back into `ledger/targets.jsonl` without duplicating existing contacts.
 * Matches existing targets by `id`, then by normalized `email`, then by `(company, contactName)`.
 */
export function importTargetsCsv(
  ledgers: AliceLedgers,
  input: { filePath?: string; csvContent?: string },
): {
  imported: number;
  updated: number;
  skipped: number;
  feedbackRecorded: number;
} {
  const raw =
    input.csvContent ??
    (input.filePath ? fs.readFileSync(path.resolve(input.filePath), 'utf8') : '');
  const rows = parseCsv(raw.replace(/^\uFEFF/, ''));
  if (rows.length < 2) {
    return { imported: 0, updated: 0, skipped: 0, feedbackRecorded: 0 };
  }

  const headers = rows[0].map((h) => h.trim());
  const existing = materializeById(ledgers.targets.readAll());
  const byId = new Map(existing.map((t) => [t.id, t]));
  const byEmail = new Map(
    existing.filter((t) => t.email).map((t) => [t.email!.trim().toLowerCase(), t]),
  );
  const byNameCompany = new Map(
    existing.map((t) => [`${t.company.trim().toLowerCase()}::${t.contactName.trim().toLowerCase()}`, t]),
  );

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let feedbackRecorded = 0;

  for (const cells of rows.slice(1)) {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      rec[h] = (cells[idx] ?? '').trim();
    });

    const company = rec.company || rec.Company || rec['公司'] || '';
    const contactName = rec.contactName || rec['Contact Name'] || rec['姓名'] || '';
    if (!company || !contactName) {
      skipped += 1;
      continue;
    }

    const email = (rec.email || rec.Email || rec['邮箱'] || '').toLowerCase() || undefined;
    const match =
      (rec.id ? byId.get(rec.id) : undefined) ??
      (email ? byEmail.get(email) : undefined) ??
      byNameCompany.get(`${company.toLowerCase()}::${contactName.toLowerCase()}`);

    const fit = asEnum<TargetFit>(rec.fit || rec['是否符合'], ['yes', 'partial', 'no']);
    const tier = asEnum<TargetTier>(rec.tier || rec['级别'], ['A', 'B', 'C', 'exclude']);
    const verification = asEnum<EmailVerificationStatus>(
      rec.emailVerificationStatus,
      ['deliverable', 'undeliverable', 'risky', 'unverified'],
    );
    const ndaStatus = asEnum<NdaStatus>(rec.ndaStatus, ['none', 'sent', 'markup', 'executed']);
    const jurisdiction = asEnum<OutreachJurisdiction>(rec.jurisdiction, [
      'US',
      'CA',
      'AU',
      'EU',
      'OTHER',
    ]);
    const excludeReason = rec.excludeReason || undefined;

    const merged: TargetRecord = {
      id: match?.id ?? (rec.id || `tgt_${crypto.randomBytes(4).toString('hex')}`),
      company,
      companyDomain: rec.companyDomain || match?.companyDomain || extractEmailDomain(email),
      contactName,
      role: rec.role || rec['当前职务'] || match?.role,
      email: email ?? match?.email,
      emailVerificationStatus: verification ?? match?.emailVerificationStatus,
      emailSourceUrl: rec.emailSourceUrl || match?.emailSourceUrl,
      linkedinUrl: rec.linkedinUrl || rec['LinkedIn 主页'] || match?.linkedinUrl,
      region: rec.region || rec['地区'] || match?.region,
      jurisdiction: jurisdiction ?? match?.jurisdiction,
      timezone: rec.timezone || match?.timezone,
      projectName: rec.projectName || rec['项目'] || match?.projectName,
      companyRole: rec.companyRole || match?.companyRole,
      priority: match?.priority,
      tier: tier ?? match?.tier,
      fit: fit ?? match?.fit,
      excludeReason: excludeReason ?? match?.excludeReason,
      ndaStatus: ndaStatus ?? match?.ndaStatus,
      portalUrl: rec.portalUrl || match?.portalUrl,
      sourceUrl: rec.sourceUrl || rec['项目来源'] || match?.sourceUrl,
      notes: rec.notes || rec['备注'] || match?.notes,
      addedAt: match?.addedAt ?? new Date().toISOString(),
    };

    ledgers.targets.append(merged);
    if (match) {
      updated += 1;
    } else {
      imported += 1;
    }

    // Auto-record ICP feedback when offline spreadsheet marks an exclusion reason
    if ((fit === 'no' || tier === 'exclude') && excludeReason && excludeReason !== match?.excludeReason) {
      ledgers.feedback.append({
        id: `fb_${crypto.randomBytes(4).toString('hex')}`,
        targetId: merged.id,
        company: merged.company,
        companyDomain: merged.companyDomain,
        contactName: merged.contactName,
        decision: 'reject',
        reason: excludeReason,
        recordedAt: new Date().toISOString(),
      });
      feedbackRecorded += 1;
    }
  }

  return { imported, updated, skipped, feedbackRecorded };
}

/**
 * Self-contained two-way Lark Bitable sync using Alice's LarkTokenProvider (zero external lark-cli).
 */
export async function syncTargetsWithLarkBitable(opts: {
  paths: AlicePaths;
  policy: AlicePolicy;
  secrets: AliceSecrets;
  ledgers: AliceLedgers;
  baseToken: string;
  tableId: string;
  direction: 'push' | 'pull';
  fetchImpl?: typeof fetch;
}): Promise<{
  direction: 'push' | 'pull';
  syncedCount: number;
  skippedCount: number;
}> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const domain = opts.policy.gateway.lark.domain;
  const baseUrl =
    domain === 'feishu'
      ? 'https://open.feishu.cn/open-apis'
      : 'https://open.larksuite.com/open-apis';

  const provider = new LarkTokenProvider({
    secrets: opts.secrets,
    appId: opts.policy.gateway.lark.appId || undefined,
    domain,
    paths: opts.paths,
    fetchImpl,
  });
  const token = await provider.getTenantAccessToken();

  if (opts.direction === 'pull') {
    const res = await fetchImpl(
      `${baseUrl}/bitable/v1/apps/${encodeURIComponent(opts.baseToken)}/tables/${encodeURIComponent(opts.tableId)}/records?page_size=200`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      throw new Error(`Lark Bitable pull failed (${res.status}): ${await res.text().catch(() => '')}`);
    }
    const json = (await res.json()) as {
      code?: number;
      data?: { items?: Array<{ record_id: string; fields: Record<string, unknown> }> };
    };
    if (json.code && json.code !== 0) {
      throw new Error(`Lark Bitable pull error code ${json.code}`);
    }

    const items = json.data?.items ?? [];
    const csvLines = [
      'id,company,contactName,role,email,linkedinUrl,region,projectName,tier,fit,excludeReason,sourceUrl,notes',
    ];
    for (const item of items) {
      const f = item.fields ?? {};
      const str = (...keys: string[]) => {
        for (const k of keys) {
          const v = f[k];
          if (typeof v === 'string' && v.trim()) return v.trim();
          if (v && typeof v === 'object' && 'link' in (v as Record<string, unknown>)) {
            return String((v as Record<string, unknown>).link ?? '');
          }
        }
        return '';
      };
      const row = [
        str('id', 'SourceID') || `lark_${item.record_id}`,
        str('company', 'Company', '公司'),
        str('contactName', 'Name', '姓名'),
        str('role', 'Title', '当前职务'),
        str('email', 'Email', '邮箱'),
        str('linkedinUrl', 'LinkedIn', 'LinkedIn 主页'),
        str('region', 'Region', '地区', '项目市场'),
        str('projectName', 'Project', '项目', '项目与阶段'),
        str('tier', 'Tier', '级别'),
        str('fit', 'Fit', '是否符合'),
        str('excludeReason', 'Exclude Reason'),
        str('sourceUrl', 'Source URL', '项目来源'),
        str('notes', 'Notes', '备注'),
      ];
      csvLines.push(row.map(escapeCsvCell).join(','));
    }

    const merged = importTargetsCsv(opts.ledgers, { csvContent: csvLines.join('\n') });
    return {
      direction: 'pull',
      syncedCount: merged.imported + merged.updated,
      skippedCount: merged.skipped,
    };
  }

  // direction === 'push'
  const targets = materializeById(opts.ledgers.targets.readAll());
  if (targets.length === 0) {
    return { direction: 'push', syncedCount: 0, skippedCount: 0 };
  }

  const recordsPayload = targets.map((t) => ({
    fields: {
      SourceID: t.id,
      Company: t.company,
      Name: t.contactName,
      Role: t.role ?? '',
      Email: t.email ?? '',
      EmailVerification: t.emailVerificationStatus ?? 'unverified',
      LinkedIn: t.linkedinUrl ?? '',
      Region: t.region ?? '',
      Project: t.projectName ?? '',
      Tier: t.tier ?? '',
      Fit: t.fit ?? '',
      ExcludeReason: t.excludeReason ?? '',
      NdaStatus: t.ndaStatus ?? 'none',
      SourceUrl: t.sourceUrl ?? '',
      Notes: t.notes ?? '',
    },
  }));

  const res = await fetchImpl(
    `${baseUrl}/bitable/v1/apps/${encodeURIComponent(opts.baseToken)}/tables/${encodeURIComponent(opts.tableId)}/records/batch_create`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ records: recordsPayload }),
    },
  );
  if (!res.ok) {
    throw new Error(`Lark Bitable push failed (${res.status}): ${await res.text().catch(() => '')}`);
  }
  const json = (await res.json()) as { code?: number; data?: { records?: unknown[] } };
  if (json.code && json.code !== 0) {
    throw new Error(`Lark Bitable push error code ${json.code}`);
  }
  return {
    direction: 'push',
    syncedCount: json.data?.records?.length ?? targets.length,
    skippedCount: 0,
  };
}
