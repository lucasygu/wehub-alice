import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleTokenProvider, runGoogleOAuthLogin } from '../src/auth/google.js';
import { authCalcom, authLark, authSmtp, getAuthStatus, LarkTokenProvider } from '../src/auth/providers.js';
import { runAliceSetup } from '../src/auth/setup.js';
import { loadPolicy, loadSecrets, resolveAlicePaths } from '../src/config.js';
import { CalendarConnector } from '../src/connectors/calendar.js';
import { GmailRestAdapter } from '../src/connectors/email.js';
import { openLedgers } from '../src/core/ledger.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-auth-test-'));
  tempDirs.push(dir);
  const paths = resolveAlicePaths(path.join(dir, 'workspace'));
  initWorkspace(paths);
  return paths;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Self-Contained Alice Auth & Setup (Zero External CLIs)', () => {
  it('completes localhost Google OAuth PKCE flow, persists 0600 refresh token, and auto-refreshes for Gmail + Calendar', async () => {
    const paths = makeTempPaths();
    let tokenCalls = 0;

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        tokenCalls += 1;
        const body = String(init?.body ?? '');
        if (body.includes('grant_type=authorization_code')) {
          expect(body).toContain('code_verifier=');
          return new Response(
            JSON.stringify({
              access_token: 'ya29.initial_token',
              refresh_token: '1//persisted_refresh_tok',
              expires_in: 3600,
              scope: 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.readonly',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.includes('grant_type=refresh_token')) {
          expect(body).toContain('1%2F%2Fpersisted_refresh_tok');
          return new Response(
            JSON.stringify({
              access_token: 'ya29.refreshed_token_2',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      if (u.includes('googleapis.com/oauth2/v2/userinfo')) {
        return new Response(JSON.stringify({ email: 'founder@example.com' }), { status: 200 });
      }
      if (u.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        if (auth === 'Bearer ya29.expired') {
          return new Response('unauthorized', { status: 401 });
        }
        return new Response(JSON.stringify({ emailAddress: 'founder@example.com', messagesTotal: 42 }), {
          status: 200,
        });
      }
      if (u.includes('googleapis.com/calendar/v3/calendars/primary')) {
        return new Response(JSON.stringify({ summary: 'Founder Primary', timeZone: 'America/Toronto' }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    });

    const loginRes = await runGoogleOAuthLogin({
      paths,
      clientId: 'client_123.apps.googleusercontent.com',
      clientSecret: 'sec_456',
      enableGmail: true,
      enableCalendar: true,
      openBrowser: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      onAuthUrl: (authUrl) => {
        // Simulate the browser hitting Alice's localhost callback server with code & matching state
        const parsed = new URL(authUrl);
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
        void fetch(`${redirectUri}?code=auth_code_xyz&state=${encodeURIComponent(state)}`);
      },
    });

    expect(loginRes.email).toBe('founder@example.com');
    expect(loginRes.hasRefreshToken).toBe(true);
    expect(loginRes.enabledGmail).toBe(true);
    expect(loginRes.enabledCalendar).toBe(true);

    const policy = loadPolicy(paths);
    expect(policy.outreach.provider).toBe('gmail');
    expect(policy.calendar.provider).toBe('google');
    expect(fs.statSync(paths.secretsPath).mode & 0o777).toBe(0o600);

    // Simulate expired cached access token -> GoogleTokenProvider auto-refreshes and persists!
    const secrets = loadSecrets(paths);
    const provider = new GoogleTokenProvider({
      secrets: {
        ...secrets,
        googleAccessToken: 'ya29.expired',
        googleAccessTokenExpiresAt: Date.now() - 10_000,
      },
      paths,
      purpose: 'gmail',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const gmail = new GmailRestAdapter({
      tokenProvider: provider,
      fromHeader: 'Founder <founder@example.com>',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const verified = await gmail.verifyConnection();
    expect(verified.ok).toBe(true);
    expect(verified.identity).toBe('founder@example.com');
    expect(tokenCalls).toBe(2); // 1 initial code exchange + 1 auto-refresh

    // CalendarConnector also uses auto-refreshed token cleanly
    const cal = new CalendarConnector({
      paths,
      policy,
      secrets: loadSecrets(paths),
      ledgers: openLedgers(paths),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const calDoc = await cal.doctor();
    expect(calDoc.state).toBe('ok');
    expect(calDoc.evidence.autoRefresh).toBe(true);
  });

  it('auto-discovers Cal.com username & event types, configures SMTP presets, and verifies Lark token refresh', async () => {
    const paths = makeTempPaths();

    const calFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/v2/me')) {
        return new Response(
          JSON.stringify({ data: { username: 'alex', email: 'alex@example.com', timeZone: 'America/Toronto' } }),
          { status: 200 },
        );
      }
      if (u.includes('/v2/event-types')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 9911, title: 'Intro Call', slug: 'intro', lengthInMinutes: 30 }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-lark-tok-1', expire: 7200 }),
          { status: 200 },
        );
      }
      if (u.includes('/authen/v1/oidc/refresh_access_token')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'u-lark-fresh', refresh_token: 'ur-2', expires_in: 7200 } }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const calRes = await authCalcom({
      paths,
      apiKey: 'cal_live_secret_xyz',
      fetchImpl: calFetch as unknown as typeof fetch,
    });
    expect(calRes.username).toBe('alex');
    expect(calRes.eventTypeId).toBe('9911');
    expect(calRes.bookingUrl).toBe('https://cal.com/alex/intro');

    const smtpRes = await authSmtp({
      paths,
      preset: 'gmail',
      user: 'alex@example.com',
      pass: 'app_password_1234',
      skipVerify: true,
    });
    expect(smtpRes.host).toBe('smtp.gmail.com');
    expect(smtpRes.port).toBe(465);
    expect(smtpRes.secure).toBe(true);

    const larkRes = await authLark({
      paths,
      appId: 'cli_test_app',
      appSecret: 'lark_sec_999',
      domain: 'lark',
      chatId: 'oc_room_1',
      userRefreshToken: 'ur-1',
      enableGateway: true,
      fetchImpl: calFetch as unknown as typeof fetch,
    });
    expect(larkRes.tenantTokenVerified).toBe(true);

    const larkProvider = new LarkTokenProvider({
      secrets: loadSecrets(paths),
      appId: 'cli_test_app',
      domain: 'lark',
      paths,
      fetchImpl: calFetch as unknown as typeof fetch,
    });
    const refreshedUserTok = await larkProvider.getUserAccessToken(true);
    expect(refreshedUserTok).toBe('u-lark-fresh');

    // Non-interactive onboarding wizard updates profile.md, mandates.md & policy.yaml cleanly
    const setupRes = await runAliceSetup({
      paths,
      nonInteractive: true,
      displayName: 'Alex Chen',
      role: 'Founder',
      company: 'GridLab',
      email: 'alex@example.com',
      timezone: 'America/Toronto',
      mailingAddress: '100 King St W, Toronto',
      jurisdiction: 'CA',
      mandateSummary: 'Sourcing 60Hz gas turbines for 2028 delivery in Alberta.',
      enableLinkedin: true,
      linkedinTier: 'free',
    });
    expect(setupRes.profile.displayName).toBe('Alex Chen');
    expect(fs.readFileSync(setupRes.profilePath, 'utf8')).toContain('Alex Chen');
    expect(fs.readFileSync(setupRes.mandatesPath, 'utf8')).toContain('60Hz gas turbines');
    expect(setupRes.linkedinEnabled).toBe(true);
    expect(setupRes.linkedinTier).toBe('free');

    // Re-running setup must preserve user's custom profile.md edits!
    fs.appendFileSync(setupRes.profilePath, '\n## Custom Notes\nKeep this section.\n', 'utf8');
    const rerunRes = await runAliceSetup({
      paths,
      nonInteractive: true,
      displayName: 'Alex Chen',
    });
    expect(rerunRes.profilePreserved).toBe(true);
    expect(fs.readFileSync(rerunRes.profilePath, 'utf8')).toContain('Keep this section.');

    // getAuthStatus must NEVER expose raw secret values!
    const statusJson = JSON.stringify(getAuthStatus(paths));
    expect(statusJson).not.toContain('cal_live_secret_xyz');
    expect(statusJson).not.toContain('app_password_1234');
    expect(statusJson).not.toContain('lark_sec_999');
    expect(statusJson).not.toContain('u-lark-fresh');
  });
});
