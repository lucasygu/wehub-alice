import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export const cronJobConfigSchema = z.object({
  id: z.string().min(1),
  schedule: z.string().min(1),
  task: z.enum([
    'bob_sync',
    'email_reply_sync',
    'morning_digest',
    'followup_check',
    'scheduled_send',
  ]),
  enabled: z.boolean().default(true),
  description: z.string().optional(),
});

export type CronJobConfig = z.infer<typeof cronJobConfigSchema>;

export const alicePolicySchema = z.object({
  version: z.number().int().default(1),
  profile: z
    .object({
      displayName: z.string().default('User'),
      role: z.string().default(''),
      company: z.string().default(''),
      email: z.string().default(''),
      timezone: z.string().default('America/Toronto'),
    })
    .default({}),
  bob: z
    .object({
      displayName: z.string().default('Bob'),
      imessageHandle: z.string().default('+14155947399'),
      email: z.string().default('bob@push.computer'),
      website: z.string().default('https://bob.push.computer'),
      defaultRail: z.enum(['imessage', 'email']).default('imessage'),
    })
    .default({}),
  approval: z
    .object({
      alwaysApproveOutbound: z.boolean().default(true),
      autoExpireHours: z.number().int().positive().default(72),
    })
    .default({}),
  disclosure: z
    .object({
      blocklistTerms: z.array(z.string()).default([]),
      blocklistPatterns: z
        .array(z.string())
        .default([
          'NDA[_\\s-]?CONFIDENTIAL',
          'DO\\s+NOT\\s+SHARE',
          'INTERNAL\\s+ONLY',
          'FLOOR\\s+PRICE',
        ]),
      requireSourceUrlsForColdOutreach: z.boolean().default(true),
      allowEmailAddressesInBobMessages: z.boolean().default(false),
    })
    .default({}),
  outreach: z
    .object({
      provider: z.enum(['none', 'gmail', 'lark', 'smtp']).default('none'),
      fromEmail: z.string().default(''),
      fromName: z.string().default(''),
      mailingAddress: z.string().default(''),
      defaultJurisdiction: z.enum(['US', 'CA', 'AU', 'EU', 'OTHER']).default('US'),
      cooldownDays: z.number().int().min(0).default(14),
      sameCompanyCooldownDays: z.number().int().min(0).default(3),
      maxDailyEmails: z.number().int().positive().default(25),
      followupCadenceDays: z.array(z.number().int().positive()).default([3, 7, 14]),
      maxTouches: z.number().int().positive().default(3),
      strictColdEmailLint: z.boolean().default(false),
      allowReservedWording: z.boolean().default(false),
      dkimSelectors: z.array(z.string()).default(['google', 'selector1', 'selector2', 'default']),
      trackerWebhookUrl: z.string().default(''),
      signature: z.string().default(''),
      smtpHost: z.string().default(''),
      smtpPort: z.number().int().default(587),
      smtpSecure: z.boolean().default(false),
    })
    .default({}),
  calendar: z
    .object({
      provider: z.enum(['none', 'google', 'calcom']).default('none'),
      bookingUrl: z.string().default(''),
      calendarId: z.string().default('primary'),
      eventTypeId: z.string().default(''),
      workStartHour: z.number().int().min(0).max(23).default(9),
      workEndHour: z.number().int().min(1).max(24).default(17),
      workDays: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]),
      slotDurationMinutes: z.number().int().min(15).default(30),
      bufferMinutes: z.number().int().min(0).default(15),
    })
    .default({}),
  linkedin: z
    .object({
      enabled: z.boolean().default(false),
      accountTier: z.enum(['free', 'premium']).default('premium'),
      maxMonthlyFreeConnectNotes: z.number().int().positive().default(4),
      maxWeeklyConnects: z.number().int().positive().default(100),
      maxDailyProfileViews: z.number().int().positive().default(15),
      maxDailyConnectNotes: z.number().int().positive().default(8),
      maxDailyMessages: z.number().int().positive().default(5),
      maxDailyComments: z.number().int().positive().default(5),
      withdrawPendingAfterDays: z.number().int().positive().default(21),
      minDelaySeconds: z.number().int().min(5).default(45),
      maxDelaySeconds: z.number().int().min(10).default(180),
      quietHoursStart: z.number().int().min(0).max(23).default(22),
      quietHoursEnd: z.number().int().min(0).max(23).default(7),
      bridgeEndpoint: z.string().default(''),
    })
    .default({}),
  wechat: z
    .object({
      enabled: z.boolean().default(false),
      dbDir: z.string().default(''),
      allowHumanGatedDrafts: z.boolean().default(true),
    })
    .default({}),
  cua: z
    .object({
      enabled: z.boolean().default(true),
      mode: z.enum(['auto', 'embedded', 'daemon']).default('auto'),
      preferEmbedded: z.boolean().optional(),
      requireApprovalForMutations: z.boolean().default(true),
    })
    .default({}),
  gateway: z
    .object({
      enabled: z.boolean().default(false),
      defaultChannel: z
        .enum(['none', 'lark', 'slack', 'telegram', 'whatsapp', 'push'])
        .default('none'),
      mirrorBobReplies: z.boolean().default(true),
      roomId: z.string().default(''),
      lark: z
        .object({
          enabled: z.boolean().default(false),
          appId: z.string().default(''),
          chatId: z.string().default(''),
          domain: z.enum(['feishu', 'lark']).default('lark'),
          useWebSocket: z.boolean().default(false),
        })
        .default({}),
      slack: z
        .object({
          enabled: z.boolean().default(false),
          channelId: z.string().default(''),
        })
        .default({}),
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          chatId: z.string().default(''),
          allowedUserIds: z.array(z.string()).default([]),
        })
        .default({}),
      whatsapp: z
        .object({
          enabled: z.boolean().default(false),
          phoneNumberId: z.string().default(''),
          recipientPhone: z.string().default(''),
          bridgeUrl: z.string().default(''),
        })
        .default({}),
      push: z
        .object({
          enabled: z.boolean().default(false),
          sessionRef: z.string().default(''),
        })
        .default({}),
    })
    .default({}),
  daemon: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(1024).max(65535).default(4242),
      jobs: z.array(cronJobConfigSchema).default([
        {
          id: 'bob-reply-watch',
          schedule: '*/2 * * * *',
          task: 'bob_sync',
          enabled: true,
          description: 'Poll local iMessage/email for new replies from Bob',
        },
        {
          id: 'outreach-reply-sync',
          schedule: '*/10 * * * *',
          task: 'email_reply_sync',
          enabled: true,
          description: 'Check prospect replies and update outreach ledger',
        },
        {
          id: 'morning-digest',
          schedule: '30 9 * * 1-5',
          task: 'morning_digest',
          enabled: true,
          description: 'Send morning summary of pending approvals & follow-ups',
        },
      ]),
    })
    .default({}),
});

