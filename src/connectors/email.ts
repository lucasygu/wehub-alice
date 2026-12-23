import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import nodemailer from 'nodemailer';
import { GoogleTokenProvider } from '../auth/google.js';
import { LarkTokenProvider } from '../auth/providers.js';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import { ApprovalQueue, type ApprovalItem } from '../core/approval.js';
import {
  classifyOpenEvent,
  computeNextLocalBusinessSlot,
  isOptOutReply,
  runColdEmailLint,
  type ColdEmailLintResult,
} from '../core/cold-email-lint.js';
import { runDedupeAndQuotaCheck } from '../core/dedupe-gate.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import { checkEmailDomainDns, type DnsResolverLike } from '../core/dns-check.js';
import { runFactWithSourceCheck } from '../core/fact-check.js';
import {
  extractEmailDomain,
  materializeById,
  type AliceLedgers,
  type OutreachJurisdiction,
  type OutreachRecord,
} from '../core/ledger.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';
import { buildPublicContextBundle } from '../core/workspace.js';

const execFileAsync = promisify(execFile);

function parseCliJson<T>(raw: string): T {
  const start = raw.indexOf('{');
  if (start < 0) throw new Error(`Expected JSON output, got: ${raw.slice(0, 120)}`);
  return JSON.parse(raw.slice(start)) as T;
}

export interface SendRawEmailInput {
  to: string;
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
}

export interface SendRawEmailResult {
  messageId: string;
  threadId?: string;
  provider: 'gmail' | 'lark' | 'smtp';
  sentAt: string;
}

export interface EmailReplySummary {
  externalMessageId: string;
  threadId?: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  receivedAt: string;
}

export interface ColdEmailDraftInput {
  to: string;
  cc?: string[];
  recipientName?: string;
  company?: string;
  targetId?: string;
  subject: string;
  body: string;
  attachments?: string[];
  allowAttachments?: boolean;
  step?: number;
  threadId?: string;
  inReplyTo?: string;
  jurisdiction?: OutreachJurisdiction;
  recipientTimezone?: string;
  scheduledFor?: string;
  localMorning?: boolean;
  sourceUrls?: string[];
  sourceFiles?: string[];
  allowFollowup?: boolean;
  now?: Date;
}

export interface EmailTransportAdapter {
  readonly provider: 'gmail' | 'lark' | 'smtp';
  verifyConnection(): Promise<{ ok: boolean; identity?: string; detail: string }>;
  send(input: SendRawEmailInput): Promise<SendRawEmailResult>;
  listRecentReplies?(sinceIso?: string): Promise<EmailReplySummary[]>;
}

function encodeBase64Url(str: string): string {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function buildRfc2822(fromHeader: string, input: SendRawEmailInput): string {
  const headers = [
    `From: ${fromHeader}`,
    `To: ${input.to}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(', ')}`] : []),
    `Subject: ${input.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${input.inReplyTo}`);
    headers.push(`References: ${input.references ?? input.inReplyTo}`);
  }
  return `${headers.join('\r\n')}\r\n\r\n${input.text}`;
}

export class GmailRestAdapter implements EmailTransportAdapter {
  readonly provider = 'gmail' as const;
  private readonly getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  private readonly fromHeader: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    accessToken?: string;
    tokenProvider?: GoogleTokenProvider;
    fromHeader: string;
    fetchImpl?: typeof fetch;
  }) {
    if (opts.tokenProvider) {
      this.getAccessToken = (force) => opts.tokenProvider!.getAccessToken(force);
    } else if (opts.accessToken) {
      const tok = opts.accessToken;
      this.getAccessToken = async () => tok;
    } else {
      throw new Error('GmailRestAdapter requires accessToken or tokenProvider.');
    }
    this.fromHeader = opts.fromHeader;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    let token = await this.getAccessToken(false);
    let res = await this.fetchImpl(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      token = await this.getAccessToken(true);
      res = await this.fetchImpl(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      });
    }
    return res;
  }

  async verifyConnection(): Promise<{ ok: boolean; identity?: string; detail: string }> {
    const res = await this.authedFetch('https://gmail.googleapis.com/gmail/v1/users/me/profile');
    if (!res.ok) {
      return { ok: false, detail: `Gmail profile check failed (${res.status}).` };
    }
    const data = (await res.json()) as { emailAddress?: string; messagesTotal?: number };
    return {
      ok: true,
      identity: data.emailAddress,
      detail: `Authenticated Gmail mailbox ${data.emailAddress ?? 'me'} (${data.messagesTotal ?? 0} total messages).`,
    };
  }

  async send(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    const raw = encodeBase64Url(buildRfc2822(this.fromHeader, input));
    const res = await this.authedFetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input.threadId ? { raw, threadId: input.threadId } : { raw }),
      },
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Gmail send failed (${res.status}): ${txt}`);
    }
    const json = (await res.json()) as { id?: string; threadId?: string };
    return {
      messageId: json.id ?? `gmail_${crypto.randomUUID()}`,
      threadId: json.threadId ?? input.threadId,
      provider: 'gmail',
      sentAt: new Date().toISOString(),
    };
  }

  async listRecentReplies(sinceIso?: string): Promise<EmailReplySummary[]> {
    const q = sinceIso
      ? `in:inbox after:${Math.floor(new Date(sinceIso).getTime() / 1000)}`
      : 'in:inbox newer_than:7d';
    const listRes = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=15&q=${encodeURIComponent(q)}`,
    );
    if (!listRes.ok) return [];
    const listJson = (await listRes.json()) as { messages?: Array<{ id: string }> };
    const out: EmailReplySummary[] = [];

    for (const ref of (listJson.messages ?? []).slice(0, 10)) {
      const msgRes = await this.authedFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
      );
      if (!msgRes.ok) continue;
      const msg = (await msgRes.json()) as {
        id: string;
        snippet?: string;
        payload?: { headers?: Array<{ name: string; value: string }> };
      };
      const hdr = (name: string) =>
        msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
      const fromRaw = hdr('From');
      const emailMatch = fromRaw.match(/<([^>]+)>/) ?? fromRaw.match(/([^\s<>]+@[^\s<>]+)/);
      if (!emailMatch) continue;
      out.push({
        externalMessageId: msg.id,
        fromEmail: emailMatch[1].toLowerCase(),
        subject: hdr('Subject'),
        snippet: msg.snippet ?? '',
        receivedAt: hdr('Date') ? new Date(hdr('Date')).toISOString() : new Date().toISOString(),
      });
    }
    return out;
  }
}

