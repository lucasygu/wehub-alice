import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  loadPolicy,
  savePolicy,
  type AlicePaths,
  type AlicePolicy,
} from '../config.js';
import { initWorkspace } from '../core/workspace.js';
import { runGoogleOAuthLogin } from './google.js';
import { authCalcom, authLark, authSmtp, SMTP_PRESETS } from './providers.js';

export interface SetupOptions {
  paths: AlicePaths;
  nonInteractive?: boolean;
  displayName?: string;
  role?: string;
  company?: string;
  email?: string;
  timezone?: string;
  bobRail?: 'imessage' | 'email';
  enableLinkedin?: boolean;
  wechatDbDir?: string;
}

export interface SetupResult {
  workspace: string;
  policyPath: string;
  profilePath: string;
  profile: AlicePolicy['profile'];
  bobRail: 'imessage' | 'email';
  outreachProvider: string;
  calendarProvider: string;
  linkedinEnabled: boolean;
  wechatEnabled: boolean;
}

function writePublicProfile(paths: AlicePaths, policy: AlicePolicy): string {
  const profilePath = path.join(paths.publicDir, 'profile.md');
  const lines = [
    '# Public Company & Personal Profile (Outward-Safe)',
    '',
    '> Everything in `public/` is explicitly approved to share with Bob (anonymized first)',
    '> and in outward business introductions. NEVER put NDA client names, pricing floors,',
    '> or private notes here — put those in `private/`.',
    '',
    '## Who We Are',
    `- Name: ${policy.profile.displayName || 'User'}`,
    `- Role: ${policy.profile.role || '(fill in your role)'}`,
    `- Company: ${policy.profile.company || '(fill in your company)'}`,
    `- Timezone: ${policy.profile.timezone || 'America/Toronto'}`,
    ...(policy.calendar.bookingUrl ? [`- Booking link: ${policy.calendar.bookingUrl}`] : []),
    '',
    '## Outward Messaging Guidelines',
    '- Tone: concise, factual, technical peer — zero hype.',
    '- Always request double opt-in before revealing company/contact identity on Bob.',
    '- Never include anything from `private/`.',
    '',
  ];
  fs.mkdirSync(paths.publicDir, { recursive: true });
  fs.writeFileSync(profilePath, lines.join('\n'), 'utf8');
  return profilePath;
}

/**
 * Self-contained first-run onboarding wizard (`alice setup`).
 * Requires zero pre-installed third-party CLIs (`gws`, `calcom-cli`, `lark-cli`).
 */
