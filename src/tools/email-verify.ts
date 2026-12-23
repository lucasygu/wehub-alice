import dns from 'node:dns/promises';
import type { AliceSecrets } from '../config.js';
import type { DnsResolverLike } from '../core/dns-check.js';
import {
  extractEmailDomain,
  materializeById,
  type AliceLedgers,
  type EmailVerificationStatus,
} from '../core/ledger.js';

export type EmailVerifyProvider = 'auto' | 'dns' | 'zerobounce' | 'neverbounce' | 'hunter' | 'clay';

export interface EmailVerificationResult {
  email: string;
  domain: string;
  status: EmailVerificationStatus;
  provider: string;
  mxPresent: boolean;
  isDisposable: boolean;
  isRoleAddress: boolean;
  isMediaContact: boolean;
  detail: string;
  checkedAt: string;
}

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com',
  'guerrillamail.com',
  '10minutemail.com',
  'tempmail.com',
  'yopmail.com',
  'trashmail.com',
  'sharklasers.com',
]);

const ROLE_LOCALPARTS = new Set([
  'info',
  'contact',
  'hello',
  'support',
  'help',
  'sales',
  'admin',
  'noreply',
  'no-reply',
  'donotreply',
  'postmaster',
  'webmaster',
  'billing',
  'legal',
  'privacy',
]);

const MEDIA_LOCALPARTS = new Set([
  'press',
  'media',
  'pr',
  'newsroom',
  'comms',
  'communications',
  'publicrelations',
]);