/**
 * Uses the user's locally authenticated `gws` (Google Workspace CLI) with automatic
 * OAuth refresh — zero manually-pasted expiring access tokens!
 */
export class GwsGmailAdapter implements EmailTransportAdapter {
  readonly provider = 'gmail' as const;
  private readonly fromHeader: string;

  constructor(opts: { fromHeader: string }) {
    this.fromHeader = opts.fromHeader;
  }

  private async runGws<T>(args: string[]): Promise<T> {
    const { stdout } = await execFileAsync('gws', args, {
      timeout: 15_000,
      maxBuffer: 5 * 1024 * 1024,
    });
    return parseCliJson<T>(String(stdout));
  }

  async verifyConnection(): Promise<{ ok: boolean; identity?: string; detail: string }> {
    try {
      const data = await this.runGws<{ emailAddress?: string; messagesTotal?: number }>([
        'gmail',
        'users',
        'getProfile',
        '--params',
        JSON.stringify({ userId: 'me' }),
      ]);
      if (!data.emailAddress) {
        return { ok: false, detail: 'gws gmail profile returned no emailAddress.' };
      }
      return {
        ok: true,
        identity: data.emailAddress,
        detail: `Authenticated Gmail via local gws CLI as ${data.emailAddress} (${data.messagesTotal ?? 0} total messages).`,
      };
    } catch (err) {
      return {
        ok: false,
        detail: `gws Gmail check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async send(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    const raw = encodeBase64Url(buildRfc2822(this.fromHeader, input));
    const json = await this.runGws<{ id?: string; threadId?: string }>([
      'gmail',
      'users',
      'messages',
      'send',
      '--params',
      JSON.stringify({ userId: 'me' }),
      '--json',
      JSON.stringify(input.threadId ? { raw, threadId: input.threadId } : { raw }),
    ]);
    return {
      messageId: json.id ?? `gmail_${crypto.randomUUID()}`,
      threadId: json.threadId ?? input.threadId,
      provider: 'gmail',
      sentAt: new Date().toISOString(),
    };
  }

  async listRecentReplies(sinceIso?: string): Promise<EmailReplySummary[]> {
    const q = sinceIso
      ? `in:inbox after:${Math.floor(new Date(sinceIso).getTime() / 1000)}`
      : 'in:inbox newer_than:7d';
    const listJson = await this.runGws<{ messages?: Array<{ id: string }> }>([
      'gmail',
      'users',
      'messages',
      'list',
      '--params',
      JSON.stringify({ userId: 'me', maxResults: 15, q }),
    ]).catch(() => ({ messages: [] }));

    const out: EmailReplySummary[] = [];
    for (const ref of (listJson.messages ?? []).slice(0, 10)) {
      const msg = await this.runGws<{
        id: string;
        snippet?: string;
        payload?: { headers?: Array<{ name: string; value: string }> };
      }>([
        'gmail',
        'users',
        'messages',
        'get',
        '--params',
        JSON.stringify({
          userId: 'me',
          id: ref.id,
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'Date'],
        }),
      ]).catch(() => null);
      if (!msg) continue;
      const hdr = (name: string) =>
        msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
      const fromRaw = hdr('From');
      const emailMatch = fromRaw.match(/<([^>]+)>/) ?? fromRaw.match(/([^\s<>]+@[^\s<>]+)/);
      if (!emailMatch) continue;
      out.push({
        externalMessageId: msg.id,
        fromEmail: emailMatch[1].toLowerCase(),
        subject: hdr('Subject'),
        snippet: msg.snippet ?? '',
        receivedAt: hdr('Date') ? new Date(hdr('Date')).toISOString() : new Date().toISOString(),
      });
    }
    return out;
  }
}

export class LarkMailAdapter implements EmailTransportAdapter {
  readonly provider = 'lark' as const;
  private readonly getUserToken: (forceRefresh?: boolean) => Promise<string>;
  private readonly baseUrl: string;
  private readonly fromEmail: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    userAccessToken?: string;
    tokenProvider?: LarkTokenProvider;
    domain: 'feishu' | 'lark';
    fromEmail: string;
    fetchImpl?: typeof fetch;
  }) {
    if (opts.tokenProvider) {
      this.getUserToken = (force) => opts.tokenProvider!.getUserAccessToken(force);
    } else if (opts.userAccessToken) {
      const tok = opts.userAccessToken;
      this.getUserToken = async () => tok;
    } else {
      throw new Error('LarkMailAdapter requires userAccessToken or tokenProvider.');
    }
    this.baseUrl =
      opts.domain === 'feishu'
        ? 'https://open.feishu.cn/open-apis'
        : 'https://open.larksuite.com/open-apis';
    this.fromEmail = opts.fromEmail;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async verifyConnection(): Promise<{ ok: boolean; identity?: string; detail: string }> {
    const token = await this.getUserToken();
    const res = await this.fetchImpl(`${this.baseUrl}/authen/v1/user_info`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      return { ok: false, detail: `Lark Mail user_info check failed (${res.status}).` };
    }
    const json = (await res.json()) as {
      code?: number;
      data?: { email?: string; name?: string };
    };
    if (json.code && json.code !== 0) {
      return { ok: false, detail: `Lark API returned error code ${json.code}.` };
    }
    return {
      ok: true,
      identity: json.data?.email ?? this.fromEmail,
      detail: `Authenticated Lark Mail user ${json.data?.name ?? ''} <${json.data?.email ?? this.fromEmail}>.`,
    };
  }

  async send(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    const token = await this.getUserToken();
    const raw = encodeBase64Url(buildRfc2822(this.fromEmail || 'me', input));
    const res = await this.fetchImpl(`${this.baseUrl}/mail/v1/user_mailboxes/me/messages/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Lark Mail send failed (${res.status}): ${txt}`);
    }
    const json = (await res.json()) as { data?: { message_id?: string } };
    return {
      messageId: json.data?.message_id ?? `lark_${crypto.randomUUID()}`,
      provider: 'lark',
      sentAt: new Date().toISOString(),
    };
  }

  async listRecentReplies(): Promise<EmailReplySummary[]> {
    const token = await this.getUserToken();
    const listRes = await this.fetchImpl(
      `${this.baseUrl}/mail/v1/user_mailboxes/me/messages?folder_id=INBOX&page_size=15`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!listRes.ok) return [];
    const listJson = (await listRes.json()) as { data?: { items?: string[] } };
    const out: EmailReplySummary[] = [];

    for (const id of (listJson.data?.items ?? []).slice(0, 10)) {
      const msgRes = await this.fetchImpl(
        `${this.baseUrl}/mail/v1/user_mailboxes/me/messages/${encodeURIComponent(id)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!msgRes.ok) continue;
      const msgJson = (await msgRes.json()) as {
        data?: {
          message?: {
            message_id?: string;
            subject?: string;
            body_plain_text?: string;
            head_from?: { mail_address?: string };
            internal_date?: string;
          };
        };
      };
      const m = msgJson.data?.message;
      const fromAddr = m?.head_from?.mail_address?.trim().toLowerCase();
      if (!fromAddr) continue;
      out.push({
        externalMessageId: m?.message_id ?? id,
        fromEmail: fromAddr,
        subject: m?.subject ?? '',
        snippet: (m?.body_plain_text ?? '').slice(0, 240),
        receivedAt: m?.internal_date
          ? new Date(Number(m.internal_date)).toISOString()
          : new Date().toISOString(),
      });
    }
    return out;
  }
}

export class SmtpAdapter implements EmailTransportAdapter {
  readonly provider = 'smtp' as const;
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly user: string;
  private readonly pass: string;
  private readonly fromHeader: string;

