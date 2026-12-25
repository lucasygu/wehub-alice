import fs from 'node:fs';
import path from 'node:path';
import type { AlicePaths, AlicePolicy } from '../config.js';
import { isPathInPrivateZone } from './workspace.js';

export type DisclosureSeverity = 'block' | 'warn';

export interface DisclosureFinding {
  code:
    | 'private_source_file'
    | 'blocklist_term'
    | 'blocklist_pattern'
    | 'secret_detected'
    | 'private_canary_hit'
    | 'third_party_contact_in_bob_message';
  severity: DisclosureSeverity;
  message: string;
  snippet?: string;
}

export interface DisclosureCheckInput {
  text: string;
  destination: 'bob' | 'cold_email' | 'linkedin' | 'wechat' | 'gateway' | 'cua';
  sourceFiles?: string[];
  paths: AlicePaths;
  policy: AlicePolicy;
}

export interface DisclosureCheckResult {
  passed: boolean;
  findings: DisclosureFinding[];
  checkedTermsCount: number;
}

const BUILTIN_SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Google / Gemini API Key', regex: /\bAIza[0-9A-Za-z_-]{25,}\b/ },
  { name: 'OpenAI / OpenRouter / Anthropic Key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Webhook Signing Secret', regex: /\bwhsec_[A-Za-z0-9+/=_-]{12,}\b/ },
  { name: 'Resend API Key', regex: /\bre_[A-Za-z0-9_]{16,}\b/ },
  { name: 'Telnyx API Key', regex: /\bKEY[0-9A-Za-z_-]{20,}\b/ },
  { name: 'Postgres Connection URI', regex: /postgres(?:ql)?:\/\/[^\s@]+:[^\s@]+@/i },
  { name: 'Private Key Block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadPrivateNdaTerms(paths: AlicePaths): string[] {
  const ndaFile = path.join(paths.privateDir, 'nda-terms.txt');
  if (!fs.existsSync(ndaFile)) return [];
  return fs
    .readFileSync(ndaFile, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 3 && !line.startsWith('#'));
}

export function runDisclosureGate(input: DisclosureCheckInput): DisclosureCheckResult {
  const { text, destination, sourceFiles = [], paths, policy } = input;
  const findings: DisclosureFinding[] = [];

  // 1. Hard-block any source file residing inside private/
  for (const sf of sourceFiles) {
    if (isPathInPrivateZone(paths, sf)) {
      findings.push({
        code: 'private_source_file',
        severity: 'block',
        message: `Draft references private-zone file "${sf}". Only files inside public/ may feed outward messages.`,
        snippet: sf,
      });
    }
  }

  // 2. Hard-block accidental credentials or connection strings
  for (const { name, regex } of BUILTIN_SECRET_PATTERNS) {
    if (regex.test(text)) {
      findings.push({
        code: 'secret_detected',
        severity: 'block',
        message: `Potential credential detected (${name}). Remove all secrets before sending.`,
      });
    }
  }

  // 3. Check policy NDA blocklist terms + private/nda-terms.txt canaries
  const combinedTerms = [
    ...policy.disclosure.blocklistTerms.map((t) => ({ term: t.trim(), source: 'policy' as const })),
    ...loadPrivateNdaTerms(paths).map((t) => ({ term: t, source: 'private_nda' as const })),
  ].filter((t) => t.term.length > 0);

  for (const { term, source } of combinedTerms) {
    const rx = new RegExp(escapeRegex(term), 'i');
    if (rx.test(text)) {
      findings.push({
        code: source === 'private_nda' ? 'private_canary_hit' : 'blocklist_term',
        severity: 'block',
        message: `Blocked sensitive term matched (${source === 'private_nda' ? 'private/nda-terms.txt' : 'policy.disclosure.blocklistTerms'}).`,
        snippet: term.slice(0, 4) + '***',
      });
    }
  }

  // 4. Check regex blocklist patterns
  for (const rawPattern of policy.disclosure.blocklistPatterns) {
    if (!rawPattern.trim()) continue;
    try {
      const rx = new RegExp(rawPattern, 'i');
      const m = text.match(rx);
      if (m) {
        findings.push({
          code: 'blocklist_pattern',
          severity: 'block',
          message: `Draft matched sensitive pattern /${rawPattern}/i.`,
          snippet: m[0],
        });
      }
    } catch {
      // Ignore malformed user regex rather than crashing
    }
  }

  // 5. For Bob messages, prevent accidentally leaking third-party email addresses
  if (destination === 'bob' && !policy.disclosure.allowEmailAddressesInBobMessages) {
    const emails = text.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) ?? [];
    const allowed = new Set(
      [policy.bob.email, policy.profile.email].map((e) => e.toLowerCase()).filter(Boolean),
    );
    const leaked = emails.filter((e) => !allowed.has(e.toLowerCase()));
    if (leaked.length > 0) {
      findings.push({
        code: 'third_party_contact_in_bob_message',
        severity: 'block',
        message: `Third-party email address(es) found in Bob message (${leaked.join(', ')}). Keep counterparties anonymized before double opt-in.`,
        snippet: leaked[0],
      });
    }
  }

  const hasBlock = findings.some((f) => f.severity === 'block');
  return {
    passed: !hasBlock,
    findings,
    checkedTermsCount: combinedTerms.length,
  };
}
