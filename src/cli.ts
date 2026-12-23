import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGoogleOAuthLogin } from './auth/google.js';
import { authCalcom, authLark, authSmtp, getAuthStatus } from './auth/providers.js';
import { runAliceSetup } from './auth/setup.js';
import { resolveAlicePaths, saveSecrets, type AliceSecrets } from './config.js';
import type { LinkedInActionType } from './connectors/linkedin.js';
import { materializeById, type TargetRecord } from './core/ledger.js';
import { buildPublicContextBundle, initWorkspace } from './core/workspace.js';
import { writeLaunchdPlist } from './daemon/launchd.js';
import { createAliceRuntime } from './index.js';

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    const val: string | boolean = hasValue ? next : true;
    if (hasValue) i++;

    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = val;
    } else if (Array.isArray(existing)) {
      existing.push(String(val));
    } else {
      flags[key] = [String(existing), String(val)];
    }
  }
  return { positional, flags };
}

function flagStr(flags: ParsedArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

function flagList(flags: ParsedArgs['flags'], key: string): string[] {
  const v = flags[key];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v;
  return [];
}

function flagBool(flags: ParsedArgs['flags'], key: string): boolean {
  return Boolean(flags[key]);
}

function printOutput(data: unknown, asJson: boolean, humanPrinter?: () => void): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (humanPrinter) {
    humanPrinter();
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

function printHelp(): void {
  console.log(`Alice — Local Open-Source Personal Assistant & Bob Bridge (Zero Backend Coupling)

Usage: alice <command> [subcommand] [options]

Global options:
  --workspace <dir>   Override workspace directory (default: ~/.alice/workspace or $ALICE_WORKSPACE)
  --json              Emit machine-readable JSON (for Claude Code / Codex / Cursor / Hermes)

Commands:
  init [--force]                                        Initialize two-zone workspace (public/ vs private/)
  setup [--non-interactive --name ... --email ...]      Self-contained onboarding wizard (profile + auth + rails)
  auth status                                           Show redacted status of all locally managed tokens
  auth google [--credentials <json>] [--enable-calendar] Self-contained Google OAuth (Gmail + Calendar auto-refresh)
  auth smtp [--preset gmail|outlook|lark] --user ... --pass ...
  auth calcom --api-key <key>|--stdin [--event-type-id <id>]
  auth lark --app-id <id> --app-secret <sec>|--stdin [--domain lark|feishu]
  doctor [connector] [--self-test]                      Verify connector readiness with concrete evidence
  bob context                                           Dump outward-safe public/ context bundle (private/ excluded)
  bob draft --text "..." [--rail imessage|email]        Draft a Disclosure-Gated message to Bob
  bob sync [--limit 25]                                 Sync visible Bob replies into ledger/bob-threads.jsonl
  bob history [--limit 20]                              Show synced Bob thread history
  outreach add-target --company ... --contact ...       Add a prospect to ledger/targets.jsonl
  outreach targets                                      List targets
  outreach draft --to ... --subject ... --body ...      Draft cold email (NDA + Fact-Source + Dedupe gated)
  outreach sync                                         Poll prospect replies into ledger/outreach.jsonl
  outreach list                                         Show outreach ledger
  calendar slots [--days 7] [--count 3]                 Propose free "Jarvis" meeting slots + booking snippet
  calendar record --title ... --email ... --start ... --end ...
  linkedin status                                       Check LinkedIn daily caps & quiet-hours guard
  linkedin draft --action connect_note|dm|post --target <url> --text "..."
  wechat search --query "..." [--limit 20]              Read-only search of opt-in local WeChat SQLite DBs
  wechat capture --query "..." --slug "..."             Capture WeChat context strictly into private/
  wechat draft --to "..." --text "..."                  Queue strictly human-gated WeChat draft
  approvals [--status pending|approved|executed|rejected]
  approve <ap_id> [--actor "..."]                       Approve and execute an outbound action
  reject <ap_id> [--reason "..."]                       Cancel a pending outbound action
  secret set <key> <value|--stdin>                      Store a local credential in 0600 secrets.json
  daemon start [--host 127.0.0.1] [--port 4242]         Start local loopback console + cron + Mode 2 gateway
  daemon install-plist [--out <path>]                   Generate optional macOS LaunchAgent plist
  install-skill [--target claude|codex|cursor|gemini|agents|all]  Install Alice SKILL.md into your AI harness(es)`);
}

export async function runCli(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  const sub = positional[1];
  const asJson = flagBool(flags, 'json');
  const workspaceDir = flagStr(flags, 'workspace');

  if (!cmd || cmd === 'help' || flagBool(flags, 'help')) {
    printHelp();
    return;
  }

  if (cmd === 'init') {
    const paths = resolveAlicePaths(workspaceDir);
    const res = initWorkspace(paths, { force: flagBool(flags, 'force') });
    printOutput(res, asJson, () => {
      console.log(`Initialized Alice workspace at ${res.rootDir}`);
      console.log(`Created (${res.created.length}):`, res.created.join(', ') || '(none)');
      if (res.skipped.length) console.log(`Kept existing (${res.skipped.length})`);
    });
    return;
  }

  if (cmd === 'setup') {
    const paths = resolveAlicePaths(workspaceDir);
    const nonInteractive = flagBool(flags, 'non-interactive');
    const railFlag = flagStr(flags, 'bob-rail');
    const res = await runAliceSetup({
      paths,
      nonInteractive,
      displayName: flagStr(flags, 'name'),
      role: flagStr(flags, 'role'),
      company: flagStr(flags, 'company'),
      email: flagStr(flags, 'email'),
      timezone: flagStr(flags, 'timezone'),
      bobRail: railFlag === 'email' ? 'email' : railFlag === 'imessage' ? 'imessage' : undefined,
      enableLinkedin: flags['enable-linkedin'] !== undefined ? flagBool(flags, 'enable-linkedin') : undefined,
      wechatDbDir: flagStr(flags, 'wechat-db-dir'),
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    }
    return;
  }

  if (cmd === 'auth') {
    const paths = resolveAlicePaths(workspaceDir);
    initWorkspace(paths);

    if (!sub || sub === 'status') {
      const status = getAuthStatus(paths);
      printOutput({ ok: true, ...status }, asJson);
      return;
    }

    if (sub === 'google') {
      const res = await runGoogleOAuthLogin({
        paths,
        credentialsFile: flagStr(flags, 'credentials'),
        clientId: flagStr(flags, 'client-id'),
        clientSecret: flagStr(flags, 'client-secret'),
        enableGmail: !flagBool(flags, 'no-gmail'),
        enableCalendar: flagBool(flags, 'enable-calendar'),
        openBrowser: !flagBool(flags, 'no-open'),
        onAuthUrl: (url) => {
          if (!asJson) {
            console.log(`Open this URL to sign in with Google:\n${url}\n`);
          }
        },
      });
      printOutput({ ok: true, provider: 'google', ...res }, asJson, () => {
        console.log(
          `Connected Google (${res.email ?? 'account'}) — refresh token saved: ${res.hasRefreshToken}, Gmail: ${res.enabledGmail}, Calendar: ${res.enabledCalendar}`,
        );
      });
      return;
    }

    if (sub === 'calcom') {
      let apiKey = flagStr(flags, 'api-key') ?? positional[2];
      if (flagBool(flags, 'stdin') || !apiKey) {
        apiKey = fs.readFileSync(0, 'utf8').trim();
      }
      const res = await authCalcom({
        paths,
        apiKey,
        eventTypeId: flagStr(flags, 'event-type-id'),
      });
      printOutput({ ok: true, provider: 'calcom', ...res }, asJson, () => {
        console.log(
          `Connected Cal.com (${res.username ?? 'ok'}) — bookingUrl: ${res.bookingUrl ?? 'n/a'}, eventTypeId: ${res.eventTypeId ?? 'n/a'}`,
        );
      });
      return;
    }

    if (sub === 'smtp') {
      const user = flagStr(flags, 'user') ?? '';
      let pass = flagStr(flags, 'pass') ?? '';
      if (flagBool(flags, 'stdin') || !pass) {
        pass = fs.readFileSync(0, 'utf8').trim();
      }
      const portStr = flagStr(flags, 'port');
      const res = await authSmtp({
        paths,
        preset: flagStr(flags, 'preset'),
        host: flagStr(flags, 'host'),
        port: portStr ? Number(portStr) : undefined,
        secure: flags.secure !== undefined ? flagBool(flags, 'secure') : undefined,
        user,
        pass,
        fromEmail: flagStr(flags, 'from-email'),
        fromName: flagStr(flags, 'from-name'),
        skipVerify: flagBool(flags, 'skip-verify'),
      });
      printOutput({ ok: true, provider: 'smtp', ...res }, asJson, () => {
        console.log(`Saved SMTP (${res.host}:${res.port} as ${res.user}, verified=${res.verified}).`);
      });
      return;
    }

    if (sub === 'lark') {
      const appId = flagStr(flags, 'app-id') ?? '';
      let appSecret = flagStr(flags, 'app-secret') ?? '';
      if (flagBool(flags, 'stdin') || !appSecret) {
        appSecret = fs.readFileSync(0, 'utf8').trim();
      }
      const domain = flagStr(flags, 'domain') === 'feishu' ? 'feishu' : 'lark';
      const res = await authLark({
        paths,
        appId,
        appSecret,
        domain,
        chatId: flagStr(flags, 'chat-id'),
        userAccessToken: flagStr(flags, 'user-token'),
        userRefreshToken: flagStr(flags, 'user-refresh-token'),
        enableGateway: flagBool(flags, 'enable-gateway'),
        enableMail: flagBool(flags, 'enable-mail'),
      });
      printOutput({ ok: true, provider: 'lark', ...res }, asJson, () => {
        console.log(`Connected Lark (${res.domain}, appId=${res.appId}, tenantTokenVerified=${res.tenantTokenVerified}).`);
      });
      return;
    }

    throw new Error('Usage: alice auth <status|google|smtp|calcom|lark>');
  }

  if (cmd === 'install-skill') {
    const target = (flagStr(flags, 'target') ?? 'all').toLowerCase();
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const skillSource = path.resolve(currentDir, '../SKILL.md');
    if (!fs.existsSync(skillSource)) {
      throw new Error(`SKILL.md not found at ${skillSource}`);
    }
    const home = os.homedir();
    const map: Record<string, string> = {
      claude: path.join(home, '.claude', 'skills', 'alice', 'SKILL.md'),
      codex: path.join(home, '.codex', 'skills', 'alice', 'SKILL.md'),
      cursor: path.join(home, '.cursor', 'skills', 'alice', 'SKILL.md'),
      gemini: path.join(home, '.gemini', 'config', 'skills', 'alice', 'SKILL.md'),
      agents: path.join(home, '.agents', 'skills', 'alice', 'SKILL.md'),
    };
    const targets = target === 'all' ? Object.keys(map) : [target];
    const installed: string[] = [];
    for (const t of targets) {
      const dest = map[t];
      if (!dest) {
        throw new Error(`Unknown install-skill target "${t}". Use claude, codex, cursor, gemini, agents, or all.`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(skillSource, dest);
      installed.push(dest);
    }
    printOutput({ ok: true, source: skillSource, installed }, asJson, () => {
      console.log(`Installed Alice SKILL.md to:\n- ${installed.join('\n- ')}`);
    });
    return;
  }

  if (cmd === 'secret' && sub === 'set') {
    const key = positional[2];
    let value = positional[3];
    if (!key) throw new Error('Usage: alice secret set <key> <value>');
    if (flagBool(flags, 'stdin') || !value) {
      value = fs.readFileSync(0, 'utf8').trim();
    }
    if (!value) throw new Error('Empty secret value.');
    const paths = resolveAlicePaths(workspaceDir);
    saveSecrets(paths, { [key]: value } as Partial<AliceSecrets>);
    printOutput({ ok: true, key, secretsPath: paths.secretsPath }, asJson, () => {
      console.log(`Saved secret "${key}" to ${paths.secretsPath} (mode 0600).`);
    });
    return;
  }

  const rt = createAliceRuntime({ workspaceDir });

  if (cmd === 'doctor') {
    const filter = sub?.toLowerCase();
    const selected = filter
      ? rt.connectors.filter((c) => c.name.toLowerCase().includes(filter))
      : rt.connectors;
    const sendSelfTest = flagBool(flags, 'self-test');
    const results = await Promise.all(
      selected.map((c) => (c.name === 'email' ? rt.email.doctor({ sendSelfTest }) : c.doctor())),
    );
    printOutput({ ok: true, workspace: rt.paths.rootDir, checks: results }, asJson, () => {
      for (const r of results) {
        const icon = r.state === 'ok' ? 'OK' : r.state === 'disabled' ? 'OFF' : 'ERR';
        console.log(`[${icon}] ${r.connector}: ${r.summary}`);
        if (r.nextStep) console.log(`      -> ${r.nextStep}`);
      }
    });
    return;
  }

  if (cmd === 'bob') {
    if (sub === 'context') {
      const bundle = buildPublicContextBundle(rt.paths);
      printOutput({ ok: true, zone: 'public', ...bundle }, asJson, () => {
        console.log(bundle.text);
      });
      return;
    }
    if (sub === 'draft') {
      const text = flagStr(flags, 'text');
      if (!text) throw new Error('Missing --text "..."');
      const rail = flagStr(flags, 'rail') as 'imessage' | 'email' | undefined;
      const subject = flagStr(flags, 'subject');
      const sourceFiles = flagList(flags, 'source-file');
      const item = rt.bobBridge.draftMessage({
        text,
        rail,
        subject,
        sourceFiles: sourceFiles.length > 0 ? sourceFiles : undefined,
      });
      printOutput({ ok: true, approval: item }, asJson, () => {
        console.log(`Queued Bob draft ${item.id} (${item.channel} -> ${item.recipient}):`);
        console.log(`\n${item.body}\n`);
        console.log(`Disclosure Gate: PASSED. Run \`alice approve ${item.id}\` to send.`);
      });
      return;
    }
    if (sub === 'sync') {
      const limit = Number(flagStr(flags, 'limit') ?? 25);
      const synced = await rt.bobBridge.syncReplies(limit);
      const mirrored = await rt.relay.mirrorBobReplies(synced.newMessages);
      printOutput({ ok: true, ...synced, mirroredToGateway: mirrored }, asJson, () => {
        console.log(
          `Synced ${synced.newMessages.length} new Bob message(s) (${synced.pitchesDetected.length} pitch(es), mirrored ${mirrored}).`,
        );
      });
      return;
    }
    if (sub === 'history') {
      const limit = Number(flagStr(flags, 'limit') ?? 20);
      const rows = rt.ledgers.bobThreads.readAll().slice(-limit);
      printOutput({ ok: true, count: rows.length, messages: rows }, asJson, () => {
        for (const r of rows) {
          console.log(`[${r.timestamp.slice(0, 16)}] ${r.sender} (${r.rail}/${r.direction}): ${r.text}`);
        }
      });
      return;
    }
  }

  if (cmd === 'outreach') {
    if (sub === 'add-target') {
      const company = flagStr(flags, 'company');
      const contactName = flagStr(flags, 'contact');
      if (!company || !contactName) throw new Error('Required: --company "..." --contact "..."');
      const rec: TargetRecord = {
        id: `tgt_${crypto.randomBytes(4).toString('hex')}`,
        company,
        contactName,
        role: flagStr(flags, 'role'),
        email: flagStr(flags, 'email')?.toLowerCase(),
        linkedinUrl: flagStr(flags, 'linkedin'),
        region: flagStr(flags, 'region'),
        vertical: flagStr(flags, 'vertical'),
        priority: (flagStr(flags, 'priority') as TargetRecord['priority']) ?? 'medium',
        sourceUrl: flagStr(flags, 'source-url'),
        notes: flagStr(flags, 'notes'),
        addedAt: new Date().toISOString(),
      };
      rt.ledgers.targets.append(rec);
      printOutput({ ok: true, target: rec }, asJson, () => {
        console.log(`Added target ${rec.id}: ${rec.contactName} @ ${rec.company}`);
      });
      return;
    }
    if (sub === 'targets') {
      const targets = materializeById(rt.ledgers.targets.readAll());
      printOutput({ ok: true, count: targets.length, targets }, asJson);
      return;
    }
    if (sub === 'draft') {
      const to = flagStr(flags, 'to');
      const subject = flagStr(flags, 'subject');
      const body = flagStr(flags, 'body');
      if (!to || !subject || !body) {
        throw new Error('Required: --to <email> --subject "..." --body "..."');
      }
      const res = rt.email.draftColdEmail({
        to,
        subject,
        body,
        recipientName: flagStr(flags, 'name'),
        company: flagStr(flags, 'company'),
        targetId: flagStr(flags, 'target-id'),
        sourceUrls: flagList(flags, 'source-url'),
        sourceFiles: flagList(flags, 'source-file').length ? flagList(flags, 'source-file') : undefined,
        allowFollowup: flagBool(flags, 'followup'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Queued cold email ${res.approval.id} -> ${to} ("${subject}")`);
        console.log(`Run \`alice approve ${res.approval.id}\` after reviewing the draft.`);
      });
      return;
    }
    if (sub === 'sync') {
      const res = await rt.email.syncReplies();
      printOutput({ ok: true, ...res }, asJson);
      return;
    }
    if (sub === 'list') {
      const items = materializeById(rt.ledgers.outreach.readAll());
      printOutput({ ok: true, count: items.length, outreach: items }, asJson);
      return;
    }
  }

  if (cmd === 'calendar') {
    if (sub === 'slots') {
      const daysAhead = Number(flagStr(flags, 'days') ?? 7);
      const count = Number(flagStr(flags, 'count') ?? 3);
      const res = await rt.calendar.proposeSlots({ daysAhead, count });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(res.snippet);
      });
      return;
    }
    if (sub === 'record') {
      const title = flagStr(flags, 'title');
      const email = flagStr(flags, 'email');
      const startIso = flagStr(flags, 'start');
      const endIso = flagStr(flags, 'end');
      if (!title || !email || !startIso || !endIso) {
        throw new Error('Required: --title --email --start --end');
      }
      const mtg = rt.calendar.recordMeeting({
        title,
        attendeeEmail: email,
        attendeeName: flagStr(flags, 'name'),
        startIso,
        endIso,
      });
      printOutput({ ok: true, meeting: mtg }, asJson);
      return;
    }
  }

  if (cmd === 'linkedin') {
    if (sub === 'status') {
      const checks = {
        profile_view: rt.linkedin.checkRateLimit('profile_view'),
        connect_note: rt.linkedin.checkRateLimit('connect_note'),
        dm: rt.linkedin.checkRateLimit('dm'),
        post: rt.linkedin.checkRateLimit('post'),
      };
      printOutput({ ok: true, enabled: rt.policy.linkedin.enabled, checks }, asJson);
      return;
    }
    if (sub === 'draft') {
      const action = (flagStr(flags, 'action') ?? 'dm') as LinkedInActionType;
      const targetUrl = flagStr(flags, 'target');
      const body = flagStr(flags, 'text');
      if (!targetUrl || !body) throw new Error('Required: --target <linkedin-url> --text "..."');
      const item = rt.linkedin.draftAction({ action, targetUrl, body });
      printOutput({ ok: true, approval: item }, asJson, () => {
        console.log(`Queued LinkedIn ${action} draft ${item.id} -> ${targetUrl}`);
      });
      return;
    }
  }

  if (cmd === 'wechat') {
    if (sub === 'search') {
      const query = flagStr(flags, 'query');
      if (!query) throw new Error('Required: --query "..."');
      const limit = Number(flagStr(flags, 'limit') ?? 20);
      const matches = await rt.wechat.searchMessages(query, limit);
      printOutput({ ok: true, count: matches.length, matches }, asJson);
      return;
    }
    if (sub === 'capture') {
      const query = flagStr(flags, 'query');
      const slug = flagStr(flags, 'slug') ?? 'capture';
      if (!query) throw new Error('Required: --query "..."');
      const res = await rt.wechat.captureContextToPrivate(query, slug);
      printOutput({ ok: true, ...res }, asJson);
      return;
    }
    if (sub === 'draft') {
      const recipient = flagStr(flags, 'to');
      const body = flagStr(flags, 'text');
      if (!recipient || !body) throw new Error('Required: --to "..." --text "..."');
      const item = rt.wechat.draftHumanGatedMessage({ recipient, body });
      printOutput({ ok: true, approval: item }, asJson);
      return;
    }
  }

  if (cmd === 'approvals') {
    const status = flagStr(flags, 'status') as Parameters<typeof rt.approvals.list>[0];
    const items = rt.approvals.list(status);
    printOutput({ ok: true, count: items.length, items }, asJson, () => {
      if (items.length === 0) {
        console.log('No approval items found.');
        return;
      }
      for (const i of items) {
        console.log(`${i.id} [${i.status}] ${i.kind} -> ${i.recipient} (${i.channel})`);
      }
    });
    return;
  }

  if (cmd === 'approve') {
    const id = sub;
    if (!id) throw new Error('Usage: alice approve <ap_id>');
    const actor = flagStr(flags, 'actor') ?? 'cli_human';
    const approved = rt.approvals.approve(id, actor);

    if (approved.kind === 'bob_message') {
      const res = await rt.bobBridge.executeApproved(approved.id);
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Approved & sent ${res.approval.id} to Bob via ${res.record.rail}.`);
      });
      return;
    }
    if (approved.kind === 'cold_email') {
      const res = await rt.email.executeApproved(approved.id);
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Approved & sent cold email ${res.approval.id} -> ${res.outreach.recipientEmail}.`);
      });
      return;
    }
    if (approved.kind === 'linkedin_action') {
      const res = await rt.linkedin.executeApproved(approved.id);
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Approved LinkedIn action ${res.approval.id} (mode: ${res.mode}).`);
      });
      return;
    }
    if (approved.kind === 'wechat_draft') {
      const executed = rt.approvals.markExecuted(approved.id, {
        mode: 'human_paste_only',
        note: 'Approved for manual paste into WeChat.',
      });
      printOutput({ ok: true, approval: executed }, asJson, () => {
        console.log(`Approved WeChat draft ${executed.id} for manual send:\n\n${executed.body}`);
      });
      return;
    }
    printOutput({ ok: true, approval: approved }, asJson);
    return;
  }

  if (cmd === 'reject') {
    const id = sub;
    if (!id) throw new Error('Usage: alice reject <ap_id> [--reason "..."]');
    const rejected = rt.approvals.reject(
      id,
      flagStr(flags, 'reason') ?? 'rejected_via_cli',
      flagStr(flags, 'actor') ?? 'cli_human',
    );
    printOutput({ ok: true, approval: rejected }, asJson, () => {
      console.log(`Rejected ${rejected.id}. Nothing was sent.`);
    });
    return;
  }

  if (cmd === 'daemon') {
    if (sub === 'install-plist') {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const aliceBinPath = path.resolve(currentDir, '../bin/alice.js');
      const res = writeLaunchdPlist({
        aliceBinPath,
        paths: rt.paths,
        targetPath: flagStr(flags, 'out'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Wrote LaunchAgent plist to ${res.plistPath}`);
        console.log(`Load manually with: launchctl load ${res.plistPath}`);
      });
      return;
    }
    if (sub === 'start') {
      const host = flagStr(flags, 'host') ?? rt.policy.daemon.host;
      const port = Number(flagStr(flags, 'port') ?? rt.policy.daemon.port);
      const server = rt.createDaemonServer();
      const startedGateways = await rt.relay.startAll();
      rt.cron.start();

      await new Promise<void>((resolve) => {
        server.listen(port, host, () => resolve());
      });
      console.log(
        `Alice local daemon listening at http://${host}:${port} (workspace: ${rt.paths.rootDir}, gateways: ${
          startedGateways.join(', ') || 'none'
        })`,
      );
      const shutdown = async () => {
        rt.cron.stop();
        await rt.relay.stopAll();
        server.close(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }
  }

  throw new Error(`Unknown command: ${positional.join(' ')}. Run \`alice help\`.`);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
