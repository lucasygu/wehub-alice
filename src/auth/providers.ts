import nodemailer from 'nodemailer';
import {
  loadPolicy,
  loadSecrets,
  savePolicy,
  saveSecrets,
  type AlicePaths,
  type AliceSecrets,
} from '../config.js';

export const SMTP_PRESETS: Record<string, { host: string; port: number; secure: boolean }> = {
  gmail: { host: 'smtp.gmail.com', port: 465, secure: true },
  outlook: { host: 'smtp.office365.com', port: 587, secure: false },
  lark: { host: 'smtp.larksuite.com', port: 465, secure: true },
  feishu: { host: 'smtp.feishu.cn', port: 465, secure: true },
  fastmail: { host: 'smtp.fastmail.com', port: 465, secure: true },
  zoho: { host: 'smtp.zoho.com', port: 465, secure: true },
};

export interface CalcomAuthResult {
  username?: string;
  email?: string;
  eventTypeId?: string;
  bookingUrl?: string;
  eventTypes: Array<{ id: string; title: string; slug: string; lengthInMinutes?: number }>;
}

/**
 * Self-contained Cal.com API v2 setup:
 * Validates the API key against `/v2/me`, discovers event types via `/v2/event-types`,
 * writes the key to `~/.alice/secrets.json` (0600), and configures `policy.yaml`.
 * Zero dependency on `calcom-cli`.
 */
export async function authCalcom(opts: {
  paths: AlicePaths;
  apiKey: string;
  eventTypeId?: string;
  fetchImpl?: typeof fetch;
}): Promise<CalcomAuthResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiKey = opts.apiKey.trim();
  if (!apiKey) throw new Error('Cal.com API key is required.');

  const meRes = await fetchImpl('https://api.cal.com/v2/me', {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!meRes.ok) {
    throw new Error(`Cal.com API key verification failed (HTTP ${meRes.status}).`);
  }
  const meJson = (await meRes.json()) as {
    data?: { username?: string; email?: string; timeZone?: string };
  };
  const username = meJson.data?.username;
  const email = meJson.data?.email;

  const etRes = await fetchImpl('https://api.cal.com/v2/event-types', {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'cal-api-version': '2024-06-14',
    },
  }).catch(() => null);

  const eventTypes: CalcomAuthResult['eventTypes'] = [];
  if (etRes?.ok) {
    const etJson = (await etRes.json()) as {
      data?:
        | Array<{ id?: number | string; title?: string; slug?: string; lengthInMinutes?: number }>
        | {
            eventTypeGroups?: Array<{
              eventTypes?: Array<{
                id?: number | string;
                title?: string;
                slug?: string;
                lengthInMinutes?: number;
              }>;
            }>;
          };
    };
    const rawList = Array.isArray(etJson.data)
      ? etJson.data
      : (etJson.data?.eventTypeGroups ?? []).flatMap((g) => g.eventTypes ?? []);
    for (const item of rawList) {
      if (item.id && item.slug) {
        eventTypes.push({
          id: String(item.id),
          title: item.title ?? item.slug,
          slug: item.slug,
          lengthInMinutes: item.lengthInMinutes,
        });
      }
    }
  }

  const chosen =
    (opts.eventTypeId
      ? eventTypes.find((e) => e.id === String(opts.eventTypeId) || e.slug === opts.eventTypeId)
      : undefined) ?? eventTypes[0];

  const resolvedEventTypeId = opts.eventTypeId ? String(opts.eventTypeId) : chosen?.id;
  const bookingUrl =
    username && chosen?.slug
      ? `https://cal.com/${username}/${chosen.slug}`
      : username
        ? `https://cal.com/${username}`
        : undefined;

  saveSecrets(opts.paths, { calcomApiKey: apiKey });

  const policy = loadPolicy(opts.paths);
  policy.calendar.provider = 'calcom';
  if (resolvedEventTypeId) policy.calendar.eventTypeId = resolvedEventTypeId;
  if (bookingUrl) policy.calendar.bookingUrl = bookingUrl;
  if (meJson.data?.timeZone && !policy.profile.timezone) {
    policy.profile.timezone = meJson.data.timeZone;
  }
  savePolicy(opts.paths, policy);

  return {
    username,
    email,
    eventTypeId: resolvedEventTypeId,
    bookingUrl,
    eventTypes,
  };
}

export interface SmtpAuthResult {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  fromEmail: string;
  verified: boolean;
}

