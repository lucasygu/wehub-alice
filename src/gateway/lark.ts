import type { AlicePolicy, AliceSecrets } from '../config.js';
import { makeDoctorResult, type ConnectorDoctorResult } from '../core/verify.js';
import type {
  GatewayApprovalAction,
  GatewayChannel,
  GatewayEventHandlers,
  GatewayInboundMessage,
  GatewayOutboundMessage,
} from './types.js';

export function buildLarkApprovalCard(msg: GatewayOutboundMessage): Record<string, unknown> {
  const card = msg.approvalCard!;
  return {
    config: { wide_screen_mode: true },
    header: {
      title: {
        tag: 'plain_text',
        content: `Alice Approval Required · ${card.approvalId}`,
      },
      template: 'blue',
    },
    elements: [
      {
        tag: 'markdown',
        content: [
          `**Recipient:** ${card.recipient} (${card.channel})`,
          ...(card.subject ? [`**Subject:** ${card.subject}`] : []),
          '',
          '```',
          card.preview,
          '```',
          ...(card.sourceUrls?.length
            ? ['', `**Sources:** ${card.sourceUrls.join(' · ')}`]
            : []),
        ].join('\n'),
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: 'Approve & Send' },
            type: 'primary',
            value: { approvalId: card.approvalId, decision: 'approve', roomId: msg.roomId },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: 'Cancel' },
            type: 'danger',
            value: { approvalId: card.approvalId, decision: 'reject', roomId: msg.roomId },
          },
        ],
      },
    ],
  };
}

