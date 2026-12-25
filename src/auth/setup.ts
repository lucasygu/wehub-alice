import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  loadPolicy,
  savePolicy,
  type AlicePaths,
  type AlicePolicy,
} from '../config.js';
import { CuaConnector } from '../connectors/cua.js';
import { IMessageConnector } from '../connectors/imessage.js';
import type { OutreachJurisdiction } from '../core/ledger.js';
import { initWorkspace } from '../core/workspace.js';
import { runGoogleOAuthLogin } from './google.js';
import { authCalcom, authLark, authSmtp, SMTP_PRESETS } from './providers.js';

export interface SetupOptions {
  paths: AlicePaths;
  nonInteractive?: boolean;
  forceProfile?: boolean;
  displayName?: string;
  role?: string;
  company?: string;
  email?: string;
  timezone?: string;
  mailingAddress?: string;
  jurisdiction?: OutreachJurisdiction;
  mandateSummary?: string;
  bobRail?: 'imessage' | 'email';
  enableLinkedin?: boolean;
  linkedinTier?: 'free' | 'premium';
  wechatDbDir?: string;
}

export interface SetupResult {
  workspace: string;
  policyPath: string;
  profilePath: string;
  mandatesPath: string;
  profilePreserved: boolean;
  mandatesPreserved: boolean;
  profile: AlicePolicy['profile'];
  bobRail: 'imessage' | 'email';
  outreachProvider: string;
  calendarProvider: string;
  linkedinEnabled: boolean;
  linkedinTier: 'free' | 'premium';
  wechatEnabled: boolean;
}

function isPlaceholderProfile(content: string): boolean {
  return content.includes('- Name:\n') || content.includes('(fill in your role)');
}

function isPlaceholderMandates(content: string): boolean {
  return content.includes('- Summary:\n') || content.includes('## Mandate 1\n- Side: buy | sell | partner\n- Summary:');
}

function writePublicProfileIfSafe(
  paths: AlicePaths,
  policy: AlicePolicy,
  force = false,
): { profilePath: string; preserved: boolean } {
  const profilePath = path.join(paths.publicDir, 'profile.md');
  if (!force && fs.existsSync(profilePath)) {
    const existing = fs.readFileSync(profilePath, 'utf8');
    if (!isPlaceholderProfile(existing)) {
      return { profilePath, preserved: true };
    }
  }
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
  return { profilePath, preserved: false };
}

function writePublicMandatesIfProvided(
  paths: AlicePaths,
  mandateSummary: string | undefined,
  force = false,
): { mandatesPath: string; preserved: boolean } {
  const mandatesPath = path.join(paths.publicDir, 'mandates.md');
  const trimmed = mandateSummary?.trim();
  if (!trimmed) {
    return { mandatesPath, preserved: true };
  }
  if (!force && fs.existsSync(mandatesPath)) {
    const existing = fs.readFileSync(mandatesPath, 'utf8');
    if (!isPlaceholderMandates(existing)) {
      return { mandatesPath, preserved: true };
    }
  }
  const lines = [
    '# Active Standing Mandates (Outward-Safe)',
    '',
    '> Edit this file anytime to update what Alice tells Bob or prospects on your behalf.',
    '',
    '## Mandate 1',
    '- Side: buy | sell | partner',
    `- Summary: ${trimmed}`,
    '- Disclosure rule: anonymized pitch first; double opt-in required before naming counterparties.',
    '',
  ];
  fs.mkdirSync(paths.publicDir, { recursive: true });
  fs.writeFileSync(mandatesPath, lines.join('\n'), 'utf8');
  return { mandatesPath, preserved: false };
}