export async function runAliceSetup(opts: SetupOptions): Promise<SetupResult> {
  initWorkspace(opts.paths);
  let policy = loadPolicy(opts.paths);

  const defaultBobRail: 'imessage' | 'email' =
    process.platform === 'darwin' ? 'imessage' : 'email';

  if (opts.nonInteractive) {
    if (opts.displayName) policy.profile.displayName = opts.displayName.trim();
    if (opts.role !== undefined) policy.profile.role = opts.role.trim();
    if (opts.company !== undefined) policy.profile.company = opts.company.trim();
    if (opts.email !== undefined) {
      policy.profile.email = opts.email.trim();
      if (!policy.outreach.fromEmail && policy.profile.email) {
        policy.outreach.fromEmail = policy.profile.email;
      }
    }
    if (opts.timezone) policy.profile.timezone = opts.timezone.trim();
    policy.bob.defaultRail = opts.bobRail ?? defaultBobRail;
    if (opts.enableLinkedin !== undefined) policy.linkedin.enabled = opts.enableLinkedin;
    if (opts.wechatDbDir) {
      policy.wechat.enabled = true;
      policy.wechat.dbDir = opts.wechatDbDir.trim();
    }
    savePolicy(opts.paths, policy);
    const profilePath = writePublicProfile(opts.paths, policy);
    return {
      workspace: opts.paths.rootDir,
      policyPath: opts.paths.policyPath,
      profilePath,
      profile: policy.profile,
      bobRail: policy.bob.defaultRail,
      outreachProvider: policy.outreach.provider,
      calendarProvider: policy.calendar.provider,
      linkedinEnabled: policy.linkedin.enabled,
      wechatEnabled: policy.wechat.enabled,
    };
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = async (label: string, fallback = ''): Promise<string> => {
    const suffix = fallback ? ` [${fallback}]` : '';
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer || fallback;
  };

  try {
    console.log('\n=== Alice Self-Contained Setup ===');
    console.log('Everything stays local on your machine (~/.alice/secrets.json mode 0600).\n');

    policy.profile.displayName = await ask('Your name', policy.profile.displayName || 'User');
    policy.profile.role = await ask('Your role/title', policy.profile.role);
    policy.profile.company = await ask('Your company', policy.profile.company);
    policy.profile.email = await ask('Your email address', policy.profile.email);
    policy.profile.timezone = await ask('Timezone (IANA)', policy.profile.timezone || 'America/Toronto');

    const railAnswer = (
      await ask('Preferred rail to message Bob (imessage | email)', policy.bob.defaultRail || defaultBobRail)
    ).toLowerCase();
    policy.bob.defaultRail = railAnswer === 'email' ? 'email' : 'imessage';
    if (policy.profile.email && !policy.outreach.fromEmail) {
      policy.outreach.fromEmail = policy.profile.email;
    }
    if (policy.profile.displayName && !policy.outreach.fromName) {
      policy.outreach.fromName = policy.profile.displayName;
    }
    savePolicy(opts.paths, policy);

    // Email setup
    const emailChoice = (
      await ask('\nConnect Email outreach? (google | smtp | lark | skip)', 'skip')
    ).toLowerCase();

    if (emailChoice === 'google') {
      const credFile = await ask(
        'Path to Google Desktop OAuth client_secret.json (or press Enter to enter Client ID manually)',
      );
      let clientId: string | undefined;
      let clientSecret: string | undefined;
      if (!credFile) {
        clientId = await ask('Google OAuth Client ID');
        clientSecret = await ask('Google OAuth Client Secret (optional for PKCE Desktop)');
      }
      const res = await runGoogleOAuthLogin({
        paths: opts.paths,
        credentialsFile: credFile || undefined,
        clientId: clientId || undefined,
        clientSecret: clientSecret || undefined,
        enableGmail: true,
        enableCalendar: true,
        onAuthUrl: (u) => console.log(`\nOpen in browser to authorize Google:\n${u}\n`),
      });
      console.log(`✓ Connected Google as ${res.email ?? 'account'} (refresh token saved: ${res.hasRefreshToken})`);
      policy = loadPolicy(opts.paths);
    } else if (emailChoice === 'smtp') {
      const preset = await ask(`SMTP preset (${Object.keys(SMTP_PRESETS).join(' | ')} | custom)`, 'gmail');
      const host = preset === 'custom' ? await ask('SMTP host') : undefined;
      const portStr = preset === 'custom' ? await ask('SMTP port', '587') : '';
      const user = await ask('SMTP username / email', policy.profile.email);
      const pass = await ask('SMTP password / App Password');
      const res = await authSmtp({
        paths: opts.paths,
        preset: preset === 'custom' ? undefined : preset,
        host,
        port: portStr ? Number(portStr) : undefined,
        user,
        pass,
      });
      console.log(`✓ SMTP verified on ${res.host}:${res.port} as ${res.user}`);
      policy = loadPolicy(opts.paths);
    } else if (emailChoice === 'lark') {
      const appId = await ask('Lark App ID');
      const appSecret = await ask('Lark App Secret');
      const domain = (await ask('Domain (lark | feishu)', 'lark')).toLowerCase() === 'feishu' ? 'feishu' : 'lark';
      const userTok = await ask('Lark user_access_token (optional, needed for Lark Mail)');
      await authLark({
        paths: opts.paths,
        appId,
        appSecret,
        domain,
        userAccessToken: userTok || undefined,
        enableMail: Boolean(userTok),
      });
      console.log(`✓ Lark App ${appId} verified (${domain})`);
      policy = loadPolicy(opts.paths);
    }

    // Calendar setup (if not already enabled via Google OAuth)
    const calDefault = policy.calendar.provider === 'google' ? 'keep' : 'skip';
    const calChoice = (
      await ask(
        `\nCalendar scheduling ("Jarvis")? (${policy.calendar.provider === 'google' ? 'keep | ' : ''}calcom | google | offline)`,
        calDefault,
      )
    ).toLowerCase();

    if (calChoice === 'calcom') {
      const apiKey = await ask('Cal.com API Key (from app.cal.com/settings/developer/api-keys)');
      const res = await authCalcom({ paths: opts.paths, apiKey });
      console.log(`✓ Connected Cal.com (${res.username ?? 'ok'}) -> ${res.bookingUrl ?? '(no event type)'}`);
      policy = loadPolicy(opts.paths);
    } else if (calChoice === 'google' && policy.calendar.provider !== 'google') {
      policy.calendar.provider = 'google';
      savePolicy(opts.paths, policy);
    }

    // LinkedIn human-gated drafts
    const liChoice = (
      await ask('\nEnable LinkedIn human-gated drafts (daily caps + quiet hours, zero auto-click)? (y/n)', policy.linkedin.enabled ? 'y' : 'n')
    ).toLowerCase();
    policy.linkedin.enabled = liChoice === 'y' || liChoice === 'yes';

    // WeChat opt-in
    const wcChoice = (
      await ask('Opt in to local read-only WeChat SQLite search into private/? (y/n)', policy.wechat.enabled ? 'y' : 'n')
    ).toLowerCase();
    if (wcChoice === 'y' || wcChoice === 'yes') {
      policy.wechat.enabled = true;
      policy.wechat.dbDir = await ask('Path to local decrypted WeChat SQLite directory', policy.wechat.dbDir);
    } else {
      policy.wechat.enabled = false;
    }

    savePolicy(opts.paths, policy);
    const profilePath = writePublicProfile(opts.paths, policy);
    console.log(`\n✓ Setup complete! Saved ${opts.paths.policyPath} and ${profilePath}.`);
    console.log('Run `alice doctor` to verify all connectors.\n');

    return {
      workspace: opts.paths.rootDir,
      policyPath: opts.paths.policyPath,
      profilePath,
      profile: policy.profile,
      bobRail: policy.bob.defaultRail,
      outreachProvider: policy.outreach.provider,
      calendarProvider: policy.calendar.provider,
      linkedinEnabled: policy.linkedin.enabled,
      wechatEnabled: policy.wechat.enabled,
    };
  } finally {
    rl.close();
  }
}