export function parseLarkCallback(
  body: Record<string, unknown>,
):
  | { kind: 'challenge'; challenge: string }
  | { kind: 'approval'; action: GatewayApprovalAction }
  | { kind: 'message'; message: GatewayInboundMessage }
  | { kind: 'ignored' } {
  if (typeof body.challenge === 'string') {
    return { kind: 'challenge', challenge: body.challenge };
  }

  // Interactive card button click
  const actionObj = (body.action ?? {}) as Record<string, unknown>;
  const val = (actionObj.value ?? {}) as Record<string, unknown>;
  if (
    typeof val.approvalId === 'string' &&
    (val.decision === 'approve' || val.decision === 'reject')
  ) {
    return {
      kind: 'approval',
      action: {
        provider: 'lark',
        roomId: String(val.roomId ?? body.open_chat_id ?? ''),
        approvalId: val.approvalId,
        decision: val.decision,
        actorId: String(body.open_id ?? body.user_id ?? 'lark_user'),
        actorName: typeof body.operator === 'string' ? body.operator : undefined,
      },
    };
  }

  // Lark event v2 message.receive_v1
  const event = (body.event ?? {}) as Record<string, unknown>;
  const msgObj = (event.message ?? {}) as Record<string, unknown>;
  const senderObj = (event.sender ?? {}) as Record<string, unknown>;
  const senderIds = (senderObj.sender_id ?? {}) as Record<string, unknown>;
  if (typeof msgObj.content === 'string' && typeof msgObj.chat_id === 'string') {
    let text = msgObj.content;
    try {
      const parsed = JSON.parse(msgObj.content) as { text?: string };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch {
      // Plain text content
    }
    return {
      kind: 'message',
      message: {
        provider: 'lark',
        roomId: msgObj.chat_id,
        messageId: String(msgObj.message_id ?? Date.now()),
        senderId: String(senderIds.open_id ?? senderIds.user_id ?? 'lark_user'),
        text,
        timestamp: new Date().toISOString(),
      },
    };
  }

  return { kind: 'ignored' };
}

export class LarkGatewayChannel implements GatewayChannel {
  readonly name = 'gateway:lark';
  readonly provider = 'lark' as const;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly fetchImpl: typeof fetch;
  private wsClient?: { close?: () => void };

  constructor(deps: { policy: AlicePolicy; secrets: AliceSecrets; fetchImpl?: typeof fetch }) {
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private get baseUrl(): string {
    return this.policy.gateway.lark.domain === 'feishu'
      ? 'https://open.feishu.cn/open-apis'
      : 'https://open.larksuite.com/open-apis';
  }

  isEnabled(): boolean {
    return this.policy.gateway.enabled && this.policy.gateway.lark.enabled;
  }

  defaultRoomId(): string {
    return this.policy.gateway.lark.chatId || this.policy.gateway.roomId;
  }

  private async fetchTenantToken(): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: this.policy.gateway.lark.appId,
        app_secret: this.secrets.larkAppSecret,
      }),
    });
    if (!res.ok) throw new Error(`Lark auth failed (${res.status})`);
    const json = (await res.json()) as { code?: number; tenant_access_token?: string; msg?: string };
    if (!json.tenant_access_token) {
      throw new Error(`Lark auth error (${json.code}): ${json.msg ?? 'no token'}`);
    }
    return json.tenant_access_token;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.isEnabled()) {
      return makeDoctorResult(this.name, 'disabled', 'Lark gateway is disabled in policy.yaml.');
    }
    if (this.policy.gateway.lark.appId && this.secrets.larkAppSecret) {
      try {
        await this.fetchTenantToken();
        return makeDoctorResult(
          this.name,
          'ok',
          `Lark Open API app (${this.policy.gateway.lark.appId}) authenticated cleanly.`,
          { domain: this.policy.gateway.lark.domain, chatId: this.defaultRoomId() },
        );
      } catch (err) {
        return makeDoctorResult(
          this.name,
          'failed',
          `Lark Open API auth failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (this.secrets.larkWebhookUrl) {
      return makeDoctorResult(
        this.name,
        'ok',
        'Lark Custom Bot webhook configured (outbound approval cards & Bob reply mirroring ready).',
        { mode: 'webhook', domain: this.policy.gateway.lark.domain },
      );
    }
    return makeDoctorResult(
      this.name,
      'misconfigured',
      'Lark gateway enabled, but neither (appId + larkAppSecret) nor larkWebhookUrl is configured.',
    );
  }

  async send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }> {
    // Prefer Full App API when appId + secret are configured
    if (this.policy.gateway.lark.appId && this.secrets.larkAppSecret && msg.roomId) {
      const token = await this.fetchTenantToken();
      const body = msg.approvalCard
        ? {
            receive_id: msg.roomId,
            msg_type: 'interactive',
            content: JSON.stringify(buildLarkApprovalCard(msg)),
          }
        : {
            receive_id: msg.roomId,
            msg_type: 'text',
            content: JSON.stringify({ text: msg.text }),
          };
      const res = await this.fetchImpl(
        `${this.baseUrl}/im/v1/messages?receive_id_type=chat_id`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) throw new Error(`Lark send failed (${res.status})`);
      const json = (await res.json()) as { data?: { message_id?: string } };
      return { sent: true, externalMessageId: json.data?.message_id };
    }

    // Fallback: Lark Custom Bot webhook
    if (this.secrets.larkWebhookUrl) {
      const payload = msg.approvalCard
        ? { msg_type: 'interactive', card: buildLarkApprovalCard(msg) }
        : { msg_type: 'text', content: { text: msg.text } };
      const res = await this.fetchImpl(this.secrets.larkWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Lark webhook post failed (${res.status})`);
      return { sent: true };
    }

    throw new Error('Lark gateway is not configured with App credentials or webhook URL.');
  }

  /**
   * Optional NAT-friendly Lark WebSocket long-connection mode.
   * Dynamically imports `@larksuiteoapi/node-sdk` only when `lark.useWebSocket: true`
   * so default Alice installs stay lightweight (~4 deps) with zero 30MB bloat.
   */
  async start(handlers: GatewayEventHandlers): Promise<void> {
    if (!this.policy.gateway.lark.useWebSocket) return;
    if (!this.policy.gateway.lark.appId || !this.secrets.larkAppSecret) return;

    try {
      const modName = '@larksuiteoapi/node-sdk';
      const sdk = (await import(modName)) as {
        WSClient: new (opts: Record<string, unknown>) => {
          start: (opts: { eventDispatcher: unknown }) => Promise<void>;
          close?: () => void;
        };
        EventDispatcher: new (opts: Record<string, unknown>) => {
          register: (map: Record<string, (data: Record<string, unknown>) => Promise<void>>) => unknown;
        };
        Domain?: { Feishu?: unknown; Lark?: unknown };
      };
      const dispatcher = new sdk.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          const parsed = parseLarkCallback({ event: data });
          if (parsed.kind === 'message') {
            await handlers.onMessage(parsed.message);
          }
        },
        'card.action.trigger': async (data) => {
          const parsed = parseLarkCallback(data);
          if (parsed.kind === 'approval') {
            await handlers.onApprovalAction(parsed.action);
          }
        },
      });
      const wsClient = new sdk.WSClient({
        appId: this.policy.gateway.lark.appId,
        appSecret: this.secrets.larkAppSecret,
        domain:
          this.policy.gateway.lark.domain === 'feishu'
            ? sdk.Domain?.Feishu
            : sdk.Domain?.Lark,
      });
      this.wsClient = wsClient;
      await wsClient.start({ eventDispatcher: dispatcher });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `Lark WS long-connection skipped (${msg}). Install @larksuiteoapi/node-sdk for WS mode or use POST /webhooks/lark.`,
      );
    }
  }

  async stop(): Promise<void> {
    if (this.wsClient?.close) {
      this.wsClient.close();
      this.wsClient = undefined;
    }
  }
}