export type AlicePolicy = z.infer<typeof alicePolicySchema>;

export const aliceSecretsSchema = z
  .object({
    // Unified self-contained Google OAuth (powers both Gmail & Google Calendar with auto-refresh)
    googleClientId: z.string().optional(),
    googleClientSecret: z.string().optional(),
    googleRefreshToken: z.string().optional(),
    googleAccessToken: z.string().optional(),
    googleAccessTokenExpiresAt: z.number().optional(),
    googleEmail: z.string().optional(),
    googleScopes: z.array(z.string()).optional(),
    // Backward-compatible Google aliases
    gmailAccessToken: z.string().optional(),
    gmailRefreshToken: z.string().optional(),
    gmailClientId: z.string().optional(),
    gmailClientSecret: z.string().optional(),
    googleCalendarAccessToken: z.string().optional(),
    // Lark self-contained App & User OAuth
    larkAppId: z.string().optional(),
    larkAppSecret: z.string().optional(),
    larkWebhookUrl: z.string().optional(),
    larkUserAccessToken: z.string().optional(),
    larkUserRefreshToken: z.string().optional(),
    larkUserTokenExpiresAt: z.number().optional(),
    larkTenantAccessToken: z.string().optional(),
    larkTenantTokenExpiresAt: z.number().optional(),
    // SMTP / Cal.com / Gateways
    smtpUser: z.string().optional(),
    smtpPass: z.string().optional(),
    calcomApiKey: z.string().optional(),
    slackBotToken: z.string().optional(),
    slackAppToken: z.string().optional(),
    telegramBotToken: z.string().optional(),
    whatsappAccessToken: z.string().optional(),
    linkedinBridgeToken: z.string().optional(),
    // Pluggable email verification & prospect sourcing providers
    clayApiKey: z.string().optional(),
    clayWebhookUrl: z.string().optional(),
    zerobounceApiKey: z.string().optional(),
    neverbounceApiKey: z.string().optional(),
    hunterApiKey: z.string().optional(),
    brightdataApiKey: z.string().optional(),
    coresignalApiKey: z.string().optional(),
    theirstackApiKey: z.string().optional(),
  })
  .passthrough();

export type AliceSecrets = z.infer<typeof aliceSecretsSchema>;

export interface AlicePaths {
  rootDir: string;
  publicDir: string;
  privateDir: string;
  ledgerDir: string;
  policyPath: string;
  secretsPath: string;
}

export function resolveAlicePaths(workspaceDir?: string): AlicePaths {
  const rootDir = path.resolve(
    workspaceDir || process.env.ALICE_WORKSPACE || path.join(os.homedir(), '.alice', 'workspace'),
  );
  return {
    rootDir,
    publicDir: path.join(rootDir, 'public'),
    privateDir: path.join(rootDir, 'private'),
    ledgerDir: path.join(rootDir, 'ledger'),
    policyPath: path.join(rootDir, 'policy.yaml'),
    secretsPath: path.join(path.dirname(rootDir), 'secrets.json'),
  };
}