  constructor(opts: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    fromHeader: string;
  }) {
    this.host = opts.host;
    this.port = opts.port;
    this.secure = opts.secure;
    this.user = opts.user;
    this.pass = opts.pass;
    this.fromHeader = opts.fromHeader;
  }

  private createTransport() {
    return nodemailer.createTransport({
      host: this.host,
      port: this.port,
      secure: this.secure,
      auth: { user: this.user, pass: this.pass },
    });
  }

  async verifyConnection(): Promise<{ ok: boolean; identity?: string; detail: string }> {
    const transporter = this.createTransport();
    await transporter.verify();
    return {
      ok: true,
      identity: this.user,
      detail: `SMTP verified on ${this.host}:${this.port} as ${this.user}.`,
    };
  }

  async send(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    const transporter = this.createTransport();
    const info = await transporter.sendMail({
      from: this.fromHeader,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
      references: input.references ?? input.inReplyTo,
    });
    return {
      messageId: info.messageId || `smtp_${crypto.randomUUID()}`,
      threadId: input.threadId ?? info.messageId,
      provider: 'smtp',
      sentAt: new Date().toISOString(),
    };
  }
}

export class EmailConnector implements VerifiableConnector {
  readonly name = 'email';
  private readonly paths: AlicePaths;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly approvals: ApprovalQueue;
  private readonly ledgers: AliceLedgers;
  private readonly adapter?: EmailTransportAdapter;
  private readonly customAdapterProvided: boolean;
  private readonly dnsResolver?: DnsResolverLike;

