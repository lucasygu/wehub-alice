import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  loadPolicy,
  loadSecrets,
  savePolicy,
  saveSecrets,
  type AlicePaths,
  type AliceSecrets,
} from '../config.js';

export const DEFAULT_GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
];

export interface GoogleOAuthClientConfig {
  clientId: string;
  clientSecret?: string;
}

export function loadGoogleClientJson(filePath: string): GoogleOAuthClientConfig {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
    installed?: { client_id?: string; client_secret?: string };
    web?: { client_id?: string; client_secret?: string };
    client_id?: string;
    client_secret?: string;
  };
  const cfg = raw.installed ?? raw.web ?? raw;
  if (!cfg.client_id) {
    throw new Error(`Invalid Google OAuth client JSON at ${filePath}: missing client_id`);
  }
  return {
    clientId: cfg.client_id,
    clientSecret: cfg.client_secret,
  };
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      execFile('open', [url], () => undefined);
    } else if (process.platform === 'win32') {
      execFile('cmd', ['/c', 'start', '', url], () => undefined);
    } else {
      execFile('xdg-open', [url], () => undefined);
    }
  } catch {
    // Non-fatal: URL is always printed to terminal as well
  }
}

/**
 * Self-contained Google OAuth 2.0 Token Manager.
 * Automatically refreshes expired access tokens using `refresh_token` and persists
 * refreshed tokens back to `~/.alice/secrets.json` (mode 0600).
 * Zero dependency on `gws` or any external CLI.
 */
export class GoogleTokenProvider {
  private readonly paths?: AlicePaths;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private clientId?: string;
  private clientSecret?: string;
  private refreshToken?: string;
  private accessToken?: string;
  private expiresAtMs?: number;

  constructor(opts: {
    secrets: AliceSecrets;
    paths?: AlicePaths;
    purpose?: 'gmail' | 'calendar';
    fetchImpl?: typeof fetch;
    nowFn?: () => number;
  }) {
    this.paths = opts.paths;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.nowFn = opts.nowFn ?? (() => Date.now());

    const s = opts.secrets;
    this.clientId = s.googleClientId || s.gmailClientId;
    this.clientSecret = s.googleClientSecret || s.gmailClientSecret;
    this.refreshToken = s.googleRefreshToken || s.gmailRefreshToken;
    this.accessToken =
      opts.purpose === 'calendar'
        ? s.googleCalendarAccessToken || s.googleAccessToken
        : s.gmailAccessToken || s.googleAccessToken;
    this.expiresAtMs = s.googleAccessTokenExpiresAt;
  }

  hasCredentials(): boolean {
    return Boolean(this.accessToken || (this.refreshToken && this.clientId));
  }

