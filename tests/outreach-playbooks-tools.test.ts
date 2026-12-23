import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalQueue,
  EmailConnector,
  LinkedInConnector,
  authToolProvider,
  buildOutreachReport,
  checkEmailDomainDns,
  classifyOpenEvent,
  computeNextLocalBusinessSlot,
  defaultPolicy,
  exportTargetsCsv,
  extractPublicSourcePage,
  getAuthStatus,
  importTargetsCsv,
  initWorkspace,
  isOptOutReply,
  listPortals,
  openLedgers,
  recordIcpFeedback,
  recordPortalEntry,
  resolveAlicePaths,
  runColdEmailLint,
  savePolicy,
  searchSourcingProvider,
  summarizeIcpFeedback,
  syncTargetsWithLarkBitable,
  verifyEmailAddress,
  type EmailReplySummary,
  type EmailTransportAdapter,
  type SendRawEmailInput,
  type SendRawEmailResult,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-outreach-tools-'));
  tmpDirs.push(dir);
  const paths = resolveAlicePaths(path.join(dir, 'workspace'));
  initWorkspace(paths);
  return paths;
}

class MemoryEmailAdapter implements EmailTransportAdapter {
  readonly provider = 'gmail' as const;
  sent: SendRawEmailInput[] = [];
  replies: EmailReplySummary[] = [];

  async verifyConnection() {
    return { ok: true, identity: 'founder@example.org', detail: 'Memory Gmail OK' };
  }
  async send(input: SendRawEmailInput): Promise<SendRawEmailResult> {
    this.sent.push(input);
    const n = this.sent.length;
    return {
      messageId: `<msg-${n}@example.org>`,
      threadId: input.threadId ?? `thr_${n}`,
      provider: 'gmail',
      sentAt: new Date().toISOString(),
    };
  }
  async listRecentReplies() {
    return this.replies;
  }
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('DNS Deliverability Preflight (SPF + DKIM + DMARC)', () => {
  it('passes when MX, SPF, aligned DKIM, and DMARC are present', async () => {
    const res = await checkEmailDomainDns('founder@connect.example.org', {
      resolver: {
        resolveMx: async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }],
        resolveTxt: async (host) => {
          if (host === 'connect.example.org') return [['v=spf1 include:_spf.google.com ~all']];
          if (host === 'google._domainkey.connect.example.org') return [['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG']];
          if (host === '_dmarc.connect.example.org') return [['v=DMARC1; p=quarantine;']];
          return [];
        },
      },
    });
    expect(res.status).toBe('pass');
    expect(res.spf.present).toBe(true);
    expect(res.dkim.matchedSelector).toBe('google');
    expect(res.dmarc.policy).toBe('quarantine');
    expect(res.issues).toHaveLength(0);
  });

  it('fails loudly when DKIM alignment or DMARC is missing', async () => {
    const res = await checkEmailDomainDns('example.org', {
      resolver: {
        resolveMx: async () => [{ exchange: 'mx.example.org', priority: 10 }],
        resolveTxt: async (host) => {
          if (host === 'example.org') return [['v=spf1 include:_spf.google.com ~all']];
          return [];
        },
      },
    });
    expect(res.status).toBe('fail');
    expect(res.dkim.present).toBe(false);
    expect(res.dmarc.present).toBe(false);
    expect(res.issues.some((i) => i.includes('DKIM'))).toBe(true);
  });
});