function buildDefaultSignature(policy: AlicePolicy): string {
  const parts = [
    'Best regards,',
    [policy.profile.displayName, policy.profile.role].filter(Boolean).join(' | '),
    policy.profile.company,
    policy.outreach.mailingAddress,
    'Reply "unsubscribe" and we will remove you within 5 business days.',
  ].filter(Boolean);
  return parts.join('\n');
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
      if (!policy.outreach.fromName && policy.profile.displayName) {
        policy.outreach.fromName = policy.profile.displayName;
      }
    }
    if (opts.timezone) policy.profile.timezone = opts.timezone.trim();
    if (opts.mailingAddress !== undefined) policy.outreach.mailingAddress = opts.mailingAddress.trim();
    if (opts.jurisdiction) policy.outreach.defaultJurisdiction = opts.jurisdiction;
    if (!policy.outreach.signature && policy.profile.displayName) {
      policy.outreach.signature = buildDefaultSignature(policy);
    }
    policy.bob.defaultRail = opts.bobRail ?? defaultBobRail;
    if (opts.enableLinkedin !== undefined) policy.linkedin.enabled = opts.enableLinkedin;
    if (opts.linkedinTier) policy.linkedin.accountTier = opts.linkedinTier;
    if (opts.wechatDbDir) {
      policy.wechat.enabled = true;
      policy.wechat.dbDir = opts.wechatDbDir.trim();
    }
    savePolicy(opts.paths, policy);
    const prof = writePublicProfileIfSafe(opts.paths, policy, opts.forceProfile);
    const mand = writePublicMandatesIfProvided(opts.paths, opts.mandateSummary, opts.forceProfile);
    return {
      workspace: opts.paths.rootDir,
      policyPath: opts.paths.policyPath,
      profilePath: prof.profilePath,
      mandatesPath: mand.mandatesPath,
      profilePreserved: prof.preserved,
      mandatesPreserved: mand.preserved,
      profile: policy.profile,
      bobRail: policy.bob.defaultRail,
      outreachProvider: policy.outreach.provider,
      calendarProvider: policy.calendar.provider,
      linkedinEnabled: policy.linkedin.enabled,
      linkedinTier: policy.linkedin.accountTier,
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

  // Reads a secret without echoing plaintext to TTY scrollback or screen shares
  const askSecret = async (label: string): Promise<string> => {
    if (!process.stdin.isTTY) {
      return (await rl.question(`${label}: `)).trim();
    }
    return new Promise<string>((resolve) => {
      process.stdout.write(`${label}: `);
      rl.pause();
      const stdin = process.stdin;
      const wasRaw = Boolean(stdin.isRaw);
      stdin.setRawMode?.(true);
      stdin.resume();
      let value = '';
      const onData = (buf: Buffer) => {
        const str = buf.toString('utf8');
        for (const ch of str) {
          if (ch === '\r' || ch === '\n') {
            stdin.removeListener('data', onData);
            stdin.setRawMode?.(wasRaw);
            process.stdout.write('\n');
            rl.resume();
            resolve(value.trim());
            return;
          }
          if (ch === '\u0003') {
            stdin.removeListener('data', onData);
            stdin.setRawMode?.(wasRaw);
            process.stdout.write('\n');
            process.exit(130);
          }
          if (ch === '\u007f' || ch === '\b') {
            if (value.length > 0) {
              value = value.slice(0, -1);
              process.stdout.write('\b \b');
            }
          } else {
            value += ch;
            process.stdout.write('*');
          }
        }
      };
      stdin.on('data', onData);
    });
  };

  try {
    console.log('\n=== Alice Self-Contained Setup ===');
    console.log('Everything stays local on your computer (~/.alice/secrets.json mode 0600).');
    console.log('Zero external CLIs required.\n');

    policy.profile.displayName = await ask('Your name', policy.profile.displayName || 'User');
    policy.profile.role = await ask('Your role/title', policy.profile.role);
    policy.profile.company = await ask('Your company', policy.profile.company);
    policy.profile.email = await ask('Your work email address', policy.profile.email);
    policy.profile.timezone = await ask('Your timezone (IANA, e.g. America/Toronto, Asia/Shanghai)', policy.profile.timezone || 'America/Toronto');
    policy.outreach.mailingAddress = await ask(
      'Physical mailing address for email footer (CASL/CAN-SPAM compliance, optional)',
      policy.outreach.mailingAddress,
    );
    const jurAnswer = (
      await ask('Primary outreach jurisdiction (US | CA | AU | EU | OTHER)', policy.outreach.defaultJurisdiction || 'US')
    ).toUpperCase();
    if (['US', 'CA', 'AU', 'EU', 'OTHER'].includes(jurAnswer)) {
      policy.outreach.defaultJurisdiction = jurAnswer as OutreachJurisdiction;
    }

    const mandateSummary = await ask(
      '\nOne-sentence active mandate for Bob (what you buy/sell/connect; press Enter to edit public/mandates.md later)',
    );

    const railAnswer = (
      await ask(
        `Preferred rail to talk to Bob (${policy.bob.imessageHandle}) (imessage | email)`,
        policy.bob.defaultRail || defaultBobRail,
      )
    ).toLowerCase();
    policy.bob.defaultRail = railAnswer === 'email' ? 'email' : 'imessage';
    if (policy.profile.email && !policy.outreach.fromEmail) {
      policy.outreach.fromEmail = policy.profile.email;
    }
    if (policy.profile.displayName && !policy.outreach.fromName) {
      policy.outreach.fromName = policy.profile.displayName;
    }
    if (!policy.outreach.signature) {
      policy.outreach.signature = buildDefaultSignature(policy);
    }
    savePolicy(opts.paths, policy);

    // Live macOS iMessage permission check during setup so friction surfaces immediately
    if (policy.bob.defaultRail === 'imessage' && process.platform === 'darwin') {
      console.log('\nChecking macOS Messages permissions (needed for Alice <-> Bob DM)...');
      const imsgCheck = await new IMessageConnector().doctor();
      if (imsgCheck.state === 'ok' && imsgCheck.evidence.automationReady) {
        console.log(`✓ ${imsgCheck.summary}`);
      } else {
        console.log(`! ${imsgCheck.summary}`);
        if (imsgCheck.nextStep) console.log(`  -> ${imsgCheck.nextStep}`);
        console.log(
          `  -> Also make sure you have an iMessage thread open with Bob (${policy.bob.imessageHandle}) in Messages.app.`,
        );
      }
    }

    // Live bundled CUA Driver check during setup (Accessibility + Screen Recording on macOS)
    console.log('\nChecking bundled CUA Driver computer-use readiness (@trycua/cua-driver)...');
    const cuaConn = new CuaConnector({ policy });
    const cuaCheck = await cuaConn.doctor();
    if (cuaCheck.state === 'ok') {
      console.log(`✓ ${cuaCheck.summary}`);
    } else {
      console.log(`! ${cuaCheck.summary}`);
      if (cuaCheck.nextStep) console.log(`  -> ${cuaCheck.nextStep}`);
      if (process.platform === 'darwin' && cuaCheck.state === 'misconfigured') {
        const grantNow = (
          await ask('Open macOS Accessibility / Screen Recording permission prompt now? (y/n)', 'n')
        ).toLowerCase();
        if (grantNow === 'y' || grantNow === 'yes') {
          const cliPath = cuaConn.findStandaloneCli();
          if (cliPath && cuaConn.isMacAppInstalled()) {
            spawnSync(cliPath, ['permissions', 'grant'], { stdio: 'inherit' });
          } else {
            await cuaConn.checkPermissions(true);
          }
        }
      }
    }

    // Email setup
    console.log('\nEmail Outreach Setup:');
    console.log('  - smtp   : Fastest (1 min) — works with Gmail App Password, Outlook, Lark Mail, Fastmail');
    console.log('  - google : Full Google OAuth (Gmail + Google Calendar; needs Google Cloud client_secret.json)');
    console.log('  - lark   : Lark Open API app + user token (also enables Lark Bitable sync & Mode 2 room)');
    const emailChoice = (
      await ask('Connect Email outreach? (smtp | google | lark | skip)', 'skip')
    ).toLowerCase();

    if (emailChoice === 'google') {
      try {
        const credFile = await ask(
          'Path to Google Desktop OAuth client_secret.json (or press Enter to paste Client ID manually)',
        );
        let clientId: string | undefined;
        let clientSecret: string | undefined;
        if (!credFile) {
          clientId = await ask('Google OAuth Client ID');
          clientSecret = await askSecret('Google OAuth Client Secret (optional for PKCE Desktop)');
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
      } catch (err) {
        console.log(`! Google auth failed (${err instanceof Error ? err.message : String(err)}). Continuing setup — retry anytime with \`alice auth google\`.`);
      }
    } else if (emailChoice === 'smtp') {
      try {
        const preset = await ask(`SMTP preset (${Object.keys(SMTP_PRESETS).join(' | ')} | custom)`, 'gmail');
        if (preset === 'gmail') {
          console.log('  Tip: Create a 16-char Gmail App Password at https://myaccount.google.com/apppasswords');
        }
        const host = preset === 'custom' ? await ask('SMTP host') : undefined;
        const portStr = preset === 'custom' ? await ask('SMTP port', '587') : '';
        const user = await ask('SMTP username / email', policy.profile.email);
        const pass = await askSecret('SMTP password / App Password');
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
      } catch (err) {
        console.log(`! SMTP verification failed (${err instanceof Error ? err.message : String(err)}). Continuing setup — retry anytime with \`alice auth smtp\`.`);
      }
    } else if (emailChoice === 'lark') {
      try {
        const appId = await ask('Lark App ID');
        const appSecret = await askSecret('Lark App Secret');
        const domain = (await ask('Domain (lark | feishu)', 'lark')).toLowerCase() === 'feishu' ? 'feishu' : 'lark';
        const userTok = await askSecret('Lark user_access_token (optional, press Enter to skip)');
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
      } catch (err) {
        console.log(`! Lark auth failed (${err instanceof Error ? err.message : String(err)}). Continuing setup — retry anytime with \`alice auth lark\`.`);
      }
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
      try {
        const apiKey = await askSecret('Cal.com API Key (from app.cal.com/settings/developer/api-keys)');
        const res = await authCalcom({ paths: opts.paths, apiKey });
        console.log(`✓ Connected Cal.com (${res.username ?? 'ok'}) -> ${res.bookingUrl ?? '(no event type)'}`);
        policy = loadPolicy(opts.paths);
      } catch (err) {
        console.log(`! Cal.com auth failed (${err instanceof Error ? err.message : String(err)}). Continuing setup — retry anytime with \`alice auth calcom --stdin\`.`);
      }
    } else if (calChoice === 'google' && policy.calendar.provider !== 'google') {
      policy.calendar.provider = 'google';
      savePolicy(opts.paths, policy);
    }

    // LinkedIn human-gated drafts
    const liChoice = (
      await ask('\nEnable LinkedIn warm-outreach drafts (comment-first, caps & 21d withdraw alerts; zero auto-click)? (y/n)', policy.linkedin.enabled ? 'y' : 'n')
    ).toLowerCase();
    policy.linkedin.enabled = liChoice === 'y' || liChoice === 'yes';
    if (policy.linkedin.enabled) {
      const tierAns = (
        await ask('LinkedIn account tier? (free = 4 notes/mo 200ch | premium = unlimited 300ch)', policy.linkedin.accountTier || 'premium')
      ).toLowerCase();
      policy.linkedin.accountTier = tierAns === 'free' ? 'free' : 'premium';
    }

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
    const prof = writePublicProfileIfSafe(opts.paths, policy, opts.forceProfile);
    const mand = writePublicMandatesIfProvided(opts.paths, mandateSummary, opts.forceProfile);

    console.log(`\n✓ Setup complete!`);
    console.log(`  Policy:   ${opts.paths.policyPath}`);
    console.log(`  Profile:  ${prof.profilePath}${prof.preserved ? ' (kept your existing edits)' : ''}`);
    console.log(`  Mandates: ${mand.mandatesPath}${mand.preserved ? ' (edit anytime)' : ''}`);
    console.log('\nNext 3 steps:');
    console.log('  1. Run `alice doctor` to verify all connectors + DNS deliverability.');
    console.log('  2. Check your Bob DM thread: `alice bob status`');
    console.log('  3. Draft your first intro to Bob: `alice bob draft --text "Hey Bob, Alice here representing ..." && alice approve <ap_id> --wait`\n');

    return {
      workspace: opts.paths.rootDir,
      policyPath: opts.paths.policyPath,
      profilePath: prof.profilePath,
      mandatesPath: mand.mandatesPath,
      profilePreserved: prof.preserved,
      mandatesPreserved: mand.preserved,
      profile: policy.profile,
      bobRail: policy.bob.defaultRail,
      outreachProvider: policy.outreach.provider,
      calendarProvider: policy.calendar.provider,
      linkedinEnabled: policy.linkedin.enabled,
      linkedinTier: policy.linkedin.accountTier,
      wechatEnabled: policy.wechat.enabled,
    };
  } finally {
    rl.close();
  }
}
