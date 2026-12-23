import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { BobBridge } from '../src/connectors/bob-bridge.js';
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
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER, is_from_me INTEGER, text TEXT, attributedBody BLOB, date INTEGER);
    INSERT INTO handle (ROWID, id) VALUES (1, '+14155947399');
    INSERT INTO message (guid, handle_id, is_from_me, text, attributedBody, date) VALUES
      ('guid-1', 1, 1, 'Hey Bob, we have 50MW gas power capacity for 2028.', NULL, ${nowAppleNs - 60_000_000_000}),
      ('guid-2', 1, 0, 'Got it! I found a potential match (North America DC developer). Interested in an intro via double opt-in?', NULL, ${nowAppleNs});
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
  it('reads real SQLite chat.db, syncs replies & detects Bob pitches, and sends only after approval', async () => {
    const dbPath = createMockMessagesDb();
    const wsDir = path.join(path.dirname(dbPath), 'workspace');
    const paths = resolveAlicePaths(wsDir);
    initWorkspace(paths);

    const policy = defaultPolicy();
    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const osascriptCalls: string[][] = [];

    const execImpl: ExecFileLike = async (file, args) => {
      if (file === 'osascript') {
        osascriptCalls.push(args);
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
    expect(doc.evidence.messageCount).toBe(2);

    const bobBridge = new BobBridge({
      paths,
      policy,
      approvals,
      ledgers,
      imessage,
    });

    // 1. Sync Bob replies from real SQLite chat.db
    const firstSync = await bobBridge.syncReplies();
    expect(firstSync.newMessages).toHaveLength(2);
    expect(firstSync.pitchesDetected).toHaveLength(1);
    expect(firstSync.pitchesDetected[0].text).toContain('double opt-in');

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

    // 3. Clean draft queues pending approval without sending
    const draft = bobBridge.draftMessage({
      text: 'Yes, please go ahead with the double opt-in intro!',
    });
    expect(draft.status).toBe('pending');
    expect(osascriptCalls).toHaveLength(0);

    // Refuses execution prior to approval
    await expect(bobBridge.executeApproved(draft.id)).rejects.toThrow(/unapproved/);

    // 4. Approve -> sends via safe argv osascript & logs to bob-threads ledger
    approvals.approve(draft.id, 'lucas');
    const sent = await bobBridge.executeApproved(draft.id);
    expect(sent.approval.status).toBe('executed');
    expect(sent.record.direction).toBe('outbound');
    expect(osascriptCalls).toHaveLength(1);
    expect(osascriptCalls[0]).toContain('+14155947399');
    expect(osascriptCalls[0]).toContain('Yes, please go ahead with the double opt-in intro!');

    // 5. attributedBody hex decoder handles modern macOS Messages payloads when text column is NULL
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