function isValidEmailSyntax(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * Self-contained email deliverability verifier:
 * - Tier 0 (free, zero API key): syntax + disposable + role/media-contact check + live DNS MX.
 * - Tier 1 (optional pluggable APIs in ~/.alice/secrets.json): ZeroBounce, NeverBounce, Hunter, or Clay.
 * Optionally updates matching TargetRecord in `ledger/targets.jsonl` so Dedupe Gate blocks
 * `undeliverable` and `risky` addresses automatically.
 */
export async function verifyEmailAddress(
  rawEmail: string,
  opts: {
    provider?: EmailVerifyProvider;
    secrets?: AliceSecrets;
    ledgers?: AliceLedgers;
    resolver?: Pick<DnsResolverLike, 'resolveMx'>;
    fetchImpl?: typeof fetch;
    now?: Date;
  } = {},
): Promise<EmailVerificationResult> {
  const now = opts.now ?? new Date();
  const checkedAt = now.toISOString();
  const email = rawEmail.trim().toLowerCase();
  const domain = extractEmailDomain(email) ?? '';
  const localPart = email.split('@')[0] ?? '';
  const isRoleAddress = ROLE_LOCALPARTS.has(localPart);
  const isMediaContact = MEDIA_LOCALPARTS.has(localPart);
  const isDisposable = DISPOSABLE_DOMAINS.has(domain);

  const finalize = (res: EmailVerificationResult): EmailVerificationResult => {
    if (opts.ledgers) {
      const targets = materializeById(opts.ledgers.targets.readAll());
      const match = targets.find((t) => t.email?.trim().toLowerCase() === email);
      if (match) {
        opts.ledgers.targets.append({
          ...match,
          emailVerificationStatus: res.status,
          emailVerifiedAt: res.checkedAt,
        });
      }
    }
    return res;
  };

  if (!isValidEmailSyntax(email)) {
    return finalize({
      email,
      domain,
      status: 'undeliverable',
      provider: 'syntax',
      mxPresent: false,
      isDisposable: false,
      isRoleAddress,
      isMediaContact,
      detail: 'Invalid email address syntax.',
      checkedAt,
    });
  }

  if (isDisposable) {
    return finalize({
      email,
      domain,
      status: 'risky',
      provider: 'builtin',
      mxPresent: false,
      isDisposable: true,
      isRoleAddress,
      isMediaContact,
      detail: `Disposable email domain (${domain}). Do not send B2B outreach.`,
      checkedAt,
    });
  }

  const resolver = opts.resolver ?? dns;
  let mxPresent = false;
  try {
    const mx = await resolver.resolveMx(domain);
    mxPresent = mx.length > 0;
  } catch {
    mxPresent = false;
  }

  if (!mxPresent) {
    return finalize({
      email,
      domain,
      status: 'undeliverable',
      provider: 'dns_mx',
      mxPresent: false,
      isDisposable,
      isRoleAddress,
      isMediaContact,
      detail: `Domain ${domain} has no MX records and cannot receive mail.`,
      checkedAt,
    });
  }

  const secrets = opts.secrets ?? {};
  const fetchImpl = opts.fetchImpl ?? fetch;
  let chosen = opts.provider ?? 'auto';
  if (chosen === 'auto') {
    if (secrets.zerobounceApiKey) chosen = 'zerobounce';
    else if (secrets.neverbounceApiKey) chosen = 'neverbounce';
    else if (secrets.hunterApiKey) chosen = 'hunter';
    else if (secrets.clayApiKey && secrets.clayWebhookUrl) chosen = 'clay';
    else chosen = 'dns';
  }

  if (chosen === 'zerobounce') {
    if (!secrets.zerobounceApiKey) {
      throw new Error('ZeroBounce API key missing. Run `alice auth verify --provider zerobounce --stdin`.');
    }
    const res = await fetchImpl(
      `https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(secrets.zerobounceApiKey)}&email=${encodeURIComponent(email)}`,
    );
    if (!res.ok) throw new Error(`ZeroBounce returned HTTP ${res.status}`);
    const data = (await res.json()) as { status?: string; sub_status?: string };
    const st = (data.status ?? '').toLowerCase();
    const mapped: EmailVerificationStatus =
      st === 'valid'
        ? 'deliverable'
        : st === 'invalid'
          ? 'undeliverable'
          : st === 'catch-all' || st === 'spamtrap' || st === 'abuse' || st === 'do_not_mail'
            ? 'risky'
            : 'unverified';
    return finalize({
      email,
      domain,
      status: isMediaContact ? 'risky' : mapped,
      provider: 'zerobounce',
      mxPresent,
      isDisposable,
      isRoleAddress,
      isMediaContact,
      detail: `ZeroBounce: ${data.status ?? 'unknown'}${data.sub_status ? ` (${data.sub_status})` : ''}${isMediaContact ? ' — flagged PR/media contact' : ''}.`,
      checkedAt,
    });
  }

  if (chosen === 'neverbounce') {
    if (!secrets.neverbounceApiKey) {
      throw new Error('NeverBounce API key missing. Run `alice auth verify --provider neverbounce --stdin`.');
    }
    const res = await fetchImpl(
      `https://api.neverbounce.com/v4/single/check?key=${encodeURIComponent(secrets.neverbounceApiKey)}&email=${encodeURIComponent(email)}`,
    );
    if (!res.ok) throw new Error(`NeverBounce returned HTTP ${res.status}`);
    const data = (await res.json()) as { result?: string };
    const r = (data.result ?? '').toLowerCase();
    const mapped: EmailVerificationStatus =
      r === 'valid'
        ? 'deliverable'
        : r === 'invalid'
          ? 'undeliverable'
          : r === 'catchall' || r === 'disposable'
            ? 'risky'
            : 'unverified';
    return finalize({
      email,
      domain,
      status: isMediaContact ? 'risky' : mapped,
      provider: 'neverbounce',
      mxPresent,
      isDisposable,
      isRoleAddress,
      isMediaContact,
      detail: `NeverBounce: ${data.result ?? 'unknown'}.`,
      checkedAt,
    });
  }

  if (chosen === 'hunter') {
    if (!secrets.hunterApiKey) {
      throw new Error('Hunter API key missing. Run `alice auth verify --provider hunter --stdin`.');
    }
    const res = await fetchImpl(
      `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(email)}&api_key=${encodeURIComponent(secrets.hunterApiKey)}`,
    );
    if (!res.ok) throw new Error(`Hunter returned HTTP ${res.status}`);
    const data = (await res.json()) as { data?: { status?: string; score?: number } };
    const st = (data.data?.status ?? '').toLowerCase();
    const mapped: EmailVerificationStatus =
      st === 'valid'
        ? 'deliverable'
        : st === 'invalid'
          ? 'undeliverable'
          : st === 'accept_all' || st === 'disposable'
            ? 'risky'
            : 'unverified';
    return finalize({
      email,
      domain,
      status: isMediaContact ? 'risky' : mapped,
      provider: 'hunter',
      mxPresent,
      isDisposable,
      isRoleAddress,
      isMediaContact,
      detail: `Hunter: ${data.data?.status ?? 'unknown'} (score=${data.data?.score ?? 'n/a'}).`,
      checkedAt,
    });
  }

  if (chosen === 'clay') {
    if (!secrets.clayWebhookUrl) {
      throw new Error(
        'Clay webhook URL missing. Run `alice auth verify --provider clay --webhook-url <url> --stdin`.',
      );
    }
    const res = await fetchImpl(secrets.clayWebhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secrets.clayApiKey ? { Authorization: `Bearer ${secrets.clayApiKey}` } : {}),
      },
      body: JSON.stringify({ email, domain, action: 'verify_email' }),
    });
    if (!res.ok) throw new Error(`Clay verification webhook returned HTTP ${res.status}`);
    const data = (await res.json().catch(() => ({}))) as { status?: string; detail?: string };
    const st = (data.status ?? '').toLowerCase();
    const mapped: EmailVerificationStatus =
      st === 'deliverable' || st === 'valid'
        ? 'deliverable'
        : st === 'undeliverable' || st === 'invalid'
          ? 'undeliverable'
          : st === 'risky'
            ? 'risky'
            : 'unverified';
    return finalize({
      email,
      domain,
      status: isMediaContact ? 'risky' : mapped,
      provider: 'clay',
      mxPresent,
      isDisposable,
      isRoleAddress,
      isMediaContact,
      detail: data.detail ?? `Clay verification status: ${mapped}.`,
      checkedAt,
    });
  }

  // Built-in DNS MX + policy classification (free tier)
  const status: EmailVerificationStatus = isMediaContact
    ? 'risky'
    : isRoleAddress
      ? 'risky'
      : 'deliverable';
  return finalize({
    email,
    domain,
    status,
    provider: 'dns_mx',
    mxPresent: true,
    isDisposable,
    isRoleAddress,
    isMediaContact,
    detail: isMediaContact
      ? `MX verified for ${domain}, but "${localPart}@" is a PR/media inbox (do not pitch).`
      : isRoleAddress
        ? `MX verified for ${domain}, but "${localPart}@" is a generic role inbox (higher spam/routing risk).`
        : `Syntax and MX records verified for ${domain}. (Configure ZeroBounce/NeverBounce/Hunter/Clay for mailbox-level SMTP verification.)`,
    checkedAt,
  });
}
