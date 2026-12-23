import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AlicePaths, AlicePolicy } from '../config.js';
import type { ApprovalItem, ApprovalQueue } from '../core/approval.js';
import { runDisclosureGate } from '../core/disclosure-gate.js';
import {
  makeDoctorResult,
  type ConnectorDoctorResult,
  type VerifiableConnector,
} from '../core/verify.js';
import { buildPublicContextBundle } from '../core/workspace.js';
import type { ExecFileLike } from './imessage.js';

const execFileAsync = promisify(execFile);

export interface WeChatMessageMatch {
  dbFile: string;
  table: string;
  sender: string;
  content: string;
  timestamp: string;
}

function sqlLike(query: string): string {
  return `'%${query.replace(/'/g, "''")}%'`;
}

/**
 * Opt-In Local WeChat Context Connector.
 *
 * Security invariants:
 * - Disabled by default (`policy.wechat.enabled = false`).
 * - Read-only search over user-owned local decrypted SQLite files (`sqlite3 -readonly -json`).
 * - Context snapshots are ALWAYS written to `workspace/private/` so raw chat logs NEVER leak to Bob.
 * - Outbound drafts are strictly human-gated (NEVER auto-sent on Alice's initiative).
 */
export class WeChatConnector implements VerifiableConnector {
  readonly name = 'wechat';
  private readonly paths: AlicePaths;
  private readonly policy: AlicePolicy;
  private readonly approvals: ApprovalQueue;
  private readonly execImpl: ExecFileLike;