  constructor(deps: {
    paths: AlicePaths;
    policy: AlicePolicy;
    secrets: AliceSecrets;
    approvals: ApprovalQueue;
    ledgers: AliceLedgers;
    adapter?: EmailTransportAdapter;
    fetchImpl?: typeof fetch;
    dnsResolver?: DnsResolverLike;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.approvals = deps.approvals;
    this.ledgers = deps.ledgers;
    this.customAdapterProvided = Boolean(deps.adapter);
    this.dnsResolver = deps.dnsResolver;
    this.adapter = deps.adapter ?? this.buildDefaultAdapter(deps.fetchImpl);
  }

  private buildDefaultAdapter(fetchImpl?: typeof fetch): EmailTransportAdapter | undefined {
    const p = this.policy.outreach;
    const fromEmail = p.fromEmail || this.policy.profile.email;
    const fromHeader = p.fromName ? `${p.fromName} <${fromEmail}>` : fromEmail;

    if (p.provider === 'gmail') {
      const googleTokens = new GoogleTokenProvider({
        secrets: this.secrets,
        paths: this.paths,
        purpose: 'gmail',
        fetchImpl,
      });
      if (googleTokens.hasCredentials()) {
        return new GmailRestAdapter({
          tokenProvider: googleTokens,
          fromHeader,
          fetchImpl,
        });
      }
      // Optional power-user fallback only if local `gws` CLI is already installed
      if (!fetchImpl) {
        return new GwsGmailAdapter({ fromHeader: fromHeader || 'me' });
      }
    }
    if (p.provider === 'lark') {
      const larkTokens = new LarkTokenProvider({
        secrets: this.secrets,
        appId: this.policy.gateway.lark.appId || undefined,
        domain: this.policy.gateway.lark.domain,
        paths: this.paths,
        fetchImpl,
      });
      if (larkTokens.hasUserCredentials()) {
        return new LarkMailAdapter({
          tokenProvider: larkTokens,
          domain: this.policy.gateway.lark.domain,
          fromEmail,
          fetchImpl,
        });
      }
    }
    if (p.provider === 'smtp' && p.smtpHost && this.secrets.smtpUser && this.secrets.smtpPass) {
      return new SmtpAdapter({
        host: p.smtpHost,
        port: p.smtpPort,
        secure: p.smtpSecure,
        user: this.secrets.smtpUser,
        pass: this.secrets.smtpPass,
        fromHeader: fromHeader || this.secrets.smtpUser,
      });
    }
    return undefined;
  }

  async doctor(opts: { sendSelfTest?: boolean; checkDns?: boolean } = {}): Promise<ConnectorDoctorResult> {
    if (this.policy.outreach.provider === 'none') {
      return makeDoctorResult(
        this.name,
        'disabled',
        'Email outreach connector is disabled (outreach.provider = none).',
        {},
        'Configure outreach.provider (gmail | lark | smtp) in policy.yaml and save credentials in secrets.json.',
      );
    }

    if (!this.adapter) {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        `Email provider "${this.policy.outreach.provider}" selected, but required credentials are missing.`,
        { provider: this.policy.outreach.provider },
        'Run `alice auth google`, `alice auth smtp`, or `alice auth lark` to configure self-contained credentials.',
      );
    }

    try {
      const check = await this.adapter.verifyConnection();
      if (!check.ok) {
        return makeDoctorResult(this.name, 'failed', check.detail, {
          provider: this.adapter.provider,
        });
      }

      const evidence: Record<string, unknown> = {
        provider: this.adapter.provider,
        identity: check.identity,
      };

      const senderAddr = check.identity || this.policy.outreach.fromEmail || this.policy.profile.email;
      const shouldCheckDns = opts.checkDns ?? (!this.customAdapterProvided || Boolean(this.dnsResolver));
      let dnsNote = '';
      if (shouldCheckDns && senderAddr && senderAddr.includes('@')) {
        try {
          const dnsRes = await checkEmailDomainDns(senderAddr, {
            dkimSelectors: this.policy.outreach.dkimSelectors,
            resolver: this.dnsResolver,
          });
          evidence.dns = {
            domain: dnsRes.domain,
            status: dnsRes.status,
            spf: dnsRes.spf.present,
            dkim: dnsRes.dkim.present ? dnsRes.dkim.matchedSelector : false,
            dmarc: dnsRes.dmarc.present ? dnsRes.dmarc.policy : false,
            issues: dnsRes.issues,
          };
          if (dnsRes.status !== 'pass') {
            dnsNote = ` [DNS ${dnsRes.status.toUpperCase()}: ${dnsRes.issues[0] ?? 'check SPF/DKIM/DMARC'}]`;
          }
        } catch {
          // Non-fatal in offline environments
        }
      }

      if (opts.sendSelfTest) {
        if (!senderAddr) {
          return makeDoctorResult(
            this.name,
            'misconfigured',
            'Cannot send self-test email: no sender email address configured.',
            evidence,
          );
        }
        const sent = await this.adapter.send({
          to: senderAddr,
          subject: '[Alice Doctor] Email Connection Verification',
          text: `Alice verified outbound email delivery via ${this.adapter.provider} at ${new Date().toISOString()}.`,
        });
        evidence.selfTestMessageId = sent.messageId;
      }

      return makeDoctorResult(this.name, 'ok', `${check.detail}${dnsNote}`, evidence);
    } catch (err) {
      return makeDoctorResult(
        this.name,
        'failed',
        `Email verification failed: ${err instanceof Error ? err.message : String(err)}`,
        { provider: this.adapter.provider },
      );
    }
  }

