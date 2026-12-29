import type http from 'node:http';
import {
  loadPolicy,
  loadSecrets,
  resolveAlicePaths,
  type AlicePaths,
  type AlicePolicy,
  type AliceSecrets,
} from './config.js';
import { BobBridge } from './connectors/bob-bridge.js';
import { CalendarConnector } from './connectors/calendar.js';
import { CuaConnector } from './connectors/cua.js';
import { EmailConnector, type EmailTransportAdapter } from './connectors/email.js';
import { IMessageConnector, type ExecFileLike } from './connectors/imessage.js';
import { LinkedInConnector } from './connectors/linkedin.js';
import { WeChatConnector } from './connectors/wechat.js';
import { ApprovalQueue } from './core/approval.js';
import { listPortals } from './core/feedback-portal.js';
import { materializeById, openLedgers, type AliceLedgers } from './core/ledger.js';
import type { VerifiableConnector } from './core/verify.js';
import { CronScheduler } from './daemon/cron.js';
import { createAliceDaemonServer } from './daemon/server.js';
import { LarkGatewayChannel } from './gateway/lark.js';
import { PushBridgeChannel } from './gateway/push-bridge.js';
import { ThreeWayRelay } from './gateway/relay.js';
import { SlackGatewayChannel } from './gateway/slack.js';
import { TelegramGatewayChannel } from './gateway/telegram.js';
import { WhatsAppGatewayChannel } from './gateway/whatsapp.js';

export * from './config.js';
export * from './auth/google.js';
export * from './auth/providers.js';
export * from './auth/setup.js';
export * from './core/workspace.js';
export * from './core/disclosure-gate.js';
export * from './core/fact-check.js';
export * from './core/dedupe-gate.js';
export * from './core/dns-check.js';
export * from './core/cold-email-lint.js';
export * from './core/feedback-portal.js';
export * from './core/ledger-sync.js';
export * from './core/outreach-report.js';
export * from './core/vault.js';
export * from './core/deal-audit.js';
export * from './core/deal-leads.js';
export * from './core/inference-econ.js';
export * from './core/seller-registry.js';
export * from './core/content-hooks.js';
export * from './core/bob-handoff.js';
export * from './core/approval.js';
export * from './core/ledger.js';
export * from './core/verify.js';
export * from './tools/email-verify.js';
export * from './tools/sourcing.js';
export * from './connectors/imessage.js';
export * from './connectors/bob-bridge.js';
export * from './connectors/email.js';
export * from './connectors/calendar.js';
export * from './connectors/cua.js';
export * from './connectors/linkedin.js';
export * from './connectors/wechat.js';
export * from './gateway/types.js';
export * from './gateway/relay.js';
export * from './gateway/lark.js';
export * from './gateway/slack.js';
export * from './gateway/telegram.js';
export * from './gateway/whatsapp.js';
export * from './gateway/push-bridge.js';
export * from './daemon/cron.js';
export * from './daemon/server.js';
export * from './daemon/launchd.js';

export interface AliceRuntime {
  paths: AlicePaths;
  policy: AlicePolicy;
  secrets: AliceSecrets;
  ledgers: AliceLedgers;
  approvals: ApprovalQueue;
  imessage: IMessageConnector;
  email: EmailConnector;
  bobBridge: BobBridge;
  calendar: CalendarConnector;
  cua: CuaConnector;
  linkedin: LinkedInConnector;
  wechat: WeChatConnector;
  relay: ThreeWayRelay;
  cron: CronScheduler;
  connectors: VerifiableConnector[];
  createDaemonServer(): http.Server;
}

