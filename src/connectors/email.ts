import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import nodemailer from 'nodemailer';
import { GoogleTokenProvider } from '../auth/google.js';
import { LarkTokenProvider } from '../auth/providers.js';
import type { AlicePaths, AlicePolicy, AliceSecrets } from '../config.js';
import { ApprovalQueue, type ApprovalItem } from '../core/approval.js';
import { runDedupeAndQuotaCheck } from '../core/dedupe-gate.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import { runFactWithSourceCheck } from '../core/fact-check.js';
import {
  materializeById,
  type AliceLedgers,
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
  subject: string;
  text: string;
  inReplyTo?: string;
}

export interface SendRawEmailResult {
  messageId: string;
  provider: 'gmail' | 'lark' | 'smtp';
  sentAt: string;
}

export interface EmailReplySummary {
  externalMessageId: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  receivedAt: string;
}

export interface ColdEmailDraftInput {
  to: string;
  recipientName?: string;
  company?: string;
  targetId?: string;
  subject: string;
  body: string;
  sourceUrls?: string[];
  sourceFiles?: string[];
  allowFollowup?: boolean;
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
    `Subject: ${input.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${input.inReplyTo}`);
    headers.push(`References: ${input.inReplyTo}`);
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
        body: JSON.stringify({ raw }),
      },
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Gmail send failed (${res.status}): ${txt}`);
    }
    const json = (await res.json()) as { id?: string };
    return {
      messageId: json.id ?? `gmail_${crypto.randomUUID()}`,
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
    const json = await this.runGws<{ id?: string }>([
      'gmail',
      'users',
      'messages',
      'send',
      '--params',
      JSON.stringify({ userId: 'me' }),
      '--json',
      JSON.stringify({ raw }),
    ]);
    return {
      messageId: json.id ?? `gmail_${crypto.randomUUID()}`,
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
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
    });
    return {
      messageId: info.messageId || `smtp_${crypto.randomUUID()}`,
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

  constructor(deps: {
    paths: AlicePaths;
    policy: AlicePolicy;
    secrets: AliceSecrets;
    approvals: ApprovalQueue;
    ledgers: AliceLedgers;
    adapter?: EmailTransportAdapter;
    fetchImpl?: typeof fetch;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.approvals = deps.approvals;
    this.ledgers = deps.ledgers;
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

  async doctor(opts: { sendSelfTest?: boolean } = {}): Promise<ConnectorDoctorResult> {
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
        'Run `alice secret set` or set ALICE_GMAIL_ACCESS_TOKEN / ALICE_LARK_USER_ACCESS_TOKEN / ALICE_SMTP_USER + ALICE_SMTP_PASS.',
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

      if (opts.sendSelfTest) {
        const selfAddr = check.identity || this.policy.outreach.fromEmail || this.policy.profile.email;
        if (!selfAddr) {
          return makeDoctorResult(
            this.name,
            'misconfigured',
            'Cannot send self-test email: no sender email address configured.',
            evidence,
          );
        }
        const sent = await this.adapter.send({
          to: selfAddr,
          subject: '[Alice Doctor] Email Connection Verification',
          text: `Alice verified outbound email delivery via ${this.adapter.provider} at ${new Date().toISOString()}.`,
        });
        evidence.selfTestMessageId = sent.messageId;
      }

      return makeDoctorResult(this.name, 'ok', check.detail, evidence);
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
   * Drafts a cold outreach email after passing ALL three deterministic acceptance gates:
   * 1. Disclosure Gate (public-only + NDA + secret scan)
   * 2. Fact-With-Source Gate (concrete figures/dates must cite official source URLs)
   * 3. Dedupe & Daily Quota Gate (respects cooldownDays & opt-outs in ledger/outreach.jsonl)
   */
  draftColdEmail(input: ColdEmailDraftInput): {
    approval: ApprovalItem;
    outreach: OutreachRecord;
  } {
    const bundle = buildPublicContextBundle(this.paths);
    const sourceFiles = input.sourceFiles ?? bundle.sourceFiles;
    const signature = this.policy.outreach.signature.trim();
    const fullBody = signature ? `${input.body.trim()}\n\n${signature}` : input.body.trim();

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
      records: this.ledgers.outreach.readAll(),
      policy: this.policy,
      allowFollowup: input.allowFollowup,
    });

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
        targetId: input.targetId,
        recipientName: input.recipientName,
        company: input.company,
      },
      checks: { disclosure, factCheck, dedupe },
    });

    const outreach: OutreachRecord = {
      id: outreachId,
      targetId: input.targetId,
      recipientEmail: input.to.trim().toLowerCase(),
      recipientName: input.recipientName,
      company: input.company,
      channel: this.policy.outreach.provider === 'none' ? 'smtp' : this.policy.outreach.provider,
      subject: input.subject.trim(),
      bodyPreview: fullBody.slice(0, 220),
      sourceUrls: factCheck.validSourceUrls,
      status: 'drafted',
      approvalId: approval.id,
      createdAt: new Date().toISOString(),
    };
    this.ledgers.outreach.append(outreach);

    return { approval, outreach };
  }

  async sendRaw(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    if (!this.adapter) {
      throw new Error(
        `Email transport "${this.policy.outreach.provider}" is not configured. Run \`alice doctor email\`.`,
      );
    }
    return this.adapter.send(input);
  }

  async executeApproved(approvalId: string): Promise<{
    approval: ApprovalItem;
    outreach: OutreachRecord;
  }> {
    const item = this.approvals.get(approvalId);
    if (!item) throw new Error(`Approval "${approvalId}" not found.`);
    if (item.kind !== 'cold_email') {
      throw new Error(`Approval "${approvalId}" is kind "${item.kind}", expected "cold_email".`);
    }
    if (item.status !== 'approved') {
      throw new Error(`Refusing to send unapproved email "${approvalId}" (status: ${item.status}).`);
    }

    try {
      const sent = await this.sendRaw({
        to: item.recipient,
        subject: item.subject || '(no subject)',
        text: item.body,
      });

      const nextFollowup = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
      const outreachId = String(item.metadata.outreachId ?? `out_${crypto.randomBytes(4).toString('hex')}`);
      const existing = materializeById(this.ledgers.outreach.readAll()).find(
        (r) => r.id === outreachId,
      );

      const updatedOutreach: OutreachRecord = {
        id: outreachId,
        targetId: existing?.targetId ?? (item.metadata.targetId as string | undefined),
        recipientEmail: item.recipient.toLowerCase(),
        recipientName: existing?.recipientName ?? (item.metadata.recipientName as string | undefined),
        company: existing?.company ?? (item.metadata.company as string | undefined),
        channel: sent.provider,
        subject: item.subject || '(no subject)',
        bodyPreview: item.body.slice(0, 220),
        sourceUrls: item.sourceUrls,
        status: 'sent',
        approvalId: item.id,
        externalMessageId: sent.messageId,
        createdAt: existing?.createdAt ?? item.createdAt,
        sentAt: sent.sentAt,
        nextFollowupAt: nextFollowup,
      };
      this.ledgers.outreach.append(updatedOutreach);

      const executed = this.approvals.markExecuted(item.id, {
        provider: sent.provider,
        messageId: sent.messageId,
        sentAt: sent.sentAt,
      });
      return { approval: executed, outreach: updatedOutreach };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.approvals.markFailed(item.id, msg);
      throw err;
    }
  }

  async syncReplies(): Promise<{ matchedReplies: OutreachRecord[]; scanned: number }> {
    if (!this.adapter?.listRecentReplies) {
      return { matchedReplies: [], scanned: 0 };
    }
    const replies = await this.adapter.listRecentReplies();
    const sentRecords = materializeById(this.ledgers.outreach.readAll()).filter(
      (r) => r.status === 'sent' || r.status === 'followup_due',
    );
    const byRecipient = new Map<string, OutreachRecord>();
    for (const r of sentRecords) {
      byRecipient.set(r.recipientEmail.toLowerCase(), r);
    }

    const matchedReplies: OutreachRecord[] = [];
    for (const reply of replies) {
      const rec = byRecipient.get(reply.fromEmail.toLowerCase());
      if (!rec) continue;
      if (rec.repliedAt && rec.repliedAt >= reply.receivedAt) continue;

      const updated: OutreachRecord = {
        ...rec,
        status: 'replied',
        repliedAt: reply.receivedAt,
        replySnippet: reply.snippet.slice(0, 240),
      };
      this.ledgers.outreach.append(updated);
      matchedReplies.push(updated);
    }

    return { matchedReplies, scanned: replies.length };
  }
}