  /**
   * Drafts a cold outreach email after passing ALL four deterministic acceptance gates:
   * 1. Disclosure Gate (public-only + NDA + secret scan)
   * 2. Fact-With-Source Gate (concrete figures/dates must cite official source URLs)
   * 3. Dedupe, Verification & Multi-Channel Gate (cooldowns, opt-outs, verified status, company stagger, portals)
   * 4. Cold-Email Lint Gate (word count, subject, clichés, CASL/AU/CAN-SPAM, pre-NDA, partner-CC clean thread)
   */
  draftColdEmail(input: ColdEmailDraftInput): {
    approval: ApprovalItem;
    outreach: OutreachRecord;
    lint: ColdEmailLintResult;
  } {
    const now = input.now ?? new Date();
    const bundle = buildPublicContextBundle(this.paths);
    const sourceFiles = input.sourceFiles ?? bundle.sourceFiles;
    const signatureParts = [
      this.policy.outreach.signature.trim(),
      this.policy.outreach.mailingAddress.trim() &&
      !this.policy.outreach.signature
        .toLowerCase()
        .includes(this.policy.outreach.mailingAddress.trim().toLowerCase())
        ? this.policy.outreach.mailingAddress.trim()
        : '',
    ].filter(Boolean);
    const signature = signatureParts.join('\n');
    const fullBody = signature ? `${input.body.trim()}\n\n${signature}` : input.body.trim();

    const allTargets = materializeById(this.ledgers.targets.readAll());
    const normalizedTo = input.to.trim().toLowerCase();
    const matchedTarget = input.targetId
      ? allTargets.find((t) => t.id === input.targetId)
      : allTargets.find((t) => t.email?.trim().toLowerCase() === normalizedTo);
    const companyDomain = matchedTarget?.companyDomain ?? extractEmailDomain(normalizedTo);
    const allOutreach = this.ledgers.outreach.readAll();
    const priorThreadRecords = input.threadId
      ? materializeById(allOutreach).filter((r) => r.threadId === input.threadId)
      : materializeById(allOutreach).filter((r) => r.recipientEmail.toLowerCase() === normalizedTo);

    const recipientTimezone = input.recipientTimezone ?? matchedTarget?.timezone;
    const scheduledFor =
      input.scheduledFor ??
      (input.localMorning && recipientTimezone
        ? computeNextLocalBusinessSlot(recipientTimezone, now)
        : undefined);

    const disclosure = runDisclosureGate({
      text: `${input.subject}\n\n${fullBody}`,
      destination: 'cold_email',
      sourceFiles,
      paths: this.paths,
      policy: this.policy,
    });

    const factCheck = runFactWithSourceCheck({
      text: `${input.subject}\n\n${input.body}`,
      sourceUrls: input.sourceUrls,
      requireSourceUrls: this.policy.disclosure.requireSourceUrlsForColdOutreach,
    });

    const dedupe = runDedupeAndQuotaCheck({
      recipientEmail: input.to,
      records: allOutreach,
      targets: allTargets,
      portals: this.ledgers.portals.readAll(),
      linkedinActivity: this.ledgers.linkedinActivity.readAll(),
      company: input.company ?? matchedTarget?.company,
      policy: this.policy,
      allowFollowup: input.allowFollowup,
      now,
    });

    const coldEmailLint = runColdEmailLint({
      to: input.to,
      subject: input.subject,
      body: input.body,
      fullBody,
      step: input.step ?? 1,
      cc: input.cc,
      attachments: input.attachments,
      allowAttachmentsOnFirstTouch: input.allowAttachments,
      threadId: input.threadId,
      inReplyTo: input.inReplyTo,
      priorThreadRecords,
      target: matchedTarget,
      jurisdiction: input.jurisdiction ?? matchedTarget?.jurisdiction,
      recipientTimezone,
      scheduledFor,
      policy: this.policy,
      now,
    });

    const step = input.step ?? 1;
    const maxSteps = this.policy.outreach.maxTouches ?? 3;
    const outreachId = `out_${crypto.randomBytes(4).toString('hex')}`;
    const approval = this.approvals.enqueue({
      kind: 'cold_email',
      channel: this.policy.outreach.provider === 'none' ? 'smtp' : this.policy.outreach.provider,
      recipient: input.to.trim(),
      subject: input.subject.trim(),
      body: fullBody,
      sourceFiles,
      sourceUrls: factCheck.validSourceUrls,
      metadata: {
        outreachId,
        targetId: input.targetId ?? matchedTarget?.id,
        recipientName: input.recipientName ?? matchedTarget?.contactName,
        company: input.company ?? matchedTarget?.company,
        companyDomain,
        cc: input.cc,
        attachments: input.attachments,
        threadId: input.threadId,
        inReplyTo: input.inReplyTo,
        step,
        maxSteps,
        scheduledFor,
        jurisdiction: input.jurisdiction ?? matchedTarget?.jurisdiction,
      },
      checks: { disclosure, factCheck, dedupe, coldEmailLint },
      now,
    });

    const outreach: OutreachRecord = {
      id: outreachId,
      targetId: input.targetId ?? matchedTarget?.id,
      recipientEmail: normalizedTo,
      recipientName: input.recipientName ?? matchedTarget?.contactName,
      company: input.company ?? matchedTarget?.company,
      companyDomain,
      cc: input.cc,
      attachments: input.attachments,
      channel: this.policy.outreach.provider === 'none' ? 'smtp' : this.policy.outreach.provider,
      subject: input.subject.trim(),
      bodyPreview: fullBody.slice(0, 220),
      sourceUrls: factCheck.validSourceUrls,
      status: 'drafted',
      approvalId: approval.id,
      threadId: input.threadId,
      step,
      maxSteps,
      jurisdiction: input.jurisdiction ?? matchedTarget?.jurisdiction,
      scheduledFor,
      createdAt: now.toISOString(),
    };
    this.ledgers.outreach.append(outreach);

    return { approval, outreach, lint: coldEmailLint };
  }