/**
 * Self-contained SMTP setup (works with Gmail App Password, Outlook/M365, Lark Mail, Fastmail, Zoho).
 * Verifies SMTP credentials live via nodemailer (unless skipVerify=true), persists to 0600 secrets.json,
 * and configures `policy.yaml`.
 */
export async function authSmtp(opts: {
  paths: AlicePaths;
  preset?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  user: string;
  pass: string;
  fromEmail?: string;
  fromName?: string;
  skipVerify?: boolean;
}): Promise<SmtpAuthResult> {
  const presetCfg = opts.preset ? SMTP_PRESETS[opts.preset.toLowerCase()] : undefined;
  if (opts.preset && !presetCfg) {
    throw new Error(
      `Unknown SMTP preset "${opts.preset}". Supported presets: ${Object.keys(SMTP_PRESETS).join(', ')}.`,
    );
  }

  const host = (opts.host || presetCfg?.host || '').trim();
  const port = opts.port ?? presetCfg?.port ?? 587;
  const secure = opts.secure ?? presetCfg?.secure ?? port === 465;
  const user = opts.user.trim();
  const pass = opts.pass;

  if (!host || !user || !pass) {
    throw new Error('SMTP setup requires host (or --preset), user, and pass.');
  }

  let verified = false;
  if (!opts.skipVerify) {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
    });
    await transporter.verify();
    verified = true;
  }

  saveSecrets(opts.paths, { smtpUser: user, smtpPass: pass });

  const policy = loadPolicy(opts.paths);
  const fromEmail = (opts.fromEmail || policy.outreach.fromEmail || user).trim();
  policy.outreach.provider = 'smtp';
  policy.outreach.smtpHost = host;
  policy.outreach.smtpPort = port;
  policy.outreach.smtpSecure = secure;
  policy.outreach.fromEmail = fromEmail;
  if (opts.fromName) policy.outreach.fromName = opts.fromName.trim();
  else if (!policy.outreach.fromName && policy.profile.displayName) {
    policy.outreach.fromName = policy.profile.displayName;
  }
  savePolicy(opts.paths, policy);

  return { host, port, secure, user, fromEmail, verified };
}

/**
 * Self-contained Lark / Feishu Token Manager.
 * Auto-refreshes `tenant_access_token` (using appId + appSecret) and `user_access_token`
 * (using user refresh_token) directly inside Alice — zero dependency on `lark-cli`.
 */
export class LarkTokenProvider {
  private readonly paths?: AlicePaths;
  private readonly domain: 'lark' | 'feishu';
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private appId?: string;
  private appSecret?: string;
  private tenantToken?: string;
  private tenantExpiresAtMs?: number;
  private userAccessToken?: string;
  private userRefreshToken?: string;
  private userExpiresAtMs?: number;

  constructor(opts: {
    secrets: AliceSecrets;
    appId?: string;
    domain?: 'lark' | 'feishu';
    paths?: AlicePaths;
    fetchImpl?: typeof fetch;
    nowFn?: () => number;
  }) {
    this.paths = opts.paths;
    this.domain = opts.domain ?? 'lark';
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.nowFn = opts.nowFn ?? (() => Date.now());

    const s = opts.secrets;
    this.appId = opts.appId || s.larkAppId;
    this.appSecret = s.larkAppSecret;
    this.tenantToken = s.larkTenantAccessToken;
    this.tenantExpiresAtMs = s.larkTenantTokenExpiresAt;
    this.userAccessToken = s.larkUserAccessToken;
    this.userRefreshToken = s.larkUserRefreshToken;
    this.userExpiresAtMs = s.larkUserTokenExpiresAt;
  }

  private get baseUrl(): string {
    return this.domain === 'feishu'
      ? 'https://open.feishu.cn/open-apis'
      : 'https://open.larksuite.com/open-apis';
  }

