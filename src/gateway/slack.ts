import WebSocket from 'ws';
import type { AlicePolicy, AliceSecrets } from '../config.js';
import { makeDoctorResult, type ConnectorDoctorResult } from '../core/verify.js';
import type {
  GatewayChannel,
  GatewayEventHandlers,
  GatewayOutboundMessage,
} from './types.js';

export function buildSlackApprovalBlocks(msg: GatewayOutboundMessage): Array<Record<string, unknown>> {
  const card = msg.approvalCard!;
  return [
    {
      type: 'header',
      text: { type: 'plain_text', text: `Alice Approval · ${card.approvalId}` },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*To:* ${card.recipient} (${card.channel})${
          card.subject ? `\n*Subject:* ${card.subject}` : ''
        }\n\`\`\`\n${card.preview}\n\`\`\``,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          style: 'primary',
          text: { type: 'plain_text', text: 'Approve & Send' },
          action_id: 'alice_approve',
          value: JSON.stringify({
            approvalId: card.approvalId,
            decision: 'approve',
            roomId: msg.roomId,
          }),
        },
        {
          type: 'button',
          style: 'danger',
          text: { type: 'plain_text', text: 'Cancel' },
          action_id: 'alice_reject',
          value: JSON.stringify({
            approvalId: card.approvalId,
            decision: 'reject',
            roomId: msg.roomId,
          }),
        },
      ],
    },
  ];
}

/**
 * Slack Gateway Channel with NAT-friendly Socket Mode (no public tunnel required).
 */
export class SlackGatewayChannel implements GatewayChannel {
  readonly name = 'gateway:slack';
  readonly provider = 'slack' as const;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly fetchImpl: typeof fetch;
  private ws?: WebSocket;

  constructor(deps: { policy: AlicePolicy; secrets: AliceSecrets; fetchImpl?: typeof fetch }) {
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  isEnabled(): boolean {
    return this.policy.gateway.enabled && this.policy.gateway.slack.enabled;
  }

  defaultRoomId(): string {
    return this.policy.gateway.slack.channelId || this.policy.gateway.roomId;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.isEnabled()) {
      return makeDoctorResult(this.name, 'disabled', 'Slack gateway is disabled in policy.yaml.');
    }
    if (!this.secrets.slackBotToken) {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        'Slack gateway enabled, but slackBotToken (ALICE_SLACK_BOT_TOKEN) is missing.',
      );
    }
    try {
      const res = await this.fetchImpl('https://slack.com/api/auth.test', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.secrets.slackBotToken}` },
      });
      const json = (await res.json()) as { ok?: boolean; team?: string; user?: string; error?: string };
      if (!json.ok) {
        return makeDoctorResult(this.name, 'failed', `Slack auth.test failed: ${json.error ?? 'unknown'}`);
      }
      return makeDoctorResult(
        this.name,
        'ok',
        `Slack bot @${json.user} connected to workspace "${json.team}".`,
        {
          team: json.team,
          botUser: json.user,
          socketModeConfigured: Boolean(this.secrets.slackAppToken),
        },
      );
    } catch (err) {
      return makeDoctorResult(
        this.name,
        'failed',
        `Slack connection error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }> {
    if (!this.secrets.slackBotToken) {
      throw new Error('Slack bot token not configured.');
    }
    const payload: Record<string, unknown> = {
      channel: msg.roomId || this.defaultRoomId(),
      text: msg.text,
    };
    if (msg.approvalCard) {
      payload.blocks = buildSlackApprovalBlocks(msg);
    }
    const res = await this.fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secrets.slackBotToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
    if (!json.ok) {
      throw new Error(`Slack postMessage failed: ${json.error ?? res.status}`);
    }
    return { sent: true, externalMessageId: json.ts };
  }

  async start(handlers: GatewayEventHandlers): Promise<void> {
    if (!this.secrets.slackAppToken) return;
    const openRes = await this.fetchImpl('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secrets.slackAppToken}` },
    });
    const openJson = (await openRes.json()) as { ok?: boolean; url?: string; error?: string };
    if (!openJson.ok || !openJson.url) {
      throw new Error(`Slack Socket Mode open failed: ${openJson.error ?? 'no url'}`);
    }

    this.ws = new WebSocket(openJson.url);
    this.ws.on('message', (raw) => {
      try {
        const env = JSON.parse(raw.toString()) as {
          envelope_id?: string;
          type?: string;
          payload?: Record<string, unknown>;
        };
        if (env.envelope_id && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
        }
        if (env.type === 'events_api' && env.payload?.event) {
          const ev = env.payload.event as Record<string, unknown>;
          if (ev.type === 'message' && !ev.bot_id && typeof ev.text === 'string') {
            void handlers.onMessage({
              provider: 'slack',
              roomId: String(ev.channel ?? ''),
              messageId: String(ev.ts ?? Date.now()),
              senderId: String(ev.user ?? 'slack_user'),
              text: ev.text,
              timestamp: new Date().toISOString(),
            });
          }
        } else if (env.type === 'interactive' && env.payload) {
          const actions = (env.payload.actions as Array<Record<string, unknown>>) ?? [];
          const user = (env.payload.user as Record<string, unknown>) ?? {};
          for (const act of actions) {
            if (typeof act.value !== 'string') continue;
            const parsed = JSON.parse(act.value) as {
              approvalId?: string;
              decision?: 'approve' | 'reject';
              roomId?: string;
            };
            if (parsed.approvalId && parsed.decision) {
              void handlers.onApprovalAction({
                provider: 'slack',
                roomId: parsed.roomId ?? this.defaultRoomId(),
                approvalId: parsed.approvalId,
                decision: parsed.decision,
                actorId: String(user.id ?? 'slack_user'),
                actorName: typeof user.username === 'string' ? user.username : undefined,
              });
            }
          }
        }
      } catch {
        // Ignore malformed envelopes
      }
    });
  }

  async stop(): Promise<void> {
    if (this.ws) {
      this.ws.close();
      this.ws = undefined;
    }
  }
}