  /**
   * Creates a value-add same-thread follow-up (Step 2..N) for a previously sent outreach record.
   * Replies inside the exact same threadId / In-Reply-To and blocks empty bump pings.
   */
  draftFollowup(input: {
    outreachId: string;
    body: string;
    sourceUrls?: string[];
    cc?: string[];
    scheduledFor?: string;
    localMorning?: boolean;
    now?: Date;
  }): { approval: ApprovalItem; outreach: OutreachRecord; lint: ColdEmailLintResult } {
    const prior = materializeById(this.ledgers.outreach.readAll()).find(
      (r) => r.id === input.outreachId,
    );
    if (!prior) throw new Error(`Outreach record "${input.outreachId}" not found.`);
    if (prior.status === 'opted_out' || prior.status === 'do_not_contact') {
      throw new Error(`Recipient ${prior.recipientEmail} is marked ${prior.status}; refusing follow-up.`);
    }
    const nextStep = (prior.step ?? 1) + 1;
    const maxSteps = prior.maxSteps ?? this.policy.outreach.maxTouches ?? 3;
    if (nextStep > maxSteps) {
      this.ledgers.outreach.append({ ...prior, status: 'paused' });
      throw new Error(
        `Max follow-up touches (${maxSteps}) already reached for ${prior.recipientEmail}. Record paused until a new trigger arrives.`,
      );
    }
    const subject = /^re:/i.test(prior.subject) ? prior.subject : `Re: ${prior.subject}`;
    return this.draftColdEmail({
      to: prior.recipientEmail,
      cc: input.cc,
      recipientName: prior.recipientName,
      company: prior.company,
      targetId: prior.targetId,
      subject,
      body: input.body,
      step: nextStep,
      threadId: prior.threadId ?? prior.externalMessageId,
      inReplyTo: prior.rfcMessageId ?? prior.externalMessageId,
      jurisdiction: prior.jurisdiction,
      scheduledFor: input.scheduledFor,
      localMorning: input.localMorning,
      sourceUrls: input.sourceUrls ?? prior.sourceUrls,
      allowFollowup: true,
      now: input.now,
    });
  }

