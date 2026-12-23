import http from 'node:http';
import type { AlicePaths, AlicePolicy } from '../config.js';
import type { BobBridge } from '../connectors/bob-bridge.js';
import type { EmailConnector } from '../connectors/email.js';
import type { LinkedInConnector } from '../connectors/linkedin.js';
import type { ApprovalQueue } from '../core/approval.js';
import { materializeById, type AliceLedgers } from '../core/ledger.js';
import type { VerifiableConnector } from '../core/verify.js';
import { parseLarkCallback } from '../gateway/lark.js';
import type { ThreeWayRelay } from '../gateway/relay.js';
import { parseWhatsAppWebhook } from '../gateway/whatsapp.js';
import type { CronScheduler } from './cron.js';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export interface AliceDaemonDeps {
  paths: AlicePaths;
  policy: AlicePolicy;
  approvals: ApprovalQueue;
  ledgers: AliceLedgers;
  bobBridge: BobBridge;
  emailConnector: EmailConnector;
  linkedinConnector: LinkedInConnector;
  relay: ThreeWayRelay;
  cron: CronScheduler;
  connectors: VerifiableConnector[];
}

export function renderLocalDashboardHtml(deps: AliceDaemonDeps): string {
  const pending = deps.approvals.list('pending');
  const bobRecent = deps.ledgers.bobThreads.readAll().slice(-8).reverse();
  const outreach = materializeById(deps.ledgers.outreach.readAll()).slice(-8).reverse();
  const cronRuns = deps.ledgers.cronRuns.readAll().slice(-6).reverse();

  const pendingCards =
    pending.length === 0
      ? '<p class="muted">No pending outbound drafts. All clear.</p>'
      : pending
          .map(
            (p) => `<div class="card">
  <div class="meta"><strong>${escapeHtml(p.id)}</strong> · ${escapeHtml(p.kind)} → ${escapeHtml(p.recipient)} (${escapeHtml(p.channel)})</div>
  ${p.subject ? `<div class="subj">Subject: ${escapeHtml(p.subject)}</div>` : ''}
  <pre>${escapeHtml(p.body)}</pre>
  <div class="badges">
    <span class="badge ok">Disclosure Gate: PASS</span>
    ${p.checks.factCheck ? `<span class="badge ok">Sources: ${p.sourceUrls.length}</span>` : ''}
  </div>
  <div class="actions">
    <button class="btn primary" onclick="decide('${escapeHtml(p.id)}','approve')">Approve &amp; Send</button>
    <button class="btn danger" onclick="decide('${escapeHtml(p.id)}','reject')">Cancel</button>
  </div>
</div>`,
          )
          .join('\n');

  const bobRows =
    bobRecent.length === 0
      ? '<p class="muted">No synced Bob messages yet. Run <code>alice bob sync</code>.</p>'
      : bobRecent
          .map(
            (m) => `<div class="row"><strong>${escapeHtml(m.sender)}</strong> (${escapeHtml(m.rail)}, ${escapeHtml(m.direction)}): ${escapeHtml(m.text)}</div>`,
          )
          .join('\n');

  const outreachRows =
    outreach.length === 0
      ? '<p class="muted">No outreach records yet.</p>'
      : outreach
          .map(
            (o) => `<div class="row"><strong>${escapeHtml(o.recipientEmail)}</strong> [${escapeHtml(o.status)}] — ${escapeHtml(o.subject)}</div>`,
          )
          .join('\n');

  const cronRows =
    cronRuns.length === 0
      ? '<p class="muted">No cron runs recorded yet.</p>'
      : cronRuns
          .map(
            (c) => `<div class="row"><strong>${escapeHtml(c.jobId)}</strong> (${c.ok ? 'OK' : 'ERR'}): ${escapeHtml(c.summary)}</div>`,
          )
          .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Alice Local Console</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #faf9f5; color: #191817; max-width: 860px; margin: 32px auto; padding: 0 20px; line-height: 1.5; }
  header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid #e3dfd4; padding-bottom: 12px; margin-bottom: 24px; }
  h1 { margin: 0; font-size: 24px; }
  h2 { font-size: 16px; text-transform: uppercase; letter-spacing: 0.06em; color: #5c584f; margin-top: 28px; }
  .pill { font-size: 12px; background: #e8f3ec; color: #1b5e38; padding: 4px 10px; border-radius: 999px; font-weight: 600; }
  .card { background: #fff; border: 1px solid #e3dfd4; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
  .meta { font-size: 13px; color: #4e4b44; margin-bottom: 6px; }
  .subj { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  pre { background: #f4f2eb; padding: 12px; border-radius: 8px; white-space: pre-wrap; font-size: 13px; margin: 8px 0; }
  .badges { display: flex; gap: 8px; margin: 8px 0 12px; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 4px; background: #ece9e0; }
  .badge.ok { background: #e8f3ec; color: #1b5e38; }
  .actions { display: flex; gap: 8px; }
  .btn { border: 0; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-weight: 600; font-size: 13px; }
  .btn.primary { background: #1B365D; color: #fff; }
  .btn.danger { background: #f3e4e4; color: #8c2323; }
  .row { padding: 8px 0; border-bottom: 1px solid #efece4; font-size: 13px; }
  .muted { color: #757066; font-size: 13px; }
</style>
</head>
<body>
  <header>
    <h1>Alice Local Console</h1>
    <span class="pill">100% LOCAL · ZERO BOB BACKEND COUPLING</span>
  </header>
  <p class="muted">Workspace: <code>${escapeHtml(deps.paths.rootDir)}</code> · Bob target: <code>${escapeHtml(deps.policy.bob.imessageHandle)}</code> / <code>${escapeHtml(deps.policy.bob.email)}</code></p>

  <h2>Pending Human Approvals (${pending.length})</h2>
  ${pendingCards}

  <h2>Visible Bob Thread Ledger</h2>
  <div class="card">${bobRows}</div>

  <h2>Outreach Ledger</h2>
  <div class="card">${outreachRows}</div>

  <h2>Recent Cron Receipts</h2>
  <div class="card">${cronRows}</div>

  <script>
    async function decide(id, decision) {
      const res = await fetch('/api/approvals/' + encodeURIComponent(id) + '/' + decision, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: 'local_web_ui' })
      });
      const json = await res.json();
      alert(json.ok ? ('Done: ' + (json.status || decision)) : ('Error: ' + json.error));
      location.reload();
    }
  </script>
</body>
</html>`;
}

export function createAliceDaemonServer(deps: AliceDaemonDeps): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'alice-local-daemon',
          workspace: deps.paths.rootDir,
          zeroBobBackendCoupling: true,
          pendingApprovals: deps.approvals.list('pending').length,
          enabledGateways: deps.relay
            .listChannels()
            .filter((c) => c.isEnabled())
            .map((c) => c.provider),
          cronJobs: deps.cron.listJobs().map((j) => ({
            id: j.id,
            schedule: j.schedule,
            task: j.task,
            enabled: j.enabled,
          })),
        });
      }

      if (method === 'GET' && url.pathname === '/') {
        const html = renderLocalDashboardHtml(deps);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/approvals') {
        const status = url.searchParams.get('status') ?? undefined;
        return sendJson(res, 200, {
          ok: true,
          items: deps.approvals.list(status as Parameters<ApprovalQueue['list']>[0]),
        });
      }

      const approveMatch = url.pathname.match(/^\/api\/approvals\/(ap_[0-9a-f]+)\/(approve|reject)$/);
      if (method === 'POST' && approveMatch) {
        const [, id, decision] = approveMatch;
        const body = await readJsonBody(req);
        const actor = typeof body.actor === 'string' ? body.actor : 'local_api';

        if (decision === 'reject') {
          const rejected = deps.approvals.reject(
            id,
            typeof body.reason === 'string' ? body.reason : 'rejected_via_daemon',
            actor,
          );
          return sendJson(res, 200, { ok: true, status: rejected.status, item: rejected });
        }

        const approved = deps.approvals.approve(id, actor);
        if (approved.kind === 'bob_message') {
          const result = await deps.bobBridge.executeApproved(approved.id);
          return sendJson(res, 200, { ok: true, status: result.approval.status, item: result.approval });
        }
        if (approved.kind === 'cold_email') {
          const result = await deps.emailConnector.executeApproved(approved.id);
          return sendJson(res, 200, { ok: true, status: result.approval.status, item: result.approval });
        }
        if (approved.kind === 'linkedin_action') {
          const result = await deps.linkedinConnector.executeApproved(approved.id);
          return sendJson(res, 200, {
            ok: true,
            status: result.approval.status,
            mode: result.mode,
            item: result.approval,
          });
        }
        if (approved.kind === 'wechat_draft') {
          const executed = deps.approvals.markExecuted(approved.id, {
            mode: 'human_paste_only',
            note: 'Approved for manual paste into WeChat.',
          });
          return sendJson(res, 200, { ok: true, status: executed.status, item: executed });
        }
        return sendJson(res, 200, { ok: true, status: approved.status, item: approved });
      }

      if (method === 'GET' && url.pathname === '/api/doctor') {
        const checks = await Promise.all(deps.connectors.map((c) => c.doctor()));
        return sendJson(res, 200, { ok: true, checks });
      }

      const cronMatch = url.pathname.match(/^\/api\/cron\/([^/]+)\/run$/);
      if (method === 'POST' && cronMatch) {
        const receipt = await deps.cron.runJobNow(decodeURIComponent(cronMatch[1]));
        return sendJson(res, 200, { ok: receipt.ok, receipt });
      }

      if (method === 'POST' && url.pathname === '/webhooks/lark') {
        const body = await readJsonBody(req);
        const parsed = parseLarkCallback(body);
        if (parsed.kind === 'challenge') {
          return sendJson(res, 200, { challenge: parsed.challenge });
        }
        if (parsed.kind === 'approval') {
          const out = await deps.relay.handleApprovalAction(parsed.action);
          return sendJson(res, 200, { ok: true, result: out });
        }
        if (parsed.kind === 'message') {
          const out = await deps.relay.handleInboundMessage(parsed.message);
          return sendJson(res, 200, { ok: true, result: out });
        }
        return sendJson(res, 200, { ok: true, ignored: true });
      }

      if (method === 'POST' && url.pathname === '/webhooks/whatsapp') {
        const body = await readJsonBody(req);
        const messages = parseWhatsAppWebhook(body);
        const results = [];
        for (const m of messages) {
          results.push(await deps.relay.handleInboundMessage(m));
        }
        return sendJson(res, 200, { ok: true, processed: results.length, results });
      }

      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
