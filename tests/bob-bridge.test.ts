import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { BobBridge, coalesceBobTurns, detectBobPitch } from '../src/connectors/bob-bridge.js';
import {
  IMessageConnector,
  extractTextFromAttributedBodyHex,
  type ExecFileLike,
} from '../src/connectors/imessage.js';
import { ApprovalQueue } from '../src/core/approval.js';
import { openLedgers } from '../src/core/ledger.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function createMockMessagesDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-imsg-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'chat.db');
  const nowAppleNs = Math.floor((Date.now() / 1000 - 978307200) * 1e9);

  const sql = `
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER, is_from_me INTEGER, text TEXT, attributedBody BLOB, associated_message_type INTEGER DEFAULT 0, date INTEGER);
    INSERT INTO handle (ROWID, id) VALUES (1, '+14155947399');
    INSERT INTO message (guid, handle_id, is_from_me, text, attributedBody, associated_message_type, date) VALUES
      ('guid-1', 1, 1, 'Hey Bob, we have 50MW gas power capacity for 2028.', NULL, 0, ${nowAppleNs - 60_000_000_000}),
      ('guid-tapback', 1, 0, 'Liked "Hey Bob..."', NULL, 2000, ${nowAppleNs - 30_000_000_000}),
      ('guid-2', 1, 0, 'Got it! I found a verified potential match (North America DC developer).', NULL, 0, ${nowAppleNs - 2_000_000_000}),
      ('guid-3', 1, 0, 'Reply YES — Direct intro (free) or Reply DESK — WeHub Managed Desk (1% only if closed).', NULL, 0, ${nowAppleNs});
  `;
  execFileSync('sqlite3', [dbPath, sql]);
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Mode 1 Bob Bridge + Real SQLite macOS Messages Reader', () => {
  it('reads real SQLite chat.db, ignores Tapbacks, coalesces multi-bubble turns, deduplicates outbound sends, and sends only after approval', async () => {
    const dbPath = createMockMessagesDb();
    const wsDir = path.join(path.dirname(dbPath), 'workspace');
    const paths = resolveAlicePaths(wsDir);
    initWorkspace(paths);

    const policy = defaultPolicy();
    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const sendCalls: string[][] = [];

    const execImpl: ExecFileLike = async (file, args) => {
      if (file === 'osascript') {
        if (args.some((a) => a.includes('count of accounts'))) {
          return { stdout: '3\n', stderr: '' };
        }
        sendCalls.push(args);
        return { stdout: '', stderr: '' };
      }
      const stdout = execFileSync(file, args, { encoding: 'utf8' });
      return { stdout, stderr: '' };
    };

    const imessage = new IMessageConnector({
      dbPath,
      platform: 'darwin',
      execImpl,
    });

    const doc = await imessage.doctor();
    expect(doc.state).toBe('ok');
    expect(doc.evidence.messageCount).toBe(4);
    expect(doc.evidence.automationReady).toBe(true);

    const bobBridge = new BobBridge({
      paths,
      policy,
      approvals,
      ledgers,
      imessage,
    });

    // 1. Sync Bob replies (Tapback ignored; 3 real rows synced; both bubbles detect pitch)
    const firstSync = await bobBridge.syncReplies();
    expect(firstSync.newMessages).toHaveLength(3);
    expect(firstSync.newMessages.some((m) => m.externalId === 'guid-tapback')).toBe(false);
    expect(firstSync.pitchesDetected.length).toBeGreaterThanOrEqual(1);

    // Coalescing collapses Bob's 2 rapid bubbles into 1 clean turn
    const status = bobBridge.getStatus();
    expect(status.recentTurns).toHaveLength(2);
    expect(status.recentTurns[1].bubbleCount).toBe(2);
    expect(status.pendingPitches).toHaveLength(1);

    // Second sync deduplicates cleanly
    const secondSync = await bobBridge.syncReplies();
    expect(secondSync.newMessages).toHaveLength(0);

    // 2. Private-zone source file is hard-blocked
    expect(() =>
      bobBridge.draftMessage({
        text: 'Yes, please introduce us.',
        sourceFiles: ['private/crm.md'],
      }),
    ).toThrow(/Disclosure gate blocked/);

    // 3. Two-tier pitch reply drafts cleanly & stays pending
    const draft = bobBridge.draftPitchReply({ choice: 'direct' });
    expect(draft.status).toBe('pending');
    expect(draft.body).toContain('YES');
    expect(sendCalls).toHaveLength(0);

    // Refuses execution prior to approval
    await expect(bobBridge.executeApproved(draft.id)).rejects.toThrow(/unapproved/);

    // 4. Approve -> sends via safe argv osascript & logs to bob-threads ledger
    approvals.approve(draft.id, 'lucas');
    const sent = await bobBridge.executeApproved(draft.id);
    expect(sent.approval.status).toBe('executed');
    expect(sent.record.direction).toBe('outbound');
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toContain('+14155947399');

    // Simulate macOS chat.db recording the same outbound message with a native UUID -> syncReplies MUST NOT duplicate it!
    const afterNs = Math.floor((Date.now() / 1000 - 978307200) * 1e9) + 1_000_000_000;
    execFileSync('sqlite3', [
      dbPath,
      `INSERT INTO message (guid, handle_id, is_from_me, text, attributedBody, associated_message_type, date) VALUES ('native-uuid-echo', 1, 1, '${draft.body.replace(/'/g, "''")}', NULL, 0, ${afterNs});`,
    ]);
    const echoSync = await bobBridge.syncReplies();
    expect(echoSync.newMessages).toHaveLength(0);

    // Out-of-order older history rows still sort chronologically in getHistory()
    ledgers.bobThreads.append({
      id: 'bob_old',
      direction: 'inbound',
      rail: 'imessage',
      externalId: 'guid-very-old',
      sender: 'Bob',
      text: 'Very old welcome message',
      timestamp: '2026-01-01T00:00:00.000Z',
      syncedAt: new Date().toISOString(),
    });
    const hist = bobBridge.getHistory(10);
    expect(hist[0].externalId).toBe('guid-very-old');
    expect(hist[hist.length - 1].direction).toBe('outbound');

    // 5. Two-tier pitch detection & turn coalescing helpers
    expect(detectBobPitch('Reply DESK — WeHub Managed Desk (1% only if closed)')).toBe(true);
    expect(coalesceBobTurns(hist).length).toBeLessThan(hist.length);

    // 6. attributedBody hex decoder handles modern macOS Messages payloads when text column is NULL
    const payload = Buffer.from('Hello from attributedBody!', 'utf8');
    const syntheticBlob = Buffer.concat([
      Buffer.from([0x04, 0x0b]),
      Buffer.from('NSString'),
      Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b, payload.length]),
      payload,
      Buffer.from([0x86, 0x84]),
    ]);
    expect(extractTextFromAttributedBodyHex(syntheticBlob.toString('hex'))).toBe(
      'Hello from attributedBody!',
    );
  });
});