  constructor(deps: {
    paths: AlicePaths;
    policy: AlicePolicy;
    approvals: ApprovalQueue;
    execImpl?: ExecFileLike;
  }) {
    this.paths = deps.paths;
    this.policy = deps.policy;
    this.approvals = deps.approvals;
    this.execImpl =
      deps.execImpl ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, {
          timeout: opts?.timeout ?? 10_000,
          maxBuffer: opts?.maxBuffer ?? 10 * 1024 * 1024,
        });
        return { stdout: String(res.stdout), stderr: String(res.stderr) };
      });
  }

  private listDbFiles(): string[] {
    const dir = this.policy.wechat.dbDir;
    if (!dir || !fs.existsSync(dir)) return [];
    const stat = fs.statSync(dir);
    if (stat.isFile() && /\.(db|sqlite|sqlite3)$/i.test(dir)) {
      return [dir];
    }
    if (!stat.isDirectory()) return [];
    const found: string[] = [];
    const skipNames = /(_fts\.db|media_\d+\.db|message_resource\.db|head_image\.db|hardlink\.db|third_app_icon\.db)$/i;
    const walk = (cur: string, depth: number) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory() && depth < 2) {
          walk(full, depth + 1);
        } else if (entry.isFile() && /\.(db|sqlite|sqlite3)$/i.test(entry.name) && !skipNames.test(entry.name)) {
          found.push(full);
        }
      }
    };
    walk(dir, 0);
    // Prioritize message_*.db files first so searches hit chat tables immediately
    return found.sort((a, b) => {
      const aMsg = /^message_\d+\.db$/i.test(path.basename(a)) ? 0 : 1;
      const bMsg = /^message_\d+\.db$/i.test(path.basename(b)) ? 0 : 1;
      return aMsg !== bMsg ? aMsg - bMsg : a.localeCompare(b);
    });
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.policy.wechat.enabled) {
      return makeDoctorResult(
        this.name,
        'disabled',
        'WeChat local context reader is disabled by default (wechat.enabled = false).',
        {},
        'Opt in by setting wechat.enabled: true and wechat.dbDir in policy.yaml.',
      );
    }

    const dbFiles = this.listDbFiles();
    if (dbFiles.length === 0) {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        `WeChat enabled, but no readable SQLite .db files found in "${this.policy.wechat.dbDir}".`,
        { dbDir: this.policy.wechat.dbDir },
      );
    }

    try {
      const { stdout } = await this.execImpl('sqlite3', [
        '-readonly',
        '-json',
        dbFiles[0],
        "SELECT name FROM sqlite_master WHERE type='table' LIMIT 10;",
      ]);
      const tables = JSON.parse(stdout || '[]') as Array<{ name: string }>;
      return makeDoctorResult(
        this.name,
        'ok',
        `Local WeChat SQLite directory readable (${dbFiles.length} db file(s), ${tables.length} table(s) probed).`,
        { dbDir: this.policy.wechat.dbDir, dbCount: dbFiles.length },
      );
    } catch (err) {
      return makeDoctorResult(
        this.name,
        'failed',
        `WeChat SQLite read check failed: ${err instanceof Error ? err.message : String(err)}`,
        { dbDir: this.policy.wechat.dbDir },
      );
    }
  }

  async searchMessages(query: string, limit = 20): Promise<WeChatMessageMatch[]> {
    if (!this.policy.wechat.enabled) {
      throw new Error('WeChat connector is disabled. Enable wechat.enabled in policy.yaml first.');
    }
    const q = query.trim();
    if (!q) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const matches: WeChatMessageMatch[] = [];

    for (const dbFile of this.listDbFiles()) {
      if (matches.length >= safeLimit) break;
      const { stdout: tablesOut } = await this.execImpl('sqlite3', [
        '-readonly',
        '-json',
        dbFile,
        "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'Msg_%' OR name LIKE 'Chat_%' OR name LIKE 'message%' OR name = 'messages');",
      ]).catch(() => ({ stdout: '[]', stderr: '' }));

      const tables = (JSON.parse(tablesOut || '[]') as Array<{ name?: string }>)
        .map((t) => t.name)
        .filter((n): n is string => Boolean(n && /^[A-Za-z0-9_]+$/.test(n)));

      for (const table of tables) {
        if (matches.length >= safeLimit) break;
        const remaining = safeLimit - matches.length;
        // Support common decrypted schemas: (message_content|content|Message) & (create_time|timestamp)
        const { stdout: colsOut } = await this.execImpl('sqlite3', [
          '-readonly',
          '-json',
          dbFile,
          `PRAGMA table_info(${table});`,
        ]).catch(() => ({ stdout: '[]', stderr: '' }));
        const cols = new Set(
          (JSON.parse(colsOut || '[]') as Array<{ name?: string }>).map((c) =>
            String(c.name ?? '').toLowerCase(),
          ),
        );

        const contentCol = ['message_content', 'content', 'message', 'text'].find((c) =>
          cols.has(c),
        );
        if (!contentCol) continue;
        const senderCol = ['real_sender_id', 'sender', 'from_user', 'talker', 'mes_local_id'].find((c) =>
          cols.has(c),
        );
        const timeCol = ['create_time', 'timestamp', 'mes_create_time', 'created_at'].find((c) =>
          cols.has(c),
        );

        const sql = `
          SELECT
            ${senderCol ? `${senderCol}` : "''"} AS sender,
            ${contentCol} AS content,
            ${timeCol ? `${timeCol}` : '0'} AS ts
          FROM ${table}
          WHERE typeof(${contentCol}) = 'text' AND ${contentCol} LIKE ${sqlLike(q)}
          ORDER BY ${timeCol ?? 'rowid'} DESC
          LIMIT ${remaining};
        `;
        const { stdout: rowsOut } = await this.execImpl('sqlite3', [
          '-readonly',
          '-json',
          dbFile,
          sql,
        ]).catch(() => ({ stdout: '[]', stderr: '' }));
        const rows = JSON.parse(rowsOut || '[]') as Array<{
          sender?: string;
          content?: string;
          ts?: number | string;
        }>;
        for (const r of rows) {
          if (!r.content) continue;
          const numTs = Number(r.ts ?? 0);
          const tsIso =
            Number.isFinite(numTs) && numTs > 1_000_000_000
              ? new Date(numTs > 1e12 ? numTs : numTs * 1000).toISOString()
              : String(r.ts ?? '');
          matches.push({
            dbFile: path.basename(dbFile),
            table,
            sender: String(r.sender ?? 'unknown'),
            content: String(r.content),
            timestamp: tsIso,
          });
        }
      }
    }

    return matches;
  }

  /**
   * Writes WeChat search findings strictly into `workspace/private/` so raw chat
   * history can never leak outward to Bob without manual redaction.
   */
  async captureContextToPrivate(query: string, slug: string): Promise<{
    savedPath: string;
    matchCount: number;
  }> {
    const matches = await this.searchMessages(query, 30);
    const safeSlug = slug.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60) || 'wechat-notes';
    const outPath = path.join(this.paths.privateDir, `wechat-${safeSlug}.md`);
    fs.mkdirSync(this.paths.privateDir, { recursive: true });
    const lines = [
      `# Private WeChat Capture: ${query}`,
      `Captured at: ${new Date().toISOString()}`,
      '> PRIVATE ZONE — Never forward verbatim to Bob or prospects without redaction.',
      '',
      ...matches.map(
        (m) => `- [${m.timestamp || 'unknown'}] (${m.table} / ${m.sender}): ${m.content.replace(/\n/g, ' ')}`,
      ),
    ];
    fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
    return { savedPath: outPath, matchCount: matches.length };
  }

  /**
   * Queues a strictly human-gated WeChat reply draft. Alice NEVER auto-sends WeChat messages.
   */
  draftHumanGatedMessage(input: {
    recipient: string;
    body: string;
    sourceFiles?: string[];
  }): ApprovalItem {
    if (!this.policy.wechat.allowHumanGatedDrafts) {
      throw new Error('WeChat drafts are disabled in policy.yaml (wechat.allowHumanGatedDrafts = false).');
    }
    const bundle = buildPublicContextBundle(this.paths);
    const sourceFiles = input.sourceFiles ?? bundle.sourceFiles;
    const disclosure = runDisclosureGate({
      text: input.body,
      destination: 'wechat',
      sourceFiles,
      paths: this.paths,
      policy: this.policy,
    });

    return this.approvals.enqueue({
      kind: 'wechat_draft',
      channel: 'wechat:manual',
      recipient: input.recipient.trim(),
      body: input.body.trim(),
      sourceFiles,
      metadata: {
        deliveryMode: 'human_paste_only',
        note: 'WeChat sending is human-gated only; Alice never auto-clicks WeChat UI.',
      },
      checks: { disclosure },
    });
  }
}