describe('Cold Email Craft, Compliance, Pre-NDA & Partner-CC Linter', () => {
  it('blocks fake Re:, attachments on touch #1, PR contacts, empty bumps, pre-NDA pricing, and sensitive CC threads', () => {
    const policy = defaultPolicy();
    policy.outreach.fromEmail = 'alex@sender.example';

    // Fake Re: + attachment on touch #1 + media contact
    const bad1 = runColdEmailLint({
      to: 'press@prospect.example',
      subject: 'Re: Quick question!',
      body: 'Hope this finds you well. We have reserved slots for your data center.',
      attachments: ['deck.pdf'],
      jurisdiction: 'CA',
      policy,
    });
    expect(bad1.passed).toBe(false);
    const codes1 = bad1.findings.map((f) => f.code);
    expect(codes1).toContain('fake_reply_prefix');
    expect(codes1).toContain('attachment_on_first_touch');
    expect(codes1).toContain('restricted_media_or_tender_contact');
    expect(codes1).toContain('cliche_opener');
    expect(codes1).toContain('unverified_reserved_wording');
    expect(codes1).toContain('locale_spelling_mismatch');

    // Empty bump follow-up blocked
    const badBump = runColdEmailLint({
      to: 'ops@prospect.example',
      subject: 'Re: Site power supply',
      body: 'Just bumping this up to the top of your inbox.',
      step: 2,
      policy,
    });
    expect(badBump.passed).toBe(false);
    expect(badBump.findings.some((f) => f.code === 'empty_bump_followup')).toBe(true);

    // Pre-NDA pricing blocked until NDA executed
    const preNda = runColdEmailLint({
      to: 'ceo@prospect.example',
      subject: 'Site power overview',
      body: 'Attached is our budget pricing and reference design for the 100 MW block.',
      target: {
        id: 'tgt_1',
        company: 'Prospect DC',
        contactName: 'Jane',
        ndaStatus: 'sent',
        addedAt: new Date().toISOString(),
      },
      policy,
    });
    expect(preNda.passed).toBe(false);
    expect(preNda.findings.some((f) => f.code === 'post_nda_content_before_execution')).toBe(true);

    // Partner CC onto an existing NDA/LOI thread is hard-blocked
    const badCc = runColdEmailLint({
      to: 'ceo@prospect.example',
      cc: ['director@oempartner.example'],
      subject: 'Re: NDA and LOI confirmation',
      body: 'Copying our manufacturing partner to confirm priority under our LOI.',
      threadId: 'thr_nda_1',
      priorThreadRecords: [
        {
          id: 'out_prev',
          recipientEmail: 'ceo@prospect.example',
          channel: 'gmail',
          subject: 'NDA markup',
          bodyPreview: 'Here is our countersigned NDA and LOI summary',
          sourceUrls: [],
          status: 'replied',
          createdAt: new Date().toISOString(),
        },
      ],
      policy,
    });
    expect(badCc.passed).toBe(false);
    expect(badCc.findings.some((f) => f.code === 'cc_on_sensitive_existing_thread')).toBe(true);
  });

  it('computes Tue-Thu 08:30 local morning slots, detects opt-outs, and filters proxy opens', () => {
    // Friday afternoon in Sydney (2026-12-11 16:00 AEDT = 2026-12-11T05:00:00Z)
    const friAfternoon = new Date('2026-12-11T05:00:00Z');
    const slotIso = computeNextLocalBusinessSlot('Australia/Sydney', friAfternoon);
    const localParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Australia/Sydney',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(slotIso));
    const map = Object.fromEntries(localParts.map((p) => [p.type, p.value]));
    expect(['Tue', 'Wed', 'Thu']).toContain(map.weekday);
    expect(map.hour).toBe('08');
    expect(map.minute).toBe('30');

    expect(isOptOutReply('Please unsubscribe me from future notes.')).toBe(true);
    expect(isOptOutReply('Sounds interesting, let us chat next Tuesday.')).toBe(false);

    expect(classifyOpenEvent({ userAgent: 'Mozilla/5.0 GoogleImageProxy' })).toBe('proxy');
    expect(classifyOpenEvent({ userAgent: 'Mozilla/5.0 Chrome/131.0', elapsedSecondsSinceSend: 5 })).toBe('self');
    expect(classifyOpenEvent({ userAgent: 'Mozilla/5.0 Chrome/131.0', elapsedSecondsSinceSend: 300 })).toBe('human');
  });
});

