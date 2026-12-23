import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import {
  EmailConnector,
  type EmailReplySummary,
  type EmailTransportAdapter,
  type SendRawEmailInput,
} from '../src/connectors/email.js';
import { ApprovalQueue } from '../src/core/approval.js';
import { materializeById, openLedgers } from '../src/core/ledger.js';
import { initWorkspace } from '../src/core/workspace.js';

const tempDirs: string[] = [];

function setupEmailTest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-outreach-'));
  tempDirs.push(dir);
  const paths = resolveAlicePaths(path.join(dir, 'workspace'));
  initWorkspace(paths);

  const policy = defaultPolicy();
  policy.outreach.provider = 'gmail';
  policy.outreach.fromEmail = 'jade@company.example';
  policy.outreach.signature = 'Best,\nJade';
  policy.outreach.cooldownDays = 14;
  policy.outreach.maxDailyEmails = 2;

  const ledgers = openLedgers(paths);
  const approvals = new ApprovalQueue(paths, policy);
  const sentMessages: SendRawEmailInput[] = [];
  const mockReplies: EmailReplySummary[] = [];

  const adapter: EmailTransportAdapter = {
    provider: 'gmail',
    async verifyConnection() {
      return { ok: true, identity: 'jade@company.example', detail: 'Verified mock Gmail' };
    },
    async send(input) {
      sentMessages.push(input);
      return {
        messageId: `msg_${sentMessages.length}`,
        provider: 'gmail',
        sentAt: new Date().toISOString(),
      };
    },
    async listRecentReplies() {
      return mockReplies;
    },
  };

  const connector = new EmailConnector({
    paths,
    policy,
    secrets: { gmailAccessToken: 'test-token' },
    approvals,
    ledgers,
    adapter,
  });

  return { paths, policy, ledgers, approvals, connector, sentMessages, mockReplies };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cold Email Outreach: Fact-With-Source, Dedupe, Approval & Reply Ledger', () => {
  it('blocks cold email with numerical/date claims lacking an official source URL', () => {
    const { connector } = setupEmailTest();

    expect(() =>
      connector.draftColdEmail({
        to: 'vp@datacenter.example',
        subject: '50MW Power Supply for Q2 2027',
        body: 'Saw your 50MW Alberta campus targeting Q2 2027 commissioning.',
        sourceUrls: [],
      }),
    ).toThrow(/Fact-with-source gate blocked/);

    expect(() =>
      connector.draftColdEmail({
        to: 'vp@datacenter.example',
        subject: '50MW Power Supply',
        body: 'Saw your 50MW project.',
        sourceUrls: ['http://localhost:3000/fake'],
      }),
    ).toThrow(/Invalid source URL/);
  });

  it('runs full draft -> approve -> send -> cooldown dedupe -> reply sync lifecycle', async () => {
    const { connector, approvals, ledgers, sentMessages, mockReplies } = setupEmailTest();

    // 1. Doctor with self-test produces real delivery receipt
    const doc = await connector.doctor({ sendSelfTest: true });
    expect(doc.state).toBe('ok');
    expect(doc.evidence.selfTestMessageId).toBe('msg_1');
    expect(sentMessages).toHaveLength(1);

    // 2. Draft with verified source URL passes all 3 gates
    const { approval } = connector.draftColdEmail({
      to: 'alex@acmedc.example',
      recipientName: 'Alex',
      company: 'Acme DC',
      subject: 'Gas power capacity for your 50MW Q2 2027 build',
      body: 'Noticed Acme DC announced a 50MW phase targeting Q2 2027. Happy to share specs.',
      sourceUrls: ['https://acmedc.example/press/50mw-expansion'],
    });
    expect(approval.status).toBe('pending');
    expect(approval.checks.factCheck?.detectedClaims.length).toBeGreaterThan(0);

    // 3. Cannot send before approval
    await expect(connector.executeApproved(approval.id)).rejects.toThrow(/unapproved email/);

    // 4. Approve and send
    approvals.approve(approval.id, 'jade');
    const executed = await connector.executeApproved(approval.id);
    expect(executed.approval.status).toBe('executed');
    expect(executed.outreach.status).toBe('sent');
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1].text).toContain('Best,\nJade');

    // 5. Duplicate cold email within 14-day cooldown is blocked
    expect(() =>
      connector.draftColdEmail({
        to: 'alex@acmedc.example',
        subject: 'Checking in again',
        body: 'Just bumping this to the top of your inbox.',
      }),
    ).toThrow(/cooldown/);

    // 6. When prospect replies, syncReplies flips ledger status to 'replied'
    mockReplies.push({
      externalMessageId: 'reply_99',
      fromEmail: 'alex@acmedc.example',
      subject: 'Re: Gas power capacity',
      snippet: 'Yes, please send your spec sheet and delivery timeline.',
      receivedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const synced = await connector.syncReplies();
    expect(synced.matchedReplies).toHaveLength(1);
    const latest = materializeById(ledgers.outreach.readAll()).find(
      (r) => r.recipientEmail === 'alex@acmedc.example',
    );
    expect(latest?.status).toBe('replied');
    expect(latest?.replySnippet).toContain('spec sheet');

    // 7. Once replied, replying back is allowed even inside the 14-day cooldown window
    const replyDraft = connector.draftColdEmail({
      to: 'alex@acmedc.example',
      subject: 'Re: Gas power capacity',
      body: 'Attaching our outward-safe overview and available slots.',
    });
    expect(replyDraft.approval.status).toBe('pending');
  });
});
