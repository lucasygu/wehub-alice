import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGoogleOAuthLogin } from './auth/google.js';
import {
  authCalcom,
  authLark,
  authSmtp,
  authToolProvider,
  getAuthStatus,
  type ToolAuthProvider,
} from './auth/providers.js';
import { runAliceSetup } from './auth/setup.js';
import { resolveAlicePaths, saveSecrets, type AliceSecrets } from './config.js';
import { coalesceBobTurns } from './connectors/bob-bridge.js';
import type { LinkedInActionType } from './connectors/linkedin.js';
import { runColdEmailLint } from './core/cold-email-lint.js';
import {
  auditDealQuote,
  compareDealQuotes,
  type BuyerRequirement,
  type DealQuoteInput,
} from './core/deal-audit.js';
import {
  addDealLead,
  findStaleDealLeads,
  listDealLeads,
  logDealLeadFollowup,
  type DealLeadChannel,
  type DealLeadSide,
  type DealLeadStatus,
} from './core/deal-leads.js';
import {
  evaluateInferenceEconomics,
  GPU_PLATFORMS,
  INFERENCE_WORKLOADS,
  type GpuPlatformId,
  type InferenceWorkloadId,
} from './core/inference-econ.js';
import {
  addPhysicalLot,
  addSeller,
  addSellerListing,
  buildSellerVerificationReport,
  draftSellerEnquiry,
  listPhysicalLots,
  listSellerListings,
  listSellers,
  type DeliverableScope,
  type ListingCondition,
  type LotCustody,
  type LotOutcomeStatus,
  type PriceBasis,
  type SellerRole,
  type StockStatus,
} from './core/seller-registry.js';
import {
  addContentHook,
  draftLinkedInComment,
  generateContentDrafts,
  listContentDrafts,
  listContentHooks,
  logContentSignal,
  summarizeContentSignals,
  type ContentAngleType,
  type ContentDraftKind,
  type ContentDraftStatus,
} from './core/content-hooks.js';
import {
  createBobNoMatchHandoff,
  listBobHandoffs,
  updateBobHandoffStatus,
  type BobHandoffStatus,
  type HandoffChannel,
  type HandoffSide,
} from './core/bob-handoff.js';
import { checkEmailDomainDns } from './core/dns-check.js';
import {
  addVaultEntry,
  buildBobVerificationCard,
  loadVault,
  removeVaultEntry,
  type VaultItemType,
} from './core/vault.js';
import {
  listPortals,
  recordIcpFeedback,
  recordPortalEntry,
  summarizeIcpFeedback,
} from './core/feedback-portal.js';
import {
  extractEmailDomain,
  materializeById,
  type LinkedInInviteStatus,
  type NdaStatus,
  type OutreachJurisdiction,
  type PortalKind,
  type PortalStatus,
  type TargetFit,
  type TargetRecord,
  type TargetTier,
} from './core/ledger.js';
import {
  exportTargetsCsv,
  importTargetsCsv,
  syncTargetsWithLarkBitable,
} from './core/ledger-sync.js';
import { buildOutreachReport } from './core/outreach-report.js';
import { buildPublicContextBundle, initWorkspace } from './core/workspace.js';
import { writeLaunchdPlist } from './daemon/launchd.js';
import { createAliceRuntime } from './index.js';
import { verifyEmailAddress, type EmailVerifyProvider } from './tools/email-verify.js';
import {
  extractPublicSourcePage,
  searchSourcingProvider,
  type SourcingProvider,
} from './tools/sourcing.js';

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'force',
  'stdin',
  'verified',
  'list',
  'due',
  'coalesce',
  'wait',
  'procurement-related',
  'local-morning',
  'non-interactive',
  'save-lead',
  'stage-bob',
  'self-test',
  'request',
  'stage',
  'include-base64',
  'allow-attachments',
  'followup',
  'enable-calendar',
  'no-gmail',
  'no-open',
  'skip-verify',
  'enable-gateway',
  'enable-mail',
  'force-profile',
  'tax-included',
  'end-user-only',
  'includes-warranty',
  'scale-verified',
  'redacted-schedule',
  'it-power',
]);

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
    const hasValue = !BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--');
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
  auth verify --provider zerobounce|neverbounce|hunter|clay [--webhook-url <url>] --api-key <k>|--stdin
  auth source --provider coresignal|theirstack|brightdata|clay [--webhook-url <url>] --api-key <k>|--stdin
  email check-dns [domain-or-email]                     Verify SPF, DKIM, DMARC & MX deliverability alignment
  doctor [connector] [--self-test]                      Verify connector readiness with concrete evidence
  bob context                                           Dump outward-safe public/ context bundle (private/ excluded)
  bob status                                            Show coalesced Bob conversation state, open questions & pitches
  bob draft --text "..." [--rail imessage|email]        Draft a Disclosure-Gated message to Bob
  bob reply-pitch --choice direct|desk|decline|question [--text "..."]
  bob wait [--timeout 45] [--settle 4]                  Wait for Bob's multi-bubble reply & return coalesced turns
  bob sync [--limit 25]                                 Sync visible Bob replies (iMessage + Email) into bob-threads.jsonl
  bob history [--limit 20] [--coalesce]                 Show chronologically sorted Bob thread history
  vault add --type business_license|po_authority|pof_redacted|historical_contract|oem_auth_letter|warehouse_video --title ... --summary ...
  vault list                                            Show local-only verification vault items (mode 0600, zero auto-upload)
  vault remove <vlt_id>                                 Remove a local vault item
  vault share-bob [--type ...] [--note "..."]           Stage a redacted verification summary for Bob (requires \`alice approve\`)
  deal audit --label ... [--text "..." | --model B300 --contract-price 2100 ...] [--save-lead] [--stage-bob]
  deal compare --file <quotes.json> [--contract-qty 32] Compare quotes by ALL-IN unit cost, catch price reversals & MOQ traps
  econ workloads                                        List published 8-GPU inference benchmark workloads & sources
  econ compare [--mw 100] [--it-power] [--pue 1.2] [--electricity 0.07] [--util 0.80] [--workload all|llama2_70b_online|glm46_fp8_batch]
                                                        Compare RTX PRO 6000 SE vs Used/New H100 vs H200 on tokens/MW, tokens/$100M & $/1M tokens
  lead add --side buy|sell|broker --contact ... [--channel wechat|xhs|lark] [--model B300] [--qty 256] [--moq 32] [--location Shenzhen]
  lead list [--side buy|sell|broker]                    List local supply/demand deal leads & batch fingerprints
  lead stale [--hours 48]                               List spot leads needing fresh stock re-confirmation
  lead followup <lead_id> --note "..." [--status qualifying|verified|invited_bob|stale|closed] [--verify-item ...]
  seller add --name "..." [--website https://...] [--email ...] [--location ...] [--role asset_holder|liquidator|refurbisher|authorized_reseller|oem|broker]
  seller list                                           List deduplicated sellers/companies (Layer 1)
  seller add-listing --seller <slr_id> --model "..." --url <https://...> [--scope complete_server|gpu_tray_sled|bare_card|component] [--condition used_refurbished|new|new_surplus] [--stock in_stock|out_of_stock|quote_only] [--price-usd N] [--price-basis firm|indicative|starting_price]
  seller add-lot --seller <slr_id> --model "..." [--qty N] [--warehouse "Atlanta, GA"] [--custody owned|consigned|source_to_order|unknown] [--powered yes|no|unknown] [--inspection-date YYYY-MM-DD] [--release-date YYYY-MM-DD] [--outcome active|can_source_only|duplicate_forward|no_reply|rejected|contradiction]
  seller report [--model H100]                          Deduplicated 3-layer verification report (excludes out-of-stock, trays & OEM starting prices)
  seller draft-enquiry --seller <slr_id> --model "..." [--mode direct_buyer|disclosed_rep]
  outreach add-target --company ... --contact ... [--tier A|B|C|exclude] [--jurisdiction CA|AU|US] [--nda none|executed]
  outreach targets                                      List targets
  outreach verify --email <addr> [--provider auto|dns|zerobounce|neverbounce|hunter|clay]
  outreach lint --to ... --subject ... --body ...       Run cold-email craft, compliance & NDA/CC thread checks
  outreach draft --to ... --subject ... --body ... [--cc ...] [--local-morning] [--scheduled-for <iso>]
  outreach followup --due                               List outreach records due for same-thread follow-up
  outreach followup --id <out_id> --body "..."          Draft same-thread value-add follow-up (Step 2..N)
  outreach feedback --company ... --decision accept|partial|reject --reason "..." [--rule "..."]
  outreach feedback --list                              List learned ICP accept/reject rules
  outreach report [--days 7]                            Honest reply/meeting/opt-out/proxy-filtered report
  outreach sync                                         Poll prospect replies & auto-enforce opt-outs
  outreach list                                         Show outreach ledger
  portal add --company ... --name ... --url ... [--kind vendor_portal|public_tender] [--deadline <iso>]
  portal list [--kind vendor_portal|public_tender] [--upcoming-days 30]
  ledger export --out <targets.csv>                     Export unified targets + status ledger to CSV/Excel
  ledger import <targets.csv>                           Merge offline CSV/Excel edits back into Alice ledger
  ledger sync-lark --base-token <tok> --table-id <tbl> [--direction push|pull]
  source web --url <https://...>                        Extract public contacts/links from a conference or filing page
  source search --provider coresignal|theirstack|brightdata|clay --query "..." [--region CA] [--limit 10]
  calendar slots [--days 7] [--count 3]                 Propose free "Jarvis" meeting slots + booking snippet
  calendar record --title ... --email ... --start ... --end ...
  linkedin status                                       Check LinkedIn daily/weekly/tier caps & quiet-hours guard
  linkedin draft --action connect_note|dm|post|comment --target <url> --text "..." [--company ...]
  linkedin comment --target <post-url> --text "..."     Queue a warm-up LinkedIn comment (3-5/day rule)
  linkedin withdraw-due                                 List pending invitations older than 21 days to withdraw
  linkedin mark --id <li_id> --status accepted|withdrawn|declined
  content hooks --industry "..." --title "..." [--source-url https://...] [--source-title "..."] [--date YYYY-MM-DD] [--verified]
  content hooks --list [--industry "..."] [--verified]  List tracked 1-2 week industry content hooks & source verification status
  content draft (--hook <hk_id> | --industry "..." --topic "...") [--variants 2|3] [--source-url https://...]
  content comment --post-url <url> --post-summary "..." [--industry "..."] [--angle "..."]
  content log --id <cd_id> [--status published|archived] [--views N] [--likes N] [--buyer-question "..."] [--procurement-related]
  content status                                        Separate real buyer procurement signals from vanity views/likes
  handoff from-bob --side buy|sell|partner --vertical <v> --summary "..." [--region CA,AU] [--gap "..."] [--channel linkedin|email|both]
  handoff list                                          List staged local Bob->Alice no-match outreach briefs
  handoff mark <bh_id> --status staged|outreach_drafted|closed
  wechat search --query "..." [--limit 20]              Read-only search of opt-in local WeChat SQLite DBs
  wechat capture --query "..." --slug "..."             Capture WeChat context strictly into private/
  wechat draft --to "..." --text "..."                  Queue strictly human-gated WeChat draft
  cua doctor                                            Verify bundled @trycua/cua-driver SDK, permissions & CLI
  cua tools                                             List all bundled Cua Driver computer-use tools
  cua describe <tool_name>                              Print JSON parameter schema for a Cua Driver tool
  cua apps                                              List running desktop applications (bundled CUA Driver)
  cua windows [--app <name>] [--pid <pid>]              List desktop windows with exact bigint window IDs
  cua snapshot [--app <name>] [--pid <pid>]             Capture window/desktop screenshot safely into private/cua-captures/
  cua call <tool_name> ['<json>'] [--stage|--force]     Run read-only tools immediately; stage mutating UI actions for approval
  cua mcp-config                                        Print ready-to-paste MCP server config for Claude/Codex/Cursor/WorkBuddy
  cua permissions [--request]                           Check/request macOS Accessibility & Screen Recording grants
  cua exec <args...>                                    Forward directly to standalone cua-driver CLI (if installed)
  cua install-cli                                       Install optional standalone cua-driver Rust CLI/MCP binary
  approvals [--status pending|approved|executed|rejected]
  approve <ap_id> [--actor "..."]                       Approve and execute (or schedule) an outbound action
  reject <ap_id> [--reason "..."]                       Cancel a pending outbound action
  secret set <key> <value|--stdin>                      Store a local credential in 0600 secrets.json
  daemon start [--host 127.0.0.1] [--port 4242]         Start local loopback console + cron + Mode 2 gateway
  daemon install-plist [--out <path>]                   Generate optional macOS LaunchAgent plist
  install-skill [--target claude|codex|cursor|gemini|agents|workbuddy|all] [--dir <path>]  Install SKILL.md + playbooks/`);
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
      forceProfile: flagBool(flags, 'force-profile'),
      displayName: flagStr(flags, 'name'),
      role: flagStr(flags, 'role'),
      company: flagStr(flags, 'company'),
      email: flagStr(flags, 'email'),
      timezone: flagStr(flags, 'timezone'),
      mailingAddress: flagStr(flags, 'mailing-address'),
      jurisdiction: flagStr(flags, 'jurisdiction') as OutreachJurisdiction | undefined,
      mandateSummary: flagStr(flags, 'mandate'),
      bobRail: railFlag === 'email' ? 'email' : railFlag === 'imessage' ? 'imessage' : undefined,
      enableLinkedin: flags['enable-linkedin'] !== undefined ? flagBool(flags, 'enable-linkedin') : undefined,
      linkedinTier: flagStr(flags, 'linkedin-tier') === 'free' ? 'free' : flagStr(flags, 'linkedin-tier') === 'premium' ? 'premium' : undefined,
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

    if (sub === 'verify' || sub === 'source') {
      const provider = (flagStr(flags, 'provider') ?? positional[2] ?? '').toLowerCase() as ToolAuthProvider;
      const allowed: ToolAuthProvider[] =
        sub === 'verify'
          ? ['zerobounce', 'neverbounce', 'hunter', 'clay']
          : ['coresignal', 'theirstack', 'brightdata', 'clay'];
      if (!allowed.includes(provider)) {
        throw new Error(`Invalid provider "${provider}". Allowed: ${allowed.join(', ')}`);
      }
      let apiKey = flagStr(flags, 'api-key');
      const webhookUrl = flagStr(flags, 'webhook-url');
      if (flagBool(flags, 'stdin') || (!apiKey && !webhookUrl)) {
        apiKey = fs.readFileSync(0, 'utf8').trim();
      }
      const res = authToolProvider({ paths, provider, apiKey, webhookUrl });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(
          `Saved ${res.provider} credentials to ${paths.secretsPath} (mode 0600; key=${res.savedKey}, webhook=${res.savedWebhook}).`,
        );
      });
      return;
    }

    throw new Error('Usage: alice auth <status|google|smtp|calcom|lark|verify|source>');
  }

  if (cmd === 'install-skill') {
    const target = (flagStr(flags, 'target') ?? 'all').toLowerCase();
    const customDir = flagStr(flags, 'dir');
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const skillSource = path.resolve(currentDir, '../SKILL.md');
    const playbooksSourceDir = path.resolve(currentDir, '../playbooks');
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
      workbuddy: path.join(home, '.workbuddy', 'skills', 'alice', 'SKILL.md'),
    };
    const destinations: string[] = [];
    if (customDir) {
      destinations.push(
        customDir.endsWith('SKILL.md') ? path.resolve(customDir) : path.join(path.resolve(customDir), 'SKILL.md'),
      );
    } else {
      const targets = target === 'all' ? Object.keys(map) : [target];
      for (const t of targets) {
        const dest = map[t];
        if (!dest) {
          throw new Error(
            `Unknown install-skill target "${t}". Use claude, codex, cursor, gemini, agents, workbuddy, all, or --dir <path>.`,
          );
        }
        destinations.push(dest);
      }
    }
    const installed: string[] = [];
    const playbookFiles = fs.existsSync(playbooksSourceDir)
      ? fs.readdirSync(playbooksSourceDir).filter((f) => f.endsWith('.md'))
      : [];
    for (const dest of destinations) {
      const skillDir = path.dirname(dest);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.copyFileSync(skillSource, dest);
      if (playbookFiles.length > 0) {
        const destPlaybooks = path.join(skillDir, 'playbooks');
        fs.mkdirSync(destPlaybooks, { recursive: true });
        for (const pf of playbookFiles) {
          fs.copyFileSync(path.join(playbooksSourceDir, pf), path.join(destPlaybooks, pf));
        }
      }
      installed.push(dest);
    }
    printOutput({ ok: true, source: skillSource, playbooks: playbookFiles, installed }, asJson, () => {
      console.log(`Installed Alice SKILL.md (+ ${playbookFiles.length} playbooks) to:\n- ${installed.join('\n- ')}`);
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

  if (cmd === 'email' && sub === 'check-dns') {
    const targetDomain =
      positional[2] ||
      flagStr(flags, 'domain') ||
      rt.policy.outreach.fromEmail ||
      rt.policy.profile.email;
    if (!targetDomain) {
      throw new Error('Usage: alice email check-dns <domain-or-email> [--selector <dkim>]');
    }
    const customSelectors = flagList(flags, 'selector');
    const res = await checkEmailDomainDns(targetDomain, {
      dkimSelectors: customSelectors.length ? customSelectors : rt.policy.outreach.dkimSelectors,
    });
    printOutput({ ok: res.status !== 'fail', ...res }, asJson, () => {
      console.log(`DNS Deliverability Check: ${res.domain} -> ${res.status.toUpperCase()}`);
      console.log(`  MX:    ${res.mx.present ? `OK (${res.mx.records.length} record(s))` : 'MISSING'}`);
      console.log(`  SPF:   ${res.spf.present ? `OK (${res.spf.record})` : 'MISSING'}`);
      console.log(`  DKIM:  ${res.dkim.present ? `OK (selector=${res.dkim.matchedSelector})` : `MISSING (checked: ${res.dkim.checkedSelectors.join(', ')})`}`);
      console.log(`  DMARC: ${res.dmarc.present ? `OK (p=${res.dmarc.policy})` : 'MISSING'}`);
      for (const issue of res.issues) console.log(`  ! ${issue}`);
      for (const step of res.nextSteps) console.log(`  -> ${step}`);
    });
    return;
  }

  if (cmd === 'doctor') {
    const filter = sub?.toLowerCase();
    const selected = filter
      ? rt.connectors.filter((c) => c.name.toLowerCase().includes(filter))
      : rt.connectors;
    const sendSelfTest = flagBool(flags, 'self-test');
    const results = await Promise.all(
      selected.map((c) => (c.name === 'email' ? rt.email.doctor({ sendSelfTest }) : c.doctor())),
    );

    // Check workspace profile/mandates & installed AI harness skills on full `alice doctor`
    const setupWarnings: string[] = [];
    if (!filter) {
      const profPath = path.join(rt.paths.publicDir, 'profile.md');
      const mandPath = path.join(rt.paths.publicDir, 'mandates.md');
      if (!fs.existsSync(profPath) || fs.readFileSync(profPath, 'utf8').includes('- Name:\n')) {
        setupWarnings.push(`public/profile.md is still a placeholder — run \`alice setup\` or edit ${profPath}.`);
      }
      if (!fs.existsSync(mandPath) || fs.readFileSync(mandPath, 'utf8').includes('- Summary:\n')) {
        setupWarnings.push(`public/mandates.md is still empty — add your active mandate in ${mandPath} so Alice knows what to tell Bob.`);
      }
      const home = os.homedir();
      const anySkillInstalled = [
        path.join(home, '.claude', 'skills', 'alice', 'SKILL.md'),
        path.join(home, '.codex', 'skills', 'alice', 'SKILL.md'),
        path.join(home, '.cursor', 'skills', 'alice', 'SKILL.md'),
        path.join(home, '.gemini', 'config', 'skills', 'alice', 'SKILL.md'),
        path.join(home, '.agents', 'skills', 'alice', 'SKILL.md'),
        path.join(home, '.workbuddy', 'skills', 'alice', 'SKILL.md'),
      ].some((p) => fs.existsSync(p));
      if (!anySkillInstalled) {
        setupWarnings.push('Alice SKILL.md + playbooks/ are not installed in your AI harness yet — run `alice install-skill --target all`.');
      }
    }

    printOutput({ ok: true, workspace: rt.paths.rootDir, checks: results, setupWarnings }, asJson, () => {
      for (const r of results) {
        const icon = r.state === 'ok' ? 'OK' : r.state === 'disabled' ? 'OFF' : 'ERR';
        console.log(`[${icon}] ${r.connector}: ${r.summary}`);
        if (r.nextStep) console.log(`      -> ${r.nextStep}`);
      }
      if (setupWarnings.length > 0) {
        console.log('\nSetup tips:');
        for (const w of setupWarnings) console.log(`  ! ${w}`);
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
    if (sub === 'status') {
      await rt.bobBridge.syncReplies(30);
      const status = rt.bobBridge.getStatus(Number(flagStr(flags, 'limit') ?? 6));
      printOutput({ ok: true, ...status }, asJson, () => {
        console.log(
          `Bob (${status.bobDisplayName}) via ${status.defaultRail} (${status.defaultRail === 'imessage' ? status.bobHandle : status.bobEmail}) — ${status.totalMessages} synced messages`,
        );
        if (status.pendingPitches.length > 0) {
          console.log(`\nPending Double-Opt-In Pitch(es): ${status.pendingPitches.length}`);
          for (const p of status.pendingPitches) {
            console.log(`  [${p.endedAt.slice(0, 16)}] ${p.text}`);
          }
        }
        if (status.bobWaitingForAnswer && status.unansweredBobQuestion) {
          console.log(`\nBob is waiting on your answer:\n  ${status.unansweredBobQuestion}`);
        }
        console.log(`\nRecent Coalesced Turns (${status.recentTurns.length}):`);
        for (const t of status.recentTurns) {
          const tag = t.bubbleCount > 1 ? ` (${t.bubbleCount} bubbles)` : '';
          console.log(`[${t.endedAt.slice(0, 16)}] ${t.sender}${tag}: ${t.text}`);
        }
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
        console.log(`Disclosure Gate: PASSED. Run \`alice approve ${item.id} --wait\` to send and wait for Bob's reply.`);
      });
      return;
    }
    if (sub === 'reply-pitch') {
      const choice = flagStr(flags, 'choice') as 'direct' | 'desk' | 'decline' | 'question' | undefined;
      if (!choice || !['direct', 'desk', 'decline', 'question'].includes(choice)) {
        throw new Error('Required: --choice direct|desk|decline|question [--text "..."]');
      }
      const rail = flagStr(flags, 'rail') as 'imessage' | 'email' | undefined;
      const item = rt.bobBridge.draftPitchReply({
        choice,
        text: flagStr(flags, 'text'),
        rail,
      });
      printOutput({ ok: true, approval: item }, asJson, () => {
        console.log(`Queued Bob pitch reply ${item.id} (${choice}):\n\n${item.body}\n`);
        console.log(`Run \`alice approve ${item.id} --wait\` to send and wait for Bob's confirmation.`);
      });
      return;
    }
    if (sub === 'wait') {
      const timeoutSeconds = Number(flagStr(flags, 'timeout') ?? 90);
      const settleMs = Number(flagStr(flags, 'settle') ?? 4) * 1000;
      const sinceIso = flagStr(flags, 'since');
      const res = await rt.bobBridge.waitForReply({ sinceIso, timeoutSeconds, settleMs });
      printOutput({ ok: true, ...res }, asJson, () => {
        if (!res.received) {
          console.log(`No new reply from Bob within ${timeoutSeconds}s.`);
          return;
        }
        for (const t of res.turns) {
          console.log(`[${t.endedAt.slice(0, 16)}] ${t.sender} (${t.bubbleCount} bubble(s)):\n${t.text}\n`);
        }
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
      const rows = rt.bobBridge.getHistory(limit);
      if (flagBool(flags, 'coalesce')) {
        const turns = coalesceBobTurns(rows);
        printOutput({ ok: true, count: turns.length, turns }, asJson, () => {
          for (const t of turns) {
            console.log(`[${t.endedAt.slice(0, 16)}] ${t.sender} (${t.bubbleCount}b): ${t.text}`);
          }
        });
        return;
      }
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
      const email = flagStr(flags, 'email')?.toLowerCase();
      const rec: TargetRecord = {
        id: `tgt_${crypto.randomBytes(4).toString('hex')}`,
        company,
        companyDomain: flagStr(flags, 'domain')?.toLowerCase() ?? extractEmailDomain(email),
        contactName,
        role: flagStr(flags, 'role'),
        email,
        emailSourceUrl: flagStr(flags, 'email-source-url'),
        linkedinUrl: flagStr(flags, 'linkedin'),
        region: flagStr(flags, 'region'),
        jurisdiction: flagStr(flags, 'jurisdiction') as OutreachJurisdiction | undefined,
        timezone: flagStr(flags, 'timezone'),
        vertical: flagStr(flags, 'vertical'),
        projectName: flagStr(flags, 'project'),
        companyRole: flagStr(flags, 'company-role'),
        priority: (flagStr(flags, 'priority') as TargetRecord['priority']) ?? 'medium',
        tier: flagStr(flags, 'tier') as TargetTier | undefined,
        fit: flagStr(flags, 'fit') as TargetFit | undefined,
        excludeReason: flagStr(flags, 'exclude-reason'),
        ndaStatus: (flagStr(flags, 'nda') as NdaStatus | undefined) ?? 'none',
        portalUrl: flagStr(flags, 'portal-url'),
        sourceUrl: flagStr(flags, 'source-url'),
        notes: flagStr(flags, 'notes'),
        addedAt: new Date().toISOString(),
      };
      rt.ledgers.targets.append(rec);
      printOutput({ ok: true, target: rec }, asJson, () => {
        console.log(`Added target ${rec.id}: ${rec.contactName} @ ${rec.company}${rec.tier ? ` [Tier ${rec.tier}]` : ''}`);
      });
      return;
    }
    if (sub === 'targets') {
      const targets = materializeById(rt.ledgers.targets.readAll());
      printOutput({ ok: true, count: targets.length, targets }, asJson);
      return;
    }
    if (sub === 'verify') {
      const email = flagStr(flags, 'email') ?? positional[2];
      if (!email) throw new Error('Usage: alice outreach verify --email <addr> [--provider auto|dns|zerobounce|neverbounce|hunter|clay]');
      const provider = (flagStr(flags, 'provider') ?? 'auto') as EmailVerifyProvider;
      const res = await verifyEmailAddress(email, {
        provider,
        secrets: rt.secrets,
        ledgers: rt.ledgers,
      });
      printOutput({ ok: res.status === 'deliverable', ...res }, asJson, () => {
        console.log(`[${res.status.toUpperCase()}] ${res.email} (${res.provider}): ${res.detail}`);
      });
      return;
    }
    if (sub === 'lint') {
      const to = flagStr(flags, 'to') ?? '';
      const subject = flagStr(flags, 'subject') ?? '';
      const body = flagStr(flags, 'body') ?? '';
      if (!to || !subject || !body) {
        throw new Error('Required: --to <email> --subject "..." --body "..."');
      }
      const allTargets = materializeById(rt.ledgers.targets.readAll());
      const target = allTargets.find((t) => t.email?.toLowerCase() === to.trim().toLowerCase());
      const res = runColdEmailLint({
        to,
        subject,
        body,
        step: Number(flagStr(flags, 'step') ?? 1),
        cc: flagList(flags, 'cc'),
        attachments: flagList(flags, 'attachment'),
        threadId: flagStr(flags, 'thread-id'),
        inReplyTo: flagStr(flags, 'in-reply-to'),
        target,
        jurisdiction: flagStr(flags, 'jurisdiction') as OutreachJurisdiction | undefined,
        recipientTimezone: flagStr(flags, 'timezone'),
        policy: rt.policy,
      });
      printOutput({ ok: res.passed, ...res }, asJson, () => {
        console.log(`Cold Email Lint: ${res.passed ? 'PASSED' : 'BLOCKED'} (${res.wordCount} words, ${res.subjectWordCount}-word subject)`);
        for (const f of res.findings) {
          console.log(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
        }
        if (res.suggestedSendAt) console.log(`  Suggested send time: ${res.suggestedSendAt}`);
      });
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
        cc: flagList(flags, 'cc').length ? flagList(flags, 'cc') : undefined,
        subject,
        body,
        recipientName: flagStr(flags, 'name'),
        company: flagStr(flags, 'company'),
        targetId: flagStr(flags, 'target-id'),
        attachments: flagList(flags, 'attachment').length ? flagList(flags, 'attachment') : undefined,
        allowAttachments: flagBool(flags, 'allow-attachments'),
        threadId: flagStr(flags, 'thread-id'),
        inReplyTo: flagStr(flags, 'in-reply-to'),
        jurisdiction: flagStr(flags, 'jurisdiction') as OutreachJurisdiction | undefined,
        recipientTimezone: flagStr(flags, 'timezone'),
        scheduledFor: flagStr(flags, 'scheduled-for'),
        localMorning: flagBool(flags, 'local-morning'),
        sourceUrls: flagList(flags, 'source-url'),
        sourceFiles: flagList(flags, 'source-file').length ? flagList(flags, 'source-file') : undefined,
        allowFollowup: flagBool(flags, 'followup'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Queued cold email ${res.approval.id} -> ${to} ("${subject}")`);
        if (res.outreach.scheduledFor) {
          console.log(`Scheduled for local send window: ${res.outreach.scheduledFor}`);
        }
        for (const f of res.lint.findings) {
          console.log(`  [LINT ${f.severity.toUpperCase()}] ${f.message}`);
        }
        for (const w of res.approval.checks.dedupe?.warnings ?? []) {
          console.log(`  [WARN] ${w}`);
        }
        console.log(`Run \`alice approve ${res.approval.id}\` after reviewing the draft.`);
      });
      return;
    }
    if (sub === 'followup') {
      if (flagBool(flags, 'due') || !flagStr(flags, 'id')) {
        const due = rt.email.listDueFollowups();
        printOutput({ ok: true, count: due.length, due }, asJson, () => {
          if (due.length === 0) {
            console.log('No follow-ups due.');
            return;
          }
          for (const d of due) {
            console.log(`${d.id} [step ${d.step ?? 1}/${d.maxSteps ?? 3}] ${d.recipientEmail} ("${d.subject}") due ${d.nextFollowupAt ?? 'now'}`);
          }
        });
        return;
      }
      const id = flagStr(flags, 'id')!;
      const body = flagStr(flags, 'body');
      if (!body) throw new Error('Required: --id <out_id> --body "..."');
      const res = rt.email.draftFollowup({
        outreachId: id,
        body,
        sourceUrls: flagList(flags, 'source-url').length ? flagList(flags, 'source-url') : undefined,
        cc: flagList(flags, 'cc').length ? flagList(flags, 'cc') : undefined,
        scheduledFor: flagStr(flags, 'scheduled-for'),
        localMorning: flagBool(flags, 'local-morning'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Queued same-thread follow-up ${res.approval.id} (Step ${res.outreach.step}/${res.outreach.maxSteps}) -> ${res.outreach.recipientEmail}`);
      });
      return;
    }
    if (sub === 'feedback') {
      if (flagBool(flags, 'list') || (!flagStr(flags, 'company') && !flagStr(flags, 'reason'))) {
        const summary = summarizeIcpFeedback(rt.ledgers);
        printOutput({ ok: true, ...summary }, asJson);
        return;
      }
      const company = flagStr(flags, 'company');
      const decision = flagStr(flags, 'decision') as 'accept' | 'partial' | 'reject' | undefined;
      const reason = flagStr(flags, 'reason');
      if (!company || !decision || !reason) {
        throw new Error('Required: --company "..." --decision accept|partial|reject --reason "..." [--rule "..."]');
      }
      const rec = recordIcpFeedback(rt.paths, rt.ledgers, {
        targetId: flagStr(flags, 'target-id'),
        company,
        companyDomain: flagStr(flags, 'domain'),
        contactName: flagStr(flags, 'contact'),
        decision,
        reason,
        ruleExtracted: flagStr(flags, 'rule'),
      });
      printOutput({ ok: true, feedback: rec }, asJson, () => {
        console.log(`Recorded ICP feedback ${rec.id} [${rec.decision.toUpperCase()}] for ${rec.company}: ${rec.reason}`);
      });
      return;
    }
    if (sub === 'report') {
      const days = Number(flagStr(flags, 'days') ?? 7);
      const report = buildOutreachReport(rt.ledgers, rt.policy, { days });
      printOutput({ ok: true, report }, asJson);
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

  if (cmd === 'portal') {
    if (sub === 'add') {
      const company = flagStr(flags, 'company');
      const portalName = flagStr(flags, 'name') ?? 'Vendor Portal';
      const portalUrl = flagStr(flags, 'url');
      if (!company || !portalUrl) {
        throw new Error('Required: --company "..." --url <https://...> [--name "..."] [--kind vendor_portal|public_tender]');
      }
      const rec = recordPortalEntry(rt.ledgers, {
        company,
        companyDomain: flagStr(flags, 'domain'),
        portalName,
        portalUrl,
        kind: (flagStr(flags, 'kind') as PortalKind | undefined) ?? 'vendor_portal',
        status: (flagStr(flags, 'status') as PortalStatus | undefined) ?? 'pending',
        projectName: flagStr(flags, 'project'),
        deadlineIso: flagStr(flags, 'deadline'),
        notes: flagStr(flags, 'notes'),
      });
      printOutput({ ok: true, portal: rec }, asJson, () => {
        console.log(`Recorded ${rec.kind} ${rec.id} for ${rec.company}: ${rec.portalName} [${rec.status}]`);
      });
      return;
    }
    if (sub === 'list' || !sub) {
      const upcomingStr = flagStr(flags, 'upcoming-days');
      const items = listPortals(rt.ledgers, {
        kind: flagStr(flags, 'kind') as PortalKind | undefined,
        status: flagStr(flags, 'status') as PortalStatus | undefined,
        upcomingDays: upcomingStr ? Number(upcomingStr) : undefined,
      });
      printOutput({ ok: true, count: items.length, portals: items }, asJson);
      return;
    }
  }

  if (cmd === 'ledger') {
    if (sub === 'export') {
      const outPath = flagStr(flags, 'out') ?? positional[2];
      const res = exportTargetsCsv(rt.ledgers, outPath);
      printOutput({ ok: true, rowCount: res.rowCount, outPath: res.outPath }, asJson, () => {
        if (res.outPath) {
          console.log(`Exported ${res.rowCount} target(s) to ${res.outPath}`);
        } else {
          console.log(res.csv);
        }
      });
      return;
    }
    if (sub === 'import') {
      const filePath = flagStr(flags, 'file') ?? positional[2];
      if (!filePath) throw new Error('Usage: alice ledger import <targets.csv>');
      const res = importTargetsCsv(rt.ledgers, { filePath });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(
          `Merged CSV: ${res.imported} imported, ${res.updated} updated, ${res.skipped} skipped, ${res.feedbackRecorded} ICP feedback rule(s) recorded.`,
        );
      });
      return;
    }
    if (sub === 'sync-lark') {
      const baseToken = flagStr(flags, 'base-token');
      const tableId = flagStr(flags, 'table-id');
      const direction = (flagStr(flags, 'direction') === 'pull' ? 'pull' : 'push') as 'push' | 'pull';
      if (!baseToken || !tableId) {
        throw new Error('Usage: alice ledger sync-lark --base-token <tok> --table-id <tbl> [--direction push|pull]');
      }
      const res = await syncTargetsWithLarkBitable({
        paths: rt.paths,
        policy: rt.policy,
        secrets: rt.secrets,
        ledgers: rt.ledgers,
        baseToken,
        tableId,
        direction,
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(`Lark Bitable ${res.direction}: ${res.syncedCount} synced, ${res.skippedCount} skipped.`);
      });
      return;
    }
  }

  if (cmd === 'source') {
    if (sub === 'web') {
      const url = flagStr(flags, 'url') ?? positional[2];
      if (!url) throw new Error('Usage: alice source web --url <https://...>');
      const res = await extractPublicSourcePage(url);
      printOutput({ ok: true, ...res }, asJson);
      return;
    }
    if (sub === 'search') {
      const provider = (flagStr(flags, 'provider') ?? '').toLowerCase() as SourcingProvider;
      const query = flagStr(flags, 'query');
      if (!provider || !query) {
        throw new Error('Usage: alice source search --provider coresignal|theirstack|brightdata|clay --query "..." [--region CA]');
      }
      const res = await searchSourcingProvider({
        provider,
        query,
        region: flagStr(flags, 'region'),
        limit: Number(flagStr(flags, 'limit') ?? 10),
        secrets: rt.secrets,
        ledgers: rt.ledgers,
      });
      printOutput({ ok: true, ...res }, asJson);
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
        comment: rt.linkedin.checkRateLimit('comment'),
        dm: rt.linkedin.checkRateLimit('dm'),
        post: rt.linkedin.checkRateLimit('post'),
      };
      const withdrawDue = rt.linkedin.listWithdrawDueInvites();
      printOutput(
        {
          ok: true,
          enabled: rt.policy.linkedin.enabled,
          accountTier: rt.policy.linkedin.accountTier,
          withdrawDueCount: withdrawDue.length,
          checks,
        },
        asJson,
      );
      return;
    }
    if (sub === 'withdraw-due') {
      const items = rt.linkedin.listWithdrawDueInvites();
      printOutput({ ok: true, count: items.length, invites: items }, asJson, () => {
        if (items.length === 0) {
          console.log('No pending LinkedIn invitations older than 21 days.');
          return;
        }
        for (const i of items) {
          console.log(`${i.id} sent ${i.timestamp.slice(0, 10)} -> ${i.targetUrl}`);
        }
      });
      return;
    }
    if (sub === 'mark') {
      const id = flagStr(flags, 'id');
      const status = flagStr(flags, 'status') as LinkedInInviteStatus | undefined;
      if (!id || !status) {
        throw new Error('Usage: alice linkedin mark --id <li_id> --status accepted|withdrawn|declined');
      }
      const updated = rt.linkedin.markInviteStatus(id, status);
      printOutput({ ok: true, activity: updated }, asJson);
      return;
    }
    if (sub === 'comment') {
      const targetUrl = flagStr(flags, 'target');
      const body = flagStr(flags, 'text');
      if (!targetUrl || !body) throw new Error('Required: --target <post-url> --text "..."');
      const item = rt.linkedin.draftAction({
        action: 'comment',
        targetUrl,
        body,
        company: flagStr(flags, 'company'),
        companyDomain: flagStr(flags, 'domain'),
        contactName: flagStr(flags, 'contact'),
      });
      printOutput({ ok: true, approval: item }, asJson, () => {
        console.log(`Queued LinkedIn warm-up comment ${item.id} -> ${targetUrl}`);
      });
      return;
    }
    if (sub === 'draft') {
      const action = (flagStr(flags, 'action') ?? 'dm') as LinkedInActionType;
      const targetUrl = flagStr(flags, 'target');
      const body = flagStr(flags, 'text');
      if (!targetUrl || !body) throw new Error('Required: --target <linkedin-url> --text "..."');
      const item = rt.linkedin.draftAction({
        action,
        targetUrl,
        body,
        company: flagStr(flags, 'company'),
        companyDomain: flagStr(flags, 'domain'),
        contactName: flagStr(flags, 'contact'),
      });
      printOutput({ ok: true, approval: item }, asJson, () => {
        console.log(`Queued LinkedIn ${action} draft ${item.id} -> ${targetUrl}`);
        for (const w of (item.metadata.warnings as string[] | undefined) ?? []) {
          console.log(`  [WARN] ${w}`);
        }
      });
      return;
    }
  }

  if (cmd === 'content') {
    if (sub === 'hooks') {
      if (flagBool(flags, 'list') || (!flagStr(flags, 'title') && !flagStr(flags, 'industry'))) {
        const hooks = listContentHooks(rt.paths, {
          industry: flagStr(flags, 'industry'),
          verifiedOnly: flagBool(flags, 'verified'),
        });
        printOutput({ ok: true, count: hooks.length, hooks }, asJson, () => {
          if (hooks.length === 0) {
            console.log('No content hooks logged yet. Add one with `alice content hooks --industry "..." --title "..." --source-url https://...`.');
            return;
          }
          for (const h of hooks) {
            const badge = h.sourceVerified ? 'VERIFIED' : 'VERIFY-SOURCE';
            console.log(`[${h.id}] [${badge}] (${h.industry}) ${h.title}${h.publishedDate ? ` (${h.publishedDate})` : ''}`);
            if (h.sourceUrl || h.sourceFile) console.log(`  Source: ${h.sourceUrl ?? h.sourceFile}`);
            for (const w of h.verificationWarnings) console.log(`  ! ${w}`);
          }
        });
        return;
      }

      const industry = flagStr(flags, 'industry');
      const title = flagStr(flags, 'title');
      if (!industry || !title) {
        throw new Error(
          'Usage: alice content hooks --industry "..." --title "..." [--summary "..."] [--source-title "..."] [--source-url https://...] [--source-file public/...] [--date YYYY-MM-DD] [--angle regulatory|cross_border_contrast|supply_chain_bottleneck|buyer_trap|field_case] [--persona "..."] [--verified]',
        );
      }
      const hook = addContentHook(rt.paths, rt.policy, {
        industry,
        title,
        hookSummary: flagStr(flags, 'summary'),
        companyAngle: flagStr(flags, 'company-angle'),
        angleType: flagStr(flags, 'angle') as ContentAngleType | undefined,
        sourceTitle: flagStr(flags, 'source-title'),
        sourceUrl: flagStr(flags, 'source-url'),
        sourceFile: flagStr(flags, 'source-file'),
        publishedDate: flagStr(flags, 'date'),
        verified: flags.verified !== undefined ? flagBool(flags, 'verified') : undefined,
        targetBuyerPersona: flagStr(flags, 'persona'),
      });
      printOutput({ ok: true, hook }, asJson, () => {
        console.log(`Saved content hook [${hook.id}] (${hook.industry}) — sourceVerified=${hook.sourceVerified}`);
        for (const w of hook.verificationWarnings) {
          console.log(`  ! ${w}`);
        }
        console.log(`Next: run \`alice content draft --hook ${hook.id}\` to generate 2-3 LinkedIn draft variants for human review.`);
      });
      return;
    }

    if (sub === 'draft') {
      const variantsRaw = flagStr(flags, 'variants');
      const variants = variantsRaw === '2' ? 2 : 3;
      const res = generateContentDrafts(rt.paths, rt.policy, {
        hookId: flagStr(flags, 'hook'),
        industry: flagStr(flags, 'industry'),
        topic: flagStr(flags, 'topic'),
        companyAngle: flagStr(flags, 'company-angle'),
        targetBuyerPersona: flagStr(flags, 'persona'),
        metricDelta: flagStr(flags, 'metric-delta'),
        sourceTitle: flagStr(flags, 'source-title'),
        sourceUrl: flagStr(flags, 'source-url'),
        sourceFile: flagStr(flags, 'source-file'),
        variants,
      });
      printOutput({ ok: true, count: res.drafts.length, ...res }, asJson, () => {
        console.log(`Generated ${res.drafts.length} human-review LinkedIn draft variant(s) (Disclosure Gate: PASSED; never auto-posted):`);
        for (const w of res.unverifiedWarnings) {
          console.log(`  [VERIFY BEFORE POSTING] ${w}`);
        }
        for (const d of res.drafts) {
          console.log(`\n--- [${d.id}] ${d.angleLabel}: ${d.title} ---`);
          console.log(d.body);
        }
        console.log('\nPick & edit your preferred variant manually, then log outcomes with `alice content log --id <cd_id> --status published --views N --buyer-question "..." --procurement-related`.');
      });
      return;
    }

    if (sub === 'comment') {
      const postUrl = flagStr(flags, 'post-url') ?? flagStr(flags, 'target');
      const postSummary = flagStr(flags, 'post-summary');
      if (!postUrl || !postSummary) {
        throw new Error(
          'Usage: alice content comment --post-url <https://www.linkedin.com/...> --post-summary "..." [--industry "..."] [--angle "..."] [--author-role "..."] [--text "..."]',
        );
      }
      const draft = draftLinkedInComment(rt.paths, rt.policy, {
        postUrl,
        postSummary,
        industry: flagStr(flags, 'industry'),
        angle: flagStr(flags, 'angle'),
        authorRole: flagStr(flags, 'author-role'),
        sourceUrl: flagStr(flags, 'source-url'),
        customText: flagStr(flags, 'text'),
      });
      printOutput({ ok: true, draft }, asJson, () => {
        console.log(`Drafted high-reach LinkedIn comment [${draft.id}] -> ${draft.targetPostUrl}`);
        console.log(`\n${draft.body}\n`);
        for (const w of draft.unverifiedWarnings) console.log(`  [WARN] ${w}`);
        console.log('Human review required — paste manually on LinkedIn after editing (zero auto-posting).');
      });
      return;
    }

    if (sub === 'log') {
      const id = flagStr(flags, 'id') ?? positional[2];
      if (!id) {
        throw new Error(
          'Usage: alice content log --id <cd_id> [--status draft|approved_for_manual_post|published|archived] [--published-url https://...] [--views N] [--likes N] [--comments N] [--buyer-question "..."] [--author-role "..."] [--procurement-related]',
        );
      }
      const numOpt = (k: string) => (flagStr(flags, k) !== undefined ? Number(flagStr(flags, k)) : undefined);
      const updated = logContentSignal(rt.paths, {
        id,
        status: flagStr(flags, 'status') as ContentDraftStatus | undefined,
        publishedUrl: flagStr(flags, 'published-url'),
        views: numOpt('views'),
        likes: numOpt('likes'),
        commentsCount: numOpt('comments'),
        buyerQuestion: flagStr(flags, 'buyer-question'),
        authorRole: flagStr(flags, 'author-role'),
        procurementRelated: flagBool(flags, 'procurement-related'),
      });
      printOutput({ ok: true, draft: updated }, asJson, () => {
        console.log(
          `Updated content draft [${updated.id}] (${updated.status}) — views=${updated.views ?? 0}, likes=${updated.likes ?? 0}, buyerSignals=${updated.buyerSignals.length} (${updated.buyerSignals.filter((s) => s.procurementRelated).length} procurement-related).`,
        );
      });
      return;
    }

    if (sub === 'status' || sub === 'list' || !sub) {
      const summary = summarizeContentSignals(rt.paths);
      const drafts = listContentDrafts(rt.paths, {
        kind: flagStr(flags, 'kind') as ContentDraftKind | undefined,
        status: flagStr(flags, 'status') as ContentDraftStatus | undefined,
      });
      printOutput({ ok: true, summary, drafts }, asJson, () => {
        console.log('=== Alice B2B Content & Buyer-Signal Status ===');
        console.log(`Hooks: ${summary.totalHooks} (${summary.verifiedHooks} source-verified, ${summary.unverifiedHooks} need verification)`);
        console.log(`Drafts: ${summary.postDraftsPendingReview} post draft(s) pending review · ${summary.publishedPosts} published · ${summary.commentDrafts} comment draft(s)`);
        console.log(`Vanity Reach (Secondary): ${summary.vanityMetrics.totalViews} views · ${summary.vanityMetrics.totalLikes} likes · ${summary.vanityMetrics.totalComments} comments`);
        console.log(`Real Buyer Signals (Primary): ${summary.buyerSignals.procurementQuestions} procurement-related question(s) out of ${summary.buyerSignals.totalQuestions} total`);
        console.log(`Verdict: ${summary.signalVerdict}`);
        if (summary.buyerSignals.recentProcurementSignals.length > 0) {
          console.log('\nRecent Procurement Questions:');
          for (const sig of summary.buyerSignals.recentProcurementSignals) {
            console.log(`  - [${sig.draftId}] (${sig.authorRole ?? 'Buyer'}) "${sig.question}"`);
          }
        }
      });
      return;
    }

    throw new Error('Usage: alice content <hooks|draft|comment|log|status>');
  }

  if (cmd === 'handoff') {
    if (sub === 'from-bob') {
      const summary = flagStr(flags, 'summary');
      if (!summary) {
        throw new Error(
          'Usage: alice handoff from-bob --side buy|sell|partner --vertical <v> --summary "..." [--region CA,AU] [--gap "..."] [--channel linkedin|email|both] [--persona "..."]',
        );
      }
      const side = (flagStr(flags, 'side') ?? 'partner') as HandoffSide;
      const vertical = flagStr(flags, 'vertical') ?? 'other';
      const channel = (flagStr(flags, 'channel') ?? 'both') as HandoffChannel;
      const handoff = createBobNoMatchHandoff(rt.paths, rt.policy, {
        side,
        vertical,
        regions: flagList(flags, 'region'),
        summary,
        gapNote: flagStr(flags, 'gap'),
        channel,
        persona: flagStr(flags, 'persona'),
      });
      printOutput({ ok: true, handoff }, asJson, () => {
        console.log(`Staged local Bob->Alice handoff [${handoff.id}] (${handoff.side} · ${handoff.vertical})`);
        console.log(`Guardrails: identity=${handoff.identityRule} | bobEnrollment=${handoff.bobEnrollmentRule} | humanReviewRequired=true`);
        if (handoff.gapNote) console.log(`Pool gap noted: ${handoff.gapNote}`);
        console.log('\nSuggested Public Search Queries:');
        for (const q of handoff.suggestedSearchQueries) console.log(`  - ${q}`);
        if (handoff.linkedinDraftTemplate) {
          console.log('\nLinkedIn Connect Note Draft (<=200 chars, your own identity):');
          console.log(`  ${handoff.linkedinDraftTemplate.connectNoteMax200}`);
        }
        if (handoff.coldEmailDraftTemplate) {
          console.log(`\nCold Email Draft Template (Subject: ${handoff.coldEmailDraftTemplate.subject}):`);
          console.log(handoff.coldEmailDraftTemplate.body);
        }
        console.log('\nNext local commands (always stop at human review):');
        for (const nextCmd of handoff.nextCommands) console.log(`  $ ${nextCmd}`);
      });
      return;
    }

    if (sub === 'list' || !sub) {
      const handoffs = listBobHandoffs(rt.paths);
      printOutput({ ok: true, count: handoffs.length, handoffs }, asJson, () => {
        if (handoffs.length === 0) {
          console.log('No Bob->Alice handoffs staged yet.');
          return;
        }
        for (const h of handoffs) {
          console.log(`[${h.id}] (${h.status}) ${h.side.toUpperCase()} ${h.vertical} [${h.regions.join(',') || 'global'}] — ${h.summary}`);
        }
      });
      return;
    }

    if (sub === 'mark') {
      const id = positional[2] ?? flagStr(flags, 'id');
      const status = flagStr(flags, 'status') as BobHandoffStatus | undefined;
      if (!id || !status || !['staged', 'outreach_drafted', 'closed'].includes(status)) {
        throw new Error('Usage: alice handoff mark <bh_id> --status staged|outreach_drafted|closed');
      }
      const updated = updateBobHandoffStatus(rt.paths, id, status);
      printOutput({ ok: true, handoff: updated }, asJson, () => {
        console.log(`Marked handoff [${updated.id}] as ${updated.status}.`);
      });
      return;
    }

    throw new Error('Usage: alice handoff <from-bob|list|mark>');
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
      const beforeSendIso = new Date().toISOString();
      const res = await rt.bobBridge.executeApproved(approved.id);
      if (flagBool(flags, 'wait')) {
        const timeoutSeconds = Number(flagStr(flags, 'timeout') ?? 90);
        const reply = await rt.bobBridge.waitForReply({ sinceIso: beforeSendIso, timeoutSeconds });
        printOutput({ ok: true, ...res, reply }, asJson, () => {
          console.log(`Approved & sent ${res.approval.id} to Bob via ${res.record.rail}.`);
          if (reply.received) {
            for (const t of reply.turns) {
              console.log(`\nBob replied (${t.bubbleCount} bubble(s)):\n${t.text}`);
            }
          } else {
            console.log(`Sent! No reply within ${timeoutSeconds}s — run \`alice bob status\` shortly.`);
          }
        });
        return;
      }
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
    if (approved.kind === 'cua_action') {
      const res = await rt.cua.executeApproved(approved.id);
      printOutput({ ok: res.result.ok, ...res }, asJson, () => {
        console.log(`Approved & executed CUA action ${res.approval.id} (${res.result.tool}).`);
        if (res.result.text) console.log(res.result.text);
        for (const img of res.result.images) {
          console.log(`  - image: ${img.savedPath ?? '(in-memory)'} (${img.bytes} bytes)`);
        }
      });
      if (!res.result.ok) process.exitCode = 1;
      return;
    }
    printOutput({ ok: true, approval: approved }, asJson);
    return;
  }

  if (cmd === 'vault') {
    if (sub === 'list') {
      const store = loadVault(rt.paths);
      printOutput({ ok: true, count: store.entries.length, entries: store.entries }, asJson, () => {
        if (store.entries.length === 0) {
          console.log('Local verification vault is empty (0 items; zero data ever uploaded automatically).');
          return;
        }
        for (const e of store.entries) {
          console.log(`[${e.id}] (${e.type}) ${e.title} — verified ${e.verifiedDate}`);
          console.log(`  ${e.summary}`);
        }
      });
      return;
    }
    if (sub === 'add') {
      const type = flagStr(flags, 'type') as VaultItemType | undefined;
      const title = flagStr(flags, 'title');
      const summary = flagStr(flags, 'summary');
      if (!type || !title || !summary) {
        throw new Error(
          'Usage: alice vault add --type business_license|po_authority|pof_redacted|historical_contract|oem_auth_letter|warehouse_video --title "..." --summary "..." [--verified-date YYYY-MM-DD] [--jurisdiction CA]',
        );
      }
      const res = addVaultEntry(
        rt.paths,
        {
          type,
          title,
          summary,
          verifiedDate: flagStr(flags, 'verified-date'),
          expiresDate: flagStr(flags, 'expires-date'),
          jurisdiction: flagStr(flags, 'jurisdiction'),
          localDocRef: flagStr(flags, 'local-doc'),
        },
        rt.policy.disclosure.blocklistTerms,
      );
      if (!res.ok) {
        printOutput(res, asJson, () => {
          console.error('Vault blocked:');
          for (const r of res.reasons) console.error(`  - ${r}`);
        });
        process.exitCode = 1;
        return;
      }
      printOutput(res, asJson, () => {
        console.log(`Saved [${res.entry.id}] (${res.entry.type}) to local 0600 vault (${res.vaultPath}).`);
      });
      return;
    }
    if (sub === 'remove') {
      const id = positional[2];
      if (!id) throw new Error('Usage: alice vault remove <vlt_id>');
      const removed = removeVaultEntry(rt.paths, id);
      printOutput({ ok: removed, id }, asJson, () => {
        console.log(removed ? `Removed ${id} from local vault.` : `Vault item ${id} not found.`);
      });
      return;
    }
    if (sub === 'share-bob') {
      const store = loadVault(rt.paths);
      const types = flagList(flags, 'type') as VaultItemType[];
      const card = buildBobVerificationCard(store.entries, {
        types: types.length ? types : undefined,
        contextNote: flagStr(flags, 'note'),
        blocklistTerms: rt.policy.disclosure.blocklistTerms,
      });
      if (!card.ok) {
        printOutput(card, asJson, () => {
          console.error('Cannot prepare Bob verification summary:');
          for (const r of card.reasons) console.error(`  - ${r}`);
        });
        process.exitCode = 1;
        return;
      }
      const rail = (flagStr(flags, 'rail') as 'imessage' | 'email' | undefined) ?? rt.policy.bob.defaultRail;
      const approval = rt.bobBridge.draftMessage({ text: card.text, rail });
      printOutput({ ok: true, approval, includedVaultIds: card.includedIds }, asJson, () => {
        console.log(`Staged redacted verification card for Bob (${approval.id}) via ${rail}.`);
        console.log(`Preview:\n${card.text}`);
        console.log(`\nReview carefully, then run: alice approve ${approval.id} --wait`);
      });
      return;
    }
    throw new Error('Usage: alice vault <list|add|remove|share-bob>');
  }

  if (cmd === 'deal') {
    const parseBuyerReq = (): BuyerRequirement | undefined => {
      const contractQty = flagStr(flags, 'contract-qty') ? Number(flagStr(flags, 'contract-qty')) : undefined;
      const firstBatchQty = flagStr(flags, 'first-batch-qty') ? Number(flagStr(flags, 'first-batch-qty')) : undefined;
      const requiredSystemMemoryTb = flagStr(flags, 'require-ram-tb') ? Number(flagStr(flags, 'require-ram-tb')) : undefined;
      const buyerUseCase = flagStr(flags, 'use-case') as BuyerRequirement['buyerUseCase'];
      if (!contractQty && !firstBatchQty && !requiredSystemMemoryTb && !buyerUseCase) return undefined;
      return { contractQty, firstBatchQty, requiredSystemMemoryTb, buyerUseCase };
    };

    if (sub === 'audit') {
      const label = flagStr(flags, 'label') ?? 'Quote 1';
      const numOpt = (k: string) => (flagStr(flags, k) !== undefined ? Number(flagStr(flags, k)) : undefined);
      const quote: DealQuoteInput = {
        label,
        rawText: flagStr(flags, 'text'),
        gpuModel: flagStr(flags, 'model'),
        formFactor: flagStr(flags, 'form-factor') as DealQuoteInput['formFactor'],
        serverAttribution: flagStr(flags, 'attribution') as DealQuoteInput['serverAttribution'],
        hardwareCondition: flagStr(flags, 'condition') as DealQuoteInput['hardwareCondition'],
        supplyRole: flagStr(flags, 'role') as DealQuoteInput['supplyRole'],
        supplyStatus: flagStr(flags, 'supply-status') as DealQuoteInput['supplyStatus'],
        pricingBasis: flagStr(flags, 'pricing-basis') as DealQuoteInput['pricingBasis'],
        includesWarranty: flags['includes-warranty'] !== undefined ? flagBool(flags, 'includes-warranty') : undefined,
        oemWarrantyProof: flagStr(flags, 'warranty-proof') as DealQuoteInput['oemWarrantyProof'],
        systemMemoryTb: numOpt('ram-tb'),
        availableQty: numOpt('qty'),
        minOrderQty: numOpt('moq'),
        splitAllowed:
          flagStr(flags, 'split-allowed') !== undefined
            ? flagStr(flags, 'split-allowed') === 'true'
            : undefined,
        endUserOnly: flagBool(flags, 'end-user-only') || undefined,
        currency: flagStr(flags, 'currency') as DealQuoteInput['currency'],
        taxIncluded: flags['tax-included'] !== undefined ? flagBool(flags, 'tax-included') : undefined,
        contractUnitPrice: numOpt('contract-price'),
        techFee: numOpt('tech-fee'),
        brokerFee: numOpt('broker-fee'),
        otherFee: numOpt('other-fee'),
        commissionPayer: flagStr(flags, 'commission-payer') as DealQuoteInput['commissionPayer'],
        pickupNoticeHours: numOpt('pickup-notice-hours'),
        tradeFlowOrder: flagStr(flags, 'trade-flow') as DealQuoteInput['tradeFlowOrder'],
        testLocation: flagStr(flags, 'test-site') as DealQuoteInput['testLocation'],
        stockLocation: flagStr(flags, 'location'),
        lastVerifiedAt: flagStr(flags, 'last-verified-at'),
      };
      const report = auditDealQuote(quote, parseBuyerReq());
      let savedLead: ReturnType<typeof addDealLead> | undefined;
      if (flagBool(flags, 'save-lead')) {
        savedLead = addDealLead(rt.paths, {
          side: (flagStr(flags, 'side') as DealLeadSide | undefined) ?? 'sell',
          channel: (flagStr(flags, 'channel') as DealLeadChannel | undefined) ?? 'wechat',
          contactName: flagStr(flags, 'contact') ?? report.label,
          model: report.normalized.gpuModel,
          qty: report.normalized.availableQty,
          moq: report.normalized.minOrderQty,
          splitAllowed: report.normalized.splitAllowed,
          systemMemoryTb: report.normalized.systemMemoryTb,
          location: report.normalized.stockLocation,
          allInPriceNote:
            report.allInUnitPrice !== undefined
              ? `${report.allInUnitPrice} ${report.normalized.currency ?? ''}`.trim()
              : undefined,
          missingChecks: report.missingBaseFields,
          note: `Audited via alice deal audit (${report.verdict}; ${report.risks.length} risk flag(s))`,
        });
      }

      let stagedBobApproval: ReturnType<typeof rt.bobBridge.draftMessage> | undefined;
      if (flagBool(flags, 'stage-bob')) {
        const buyerReq = parseBuyerReq();
        const rail =
          (flagStr(flags, 'rail') as 'imessage' | 'email' | undefined) ?? rt.policy.bob.defaultRail;
        const bobSummary = [
          `Audited a ${report.normalized.gpuModel ?? 'GPU'} ${report.normalized.formFactor ?? 'server'} opportunity (${report.normalized.systemMemoryTb ? `${report.normalized.systemMemoryTb}T RAM, ` : ''}${report.normalized.stockLocation ?? 'region TBD'}, ${report.normalized.supplyStatus ?? 'status TBD'}).`,
          buyerReq?.contractQty
            ? `Looking for verified counterparties matching contract qty ${buyerReq.contractQty}${buyerReq.firstBatchQty ? ` (first batch ${buyerReq.firstBatchQty})` : ''}.`
            : `Looking for verified counterparties with transparent all-in pricing and confirmed MOQ/split terms.`,
          'Anonymized pitch first; double opt-in before revealing identities.',
        ].join(' ');
        stagedBobApproval = rt.bobBridge.draftMessage({ text: bobSummary, rail });
      }

      printOutput(
        {
          ok: report.verdict !== 'mismatch',
          ...report,
          ...(savedLead ? { savedLead } : {}),
          ...(stagedBobApproval ? { stagedBobApproval } : {}),
        },
        asJson,
        () => {
          console.log(`Deal Audit: ${report.label} -> ${report.verdict.toUpperCase()}`);
          if (report.allInUnitPrice !== undefined) {
            console.log(
              `  All-in Unit Price: ${report.allInUnitPrice} ${report.normalized.currency ?? '(currency?)'} (contract ${report.normalized.contractUnitPrice} + extra fees ${report.extraFeeTotal})`,
            );
          }
          if (report.batchFingerprint) console.log(`  Batch Fingerprint: ${report.batchFingerprint}`);
          if (report.missingBaseFields.length) {
            console.log(`  Missing 6 Base Fields (${report.missingBaseFields.length}):`);
            for (const m of report.missingBaseFields) console.log(`    - ${m}`);
          }
          if (report.risks.length) {
            console.log(`  Risks (${report.risks.length}):`);
            for (const r of report.risks) console.log(`    [${r.severity.toUpperCase()}] ${r.message}`);
          }
          if (report.clarifyingQuestions.length) {
            console.log('  Recommended Clarifying Questions:');
            for (const qText of report.clarifyingQuestions) console.log(`    ? ${qText}`);
          }
          if (savedLead) {
            console.log(
              `\nSaved to deal leads: [${savedLead.lead.id}]${savedLead.duplicateBatchMatches.length ? ` (WARNING: ${savedLead.duplicateBatchMatches.length} duplicate batch match(es)!)` : ''}`,
            );
          }
          if (stagedBobApproval) {
            console.log(
              `\nStaged anonymized Bob draft: ${stagedBobApproval.id} -> run \`alice approve ${stagedBobApproval.id} --wait\` to send.`,
            );
          }
        },
      );
      return;
    }

    if (sub === 'compare') {
      const file = flagStr(flags, 'file');
      if (!file) {
        throw new Error('Usage: alice deal compare --file <quotes.json> [--contract-qty 32] [--require-ram-tb 4]');
      }
      const quotes = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) as DealQuoteInput[];
      if (!Array.isArray(quotes) || quotes.length === 0) {
        throw new Error('quotes.json must be a non-empty JSON array of DealQuoteInput objects.');
      }
      const cmp = compareDealQuotes(quotes, parseBuyerReq());
      printOutput({ ok: true, ...cmp }, asJson, () => {
        console.log('=== All-In Unit Cost Ranking ===');
        for (const row of cmp.rankedByAllInPrice) {
          console.log(
            `- ${row.label}: all-in ${row.allInUnitPrice ?? '?'} ${row.currency} (contract ${row.contractUnitPrice ?? '?'} + fees ${row.extraFeeTotal}) [${row.verdict}]`,
          );
        }
        if (cmp.priceReversalAlert) console.log(`\n! ${cmp.priceReversalAlert}`);
        for (const w of cmp.crossQuoteWarnings) console.log(`! ${w}`);
      });
      return;
    }

    throw new Error('Usage: alice deal <audit|compare>');
  }

  if (cmd === 'seller') {
    if (sub === 'add') {
      const name = flagStr(flags, 'name');
      if (!name) {
        throw new Error(
          'Usage: alice seller add --name "..." [--website https://...] [--email ...] [--phone ...] [--location "..."] [--role asset_holder|liquidator|refurbisher|authorized_reseller|oem|broker] [--scale-claim "..."] [--scale-verified] [--source-url https://...]',
        );
      }
      const res = addSeller(rt.paths, {
        name,
        legalEntity: flagStr(flags, 'legal-entity'),
        website: flagStr(flags, 'website'),
        email: flagStr(flags, 'email'),
        phone: flagStr(flags, 'phone'),
        location: flagStr(flags, 'location'),
        role: flagStr(flags, 'role') as SellerRole | undefined,
        scaleClaim: flagStr(flags, 'scale-claim'),
        scaleVerified: flagBool(flags, 'scale-verified'),
        acceptsDisclosedRep: flagStr(flags, 'accepts-rep') as 'yes' | 'no' | 'unknown' | undefined,
        sourceUrl: flagStr(flags, 'source-url'),
        notes: flagStr(flags, 'notes'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(
          `${res.deduplicated ? 'Updated existing' : 'Added'} seller [${res.seller.id}] ${res.seller.name} (${res.seller.role}${res.seller.location ? ` · ${res.seller.location}` : ''})`,
        );
      });
      return;
    }

    if (sub === 'list') {
      const sellers = listSellers(rt.paths);
      const listings = listSellerListings(rt.paths);
      const lots = listPhysicalLots(rt.paths);
      printOutput({ ok: true, count: sellers.length, sellers, listingsCount: listings.length, lotsCount: lots.length }, asJson, () => {
        if (sellers.length === 0) {
          console.log('No sellers tracked yet. Add one with `alice seller add --name "..." --website https://...`.');
          return;
        }
        for (const s of sellers) {
          const lc = listings.filter((l) => l.sellerId === s.id).length;
          const lotc = lots.filter((lt) => lt.sellerId === s.id).length;
          console.log(`[${s.id}] ${s.name} (${s.role}) | ${s.location ?? 'location TBD'} | ${s.email ?? s.website ?? 'no contact'} | ${lc} listing(s), ${lotc} lot(s)`);
        }
      });
      return;
    }

    if (sub === 'add-listing') {
      const sellerId = flagStr(flags, 'seller');
      const model = flagStr(flags, 'model');
      const listingUrl = flagStr(flags, 'url');
      if (!sellerId || !model || !listingUrl) {
        throw new Error(
          'Usage: alice seller add-listing --seller <slr_id> --model "..." --url <https://...> [--scope complete_server|gpu_tray_sled|bare_card|component|turbine_package|other] [--condition used_refurbished|new_surplus|new] [--stock in_stock|out_of_stock|quote_only|unknown] [--price-usd N] [--price-basis firm|indicative|starting_price] [--specs "..."] [--warranty "..."]',
        );
      }
      const rec = addSellerListing(rt.paths, {
        sellerId,
        model,
        deliverableScope: flagStr(flags, 'scope') as DeliverableScope | undefined,
        condition: flagStr(flags, 'condition') as ListingCondition | undefined,
        stockStatus: flagStr(flags, 'stock') as StockStatus | undefined,
        priceUsd: flagStr(flags, 'price-usd') !== undefined ? Number(flagStr(flags, 'price-usd')) : undefined,
        priceBasis: flagStr(flags, 'price-basis') as PriceBasis | undefined,
        specsSummary: flagStr(flags, 'specs'),
        missingSpecs: flagList(flags, 'missing'),
        warrantyNote: flagStr(flags, 'warranty'),
        listingUrl,
        capturedDate: flagStr(flags, 'date'),
      });
      printOutput({ ok: true, listing: rec }, asJson, () => {
        console.log(
          `Recorded listing [${rec.id}] ${rec.sellerName} — ${rec.model} (${rec.deliverableScope}, ${rec.stockStatus}, ${rec.priceUsd !== undefined ? `$${rec.priceUsd.toLocaleString()}` : 'quote-only'}) | comparable=${rec.comparableForUsedCompleteAvg}`,
        );
        for (const r of rec.exclusionReasons) console.log(`  ! EXCLUDED: ${r}`);
        if (rec.sameMerchantVariantWarning) console.log(`  ! VARIANT: ${rec.sameMerchantVariantWarning}`);
      });
      return;
    }

    if (sub === 'add-lot') {
      const sellerId = flagStr(flags, 'seller');
      const model = flagStr(flags, 'model');
      if (!sellerId || !model) {
        throw new Error(
          'Usage: alice seller add-lot --seller <slr_id> --model "..." [--listing <lst_id>] [--qty N] [--warehouse "Atlanta, GA"] [--custody owned|consigned|source_to_order|unknown] [--powered yes|no|unknown] [--inspection-date YYYY-MM-DD] [--release-date YYYY-MM-DD] [--outcome active|can_source_only|duplicate_forward|no_reply|rejected|contradiction]',
        );
      }
      const rec = addPhysicalLot(rt.paths, {
        sellerId,
        listingId: flagStr(flags, 'listing'),
        model,
        qty: flagStr(flags, 'qty') !== undefined ? Number(flagStr(flags, 'qty')) : undefined,
        warehouseLocation: flagStr(flags, 'warehouse'),
        custody: flagStr(flags, 'custody') as LotCustody | undefined,
        poweredForTest: flagStr(flags, 'powered') as 'yes' | 'no' | 'unknown' | undefined,
        earliestInspectionDate: flagStr(flags, 'inspection-date'),
        earliestReleaseDate: flagStr(flags, 'release-date'),
        quoteExpiresAt: flagStr(flags, 'expires'),
        redactedAssetSchedule: flagBool(flags, 'redacted-schedule'),
        complianceReviewStatus: flagStr(flags, 'compliance') as 'pending' | 'cleared' | 'blocked' | undefined,
        outcomeStatus: flagStr(flags, 'outcome') as LotOutcomeStatus | undefined,
        notes: flagStr(flags, 'notes'),
      });
      printOutput({ ok: true, lot: rec }, asJson, () => {
        console.log(
          `Recorded physical lot [${rec.id}] ${rec.sellerName} — ${rec.model} qty=${rec.qty ?? '?'} custody=${rec.custody} inspection=${rec.earliestInspectionDate} release=${rec.earliestReleaseDate} (${rec.outcomeStatus})`,
        );
      });
      return;
    }

    if (sub === 'report' || !sub) {
      const report = buildSellerVerificationReport(rt.paths, {
        model: flagStr(flags, 'model'),
      });
      printOutput({ ok: true, report }, asJson, () => {
        console.log(`=== 3-Layer Seller / Listing / Physical-Lot Report${report.modelFilter ? ` (${report.modelFilter})` : ''} ===`);
        console.log(
          `Sellers: ${report.totals.distinctSellers} | Listings: ${report.totals.totalListings} (${report.totals.comparableListings} comparable across ${report.totals.distinctComparableSellers} distinct seller(s); ${report.totals.excludedListings} excluded) | Active Lots: ${report.totals.activePhysicalLots} (${report.totals.ownedPhysicalLots} owned)`,
        );
        console.log(
          `Comparable Used Complete-System Average: ${report.comparableAverageUsd !== null ? `$${report.comparableAverageUsd.toLocaleString()} USD` : 'N/A'} — ${report.comparableAverageNote}`,
        );
        if (report.sameMerchantVariantWarnings.length > 0) {
          console.log('\nSame-Merchant Variant Warnings:');
          for (const w of report.sameMerchantVariantWarnings) console.log(`  ! ${w}`);
        }
        if (report.excludedListings.length > 0) {
          console.log(`\nExcluded Listings (${report.excludedListings.length}):`);
          for (const ex of report.excludedListings) {
            console.log(`  - [${ex.listingId}] ${ex.sellerName} (${ex.model}): ${ex.reasons.join('; ')}`);
          }
        }
      });
      return;
    }

    if (sub === 'draft-enquiry') {
      const sellerId = flagStr(flags, 'seller');
      const model = flagStr(flags, 'model');
      if (!sellerId || !model) {
        throw new Error(
          'Usage: alice seller draft-enquiry --seller <slr_id> --model "8-GPU H100 / H200" [--mode direct_buyer|disclosed_rep] [--quantities "1, 8, and 32 systems"] [--location "US warehouse"]',
        );
      }
      const mode = flagStr(flags, 'mode') === 'disclosed_rep' ? 'disclosed_rep' : 'direct_buyer';
      const draft = draftSellerEnquiry(rt.paths, rt.policy, {
        sellerId,
        model,
        mode,
        referenceQuantities: flagStr(flags, 'quantities'),
        locationNote: flagStr(flags, 'location'),
      });
      printOutput({ ok: true, draft }, asJson, () => {
        console.log(`Draft Enquiry (${draft.mode}) -> ${draft.sellerName}${draft.toEmail ? ` <${draft.toEmail}>` : ''}`);
        console.log(`Subject: ${draft.subject}\n`);
        console.log(draft.body);
        console.log('\nDisclosure Gate: PASSED. Non-binding notice included. Human review required before sending.');
      });
      return;
    }

    throw new Error('Usage: alice seller <add|list|add-listing|add-lot|report|draft-enquiry>');
  }

  if (cmd === 'econ') {
    if (sub === 'workloads') {
      const workloads = Object.values(INFERENCE_WORKLOADS);
      printOutput({ ok: true, count: workloads.length, workloads }, asJson, () => {
        console.log(`Published 8-GPU Inference Benchmark Workloads (${workloads.length}):`);
        for (const w of workloads) {
          const tps = w.outputTokensPerSecPerServer;
          console.log(
            `  - ${w.id} (${w.category}): 6000 SE=${tps['6000_se'] ?? 'n/a'} | H100=${tps.h100 ?? 'n/a'} | H200=${tps.h200 ?? 'n/a'} out tok/s`,
          );
          console.log(`      ${w.label} — ${w.sourceNote}`);
        }
      });
      return;
    }

    if (sub === 'compare' || !sub) {
      const workloadArg = flagStr(flags, 'workload') ?? 'all';
      const validWorkloads = new Set<string>(['all', ...Object.keys(INFERENCE_WORKLOADS)]);
      if (!validWorkloads.has(workloadArg)) {
        throw new Error(
          `Unknown workload "${workloadArg}". Use: ${[...validWorkloads].join(', ')}`,
        );
      }

      const numOpt = (key: string): number | undefined => {
        const raw = flagStr(flags, key);
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error(`Invalid numeric value for --${key}: "${raw}"`);
        return n;
      };

      const priceOverrides: Partial<Record<GpuPlatformId, number>> = {};
      const p6000 = numOpt('price-6000');
      const pH100Used = numOpt('price-h100-used');
      const pH100New = numOpt('price-h100-new');
      const pH200New = numOpt('price-h200-new');
      const pH200Used = numOpt('price-h200-used');
      if (p6000 !== undefined) priceOverrides.rtx_pro_6000_se = p6000;
      if (pH100Used !== undefined) priceOverrides.h100_sxm_used = pH100Used;
      if (pH100New !== undefined) priceOverrides.h100_sxm_new = pH100New;
      if (pH200New !== undefined) priceOverrides.h200_sxm_new = pH200New;
      if (pH200Used !== undefined) priceOverrides.h200_sxm_used = pH200Used;

      const powerOverrides: Partial<Record<'6000_se' | 'h100' | 'h200', number>> = {};
      const rtxKw = numOpt('rtx-kw');
      const hgxKw = numOpt('hgx-kw');
      if (rtxKw !== undefined) powerOverrides['6000_se'] = rtxKw;
      if (hgxKw !== undefined) {
        powerOverrides.h100 = hgxKw;
        powerOverrides.h200 = hgxKw;
      }

      const report = evaluateInferenceEconomics({
        powerMw: numOpt('mw'),
        isItPower: flagBool(flags, 'it-power'),
        pue: numOpt('pue'),
        externalItOverheadPct: numOpt('it-overhead'),
        extraInfraCapexPct: numOpt('extra-capex'),
        electricityUsdPerKwh: numOpt('electricity'),
        coloOpsUsdPerItKwMonth: numOpt('colo-ops'),
        utilization: numOpt('util'),
        idlePowerRatio: numOpt('idle-power'),
        depreciationYears: numOpt('years'),
        usedDepreciationYears: numOpt('used-years'),
        budgetUsdMillions: numOpt('budget-m'),
        workload: workloadArg as InferenceWorkloadId | 'all',
        serverPowerKwOverrides: Object.keys(powerOverrides).length > 0 ? powerOverrides : undefined,
        serverPriceOverridesUsd: Object.keys(priceOverrides).length > 0 ? priceOverrides : undefined,
      });

      printOutput({ ok: true, report, platformNotes: GPU_PLATFORMS }, asJson, () => {
        const a = report.assumptions;
        console.log(
          `=== Power-to-Token Inference Economics (${a.powerMw} MW ${a.isItPower ? 'IT' : `gross / PUE ${a.pue}`} -> ${a.gpuServerPowerMw} MW GPU load) ===`,
        );
        console.log(
          `Assumptions: util=${Math.round(a.utilization * 100)}% | elec=$${a.electricityUsdPerKwh}/kWh | colo/ops=$${a.coloOpsUsdPerItKwMonth}/IT-kW-mo | dep=${a.depreciationYears}yr (used=${a.usedDepreciationYears}yr) | +${Math.round(a.extraInfraCapexPct * 100)}% infra CapEx | budget=$${a.budgetUsdMillions}M`,
        );

        console.log('\nPlatform Capacity, CapEx & Owner Breakeven:');
        for (const p of report.platforms) {
          const srvCapexM = (p.totalServerCapexUsd / 1_000_000).toFixed(2);
          console.log(
            `  - ${p.label}: ${p.serverCount.toLocaleString()} servers (${p.gpuCount.toLocaleString()} GPUs, ${p.serverPowerKw} kW/srv) | $${p.serverPriceUsd.toLocaleString()}/srv ($${srvCapexM}M total) | breakeven $${p.breakevenMonthlyRentAtUtilUsd.toLocaleString()}/mo ($${p.breakevenGpuHourAtUtilUsd.toFixed(2)}/GPU-hr)`,
          );
        }
        console.log(
          `  * HGX Peak-Power Sensitivity (${report.hgxPeakPowerSensitivity.hgxMaxPowerKw} kW DGX max): ${report.hgxPeakPowerSensitivity.hgxServersAtMaxPower.toLocaleString()} HGX servers (-${report.hgxPeakPowerSensitivity.reductionVsBaselinePct}% vs baseline)`,
        );

        for (const w of report.workloads) {
          console.log(`\nWorkload: ${w.label} [${w.workloadId}]`);
          for (const row of w.platforms) {
            if (row.outputTokensPerSecPerServer === null) {
              console.log(`  - ${row.label}: no comparable published benchmark`);
              continue;
            }
            console.log(
              `  - ${row.label}: ${row.clusterPeakMillionTokensPerSec} M tok/s peak | ${row.effectiveMillionTokensPerSecPerMw} M tok/s/MW (eff) | ${row.effectiveMillionTokensPerSecPerBudgetBlock} M tok/s/$${a.budgetUsdMillions}M | owned $${row.ownedCostPerMillionTokensUsd}/1M | 1yr-lease $${row.oneYearLeaseCostPerMillionTokensUsd ?? 'n/a'}/1M`,
            );
          }
          if (w.rtx6000ParityMonthlyLeaseVsH200Usd !== null) {
            console.log(
              `  -> RTX PRO 6000 SE parity monthly rent vs H200 ($27,700/mo): $${w.rtx6000ParityMonthlyLeaseVsH200Usd.toLocaleString()}/mo`,
            );
          }
        }

        console.log(`\nRecommendation:\n  ${report.recommendationSummary}`);
        console.log('\nEvidence Boundaries:');
        for (const b of report.evidenceBoundaries) console.log(`  - ${b}`);
      });
      return;
    }

    throw new Error('Usage: alice econ <compare|workloads> [options]');
  }

  if (cmd === 'lead') {
    if (sub === 'add') {
      const side = (flagStr(flags, 'side') as DealLeadSide | undefined) ?? 'sell';
      const contactName = flagStr(flags, 'contact');
      if (!contactName) {
        throw new Error(
          'Usage: alice lead add --side buy|sell|broker --contact "..." [--channel wechat|xhs|lark] [--model B300] [--qty 256] [--moq 32] [--ram-tb 4] [--location Shenzhen] [--price "..."] [--note "..."]',
        );
      }
      const res = addDealLead(rt.paths, {
        side,
        channel: flagStr(flags, 'channel') as DealLeadChannel | undefined,
        contactName,
        company: flagStr(flags, 'company'),
        vertical: flagStr(flags, 'vertical'),
        model: flagStr(flags, 'model'),
        qty: flagStr(flags, 'qty') ? Number(flagStr(flags, 'qty')) : undefined,
        moq: flagStr(flags, 'moq') ? Number(flagStr(flags, 'moq')) : undefined,
        splitAllowed:
          flagStr(flags, 'split-allowed') !== undefined
            ? flagStr(flags, 'split-allowed') === 'true'
            : undefined,
        systemMemoryTb: flagStr(flags, 'ram-tb') ? Number(flagStr(flags, 'ram-tb')) : undefined,
        location: flagStr(flags, 'location'),
        allInPriceNote: flagStr(flags, 'price'),
        verifiedItems: flagList(flags, 'verify-item'),
        missingChecks: flagList(flags, 'missing'),
        note: flagStr(flags, 'note'),
      });
      printOutput({ ok: true, ...res }, asJson, () => {
        console.log(
          `Recorded lead [${res.lead.id}] (${res.lead.side} via ${res.lead.channel}) ${res.lead.contactName}${res.lead.batchFingerprint ? ` · batch=${res.lead.batchFingerprint}` : ''}`,
        );
        if (res.duplicateBatchMatches.length > 0) {
          console.log(
            `  ! WARNING: ${res.duplicateBatchMatches.length} active lead(s) share batch fingerprint ${res.lead.batchFingerprint} — do NOT double-count inventory!`,
          );
        }
      });
      return;
    }

    if (sub === 'list') {
      const sideFilter = flagStr(flags, 'side');
      const leads = listDealLeads(rt.paths).filter((l) => !sideFilter || l.side === sideFilter);
      printOutput({ ok: true, count: leads.length, leads }, asJson, () => {
        if (leads.length === 0) {
          console.log('No deal leads tracked yet. Add one with `alice lead add`.');
          return;
        }
        for (const l of leads) {
          console.log(
            `[${l.id}] ${l.side.toUpperCase()} (${l.status}) ${l.contactName} via ${l.channel} | ${l.model ?? l.vertical} qty=${l.qty ?? '?'} moq=${l.moq ?? '?'} | verified=${l.verifiedItems.join(',') || 'none'} | lastCheck=${l.lastVerifiedAt.slice(0, 10)}`,
          );
        }
      });
      return;
    }

    if (sub === 'stale') {
      const hours = Number(flagStr(flags, 'hours') ?? 48);
      const stale = findStaleDealLeads(rt.paths, hours);
      printOutput({ ok: true, staleHours: hours, count: stale.length, leads: stale }, asJson, () => {
        console.log(`Stale deal leads (>${hours}h without re-verification): ${stale.length}`);
        for (const l of stale) {
          console.log(`- [${l.id}] ${l.contactName} (${l.model ?? l.vertical}, qty=${l.qty ?? '?'}) last verified ${l.lastVerifiedAt}`);
        }
      });
      return;
    }

    if (sub === 'followup') {
      const leadId = positional[2];
      const note = flagStr(flags, 'note');
      if (!leadId || !note) {
        throw new Error(
          'Usage: alice lead followup <lead_id> --note "..." [--next "..."] [--status qualifying|verified|invited_bob|stale|closed] [--verify-item business_license]',
        );
      }
      const updated = logDealLeadFollowup(rt.paths, leadId, {
        note,
        nextAction: flagStr(flags, 'next'),
        status: flagStr(flags, 'status') as DealLeadStatus | undefined,
        addVerifiedItem: flagStr(flags, 'verify-item'),
      });
      if (!updated) throw new Error(`Lead ${leadId} not found.`);
      printOutput({ ok: true, lead: updated }, asJson, () => {
        console.log(`Logged follow-up on [${updated.id}] (${updated.status}) — ${updated.followups.length} total log(s).`);
      });
      return;
    }

    throw new Error('Usage: alice lead <add|list|stale|followup>');
  }

  if (cmd === 'cua') {
    if (sub === 'doctor') {
      const res = await rt.cua.doctor();
      printOutput({ ok: res.state === 'ok', ...res }, asJson, () => {
        const icon = res.state === 'ok' ? 'OK' : res.state === 'disabled' ? 'OFF' : 'ERR';
        console.log(`[${icon}] cua: ${res.summary}`);
        if (res.nextStep) console.log(`      -> ${res.nextStep}`);
      });
      if (res.state !== 'ok' && res.state !== 'disabled') process.exitCode = 1;
      return;
    }

    if (sub === 'permissions') {
      const perms = await rt.cua.checkPermissions(flagBool(flags, 'request'));
      printOutput({ ok: perms.ready, ...perms }, asJson, () => {
        console.log(
          `CUA Permissions (${perms.platform}): accessibility=${perms.accessibility}, screenRecording=${perms.screenRecording}, ready=${perms.ready}`,
        );
      });
      if (!perms.ready) process.exitCode = 1;
      return;
    }

    if (sub === 'tools') {
      const { driverVersion, tools } = await rt.cua.listTools();
      printOutput({ ok: true, driverVersion, count: tools.length, tools }, asJson, () => {
        console.log(`Bundled @trycua/cua-driver v${driverVersion} — ${tools.length} tool(s):`);
        for (const t of tools) {
          console.log(`  - ${t.name}${t.description ? `: ${t.description.split('\n')[0].slice(0, 90)}` : ''}`);
        }
      });
      return;
    }

    if (sub === 'describe') {
      const toolName = positional[2];
      if (!toolName) throw new Error('Usage: alice cua describe <tool_name>');
      const { driverVersion, tools } = await rt.cua.listTools();
      const found = tools.find((t) => t.name === toolName);
      if (!found) {
        throw new Error(`Unknown CUA tool "${toolName}". Run \`alice cua tools\` to list available tools.`);
      }
      printOutput({ ok: true, driverVersion, tool: found }, asJson);
      return;
    }

    if (sub === 'apps') {
      const apps = await rt.cua.listApps();
      printOutput({ ok: true, count: apps.length, apps }, asJson, () => {
        console.log(`Running apps (${apps.length}):`);
        for (const a of apps) {
          console.log(`  [${a.pid}] ${a.name}${a.bundleId ? ` (${a.bundleId})` : ''}`);
        }
      });
      return;
    }

    if (sub === 'windows') {
      const app = flagStr(flags, 'app');
      const pid = flagStr(flags, 'pid') ? Number(flagStr(flags, 'pid')) : undefined;
      const windows = await rt.cua.listWindows({ app, pid });
      printOutput({ ok: true, count: windows.length, windows }, asJson, () => {
        console.log(`Windows (${windows.length}):`);
        for (const w of windows) {
          const b = w.bounds ? `${w.bounds.width}x${w.bounds.height}@(${w.bounds.x},${w.bounds.y})` : '';
          console.log(`  [win=${w.windowId} pid=${w.pid}] ${w.appName} — "${w.title}" ${b}`);
        }
      });
      return;
    }

    if (sub === 'snapshot') {
      const app = flagStr(flags, 'app');
      const pid = flagStr(flags, 'pid') ? Number(flagStr(flags, 'pid')) : undefined;
      const outDir = flagStr(flags, 'out') ?? path.join(rt.paths.privateDir, 'cua-captures');
      let res;
      if (app || pid !== undefined) {
        const wins = await rt.cua.listWindows({ app, pid });
        if (wins.length === 0) {
          throw new Error(`No windows found matching ${app ? `app="${app}"` : `pid=${pid}`}.`);
        }
        const targetWin = wins.find((w) => w.isOnScreen) ?? wins[0];
        res = await rt.cua.callTool(
          'get_window_state',
          { pid: targetWin.pid, window_id: Number(targetWin.windowId) },
          { saveImagesDir: outDir },
        );
      } else {
        res = await rt.cua.callTool('get_desktop_state', {}, { saveImagesDir: outDir });
      }
      printOutput({ ...res, savedToPrivateZone: outDir }, asJson, () => {
        console.log(`Captured CUA snapshot (${res.tool}) into private zone: ${outDir}`);
        for (const img of res.images) {
          console.log(`  - ${img.savedPath ?? '(in-memory)'} (${img.mimeType}, ${img.bytes} bytes)`);
        }
        if (res.text) console.log(res.text.slice(0, 600));
      });
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (sub === 'mcp-config') {
      const snippet = rt.cua.buildMcpConfigSnippet();
      printOutput({ ok: true, ...snippet }, asJson);
      return;
    }

    if (sub === 'call') {
      const toolName = positional[2];
      if (!toolName) {
        throw new Error("Usage: alice cua call <tool_name> ['<json>'] [--stage|--force] [--save-images <dir>] [--include-base64]");
      }
      const rawArg = positional[3] ?? flagStr(flags, 'args') ?? '{}';
      let parsedArgs: Record<string, unknown>;
      try {
        parsedArgs = JSON.parse(rawArg) as Record<string, unknown>;
      } catch (err) {
        throw new Error(`Invalid JSON arguments for \`alice cua call ${toolName}\`: ${err instanceof Error ? err.message : String(err)}`);
      }
      const saveImagesDir = flagStr(flags, 'save-images');
      const includeBase64 = flagBool(flags, 'include-base64');
      const shouldStage =
        flagBool(flags, 'stage') || (!flagBool(flags, 'force') && rt.cua.requiresApproval(toolName));

      if (shouldStage) {
        const approval = rt.cua.stageAction({
          toolName,
          args: parsedArgs,
          targetApp: flagStr(flags, 'app'),
          saveImagesDir,
          includeBase64,
        });
        printOutput({ ok: true, staged: true, approval }, asJson, () => {
          console.log(`Staged mutating CUA action ${approval.id}: ${approval.body}`);
          console.log(`Review carefully, then run: alice approve ${approval.id}`);
        });
        return;
      }

      const res = await rt.cua.callTool(toolName, parsedArgs, {
        saveImagesDir,
        includeBase64,
      });
      printOutput(res, asJson, () => {
        if (res.text) console.log(res.text);
        if (res.images.length > 0) {
          console.log(`Images (${res.images.length}):`);
          for (const img of res.images) {
            console.log(`  - ${img.mimeType} (${img.bytes} bytes)${img.savedPath ? ` -> ${img.savedPath}` : ''}`);
          }
        }
        if (res.structured && !res.text) {
          console.log(JSON.stringify(res.structured, null, 2));
        }
      });
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (sub === 'exec') {
      const idx = argv.indexOf('exec');
      const forwardArgs = idx >= 0 ? argv.slice(idx + 1) : positional.slice(2);
      const res = await rt.cua.execStandaloneCli(forwardArgs);
      if (asJson) {
        console.log(JSON.stringify({ ok: res.exitCode === 0, ...res }, null, 2));
      } else {
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
      }
      if (res.exitCode !== 0) process.exitCode = res.exitCode;
      return;
    }

    if (sub === 'install-cli') {
      const existing = rt.cua.findStandaloneCli();
      if (existing && !flagBool(flags, 'force')) {
        printOutput({ ok: true, alreadyInstalled: true, cliPath: existing }, asJson, () => {
          console.log(`Standalone cua-driver CLI already installed at ${existing} (pass --force to reinstall).`);
        });
        return;
      }
      if (process.platform === 'win32') {
        const ps = spawnSync(
          'powershell',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://cua.ai/driver/install.ps1 | iex'],
          { stdio: asJson ? 'pipe' : 'inherit', encoding: 'utf8' },
        );
        const ok = ps.status === 0;
        printOutput({ ok, cliPath: rt.cua.findStandaloneCli() }, asJson);
        if (!ok) process.exitCode = 1;
        return;
      }
      const sh = spawnSync(
        '/bin/bash',
        ['-c', 'curl -fsSL https://cua.ai/driver/install.sh | bash -s -- --no-connect --no-test --no-modify-path'],
        { stdio: asJson ? 'pipe' : 'inherit', encoding: 'utf8' },
      );
      const ok = sh.status === 0;
      const cliPath = rt.cua.findStandaloneCli();
      if (ok && cliPath) {
        // Honor Alice's strict local-only privacy promise
        spawnSync(cliPath, ['telemetry', 'disable'], { stdio: 'ignore' });
      }
      printOutput({ ok, cliPath, telemetryDisabled: Boolean(ok && cliPath) }, asJson, () => {
        console.log(
          ok
            ? `Installed standalone cua-driver CLI${cliPath ? ` at ${cliPath}` : ''} (telemetry disabled).`
            : 'Failed to install standalone cua-driver CLI.',
        );
      });
      if (!ok) process.exitCode = 1;
      return;
    }

    throw new Error('Usage: alice cua <doctor|tools|describe|apps|windows|snapshot|call|mcp-config|permissions|exec|install-cli>');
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
