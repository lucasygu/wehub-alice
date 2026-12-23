import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { initWorkspace } from '../src/core/workspace.js';
import { CronScheduler, matchesCronExpression } from '../src/daemon/cron.js';
import { buildLaunchdPlist } from '../src/daemon/launchd.js';
import { createAliceRuntime } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Local Loopback Daemon, 5-Field Cron Scheduler & Launchd Generator', () => {
  it('matches 5-field cron expressions accurately and logs run receipts once per minute', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-cron-'));
    tempDirs.push(dir);
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    // Monday 2026-12-21 09:30 UTC
    const mon0930 = new Date('2026-12-21T09:30:00Z');
    const sun0930 = new Date('2026-12-20T09:30:00Z');
    expect(matchesCronExpression('30 9 * * 1-5', mon0930, 'UTC')).toBe(true);
    expect(matchesCronExpression('30 9 * * 1-5', sun0930, 'UTC')).toBe(false);
    expect(matchesCronExpression('*/2 * * * *', mon0930, 'UTC')).toBe(true);
    expect(matchesCronExpression('*/7 * * * *', mon0930, 'UTC')).toBe(false);

    const policy = defaultPolicy();
    policy.profile.timezone = 'UTC';
    const rt = createAliceRuntime({
      workspaceDir: paths.rootDir,
      policyOverride: policy,
      imessagePlatform: 'linux', // Avoid hitting real host chat.db in test
    });

    const cron = new CronScheduler({
      policy,
      ledgers: rt.ledgers,
      handlers: {
        bob_sync: async () => 'bob synced ok',
        email_reply_sync: async () => 'email synced ok',
        morning_digest: async () => 'digest ok',
      },
    });

    const ranFirst = await cron.tick(mon0930);
    expect(ranFirst.map((r) => r.jobId).sort()).toEqual([
      'bob-reply-watch',
      'morning-digest',
      'outreach-reply-sync',
    ]);

    // Same minute does not double-fire
    const ranAgain = await cron.tick(new Date('2026-12-21T09:30:45Z'));
    expect(ranAgain).toHaveLength(0);

    expect(rt.ledgers.cronRuns.readAll()).toHaveLength(3);
  });

  it('serves /health, HTML console, approval API, doctor, and Lark callback on 127.0.0.1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-daemon-'));
    tempDirs.push(dir);
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    const sentBob: string[] = [];
    const rt = createAliceRuntime({
      workspaceDir: paths.rootDir,
      imessagePlatform: 'darwin',
      execImpl: async (file, args) => {
        if (file === 'osascript') sentBob.push(args[args.length - 1]);
        return { stdout: '[]', stderr: '' };
      },
    });

    const draft = rt.bobBridge.draftMessage({
      text: 'Checking North America 2028 power slots via daemon test.',
    });

    const server = rt.createDaemonServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        zeroBobBackendCoupling: boolean;
        pendingApprovals: number;
      };
      expect(health.ok).toBe(true);
      expect(health.zeroBobBackendCoupling).toBe(true);
      expect(health.pendingApprovals).toBe(1);

      const uiHtml = await (await fetch(`${base}/`)).text();
      expect(uiHtml).toContain('Alice Local Console');
      expect(uiHtml).toContain(draft.id);

      // Approve via local API -> executes Bob message
      const appRes = await fetch(`${base}/api/approvals/${draft.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: 'test_ui' }),
      });
      const appJson = (await appRes.json()) as { ok: boolean; status: string };
      expect(appJson.ok).toBe(true);
      expect(appJson.status).toBe('executed');
      expect(sentBob).toEqual(['Checking North America 2028 power slots via daemon test.']);

      // Doctor endpoint returns all connectors
      const docJson = (await (await fetch(`${base}/api/doctor`)).json()) as {
        ok: boolean;
        checks: Array<{ connector: string }>;
      };
      expect(docJson.ok).toBe(true);
      expect(docJson.checks.length).toBeGreaterThanOrEqual(8);

      // Lark URL verification challenge works
      const larkChallenge = (await (
        await fetch(`${base}/webhooks/lark`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challenge: 'hello_lark_123' }),
        })
      ).json()) as { challenge: string };
      expect(larkChallenge.challenge).toBe('hello_lark_123');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Launchd plist builds valid XML
    const plist = buildLaunchdPlist({ aliceBinPath: '/usr/local/bin/alice', paths });
    expect(plist).toContain('ai.wehub.alice.daemon');
    expect(plist).toContain(paths.rootDir);
  });
});
