import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths } from '../config.js';

export type VaultItemType =
  | 'business_license'
  | 'po_authority'
  | 'pof_redacted'
  | 'historical_contract'
  | 'oem_auth_letter'
  | 'warehouse_video';

export interface VaultEntry {
  id: string;
  type: VaultItemType;
  title: string;
  summary: string;
  verifiedDate: string; // YYYY-MM-DD
  expiresDate?: string;
  jurisdiction?: string;
  localDocRef?: string; // stays strictly local; NEVER included in outward Bob summaries
  createdAt: string;
  updatedAt: string;
}

export interface VaultStore {
  version: 1;
  updatedAt: string;
  entries: VaultEntry[];
}

export interface VaultValidationResult {
  ok: boolean;
  reasons: string[];
}

const VALID_TYPES = new Set<VaultItemType>([
  'business_license',
  'po_authority',
  'pof_redacted',
  'historical_contract',
  'oem_auth_letter',
  'warehouse_video',
]);

const VAULT_LABELS: Record<VaultItemType, string> = {
  business_license: 'Business License',
  po_authority: 'Procurement Authority',
  pof_redacted: 'Redacted POF Status',
  historical_contract: 'Redacted Historical Contract',
  oem_auth_letter: 'OEM / Factory Authorization',
  warehouse_video: 'Warehouse / Serial Video Check',
};

/**
 * Hard security scrubber for the Local Verification Vault.
 * Blocks U-shields, online banking credentials, corporate seal PINs, and raw bank account numbers
 * so sensitive financial credentials can NEVER be stored in or shared from the vault.
 */
export function validateVaultContent(
  text: string,
  blocklistTerms: string[] = [],
): VaultValidationResult {
  const reasons: string[] = [];

  if (/u\s*盾|u-?shield|网银密码|银行密码|网银登录|ukey\s*pin|online\s+banking\s+password|公章密码/i.test(text)) {
    reasons.push(
      'Hard blocked: never store or share bank U-shields, online banking credentials, or seal passwords — store itemized verification status & date only.',
    );
  }

  // Detect raw 16-22 digit bank account numbers / IBANs
  if (/(?:账号|account\s*(?:no|number|#)?|iban|卡号)\s*[:：]?\s*[A-Z0-9\s-]{12,}/i.test(text) || /\b\d{16,22}\b/.test(text)) {
    reasons.push(
      'Hard blocked: detected a raw bank account / IBAN number. Redact account numbers before storing in the vault.',
    );
  }

  const lower = text.toLowerCase();
  for (const term of blocklistTerms) {
    const clean = term.trim();
    if (clean && lower.includes(clean.toLowerCase())) {
      reasons.push(`Hard blocked: contains blocklisted NDA term "${clean}".`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

export function resolveVaultPath(paths: AlicePaths): string {
  return path.join(path.dirname(paths.rootDir), 'vault.json');
}

export function loadVault(paths: AlicePaths): VaultStore {
  const vaultPath = resolveVaultPath(paths);
  if (!fs.existsSync(vaultPath)) {
    return { version: 1, updatedAt: new Date().toISOString(), entries: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as VaultStore;
    if (Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    // Corrupted vault treated as empty
  }
  return { version: 1, updatedAt: new Date().toISOString(), entries: [] };
}

export function saveVault(paths: AlicePaths, store: VaultStore): string {
  const vaultPath = resolveVaultPath(paths);
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  store.updatedAt = new Date().toISOString();
  fs.writeFileSync(vaultPath, JSON.stringify(store, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(vaultPath, 0o600);
  } catch {
    // Non-POSIX filesystems
  }
  return vaultPath;
}

export function addVaultEntry(
  paths: AlicePaths,
  input: {
    type: VaultItemType;
    title: string;
    summary: string;
    verifiedDate?: string;
    expiresDate?: string;
    jurisdiction?: string;
    localDocRef?: string;
  },
  blocklistTerms: string[] = [],
): { ok: true; entry: VaultEntry; vaultPath: string } | { ok: false; reasons: string[] } {
  if (!VALID_TYPES.has(input.type)) {
    return {
      ok: false,
      reasons: [`Invalid vault item type "${String(input.type)}". Use: ${[...VALID_TYPES].join(', ')}`],
    };
  }
  const check = validateVaultContent(`${input.title}\n${input.summary}`, blocklistTerms);
  if (!check.ok) {
    return { ok: false, reasons: check.reasons };
  }

  const store = loadVault(paths);
  const now = new Date().toISOString();
  const verifiedDate = input.verifiedDate || now.slice(0, 10);

  // Replace existing entry of same type + title, else append
  const existingIdx = store.entries.findIndex(
    (e) => e.type === input.type && e.title.toLowerCase() === input.title.trim().toLowerCase(),
  );
  const entry: VaultEntry = {
    id: existingIdx >= 0 ? store.entries[existingIdx].id : `vlt_${crypto.randomBytes(4).toString('hex')}`,
    type: input.type,
    title: input.title.trim(),
    summary: input.summary.trim(),
    verifiedDate,
    expiresDate: input.expiresDate?.trim() || undefined,
    jurisdiction: input.jurisdiction?.trim() || undefined,
    localDocRef: input.localDocRef?.trim() || undefined,
    createdAt: existingIdx >= 0 ? store.entries[existingIdx].createdAt : now,
    updatedAt: now,
  };

  if (existingIdx >= 0) store.entries[existingIdx] = entry;
  else store.entries.push(entry);

  const vaultPath = saveVault(paths, store);
  return { ok: true, entry, vaultPath };
}

export function removeVaultEntry(paths: AlicePaths, id: string): boolean {
  const store = loadVault(paths);
  const before = store.entries.length;
  store.entries = store.entries.filter((e) => e.id !== id);
  if (store.entries.length === before) return false;
  saveVault(paths, store);
  return true;
}

/**
 * Generates an anonymized, outward-safe verification summary card to stage for Bob
 * (always excludes localDocRef paths and runs the sensitive-data scrubber before returning).
 */
export function buildBobVerificationCard(
  entries: VaultEntry[],
  opts: { types?: VaultItemType[]; contextNote?: string; blocklistTerms?: string[] } = {},
): { ok: true; text: string; includedIds: string[] } | { ok: false; reasons: string[] } {
  const selected =
    opts.types && opts.types.length > 0
      ? entries.filter((e) => opts.types!.includes(e.type))
      : entries;

  if (selected.length === 0) {
    return {
      ok: false,
      reasons: ['No matching verification items in local vault. Add items first with `alice vault add`.'],
    };
  }

  const lines: string[] = [
    opts.contextNote?.trim()
      ? opts.contextNote.trim()
      : 'Sharing my itemized pre-intro verification status (anonymized — double opt-in before revealing entity name):',
  ];

  for (const e of selected) {
    const label = VAULT_LABELS[e.type] ?? e.type;
    const meta = [
      `verified ${e.verifiedDate}`,
      e.jurisdiction ? e.jurisdiction : undefined,
      e.expiresDate ? `valid thru ${e.expiresDate}` : undefined,
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(`- ${label} (${meta}): ${e.summary}`);
  }

  lines.push('Note: status & dates only (no bank credentials or unredacted statements).');
  const text = lines.join('\n');

  const check = validateVaultContent(text, opts.blocklistTerms ?? []);
  if (!check.ok) {
    return { ok: false, reasons: check.reasons };
  }

  return { ok: true, text, includedIds: selected.map((e) => e.id) };
}
