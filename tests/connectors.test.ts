import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { BobBridge } from '../src/connectors/bob-bridge.js';
import { CalendarConnector, computeFreeSlots } from '../src/connectors/calendar.js';
import { IMessageConnector } from '../src/connectors/imessage.js';
import { LinkedInConnector, isInQuietHours } from '../src/connectors/linkedin.js';
import { WeChatConnector } from '../src/connectors/wechat.js';
import { ApprovalQueue } from '../src/core/approval.js';
import { openLedgers } from '../src/core/ledger.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Calendar ("Jarvis"), LinkedIn Rate-Limiter, and Opt-In WeChat Connectors', () => {
  it('proposes non-overlapping working-hour slots and formats Jarvis snippet', async () => {
    const dir = makeTempDir('alice-cal-');
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    const policy = defaultPolicy();
    policy.profile.timezone = 'UTC';
    policy.calendar.bookingUrl = 'https://cal.com/lucas/30min';
    const ledgers = openLedgers(paths);

    // Monday 2026-12-21T07:00:00Z -> next working slots start >= 09:00Z
    const mondayMorning = new Date('2026-12-21T07:00:00Z');
    const slots = computeFreeSlots({
      busy: [{ startIso: '2026-12-21T09:00:00Z', endIso: '2026-12-21T10:30:00Z' }],
      policy,
      from: mondayMorning,
      daysAhead: 3,
      count: 3,
    });

    expect(slots).toHaveLength(3);
    // First slot must avoid 09:00–10:30 + 15min buffer -> >= 11:00Z
    expect(new Date(slots[0].startIso).getUTCHours()).toBeGreaterThanOrEqual(11);

    const calendar = new CalendarConnector({ policy, secrets: {}, ledgers });
    const proposed = await calendar.proposeSlots({ from: mondayMorning, count: 2 });
    expect(proposed.slots).toHaveLength(2);
    expect(proposed.snippet).toContain('https://cal.com/lucas/30min');

    const mtg = calendar.recordMeeting({
      title: 'NorthStar x Acme DC Intro',
      attendeeEmail: 'alex@acmedc.example',
      startIso: proposed.slots[0].startIso,
      endIso: proposed.slots[0].endIso,
    });
    expect(mtg.status).toBe('confirmed');
    expect(ledgers.meetings.readAll()).toHaveLength(1);
  });

  it('enforces LinkedIn quiet hours, 300-char connect note cap, daily caps, and human approval', async () => {
    const dir = makeTempDir('alice-li-');
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    const policy = defaultPolicy();
    policy.profile.timezone = 'UTC';
    policy.linkedin.enabled = true;
    policy.linkedin.maxDailyMessages = 1;
    policy.linkedin.quietHoursStart = 22;
    policy.linkedin.quietHoursEnd = 7;

    expect(isInQuietHours(23, 22, 7)).toBe(true);
    expect(isInQuietHours(3, 22, 7)).toBe(true);
    expect(isInQuietHours(14, 22, 7)).toBe(false);

    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const li = new LinkedInConnector({ paths, policy, secrets: {}, approvals, ledgers });

    const lateNight = new Date('2026-12-21T23:30:00Z');
    const midday = new Date('2026-12-21T14:00:00Z');

    // Blocked during quiet hours
    expect(() =>
      li.draftAction({
        action: 'dm',
        targetUrl: 'https://www.linkedin.com/in/alex',
        body: 'Hi Alex, saw your DC power buildout.',
        now: lateNight,
      }),
    ).toThrow(/quiet-hours/);

    // Blocked if connection note > 300 chars
    expect(() =>
      li.draftAction({
        action: 'connect_note',
        targetUrl: 'https://www.linkedin.com/in/alex',
        body: 'A'.repeat(305),
        now: midday,
      }),
    ).toThrow(/300 characters/);

    // Allowed midday -> approve -> execute -> 2nd DM same day hits daily cap (1/1)
    const draft = li.draftAction({
      action: 'dm',
      targetUrl: 'https://www.linkedin.com/in/alex',
      body: 'Hi Alex, would love to connect regarding 2028 North America power slots.',
      now: midday,
    });
    approvals.approve(draft.id, 'lucas', midday);
    const exec = await li.executeApproved(draft.id, midday);
    expect(exec.mode).toBe('human_copy_paste');

    const laterSameDay = new Date('2026-12-21T16:00:00Z');
    expect(() =>
      li.draftAction({
        action: 'dm',
        targetUrl: 'https://www.linkedin.com/in/jordan',
        body: 'Hi Jordan!',
        now: laterSameDay,
      }),
    ).toThrow(/daily cap/);
  });

  it('keeps WeChat disabled by default, searches local SQLite when opted in, and traps captures in private/', async () => {
    const dir = makeTempDir('alice-wc-');
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    // Create a realistic local decrypted SQLite DB
    const dbDir = path.join(dir, 'wechat-dbs');
    fs.mkdirSync(dbDir, { recursive: true });
    const dbFile = path.join(dbDir, 'message_0.db');
    execFileSync('sqlite3', [
      dbFile,
      `
      CREATE TABLE Chat_gpu_group (sender TEXT, content TEXT, create_time INTEGER);
      INSERT INTO Chat_gpu_group VALUES
        ('zelin', 'We have 64x H200 nodes available in Hong Kong Q1 2027', 1797800000),
        ('sky', 'Let us verify supplier credentials first', 1797800100);
      `,
    ]);

    const policy = defaultPolicy();
    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);

    // Disabled by default
    const wcOff = new WeChatConnector({ paths, policy, approvals });
    expect((await wcOff.doctor()).state).toBe('disabled');
    await expect(wcOff.searchMessages('H200')).rejects.toThrow(/disabled/);

    // Opt in
    policy.wechat.enabled = true;
    policy.wechat.dbDir = dbDir;
    const wc = new WeChatConnector({ paths, policy, approvals });
    const doc = await wc.doctor();
    expect(doc.state).toBe('ok');

    const matches = await wc.searchMessages('H200');
    expect(matches).toHaveLength(1);
    expect(matches[0].sender).toBe('zelin');

    // Capture writes strictly into private/ — and BobBridge hard-blocks passing that file to Bob!
    const captured = await wc.captureContextToPrivate('H200', 'hk-nodes');
    expect(captured.savedPath.startsWith(paths.privateDir)).toBe(true);
    expect(fs.existsSync(captured.savedPath)).toBe(true);

    const bobBridge = new BobBridge({
      paths,
      policy,
      approvals,
      ledgers,
      imessage: new IMessageConnector({ platform: 'darwin' }),
    });
    expect(() =>
      bobBridge.draftMessage({
        text: 'Forwarding raw chat notes',
        sourceFiles: [captured.savedPath],
      }),
    ).toThrow(/Disclosure gate blocked/);

    // Human-gated draft passes when sourced from public/
    const wcDraft = wc.draftHumanGatedMessage({
      recipient: 'Zelin',
      body: 'Could you share the delivery window and authorization docs?',
    });
    expect(wcDraft.kind).toBe('wechat_draft');
    expect(wcDraft.metadata.deliveryMode).toBe('human_paste_only');
  });
});