describe('4-Gate Email Sequences, Scheduling, Auto-Opt-Out, Portals, Feedback & CSV/Lark Sync', () => {
  it('enforces verification block, same-thread follow-ups, scheduled dispatch, auto opt-out, and honest reporting', async () => {
    const paths = makeTempWorkspace();
    const policy = defaultPolicy();
    policy.outreach.provider = 'gmail';
    policy.outreach.fromEmail = 'alex@sender.example';
    policy.outreach.mailingAddress = '100 King St W, Toronto';
    policy.outreach.followupCadenceDays = [3, 7, 14];
    policy.outreach.maxTouches = 2;
    policy.linkedin.enabled = true;
    savePolicy(paths, policy);

    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const adapter = new MemoryEmailAdapter();
    const email = new EmailConnector({ paths, policy, secrets: {}, approvals, ledgers, adapter });

    // 1. Undeliverable email is hard-blocked before drafting
    ledgers.targets.append({
      id: 'tgt_bad',
      company: 'BadMail Corp',
      contactName: 'Ghost',
      email: 'ghost@badmail.example',
      emailVerificationStatus: 'undeliverable',
      addedAt: new Date().toISOString(),
    });
    expect(() =>
      email.draftColdEmail({
        to: 'ghost@badmail.example',
        subject: 'Site power inquiry',
        body: 'Quick note on your project. Reply "unsubscribe" to opt out.',
      }),
    ).toThrow(/undeliverable/i);

    // 2. Vendor portal collision + verified target + scheduled local-morning send
    recordPortalEntry(ledgers, {
      company: 'Alpha Energy',
      companyDomain: 'alphaenergy.example',
      portalName: 'ISNetworld',
      portalUrl: 'https://isnetworld.example/alpha',
      kind: 'vendor_portal',
      status: 'submitted',
    });
    ledgers.targets.append({
      id: 'tgt_good',
      company: 'Alpha Energy',
      companyDomain: 'alphaenergy.example',
      contactName: 'Sam Patel',
      email: 'sam@alphaenergy.example',
      emailVerificationStatus: 'deliverable',
      jurisdiction: 'CA',
      timezone: 'America/Edmonton',
      tier: 'A',
      sourceUrl: 'https://alphaenergy.example/filing',
      addedAt: new Date().toISOString(),
    });

    const t0 = new Date('2026-12-11T22:00:00Z'); // Fri afternoon in Edmonton
    const d1 = email.draftColdEmail({
      to: 'sam@alphaenergy.example',
      subject: 'Alpha 64 MW turbine supply',
      body: 'Filing expanded Alpha site to 64 MW. Is supply for the added capacity open? Reply "unsubscribe" anytime.',
      sourceUrls: ['https://alphaenergy.example/filing'],
      localMorning: true,
      now: t0,
    });
    expect(d1.outreach.scheduledFor).toBeTruthy();
    expect(d1.approval.checks.dedupe?.warnings?.some((w) => w.includes('ISNetworld'))).toBe(true);

    // Approve -> enters scheduled state rather than firing on Friday afternoon
    approvals.approve(d1.approval.id, 'lucas', t0);
    const schedRes = await email.executeApproved(d1.approval.id, { now: t0 });
    expect(schedRes.scheduled).toBe(true);
    expect(adapter.sent).toHaveLength(0);

    // Dispatch once scheduled window arrives
    const sendTime = new Date(new Date(d1.outreach.scheduledFor!).getTime() + 60_000);
    const dispatched = await email.dispatchScheduled(sendTime);
    expect(dispatched.dispatched).toHaveLength(1);
    expect(adapter.sent).toHaveLength(1);
    const sentRec = dispatched.dispatched[0];
    expect(sentRec.threadId).toBe('thr_1');

    // Record 1 proxy open + 1 human open
    email.recordOpenEvent(sentRec.id, {
      userAgent: 'GoogleImageProxy',
      now: new Date(sendTime.getTime() + 120_000),
    });
    email.recordOpenEvent(sentRec.id, {
      userAgent: 'Mozilla/5.0 Macintosh Chrome/132',
      now: new Date(sendTime.getTime() + 600_000),
    });

    // Advance 4 days -> Step 1 becomes due -> draft same-thread Step 2 follow-up
    const day4 = new Date(sendTime.getTime() + 4 * 24 * 60 * 60 * 1000);
    expect(email.listDueFollowups(day4).map((r) => r.id)).toContain(sentRec.id);
    const d2 = email.draftFollowup({
      outreachId: sentRec.id,
      body: 'Sharing one update: 2028 manufacturing lead times tightened further this week. If this is not on your agenda, let me know and I will not follow up again.',
      now: day4,
    });
    expect(d2.outreach.step).toBe(2);
    expect(d2.outreach.threadId).toBe('thr_1');
    approvals.approve(d2.approval.id, 'lucas', day4);
    await email.executeApproved(d2.approval.id, { now: day4 });
    expect(adapter.sent[1].threadId).toBe('thr_1');
    expect(adapter.sent[1].inReplyTo).toBe('<msg-1@example.org>');

    // Step 3 blocked because maxTouches === 2 -> pauses thread
    expect(() =>
      email.draftFollowup({
        outreachId: d2.outreach.id,
        body: 'Third follow-up with extra context.',
        now: new Date(day4.getTime() + 8 * 24 * 60 * 60 * 1000),
      }),
    ).toThrow(/Max follow-up touches/i);

    // Auto opt-out on "unsubscribe" reply
    adapter.replies = [
      {
        externalMessageId: 'in_1',
        fromEmail: 'sam@alphaenergy.example',
        subject: 'Re: Alpha 64 MW turbine supply',
        snippet: 'Please unsubscribe me from this list.',
        receivedAt: new Date(day4.getTime() + 1000).toISOString(),
      },
    ];
    const synced = await email.syncReplies();
    expect(synced.optedOut).toHaveLength(1);
    expect(synced.optedOut[0].status).toBe('opted_out');

    // Report separates human opens from proxy noise
    const report = buildOutreachReport(ledgers, policy, { days: 14, now: day4 });
    expect(report.email.humanOpens).toBe(1);
    expect(report.email.proxyOrSelfOpensIgnored).toBe(1);
    expect(report.email.optedOut).toBe(1);
    expect(report.portals.submitted).toBe(1);
  });

  it('enforces LinkedIn comment quotas, Free tier note limits, and 21-day pending invite withdrawal', async () => {
    const paths = makeTempWorkspace();
    const policy = defaultPolicy();
    policy.linkedin.enabled = true;
    policy.linkedin.accountTier = 'free';
    policy.linkedin.maxMonthlyFreeConnectNotes = 1;
    policy.linkedin.minDelaySeconds = 5;
    policy.linkedin.quietHoursStart = 22;
    policy.linkedin.quietHoursEnd = 7;
    savePolicy(paths, policy);

    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const li = new LinkedInConnector({ paths, policy, secrets: {}, approvals, ledgers });

    const noon = new Date('2026-12-10T17:00:00Z'); // 12:00 Toronto
    // Free tier rejects >200 chars on connect_note
    expect(() =>
      li.draftAction({
        action: 'connect_note',
        targetUrl: 'https://www.linkedin.com/in/exec1',
        body: 'x'.repeat(220),
        now: noon,
      }),
    ).toThrow(/200 characters/i);

    // Comment warm-up works
    const cAp = li.draftAction({
      action: 'comment',
      targetUrl: 'https://www.linkedin.com/feed/update/1',
      body: 'Great breakdown on interconnection lead times.',
      now: noon,
    });
    approvals.approve(cAp.id, 'lucas', noon);
    await li.executeApproved(cAp.id, noon);

    // Connect #1 succeeds
    const later = new Date(noon.getTime() + 10_000);
    const n1 = li.draftAction({
      action: 'connect_note',
      targetUrl: 'https://www.linkedin.com/in/exec1',
      body: 'Saw your Alberta filing — would love to connect.',
      now: later,
    });
    approvals.approve(n1.id, 'lucas', later);
    const exec1 = await li.executeApproved(n1.id, later);

    // Connect #2 blocked by Free monthly cap (1/1)
    expect(() =>
      li.draftAction({
        action: 'connect_note',
        targetUrl: 'https://www.linkedin.com/in/exec2',
        body: 'Hi there — happy to connect.',
        now: new Date(later.getTime() + 10_000),
      }),
    ).toThrow(/Free LinkedIn personalized connect-note cap/i);

    // 22 days later -> pending invite shows up in withdraw-due
    const day22 = new Date(later.getTime() + 22 * 24 * 60 * 60 * 1000);
    const due = li.listWithdrawDueInvites(day22);
    expect(due).toHaveLength(1);
    expect(due[0].id).toBe(exec1.activity.id);

    // Mark withdrawn -> clears queue
    li.markInviteStatus(exec1.activity.id, 'withdrawn', day22);
    expect(li.listWithdrawDueInvites(day22)).toHaveLength(0);
  });

  it('supports ICP feedback memory, RFC4180 CSV round-trip, Lark Bitable sync, email verification, and sourcing filters', async () => {
    const paths = makeTempWorkspace();
    const policy = defaultPolicy();
    policy.gateway.lark.appId = 'cli_test';
    savePolicy(paths, policy);
    const ledgers = openLedgers(paths);

    // Add initial target & record ICP rejection feedback
    ledgers.targets.append({
      id: 'tgt_grid',
      company: 'GridOnly DC',
      companyDomain: 'gridonly.example',
      contactName: 'Pat Lee',
      email: 'pat@gridonly.example',
      tier: 'B',
      addedAt: new Date().toISOString(),
    });
    recordIcpFeedback(paths, ledgers, {
      company: 'GridOnly DC',
      decision: 'reject',
      reason: 'Grid-connected with diesel backup only; no turbine need',
      ruleExtracted: 'Exclude sites explicitly grid-connected with diesel backup only',
    });

    const fbSummary = summarizeIcpFeedback(ledgers);
    expect(fbSummary.excludedDomains).toContain('gridonly.example');
    expect(fs.readFileSync(path.join(paths.publicDir, 'icp-rules.md'), 'utf8')).toContain(
      'Exclude sites explicitly grid-connected',
    );

    // CSV export -> offline edit -> re-import without duplicates
    const csvPath = path.join(paths.rootDir, 'targets.csv');
    const exp = exportTargetsCsv(ledgers, csvPath);
    expect(exp.rowCount).toBe(1);
    fs.appendFileSync(
      csvPath,
      ',NewBuild EPC,newbuild.example,Jordan Wu,VP Power,jordan@newbuild.example,deliverable,,https://linkedin.com/in/jwu,CA,CA,America/Toronto,Campus 1,EPC,A,yes,,none,,https://newbuild.example/news,"Strong fit",,\n',
    );
    const imp = importTargetsCsv(ledgers, { filePath: csvPath });
    expect(imp.imported).toBe(1);
    expect(imp.updated).toBe(1);

    // Portal listing
    recordPortalEntry(ledgers, {
      company: 'NewBuild EPC',
      portalName: 'IESO RFP',
      portalUrl: 'https://ieso.example/rfp',
      kind: 'public_tender',
      deadlineIso: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
    });
    expect(listPortals(ledgers, { upcomingDays: 30 })).toHaveLength(1);

    // Self-contained Lark Bitable push & pull (mocked HTTP)
    const pushedBodies: unknown[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_tok', expire: 7200 }));
      }
      if (url.includes('batch_create')) {
        pushedBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ code: 0, data: { records: [{ record_id: 'r1' }, { record_id: 'r2' }] } }));
      }
      if (url.includes('/records?')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  record_id: 'rec_99',
                  fields: { Company: 'Pulled Co', Name: 'Taylor Kim', Email: 'taylor@pulled.example', Tier: 'A' },
                },
              ],
            },
          }),
        );
      }
      if (url.includes('theirstack.com')) {
        return new Response(
          JSON.stringify({
            data: [
              { company: 'GridOnly DC', company_domain: 'gridonly.example', job_title: 'Gas Turbine Eng', url: 'https://jobs.example/1' },
              { company: 'FreshPower Inc', company_domain: 'freshpower.example', job_title: 'Plant Commissioning', url: 'https://jobs.example/2' },
            ],
          }),
        );
      }
      if (url.includes('zerobounce.net')) {
        return new Response(JSON.stringify({ status: 'valid', sub_status: '' }));
      }
      if (url.includes('conference.example')) {
        return new Response(
          '<html><head><title>Power Summit Speakers</title></head><body>Contact ops@summit.example <a href="https://www.linkedin.com/in/speaker-one">Speaker One</a></body></html>',
        );
      }
      return new Response('not found', { status: 404 });
    };

    const pushRes = await syncTargetsWithLarkBitable({
      paths,
      policy,
      secrets: { larkAppId: 'cli_test', larkAppSecret: 'sec_test' },
      ledgers,
      baseToken: 'app_base_1',
      tableId: 'tbl_1',
      direction: 'push',
      fetchImpl: mockFetch,
    });
    expect(pushRes.syncedCount).toBe(2);
    expect(pushedBodies).toHaveLength(1);

    const pullRes = await syncTargetsWithLarkBitable({
      paths,
      policy,
      secrets: { larkAppId: 'cli_test', larkAppSecret: 'sec_test' },
      ledgers,
      baseToken: 'app_base_1',
      tableId: 'tbl_1',
      direction: 'pull',
      fetchImpl: mockFetch,
    });
    expect(pullRes.syncedCount).toBe(1);

    // Auth tool provider + redacted auth status
    authToolProvider({ paths, provider: 'zerobounce', apiKey: 'zb_secret_key_123' });
    authToolProvider({ paths, provider: 'theirstack', apiKey: 'ts_secret_key_456' });
    const statusJson = JSON.stringify(getAuthStatus(paths));
    expect(statusJson).not.toContain('zb_secret_key_123');
    expect(statusJson).not.toContain('ts_secret_key_456');

    // Email verification (ZeroBounce + built-in media flag)
    const verified = await verifyEmailAddress('taylor@pulled.example', {
      provider: 'zerobounce',
      secrets: { zerobounceApiKey: 'zb_secret_key_123' },
      ledgers,
      resolver: { resolveMx: async () => [{ exchange: 'mx.pulled.example', priority: 10 }] },
      fetchImpl: mockFetch,
    });
    expect(verified.status).toBe('deliverable');

    const mediaCheck = await verifyEmailAddress('press@pulled.example', {
      provider: 'dns',
      resolver: { resolveMx: async () => [{ exchange: 'mx.pulled.example', priority: 10 }] },
    });
    expect(mediaCheck.isMediaContact).toBe(true);
    expect(mediaCheck.status).toBe('risky');

    // Public conference page extraction
    const page = await extractPublicSourcePage('https://conference.example/speakers', {
      fetchImpl: mockFetch,
    });
    expect(page.emailsFound).toContain('ops@summit.example');
    expect(page.linkedinUrlsFound).toContain('https://www.linkedin.com/in/speaker-one');

    // Sourcing provider filters out GridOnly DC (previously rejected by ICP feedback!)
    const sourced = await searchSourcingProvider({
      provider: 'theirstack',
      query: 'gas turbine',
      region: 'CA',
      secrets: { theirstackApiKey: 'ts_secret_key_456' },
      ledgers,
      fetchImpl: mockFetch,
    });
    expect(sourced.candidates).toHaveLength(1);
    expect(sourced.candidates[0].company).toBe('FreshPower Inc');
    expect(sourced.filtered).toHaveLength(1);
    expect(sourced.filtered[0].filteredReason).toBe('previously_rejected_by_icp_feedback');
  });

  it('ships all three general-purpose field playbooks on disk', () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    for (const file of ['cold-email.md', 'linkedin.md', 'sourcing.md']) {
      const full = path.join(repoRoot, 'playbooks', file);
      expect(fs.existsSync(full)).toBe(true);
      expect(fs.readFileSync(full, 'utf8').length).toBeGreaterThan(500);
    }
  });
});
