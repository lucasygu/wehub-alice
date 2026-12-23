import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPolicy, resolveAlicePaths } from '../src/config.js';
import { BobBridge } from '../src/connectors/bob-bridge.js';
import { IMessageConnector } from '../src/connectors/imessage.js';
import { ApprovalQueue } from '../src/core/approval.js';
import { openLedgers } from '../src/core/ledger.js';
import { makeDoctorResult } from '../src/core/verify.js';
import { initWorkspace } from '../src/core/workspace.js';
import { parseLarkCallback, LarkGatewayChannel } from '../src/gateway/lark.js';
import { PushBridgeChannel } from '../src/gateway/push-bridge.js';
import { ThreeWayRelay } from '../src/gateway/relay.js';
import { SlackGatewayChannel } from '../src/gateway/slack.js';
import { TelegramGatewayChannel } from '../src/gateway/telegram.js';
import { WhatsAppGatewayChannel, parseWhatsAppWebhook } from '../src/gateway/whatsapp.js';
import type { GatewayChannel, GatewayOutboundMessage } from '../src/gateway/types.js';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Mode 2 Visible 3-Way MessageGateway (User + Alice + Bob)', () => {
  it('runs full /bob draft -> approval card -> Lark callback approve -> Mode 1 send -> Bob reply mirror', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-gateway-'));
    tempDirs.push(dir);
    const paths = resolveAlicePaths(path.join(dir, 'workspace'));
    initWorkspace(paths);

    const policy = defaultPolicy();
    policy.gateway.enabled = true;
    policy.gateway.defaultChannel = 'lark';
    policy.gateway.roomId = 'oc_bob_bridge_room';
    policy.gateway.lark.enabled = true;
    policy.gateway.lark.chatId = 'oc_bob_bridge_room';

    const ledgers = openLedgers(paths);
    const approvals = new ApprovalQueue(paths, policy);
    const sentIMessages: Array<{ handle: string; text: string }> = [];

    const imessage = new IMessageConnector({
      platform: 'darwin',
      execImpl: async (file, args) => {
        if (file === 'osascript') {
          sentIMessages.push({ handle: args[args.length - 2], text: args[args.length - 1] });
        }
        return { stdout: '', stderr: '' };
      },
    });
    const bobBridge = new BobBridge({ paths, policy, approvals, ledgers, imessage });

    const postedToRoom: GatewayOutboundMessage[] = [];
    const mockLark: GatewayChannel = {
      name: 'gateway:lark',
      provider: 'lark',
      isEnabled: () => true,
      defaultRoomId: () => 'oc_bob_bridge_room',
      doctor: async () => makeDoctorResult('gateway:lark', 'ok', 'mock lark ready'),
      send: async (msg) => {
        postedToRoom.push(msg);
        return { sent: true, externalMessageId: `om_${postedToRoom.length}` };
      },
    };

    const relay = new ThreeWayRelay({
      policy,
      approvals,
      bobBridge,
      channels: [mockLark],
    });

    // 1. Sensitive draft is blocked & explained in the visible room
    const blocked = await relay.handleInboundMessage({
      provider: 'lark',
      roomId: 'oc_bob_bridge_room',
      messageId: 'm1',
      senderId: 'u_sky',
      senderName: 'Sky',
      text: '/bob Send our NDA_CONFIDENTIAL pricing sheet',
      timestamp: new Date().toISOString(),
    });
    expect(blocked.action).toBe('blocked_by_gate');
    expect(sentIMessages).toHaveLength(0);
    expect(postedToRoom[0].text).toContain('Blocked before sending');

    // 2. Clean draft posts approval card in room without touching Bob yet
    const drafted = await relay.handleInboundMessage({
      provider: 'lark',
      roomId: 'oc_bob_bridge_room',
      messageId: 'm2',
      senderId: 'u_sky',
      senderName: 'Sky',
      text: '/bob Looking for 2027 H200 colo slots in Texas; anonymized pitch first.',
      timestamp: new Date().toISOString(),
    });
    expect(drafted.action).toBe('drafted_for_bob');
    expect(drafted.approval?.id).toMatch(/^ap_/);
    expect(postedToRoom[1].approvalCard?.approvalId).toBe(drafted.approval?.id);
    expect(sentIMessages).toHaveLength(0);

    // 3. Lark interactive button click approves -> relays ONLY approved text to Bob via Mode 1
    const parsedCardClick = parseLarkCallback({
      open_id: 'u_sky',
      operator: 'Sky',
      action: {
        value: {
          approvalId: drafted.approval!.id,
          decision: 'approve',
          roomId: 'oc_bob_bridge_room',
        },
      },
    });
    expect(parsedCardClick.kind).toBe('approval');
    if (parsedCardClick.kind === 'approval') {
      const exec = await relay.handleApprovalAction(parsedCardClick.action);
      expect(exec.action).toBe('executed_bob_message');
    }
    expect(sentIMessages).toHaveLength(1);
    expect(sentIMessages[0].handle).toBe('+14155947399');
    expect(sentIMessages[0].text).toContain('2027 H200 colo slots in Texas');

    // 4. Mirror Bob's inbound reply verbatim back into the 3-way room
    const mirrored = await relay.mirrorBobReplies([
      {
        id: 'bob_1',
        direction: 'inbound',
        rail: 'imessage',
        externalId: 'ext_1',
        sender: 'Bob',
        text: 'Found a verified Texas colo with 2027 H200 racks. Interested in an intro?',
        timestamp: new Date().toISOString(),
        syncedAt: new Date().toISOString(),
        pitchDetected: true,
      },
    ]);
    expect(mirrored).toBe(1);
    expect(postedToRoom[postedToRoom.length - 1].text).toContain('DOUBLE OPT-IN PITCH DETECTED');
  });

  it('supports Telegram long-polling callback approval & optional zero-dep Push bridge', async () => {
    const policy = defaultPolicy();
    policy.gateway.enabled = true;
    policy.gateway.telegram.enabled = true;
    policy.gateway.telegram.chatId = '12345';
    policy.gateway.telegram.allowedUserIds = ['777'];

    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('getUpdates')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 10,
                callback_query: {
                  id: 'cbq_1',
                  data: 'approve:ap_12345678',
                  from: { id: 777, username: 'lucas' },
                  message: { chat: { id: 12345 } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { username: 'alice_bot' } }), {
        status: 200,
      });
    };

    const tg = new TelegramGatewayChannel({
      policy,
      secrets: { telegramBotToken: 'bot-test-token' },
      fetchImpl: mockFetch,
    });
    const doc = await tg.doctor();
    expect(doc.state).toBe('ok');

    const actions: string[] = [];
    const processed = await tg.pollOnce({
      onMessage: async () => undefined,
      onApprovalAction: async (act) => {
        actions.push(`${act.decision}:${act.approvalId}:${act.actorName}`);
      },
    });
    expect(processed).toBe(1);
    expect(actions).toEqual(['approve:ap_12345678:lucas']);

    // Push bridge stays disabled cleanly with zero Push dependency
    const pushOff = new PushBridgeChannel({ policy });
    expect((await pushOff.doctor()).state).toBe('disabled');
  });

  it('connects Slack Socket Mode over WebSocket, sends Block Kit approval cards, and parses WhatsApp & Lark Open API', async () => {
    // 1. Real local WebSocketServer simulating Slack Socket Mode
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const port = (wss.address() as AddressInfo).port;
    const ackedEnvelopes: string[] = [];

    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as { envelope_id?: string };
        if (parsed.envelope_id) ackedEnvelopes.push(parsed.envelope_id);
      });
      // Push an inbound message envelope + an interactive approve button envelope
      sock.send(
        JSON.stringify({
          envelope_id: 'env_msg_1',
          type: 'events_api',
          payload: {
            event: { type: 'message', channel: 'C_BOB', ts: '170000.1', user: 'U_SKY', text: '/status' },
          },
        }),
      );
      sock.send(
        JSON.stringify({
          envelope_id: 'env_act_2',
          type: 'interactive',
          payload: {
            user: { id: 'U_SKY', username: 'sky' },
            actions: [
              {
                value: JSON.stringify({
                  approvalId: 'ap_deadbeef',
                  decision: 'approve',
                  roomId: 'C_BOB',
                }),
              },
            ],
          },
        }),
      );
    });

    const policy = defaultPolicy();
    policy.gateway.enabled = true;
    policy.gateway.slack.enabled = true;
    policy.gateway.slack.channelId = 'C_BOB';

    const slackPosts: Array<Record<string, unknown>> = [];
    const slackFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('auth.test')) {
        return new Response(JSON.stringify({ ok: true, team: 'WeHub', user: 'alice' }), { status: 200 });
      }
      if (url.includes('apps.connections.open')) {
        return new Response(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}` }), { status: 200 });
      }
      if (url.includes('chat.postMessage')) {
        slackPosts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, ts: '170001.2' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const slack = new SlackGatewayChannel({
      policy,
      secrets: { slackBotToken: 'xoxb-test', slackAppToken: 'xapp-test' },
      fetchImpl: slackFetch,
    });

    try {
      expect((await slack.doctor()).state).toBe('ok');
      const seenMsgs: string[] = [];
      const seenActions: string[] = [];
      await slack.start({
        onMessage: async (m) => {
          seenMsgs.push(m.text);
        },
        onApprovalAction: async (a) => {
          seenActions.push(`${a.decision}:${a.approvalId}`);
        },
      });
      await new Promise((r) => setTimeout(r, 120));
      expect(ackedEnvelopes).toEqual(['env_msg_1', 'env_act_2']);
      expect(seenMsgs).toEqual(['/status']);
      expect(seenActions).toEqual(['approve:ap_deadbeef']);

      const sent = await slack.send({
        roomId: 'C_BOB',
        text: 'Review draft',
        approvalCard: {
          approvalId: 'ap_deadbeef',
          kind: 'bob_message',
          recipient: '+14155947399',
          channel: 'imessage',
          preview: 'Test preview',
        },
      });
      expect(sent.sent).toBe(true);
      expect(Array.isArray(slackPosts[0].blocks)).toBe(true);
    } finally {
      await slack.stop();
      await new Promise<void>((r) => wss.close(() => r()));
    }

    // 2. WhatsApp webhook parser + Cloud API send
    const waParsed = parseWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [{ id: 'wamid_1', from: '14155550123', timestamp: '1797800000', text: { body: '/bob hi' } }],
              },
            },
          ],
        },
      ],
    });
    expect(waParsed).toHaveLength(1);
    expect(waParsed[0].text).toBe('/bob hi');

    policy.gateway.whatsapp.enabled = true;
    policy.gateway.whatsapp.phoneNumberId = '999001';
    policy.gateway.whatsapp.recipientPhone = '14155550123';
    const wa = new WhatsAppGatewayChannel({
      policy,
      secrets: { whatsappAccessToken: 'wa-token' },
      fetchImpl: async () =>
        new Response(JSON.stringify({ display_phone_number: '+1 415-555-0123', messages: [{ id: 'wamid_out_1' }] }), {
          status: 200,
        }),
    });
    expect((await wa.doctor()).state).toBe('ok');
    expect((await wa.send({ roomId: '14155550123', text: 'Hello' })).externalMessageId).toBe('wamid_out_1');

    // 3. Lark Open API tenant token + interactive card send
    policy.gateway.lark.enabled = true;
    policy.gateway.lark.appId = 'cli_test';
    policy.gateway.lark.chatId = 'oc_chat1';
    const lark = new LarkGatewayChannel({
      policy,
      secrets: { larkAppSecret: 'sec_test' },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-123' }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_lark_1' } }), { status: 200 });
      },
    });
    expect((await lark.doctor()).state).toBe('ok');
    const larkSent = await lark.send({
      roomId: 'oc_chat1',
      text: 'Approval',
      approvalCard: {
        approvalId: 'ap_11223344',
        kind: 'bob_message',
        recipient: '+14155947399',
        channel: 'imessage',
        preview: 'Hi Bob',
      },
    });
    expect(larkSent.externalMessageId).toBe('om_lark_1');
  });
});