export function defaultPolicy(): AlicePolicy {
  return alicePolicySchema.parse({});
}

export function loadPolicy(paths: AlicePaths): AlicePolicy {
  if (!fs.existsSync(paths.policyPath)) {
    return defaultPolicy();
  }
  const raw = fs.readFileSync(paths.policyPath, 'utf8');
  const parsed = YAML.parse(raw) ?? {};
  return alicePolicySchema.parse(parsed);
}

export function savePolicy(paths: AlicePaths, policy: AlicePolicy): void {
  fs.mkdirSync(paths.rootDir, { recursive: true });
  const validated = alicePolicySchema.parse(policy);
  fs.writeFileSync(paths.policyPath, YAML.stringify(validated), 'utf8');
}

export function loadSecrets(paths: AlicePaths): AliceSecrets {
  const fromFile: Record<string, unknown> = {};
  if (fs.existsSync(paths.secretsPath)) {
    try {
      const raw = fs.readFileSync(paths.secretsPath, 'utf8');
      Object.assign(fromFile, JSON.parse(raw));
    } catch {
      // Malformed file treated as empty; doctor will flag missing credentials
    }
  }
  // Allow optional ALICE_* environment variable overrides without persisting them
  const envMap: Partial<Record<keyof AliceSecrets, string>> = {
    googleClientId: 'ALICE_GOOGLE_CLIENT_ID',
    googleClientSecret: 'ALICE_GOOGLE_CLIENT_SECRET',
    googleRefreshToken: 'ALICE_GOOGLE_REFRESH_TOKEN',
    googleAccessToken: 'ALICE_GOOGLE_ACCESS_TOKEN',
    gmailAccessToken: 'ALICE_GMAIL_ACCESS_TOKEN',
    gmailRefreshToken: 'ALICE_GMAIL_REFRESH_TOKEN',
    gmailClientId: 'ALICE_GMAIL_CLIENT_ID',
    gmailClientSecret: 'ALICE_GMAIL_CLIENT_SECRET',
    larkAppId: 'ALICE_LARK_APP_ID',
    larkAppSecret: 'ALICE_LARK_APP_SECRET',
    larkWebhookUrl: 'ALICE_LARK_WEBHOOK_URL',
    larkUserAccessToken: 'ALICE_LARK_USER_ACCESS_TOKEN',
    larkUserRefreshToken: 'ALICE_LARK_USER_REFRESH_TOKEN',
    smtpUser: 'ALICE_SMTP_USER',
    smtpPass: 'ALICE_SMTP_PASS',
    googleCalendarAccessToken: 'ALICE_GCAL_ACCESS_TOKEN',
    calcomApiKey: 'ALICE_CALCOM_API_KEY',
    slackBotToken: 'ALICE_SLACK_BOT_TOKEN',
    slackAppToken: 'ALICE_SLACK_APP_TOKEN',
    telegramBotToken: 'ALICE_TELEGRAM_BOT_TOKEN',
    whatsappAccessToken: 'ALICE_WHATSAPP_ACCESS_TOKEN',
    linkedinBridgeToken: 'ALICE_LINKEDIN_BRIDGE_TOKEN',
    clayApiKey: 'ALICE_CLAY_API_KEY',
    clayWebhookUrl: 'ALICE_CLAY_WEBHOOK_URL',
    zerobounceApiKey: 'ALICE_ZEROBOUNCE_API_KEY',
    neverbounceApiKey: 'ALICE_NEVERBOUNCE_API_KEY',
    hunterApiKey: 'ALICE_HUNTER_API_KEY',
    brightdataApiKey: 'ALICE_BRIGHTDATA_API_KEY',
    coresignalApiKey: 'ALICE_CORESIGNAL_API_KEY',
    theirstackApiKey: 'ALICE_THEIRSTACK_API_KEY',
  };
  for (const [k, envKey] of Object.entries(envMap)) {
    if (!envKey) continue;
    const val = process.env[envKey];
    if (val && val.trim()) {
      fromFile[k] = val.trim();
    }
  }
  return aliceSecretsSchema.parse(fromFile);
}

export function saveSecrets(paths: AlicePaths, patch: Partial<AliceSecrets>): void {
  const dir = path.dirname(paths.secretsPath);
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.existsSync(paths.secretsPath)
    ? JSON.parse(fs.readFileSync(paths.secretsPath, 'utf8'))
    : {};
  const merged = { ...existing, ...patch };
  fs.writeFileSync(paths.secretsPath, JSON.stringify(merged, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(paths.secretsPath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
}