  listDueFollowups(now = new Date()): OutreachRecord[] {
    const nowMs = now.getTime();
    return materializeById(this.ledgers.outreach.readAll())
      .filter(
        (r) =>
          r.status === 'followup_due' ||
          (r.status === 'sent' &&
            Boolean(r.nextFollowupAt) &&
            new Date(r.nextFollowupAt!).getTime() <= nowMs),
      )
      .sort((a, b) => (a.nextFollowupAt ?? '').localeCompare(b.nextFollowupAt ?? ''));
  }

  async sendRaw(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    if (!this.adapter) {
      throw new Error(
        `Email transport "${this.policy.outreach.provider}" is not configured. Run \`alice doctor email\`.`,
      );
    }
    return this.adapter.send(input);
  }

  async executeApproved(
    approvalId: string,
    opts: { now?: Date; forceSendNow?: boolean } = {},
  ): Promise<{
    approval: ApprovalItem;
    outreach: OutreachRecord;
    scheduled?: boolean;
  }> {
    const now = opts.now ?? new Date();
    const item = this.approvals.get(approvalId, now);
    if (!item) throw new Error(`Approval "${approvalId}" not found.`);
    if (item.kind !== 'cold_email') {
      throw new Error(`Approval "${approvalId}" is kind "${item.kind}", expected "cold_email".`);
    }
    if (item.status !== 'approved') {
      throw new Error(`Refusing to send unapproved email "${approvalId}" (status: ${item.status}).`);
    }

    const scheduledFor =
      typeof item.metadata.scheduledFor === 'string' ? item.metadata.scheduledFor : undefined;
    const outreachId = String(
      item.metadata.outreachId ?? `out_${crypto.randomBytes(4).toString('hex')}`,
    );
    const existing = materializeById(this.ledgers.outreach.readAll()).find(
      (r) => r.id === outreachId,
    );

    if (scheduledFor && !opts.forceSendNow && new Date(scheduledFor).getTime() > now.getTime()) {
      const scheduledRec: OutreachRecord = {
        id: outreachId,
        targetId: existing?.targetId ?? (item.metadata.targetId as string | undefined),
        recipientEmail: item.recipient.toLowerCase(),
        recipientName: existing?.recipientName ?? (item.metadata.recipientName as string | undefined),
        company: existing?.company ?? (item.metadata.company as string | undefined),
        companyDomain:
          existing?.companyDomain ??
          (item.metadata.companyDomain as string | undefined) ??
          extractEmailDomain(item.recipient),
        cc: (item.metadata.cc as string[] | undefined) ?? existing?.cc,
        channel: this.policy.outreach.provider === 'none' ? 'smtp' : this.policy.outreach.provider,
        subject: item.subject || '(no subject)',
        bodyPreview: item.body.slice(0, 220),
        sourceUrls: item.sourceUrls,
        status: 'scheduled',
        approvalId: item.id,
        threadId: (item.metadata.threadId as string | undefined) ?? existing?.threadId,
        step: (item.metadata.step as number | undefined) ?? existing?.step ?? 1,
        maxSteps:
          (item.metadata.maxSteps as number | undefined) ??
          existing?.maxSteps ??
          this.policy.outreach.maxTouches,
        scheduledFor,
        createdAt: existing?.createdAt ?? item.createdAt,
      };
      this.ledgers.outreach.append(scheduledRec);
      return { approval: item, outreach: scheduledRec, scheduled: true };
    }

    try {
      const sent = await this.sendRaw({
        to: item.recipient,
        cc: item.metadata.cc as string[] | undefined,
        subject: item.subject || '(no subject)',
        text: item.body,
        inReplyTo: item.metadata.inReplyTo as string | undefined,
        threadId: item.metadata.threadId as string | undefined,
      });

      const step = (item.metadata.step as number | undefined) ?? existing?.step ?? 1;
      const maxSteps =
        (item.metadata.maxSteps as number | undefined) ??
        existing?.maxSteps ??
        this.policy.outreach.maxTouches ??
        3;
      const cadence = this.policy.outreach.followupCadenceDays ?? [3, 7, 14];
      const daysUntilNext = cadence[Math.min(step - 1, cadence.length - 1)] ?? 7;
      const nextFollowup =
        step < maxSteps
          ? new Date(now.getTime() + daysUntilNext * 24 * 60 * 60 * 1000).toISOString()
          : undefined;

      const updatedOutreach: OutreachRecord = {
        id: outreachId,
        targetId: existing?.targetId ?? (item.metadata.targetId as string | undefined),
        recipientEmail: item.recipient.toLowerCase(),
        recipientName: existing?.recipientName ?? (item.metadata.recipientName as string | undefined),
        company: existing?.company ?? (item.metadata.company as string | undefined),
        companyDomain:
          existing?.companyDomain ??
          (item.metadata.companyDomain as string | undefined) ??
          extractEmailDomain(item.recipient),
        cc: (item.metadata.cc as string[] | undefined) ?? existing?.cc,
        channel: sent.provider,
        subject: item.subject || '(no subject)',
        bodyPreview: item.body.slice(0, 220),
        sourceUrls: item.sourceUrls,
        status: step >= maxSteps ? 'paused' : 'sent',
        approvalId: item.id,
        externalMessageId: sent.messageId,
        rfcMessageId: sent.messageId,
        threadId: sent.threadId ?? (item.metadata.threadId as string | undefined) ?? sent.messageId,
        step,
        maxSteps,
        scheduledFor,
        createdAt: existing?.createdAt ?? item.createdAt,
        sentAt: sent.sentAt,
        nextFollowupAt: nextFollowup,
      };
      this.ledgers.outreach.append(updatedOutreach);

      const executed = this.approvals.markExecuted(
        item.id,
        {
          provider: sent.provider,
          messageId: sent.messageId,
          threadId: updatedOutreach.threadId,
          sentAt: sent.sentAt,
        },
        now,
      );
      return { approval: executed, outreach: updatedOutreach };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.approvals.markFailed(item.id, msg, now);
      throw err;
    }
  }