  hasAutoRefresh(): boolean {
    return Boolean(this.refreshToken && this.clientId);
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = this.nowFn();
    const hasFreshToken =
      !forceRefresh &&
      Boolean(this.accessToken) &&
      (this.expiresAtMs === undefined || this.expiresAtMs > now + 60_000);

    if (hasFreshToken && this.accessToken) {
      return this.accessToken;
    }

    if (this.refreshToken && this.clientId) {
      const form = new URLSearchParams({
        client_id: this.clientId,
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
      });
      if (this.clientSecret) {
        form.set('client_secret', this.clientSecret);
      }

      const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Google OAuth token refresh failed (${res.status}): ${txt}`);
      }
      const data = (await res.json()) as {
        access_token?: string;
        expires_in?: number;
        refresh_token?: string;
      };
      if (!data.access_token) {
        throw new Error('Google OAuth refresh response missing access_token.');
      }

      this.accessToken = data.access_token;
      this.expiresAtMs = now + Number(data.expires_in ?? 3500) * 1000;
      if (data.refresh_token) {
        this.refreshToken = data.refresh_token;
      }

      if (this.paths) {
        saveSecrets(this.paths, {
          googleAccessToken: this.accessToken,
          googleAccessTokenExpiresAt: this.expiresAtMs,
          ...(data.refresh_token ? { googleRefreshToken: data.refresh_token } : {}),
        });
      }
      return this.accessToken;
    }

    if (this.accessToken) {
      return this.accessToken;
    }
    throw new Error(
      'Google credentials not configured. Run `alice auth google` to sign in directly via Alice.',
    );
  }
}

export interface GoogleOAuthLoginResult {
  email?: string;
  scopes: string[];
  hasRefreshToken: boolean;
  expiresAtIso: string;
  enabledGmail: boolean;
  enabledCalendar: boolean;
}

/**
 * Runs a complete self-contained localhost OAuth 2.0 + PKCE login with Google,
 * stores the refresh token in `~/.alice/secrets.json` (0600), and optionally
 * enables Gmail outreach and/or Google Calendar in `policy.yaml`.
 */
export async function runGoogleOAuthLogin(opts: {
  paths: AlicePaths;
  clientId?: string;
  clientSecret?: string;
  credentialsFile?: string;
  scopes?: string[];
  enableGmail?: boolean;
  enableCalendar?: boolean;
  openBrowser?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onAuthUrl?: (url: string) => void;
}): Promise<GoogleOAuthLoginResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const existingSecrets = loadSecrets(opts.paths);

  let clientId = opts.clientId?.trim() || existingSecrets.googleClientId || existingSecrets.gmailClientId;
  let clientSecret =
    opts.clientSecret?.trim() || existingSecrets.googleClientSecret || existingSecrets.gmailClientSecret;

  if (opts.credentialsFile) {
    const loaded = loadGoogleClientJson(opts.credentialsFile);
    clientId = loaded.clientId;
    clientSecret = loaded.clientSecret ?? clientSecret;
  }

  if (!clientId) {
    throw new Error(
      'Missing Google OAuth Client ID. Pass `--credentials /path/to/client_secret.json` (Desktop app OAuth JSON from Google Cloud Console) or `--client-id <id> --client-secret <secret>`.',
    );
  }

  const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : DEFAULT_GOOGLE_SCOPES;
  const state = base64Url(crypto.randomBytes(20));
  const pkce = createPkcePair();
  const timeoutMs = opts.timeoutMs ?? 180_000;

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const errParam = reqUrl.searchParams.get('error');
    if (errParam) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h2>Alice Google sign-in cancelled</h2><p>You can close this tab.</p>');
      rejectCode(new Error(`Google OAuth error: ${errParam}`));
      return;
    }
    const returnedState = reqUrl.searchParams.get('state');
    const code = reqUrl.searchParams.get('code');
    if (returnedState !== state || !code) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid OAuth state or missing code.');
      rejectCode(new Error('Invalid OAuth state or missing authorization code.'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:40px;max-width:520px;margin:0 auto;">' +
        '<h2>Alice connected to Google ✓</h2>' +
        '<p>Tokens saved locally in <code>~/.alice/secrets.json</code> (mode 0600). You can close this window and return to your terminal.</p>' +
        '</body></html>',
    );
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', scopes.join(' '));
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', pkce.challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const timer = setTimeout(() => {
    rejectCode(new Error(`Timed out waiting for Google OAuth callback after ${Math.round(timeoutMs / 1000)}s.`));
  }, timeoutMs);

  try {
    opts.onAuthUrl?.(authUrl.toString());
    if (opts.openBrowser !== false) {
      openUrlInBrowser(authUrl.toString());
    }

    const code = await codePromise;

    const tokenForm = new URLSearchParams({
      client_id: clientId,
      code,
      code_verifier: pkce.verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    if (clientSecret) {
      tokenForm.set('client_secret', clientSecret);
    }

    const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenForm.toString(),
    });
    if (!tokenRes.ok) {
      const txt = await tokenRes.text().catch(() => '');
      throw new Error(`Google OAuth token exchange failed (${tokenRes.status}): ${txt}`);
    }
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tokenJson.access_token) {
      throw new Error('Google token exchange succeeded without returning access_token.');
    }

    const expiresAtMs = Date.now() + Number(tokenJson.expires_in ?? 3500) * 1000;

    // Resolve authenticated email via userinfo / Gmail profile
    let email: string | undefined;
    const profileRes = await fetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    }).catch(() => null);
    if (profileRes?.ok) {
      const pJson = (await profileRes.json()) as { email?: string };
      email = pJson.email?.trim().toLowerCase();
    }

    const refreshToken = tokenJson.refresh_token || existingSecrets.googleRefreshToken;
    saveSecrets(opts.paths, {
      googleClientId: clientId,
      ...(clientSecret ? { googleClientSecret: clientSecret } : {}),
      googleAccessToken: tokenJson.access_token,
      googleAccessTokenExpiresAt: expiresAtMs,
      ...(refreshToken ? { googleRefreshToken: refreshToken } : {}),
      ...(email ? { googleEmail: email } : {}),
      googleScopes: tokenJson.scope ? tokenJson.scope.split(/\s+/).filter(Boolean) : scopes,
    });

    const policy = loadPolicy(opts.paths);
    let enabledGmail = false;
    let enabledCalendar = false;
    if (email && !policy.profile.email) {
      policy.profile.email = email;
    }
    if (opts.enableGmail !== false) {
      policy.outreach.provider = 'gmail';
      if (email && !policy.outreach.fromEmail) {
        policy.outreach.fromEmail = email;
      }
      if (policy.profile.displayName && !policy.outreach.fromName) {
        policy.outreach.fromName = policy.profile.displayName;
      }
      enabledGmail = true;
    }
    if (opts.enableCalendar) {
      policy.calendar.provider = 'google';
      enabledCalendar = true;
    }
    savePolicy(opts.paths, policy);

    return {
      email,
      scopes: tokenJson.scope ? tokenJson.scope.split(/\s+/).filter(Boolean) : scopes,
      hasRefreshToken: Boolean(refreshToken),
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      enabledGmail,
      enabledCalendar,
    };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
