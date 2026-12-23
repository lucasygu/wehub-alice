import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { makeDoctorResult, type ConnectorDoctorResult, type VerifiableConnector } from '../core/verify.js';

const execFileAsync = promisify(execFile);

export interface IMessageEntry {
  guid: string;
  handle: string;
  isFromMe: boolean;
  text: string;
  timestamp: string;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<ExecFileResult>;

export interface IMessageConnectorOptions {
  dbPath?: string;
  platform?: NodeJS.Platform;
  execImpl?: ExecFileLike;
}

const APPLE_EPOCH_OFFSET_SEC = 978307200; // 2001-01-01T00:00:00Z

export function appleDateToIso(raw: number | string | null | undefined): string {
  const num = Number(raw ?? 0);
  if (!Number.isFinite(num) || num <= 0) return new Date(0).toISOString();
  const secondsSince2001 = num > 1e12 ? num / 1e9 : num;
  return new Date((secondsSince2001 + APPLE_EPOCH_OFFSET_SEC) * 1000).toISOString();
}

export function extractTextFromAttributedBodyHex(hex: string | null | undefined): string {
  if (!hex || typeof hex !== 'string') return '';
  try {
    const buf = Buffer.from(hex, 'hex');
    const marker = Buffer.from('NSString');
    const idx = buf.indexOf(marker);
    if (idx === -1) return '';
    // TypedStream layout after NSString: class markers -> '+' (0x2b) -> length byte -> UTF-8 payload
    const plusIdx = buf.indexOf(0x2b, idx + marker.length);
    if (plusIdx === -1 || plusIdx + 2 >= buf.length) return '';
    let len = buf[plusIdx + 1];
    let start = plusIdx + 2;
    if (len === 0x81 && plusIdx + 3 < buf.length) {
      len = buf.readUInt16LE(plusIdx + 2);
      start = plusIdx + 4;
    }
    if (len <= 0 || start + len > buf.length) return '';
    return buf.subarray(start, start + len).toString('utf8').trim();
  } catch {
    return '';
  }
}

function sanitizeHandle(handle: string): string {
  const cleaned = handle.trim();
  if (!/^[+0-9A-Za-z@._-]{3,128}$/.test(cleaned)) {
    throw new Error(`Invalid iMessage handle: "${handle}"`);
  }
  return cleaned;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export class IMessageConnector implements VerifiableConnector {
  readonly name = 'imessage';
  private readonly dbPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly execImpl: ExecFileLike;

  constructor(opts: IMessageConnectorOptions = {}) {
    this.dbPath = opts.dbPath ?? path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
    this.platform = opts.platform ?? process.platform;
    this.execImpl =
      opts.execImpl ??
      (async (file, args, options) => {
        const res = await execFileAsync(file, args, {
          timeout: options?.timeout ?? 10_000,
          maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
        });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (this.platform !== 'darwin') {
      return makeDoctorResult(
        this.name,
        'disabled',
        `macOS Messages.app bridge is only available on macOS (detected ${this.platform}); use Email rail for Bob.`,
        { platform: this.platform },
        'Set bob.defaultRail: email in policy.yaml on Linux/Windows.',
      );
    }

    if (!fs.existsSync(this.dbPath)) {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        `Messages database not found at ${this.dbPath}.`,
        { dbPath: this.dbPath },
        'Open Messages.app and sign in to iMessage, or switch bob.defaultRail to email.',
      );
    }

    try {
      const { stdout } = await this.execImpl('sqlite3', [
        '-readonly',
        '-json',
        this.dbPath,
        'SELECT COUNT(*) AS messageCount FROM message;',
      ]);
      const rows = JSON.parse(stdout || '[]') as Array<{ messageCount?: number }>;
      const count = rows[0]?.messageCount ?? 0;

      // Also verify Messages.app Automation (write/send readiness) via safe read-only probe
      let automationReady = false;
      let automationError: string | undefined;
      try {
        const probe = await this.execImpl(
          'osascript',
          ['-e', 'tell application "Messages" to get count of accounts'],
          { timeout: 5_000 },
        );
        const acctCount = Number(probe.stdout.trim());
        automationReady = Number.isFinite(acctCount) && acctCount >= 0;
      } catch (autoErr) {
        automationError = autoErr instanceof Error ? autoErr.message : String(autoErr);
      }

      if (!automationReady && automationError) {
        return makeDoctorResult(
          this.name,
          'ok',
          `macOS Messages database readable (${count} messages indexed), but Messages.app Automation probe failed (${automationError.slice(0, 120)}).`,
          { dbPath: this.dbPath, messageCount: count, automationReady: false, automationError },
          'Grant Automation permission for Messages.app in System Settings -> Privacy & Security -> Automation so Alice can send approved iMessages.',
        );
      }

      return makeDoctorResult(
        this.name,
        'ok',
        `macOS Messages database readable (${count} messages indexed) & Messages.app Automation ready.`,
        { dbPath: this.dbPath, messageCount: count, automationReady: true },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return makeDoctorResult(
        this.name,
        'failed',
        `Cannot read ${this.dbPath}: ${msg}`,
        { dbPath: this.dbPath },
        'Grant Full Disk Access to your terminal/agent in System Settings -> Privacy & Security -> Full Disk Access.',
      );
    }
  }

  async readRecentWithHandle(handle: string, limit = 25): Promise<IMessageEntry[]> {
    const safeHandle = sanitizeHandle(handle);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    if (!fs.existsSync(this.dbPath)) {
      return [];
    }

    // Match exact handle or digits-only suffix for E.164 normalization
    const digits = safeHandle.replace(/\D/g, '');
    const whereClause =
      digits.length >= 10
        ? `(h.id = ${sqlString(safeHandle)} OR h.id LIKE ${sqlString('%' + digits.slice(-10))})`
        : `h.id = ${sqlString(safeHandle)}`;

    const sql = `
      SELECT
        m.guid AS guid,
        h.id AS handle,
        m.is_from_me AS isFromMe,
        m.text AS text,
        CASE WHEN (m.text IS NULL OR TRIM(m.text) = '') THEN hex(m.attributedBody) ELSE NULL END AS attributedHex,
        m.date AS rawDate
      FROM message m
      JOIN handle h ON m.handle_id = h.ROWID
      WHERE ${whereClause}
        AND COALESCE(m.associated_message_type, 0) = 0
        AND (
          (m.text IS NOT NULL AND TRIM(m.text) != '')
          OR m.attributedBody IS NOT NULL
        )
      ORDER BY m.date DESC
      LIMIT ${safeLimit};
    `;

    const { stdout } = await this.execImpl('sqlite3', ['-readonly', '-json', this.dbPath, sql]);
    if (!stdout.trim()) return [];
    const rows = JSON.parse(stdout) as Array<{
      guid?: string;
      handle?: string;
      isFromMe?: number;
      text?: string | null;
      attributedHex?: string | null;
      rawDate?: number;
    }>;

    return rows
      .map((r) => {
        const directText = typeof r.text === 'string' ? r.text.trim() : '';
        const text = directText || extractTextFromAttributedBodyHex(r.attributedHex);
        return {
          guid: String(r.guid ?? ''),
          handle: String(r.handle ?? safeHandle),
          isFromMe: Boolean(r.isFromMe),
          text,
          timestamp: appleDateToIso(r.rawDate),
        };
      })
      .filter((r) => r.guid && r.text)
      .reverse();
  }

  /**
   * Sends a message through macOS Messages.app using argv parameters (never script interpolation).
   * Callers MUST verify human approval via ApprovalQueue before invoking send().
   */
  async send(handle: string, text: string): Promise<{ sent: boolean; handle: string; sentAt: string }> {
    if (this.platform !== 'darwin') {
      throw new Error(`iMessage send requires macOS (current platform: ${this.platform})`);
    }
    const safeHandle = sanitizeHandle(handle);
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Cannot send an empty iMessage.');
    }

    const script = [
      'on run argv',
      '  set targetHandle to item 1 of argv',
      '  set msgBody to item 2 of argv',
      '  tell application "Messages"',
      '    try',
      '      set targetService to 1st account whose service type = iMessage',
      '      set targetParticipant to participant targetHandle of targetService',
      '      send msgBody to targetParticipant',
      '    on error',
      '      set targetChat to 1st chat whose id contains targetHandle',
      '      send msgBody to targetChat',
      '    end try',
      '  end tell',
      'end run',
    ].join('\n');

    await this.execImpl('osascript', ['-e', script, '--', safeHandle, trimmed], {
      timeout: 15_000,
    });

    return {
      sent: true,
      handle: safeHandle,
      sentAt: new Date().toISOString(),
    };
  }
}