  hasUserCredentials(): boolean {
    return Boolean(this.userAccessToken || (this.userRefreshToken && this.appId && this.appSecret));
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const now = this.nowFn();
    if (
      !forceRefresh &&
      this.tenantToken &&
      this.tenantExpiresAtMs &&
      this.tenantExpiresAtMs > now + 120_000
    ) {
      return this.tenantToken;
    }
    if (!this.appId || !this.appSecret) {
      throw new Error('Missing Lark appId or appSecret. Run `alice auth lark`.');
    }

    const res = await this.fetchImpl(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    if (!res.ok) {
      throw new Error(`Lark tenant_access_token failed (HTTP ${res.status}).`);
    }
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if ((json.code && json.code !== 0) || !json.tenant_access_token) {
      throw new Error(`Lark tenant_access_token error (${json.code}): ${json.msg ?? 'unknown'}`);
    }

    this.tenantToken = json.tenant_access_token;
    this.tenantExpiresAtMs = now + Number(json.expire ?? 7000) * 1000;
    if (this.paths) {
      saveSecrets(this.paths, {
        larkTenantAccessToken: this.tenantToken,
        larkTenantTokenExpiresAt: this.tenantExpiresAtMs,
      });
    }
    return this.tenantToken;
  }

  async getUserAccessToken(forceRefresh = false): Promise<string> {
    const now = this.nowFn();
    const fresh =
      !forceRefresh &&
      Boolean(this.userAccessToken) &&
      (this.userExpiresAtMs === undefined || this.userExpiresAtMs > now + 120_000);
    if (fresh && this.userAccessToken) {
      return this.userAccessToken;
    }

    if (this.userRefreshToken && this.appId && this.appSecret) {
      const appAccessToken = await this.getTenantAccessToken();
      const res = await this.fetchImpl(`${this.baseUrl}/authen/v1/oidc/refresh_access_token`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: this.userRefreshToken,
        }),
      });
      if (!res.ok) {
        throw new Error(`Lark user token refresh failed (HTTP ${res.status}).`);
      }
      const json = (await res.json()) as {
        code?: number;
        msg?: string;
        data?: { access_token?: string; refresh_token?: string; expires_in?: number };
      };
      if ((json.code && json.code !== 0) || !json.data?.access_token) {
        throw new Error(`Lark user token refresh error (${json.code}): ${json.msg ?? 'unknown'}`);
      }
      this.userAccessToken = json.data.access_token;
      this.userExpiresAtMs = now + Number(json.data.expires_in ?? 7000) * 1000;
      if (json.data.refresh_token) {
        this.userRefreshToken = json.data.refresh_token;
      }
      if (this.paths) {
        saveSecrets(this.paths, {
          larkUserAccessToken: this.userAccessToken,
          larkUserTokenExpiresAt: this.userExpiresAtMs,
          ...(json.data.refresh_token ? { larkUserRefreshToken: json.data.refresh_token } : {}),
        });
      }
      return this.userAccessToken;
    }

    if (this.userAccessToken) {
      return this.userAccessToken;
    }
    throw new Error('Lark user access token missing. Run `alice auth lark`.');
  }
}

export interface LarkAuthResult {
  appId: string;
  domain: 'lark' | 'feishu';
  tenantTokenVerified: boolean;
  chatId?: string;
  hasUserToken: boolean;
}