export function createAliceRuntime(opts: {
  workspaceDir?: string;
  policyOverride?: AlicePolicy;
  secretsOverride?: AliceSecrets;
  imessageDbPath?: string;
  imessagePlatform?: NodeJS.Platform;
  execImpl?: ExecFileLike;
  emailAdapter?: EmailTransportAdapter;
  fetchImpl?: typeof fetch;
} = {}): AliceRuntime {
  const paths = resolveAlicePaths(opts.workspaceDir);
  const policy = opts.policyOverride ?? loadPolicy(paths);
  const secrets = opts.secretsOverride ?? loadSecrets(paths);
  const ledgers = openLedgers(paths);
  const approvals = new ApprovalQueue(paths, policy);

  const imessage = new IMessageConnector({
    dbPath: opts.imessageDbPath,
    platform: opts.imessagePlatform,
    execImpl: opts.execImpl,
  });

  const email = new EmailConnector({
    paths,
    policy,
    secrets,
    approvals,
    ledgers,
    adapter: opts.emailAdapter,
    fetchImpl: opts.fetchImpl,
  });

  const bobBridge = new BobBridge({
    paths,
    policy,
    approvals,
    ledgers,
    imessage,
    email,
  });

  const calendar = new CalendarConnector({
    paths,
    policy,
    secrets,
    ledgers,
    fetchImpl: opts.fetchImpl,
  });

  const linkedin = new LinkedInConnector({
    paths,
    policy,
    secrets,
    approvals,
    ledgers,
    fetchImpl: opts.fetchImpl,
  });

  const wechat = new WeChatConnector({
    paths,
    policy,
    approvals,
    execImpl: opts.execImpl,
  });

  const cua = new CuaConnector({
    policy,
    paths,
    approvals,
  });

  const larkGw = new LarkGatewayChannel({ policy, secrets, fetchImpl: opts.fetchImpl });
  const slackGw = new SlackGatewayChannel({ policy, secrets, fetchImpl: opts.fetchImpl });
  const telegramGw = new TelegramGatewayChannel({ policy, secrets, fetchImpl: opts.fetchImpl });
  const whatsappGw = new WhatsAppGatewayChannel({ policy, secrets, fetchImpl: opts.fetchImpl });
  const pushGw = new PushBridgeChannel({ policy, execImpl: opts.execImpl });

  const relay = new ThreeWayRelay({
    policy,
    approvals,
    bobBridge,
    emailConnector: email,
    channels: [larkGw, slackGw, telegramGw, whatsappGw, pushGw],
  });

  const cron = new CronScheduler({
    policy,
    ledgers,
    handlers: {
      bob_sync: async () => {
        const synced = await bobBridge.syncReplies();
        const mirrored = await relay.mirrorBobReplies(synced.newMessages);
        return `Synced ${synced.newMessages.length} Bob message(s), ${synced.pitchesDetected.length} pitch(es), mirrored ${mirrored}.`;
      },
      email_reply_sync: async () => {
        const res = await email.syncReplies();
        return `Scanned ${res.scanned} inbox email(s); matched ${res.matchedReplies.length} prospect repl(y/ies), ${res.optedOut.length} opt-out(s).`;
      },
      scheduled_send: async () => {
        const res = await email.dispatchScheduled();
        return `Dispatched ${res.dispatched.length} scheduled cold email(s) (${res.skipped} waiting for local send window).`;
      },
      followup_check: async () => {
        const nowMs = Date.now();
        const due = materializeById(ledgers.outreach.readAll()).filter(
          (r) =>
            r.status === 'sent' &&
            r.nextFollowupAt &&
            new Date(r.nextFollowupAt).getTime() <= nowMs,
        );
        for (const r of due) {
          ledgers.outreach.append({ ...r, status: 'followup_due' });
        }
        return `Marked ${due.length} outreach record(s) as followup_due.`;
      },
      morning_digest: async () => {
        const pending = approvals.list('pending');
        const due = email.listDueFollowups();
        const liWithdrawDue = linkedin.listWithdrawDueInvites();
        const upcomingPortals = listPortals(ledgers, { upcomingDays: 14 });
        const bobPitches = ledgers.bobThreads
          .readAll()
          .filter((b) => b.direction === 'inbound' && b.pitchDetected)
          .slice(-3);
        const text = [
          `Alice Morning Digest (${new Date().toISOString().slice(0, 10)})`,
          `- Pending approvals: ${pending.length}`,
          `- Outreach follow-ups due: ${due.length}`,
          `- LinkedIn 21d stale invites to withdraw: ${liWithdrawDue.length}`,
          `- Portal/tender deadlines (next 14d): ${upcomingPortals.length}`,
          `- Recent Bob pitches: ${bobPitches.length}`,
        ].join('\n');
        const notified = await relay.notifyDigest(text);
        return `${text.replace(/\n/g, ' | ')} (notified=${notified})`;
      },
    },
  });

  const connectors: VerifiableConnector[] = [
    imessage,
    email,
    calendar,
    cua,
    linkedin,
    wechat,
    larkGw,
    slackGw,
    telegramGw,
    whatsappGw,
    pushGw,
  ];

  return {
    paths,
    policy,
    secrets,
    ledgers,
    approvals,
    imessage,
    email,
    bobBridge,
    calendar,
    cua,
    linkedin,
    wechat,
    relay,
    cron,
    connectors,
    createDaemonServer() {
      return createAliceDaemonServer({
        paths,
        policy,
        approvals,
        ledgers,
        bobBridge,
        emailConnector: email,
        linkedinConnector: linkedin,
        relay,
        cron,
        connectors,
      });
    },
  };
}