  /**
   * Dispatches all approved cold emails whose `scheduledFor <= now` (run via local cron).
   */
  async dispatchScheduled(now = new Date()): Promise<{ dispatched: OutreachRecord[]; skipped: number }> {
    const approved = this.approvals
      .list('approved', now)
      .filter((a) => a.kind === 'cold_email' && typeof a.metadata.scheduledFor === 'string');
    const dispatched: OutreachRecord[] = [];
    let skipped = 0;

    for (const item of approved) {
      const sched = new Date(String(item.metadata.scheduledFor)).getTime();
      if (sched > now.getTime()) {
        skipped += 1;
        continue;
      }
      const res = await this.executeApproved(item.id, { now, forceSendNow: true });
      dispatched.push(res.outreach);
    }
    return { dispatched, skipped };
  }

  /**
   * Records a proxy-filtered open event onto an outreach record.
   */
  recordOpenEvent(
    outreachId: string,
    input: { userAgent?: string; ip?: string; senderIps?: string[]; note?: string; now?: Date },
  ): OutreachRecord {
    const existing = materializeById(this.ledgers.outreach.readAll()).find(
      (r) => r.id === outreachId,
    );
    if (!existing) throw new Error(`Outreach record "${outreachId}" not found.`);
    const now = input.now ?? new Date();
    const elapsedSecondsSinceSend = existing.sentAt
      ? (now.getTime() - new Date(existing.sentAt).getTime()) / 1000
      : undefined;
    const kind = classifyOpenEvent({
      userAgent: input.userAgent,
      ip: input.ip,
      senderIps: input.senderIps,
      elapsedSecondsSinceSend,
    });
    const updated: OutreachRecord = {
      ...existing,
      openEvents: [
        ...(existing.openEvents ?? []),
        { at: now.toISOString(), kind, userAgent: input.userAgent, note: input.note },
      ],
    };
    this.ledgers.outreach.append(updated);
    return updated;
  }

  async listRecentInboxReplies(sinceIso?: string): Promise<EmailReplySummary[]> {
    if (!this.adapter?.listRecentReplies) return [];
    return this.adapter.listRecentReplies(sinceIso);
  }

  async syncReplies(): Promise<{
    matchedReplies: OutreachRecord[];
    optedOut: OutreachRecord[];
    scanned: number;
  }> {
    if (!this.adapter?.listRecentReplies) {
      return { matchedReplies: [], optedOut: [], scanned: 0 };
    }
    const replies = await this.adapter.listRecentReplies();
    const sentRecords = materializeById(this.ledgers.outreach.readAll()).filter(
      (r) => r.status === 'sent' || r.status === 'followup_due' || r.status === 'paused',
    );
    const byRecipient = new Map<string, OutreachRecord>();
    for (const r of sentRecords) {
      byRecipient.set(r.recipientEmail.toLowerCase(), r);
    }

    const matchedReplies: OutreachRecord[] = [];
    const optedOut: OutreachRecord[] = [];
    for (const reply of replies) {
      const rec = byRecipient.get(reply.fromEmail.toLowerCase());
      if (!rec) continue;
      if (rec.repliedAt && rec.repliedAt >= reply.receivedAt) continue;

      const optOut = isOptOutReply(`${reply.subject} ${reply.snippet}`);
      const updated: OutreachRecord = {
        ...rec,
        status: optOut ? 'opted_out' : 'replied',
        repliedAt: reply.receivedAt,
        replySnippet: reply.snippet.slice(0, 240),
        unsubscribedAt: optOut ? new Date().toISOString() : rec.unsubscribedAt,
        nextFollowupAt: undefined,
      };
      this.ledgers.outreach.append(updated);
      matchedReplies.push(updated);
      if (optOut) optedOut.push(updated);
    }

    return { matchedReplies, optedOut, scanned: replies.length };
  }
}