export async function authLark(opts: {
  paths: AlicePaths;
  appId: string;
  appSecret: string;
  domain?: 'lark' | 'feishu';
  chatId?: string;
  userAccessToken?: string;
  userRefreshToken?: string;
  enableGateway?: boolean;
  enableMail?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<LarkAuthResult> {
  const domain = opts.domain ?? 'lark';
  const appId = opts.appId.trim();
  const appSecret = opts.appSecret.trim();
  if (!appId || !appSecret) {
    throw new Error('Lark auth requires both --app-id and --app-secret.');
  }

  const provider = new LarkTokenProvider({
    secrets: {
      larkAppId: appId,
      larkAppSecret: appSecret,
      larkUserAccessToken: opts.userAccessToken,
      larkUserRefreshToken: opts.userRefreshToken,
    },
    appId,
    domain,
    paths: opts.paths,
    fetchImpl: opts.fetchImpl,
  });

  // Live verify app credentials by minting a tenant_access_token
  await provider.getTenantAccessToken(true);

  saveSecrets(opts.paths, {
    larkAppId: appId,
    larkAppSecret: appSecret,
    ...(opts.userAccessToken ? { larkUserAccessToken: opts.userAccessToken.trim() } : {}),
    ...(opts.userRefreshToken ? { larkUserRefreshToken: opts.userRefreshToken.trim() } : {}),
  });

  const policy = loadPolicy(opts.paths);
  policy.gateway.lark.appId = appId;
  policy.gateway.lark.domain = domain;
  if (opts.chatId) policy.gateway.lark.chatId = opts.chatId.trim();
  if (opts.enableGateway) {
    policy.gateway.enabled = true;
    policy.gateway.defaultChannel = 'lark';
    policy.gateway.lark.enabled = true;
  }
  if (opts.enableMail && (opts.userAccessToken || opts.userRefreshToken)) {
    policy.outreach.provider = 'lark';
  }
  savePolicy(opts.paths, policy);

  return {
    appId,
    domain,
    tenantTokenVerified: true,
    chatId: policy.gateway.lark.chatId || undefined,
    hasUserToken: Boolean(opts.userAccessToken || opts.userRefreshToken),
  };
}

export type ToolAuthProvider =
  | 'zerobounce'
  | 'neverbounce'
  | 'hunter'
  | 'clay'
  | 'coresignal'
  | 'theirstack'
  | 'brightdata';

export function authToolProvider(opts: {
  paths: AlicePaths;
  provider: ToolAuthProvider;
  apiKey?: string;
  webhookUrl?: string;
}): { provider: ToolAuthProvider; savedKey: boolean; savedWebhook: boolean } {
  const patch: Record<string, string> = {};
  const key = opts.apiKey?.trim();
  const webhook = opts.webhookUrl?.trim();

  const keyFieldMap: Record<ToolAuthProvider, string> = {
    zerobounce: 'zerobounceApiKey',
    neverbounce: 'neverbounceApiKey',
    hunter: 'hunterApiKey',
    clay: 'clayApiKey',
    coresignal: 'coresignalApiKey',
    theirstack: 'theirstackApiKey',
    brightdata: 'brightdataApiKey',
  };

  if (key) patch[keyFieldMap[opts.provider]] = key;
  if (opts.provider === 'clay' && webhook) patch.clayWebhookUrl = webhook;

  if (Object.keys(patch).length === 0) {
    throw new Error(`Provide --api-key (or --stdin)${opts.provider === 'clay' ? ' and/or --webhook-url' : ''} for ${opts.provider}.`);
  }

  saveSecrets(opts.paths, patch);
  return {
    provider: opts.provider,
    savedKey: Boolean(key),
    savedWebhook: Boolean(opts.provider === 'clay' && webhook),
  };
}

/**
 * Redacted summary of all locally managed Alice credentials (never returns raw secrets!).
 */
export function getAuthStatus(paths: AlicePaths): Record<string, unknown> {
  const policy = loadPolicy(paths);
  const s = loadSecrets(paths);
  const now = Date.now();

  return {
    workspace: paths.rootDir,
    secretsFile: paths.secretsPath,
    google: {
      configured: Boolean(
        s.googleRefreshToken || s.gmailRefreshToken || s.googleAccessToken || s.gmailAccessToken,
      ),
      autoRefresh: Boolean((s.googleRefreshToken || s.gmailRefreshToken) && (s.googleClientId || s.gmailClientId)),
      email: s.googleEmail || policy.outreach.fromEmail || policy.profile.email || null,
      tokenFresh: s.googleAccessTokenExpiresAt ? s.googleAccessTokenExpiresAt > now + 60_000 : null,
      expiresAt: s.googleAccessTokenExpiresAt
        ? new Date(s.googleAccessTokenExpiresAt).toISOString()
        : null,
    },
    smtp: {
      configured: Boolean(policy.outreach.smtpHost && s.smtpUser && s.smtpPass),
      host: policy.outreach.smtpHost || null,
      port: policy.outreach.smtpPort,
      user: s.smtpUser || null,
    },
    calcom: {
      configured: Boolean(s.calcomApiKey),
      bookingUrl: policy.calendar.bookingUrl || null,
      eventTypeId: policy.calendar.eventTypeId || null,
    },
    lark: {
      configured: Boolean((s.larkAppId || policy.gateway.lark.appId) && s.larkAppSecret),
      domain: policy.gateway.lark.domain,
      appId: s.larkAppId || policy.gateway.lark.appId || null,
      hasUserToken: Boolean(s.larkUserAccessToken || s.larkUserRefreshToken),
      userAutoRefresh: Boolean(s.larkUserRefreshToken && (s.larkAppId || policy.gateway.lark.appId) && s.larkAppSecret),
    },
    verificationAndSourcing: {
      zerobounce: Boolean(s.zerobounceApiKey),
      neverbounce: Boolean(s.neverbounceApiKey),
      hunter: Boolean(s.hunterApiKey),
      clay: Boolean(s.clayApiKey || s.clayWebhookUrl),
      coresignal: Boolean(s.coresignalApiKey),
      theirstack: Boolean(s.theirstackApiKey),
      brightdata: Boolean(s.brightdataApiKey),
    },
    activeProviders: {
      bobRail: policy.bob.defaultRail,
      emailOutreach: policy.outreach.provider,
      calendar: policy.calendar.provider,
      linkedinEnabled: policy.linkedin.enabled,
      wechatEnabled: policy.wechat.enabled,
      gateway: policy.gateway.enabled ? policy.gateway.defaultChannel : 'off',
    },
  };
}
