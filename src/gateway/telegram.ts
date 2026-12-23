import type { AlicePolicy, AliceSecrets } from '../config.js';
import { makeDoctorResult, type ConnectorDoctorResult } from '../core/verify.js';
import type {
  GatewayChannel,
  GatewayEventHandlers,
  GatewayOutboundMessage,
} from './types.js';

/**
 * Telegram Gateway Channel — NAT-friendly long-polling with inline Approve/Cancel keyboards.
 */
export class TelegramGatewayChannel implements GatewayChannel {
  readonly name = 'gateway:telegram';
  readonly provider = 'telegram' as const;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly fetchImpl: typeof fetch;
  private polling = false;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private lastUpdateId = 0;

  constructor(deps: { policy: AlicePolicy; secrets: AliceSecrets; fetchImpl?: typeof fetch }) {
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.secrets.telegramBotToken}/${method}`;
  }

  isEnabled(): boolean {
    return this.policy.gateway.enabled && this.policy.gateway.telegram.enabled;
  }

  defaultRoomId(): string {
    return this.policy.gateway.telegram.chatId || this.policy.gateway.roomId;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.isEnabled()) {
      return makeDoctorResult(this.name, 'disabled', 'Telegram gateway is disabled in policy.yaml.');
    }
    if (!this.secrets.telegramBotToken) {
      return makeDoctorResult(
        this.name,
        'misconfigured',
        'Telegram gateway enabled, but telegramBotToken (ALICE_TELEGRAM_BOT_TOKEN) is missing.',
      );
    }
    try {
      const res = await this.fetchImpl(this.apiUrl('getMe'));
      const json = (await res.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
      if (!json.ok) {
        return makeDoctorResult(this.name, 'failed', `Telegram getMe failed: ${json.description ?? res.status}`);
      }
      return makeDoctorResult(
        this.name,
        'ok',
        `Telegram bot @${json.result?.username} authenticated cleanly.`,
        { username: json.result?.username, chatId: this.defaultRoomId() },
      );
    } catch (err) {
      return makeDoctorResult(
        this.name,
        'failed',
        `Telegram error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }> {
    if (!this.secrets.telegramBotToken) {
      throw new Error('Telegram bot token not configured.');
    }
    const payload: Record<string, unknown> = {
      chat_id: msg.roomId || this.defaultRoomId(),
      text: msg.text,
    };
    if (msg.approvalCard) {
      payload.reply_markup = {
        inline_keyboard: [
          [
            {
              text: 'Approve & Send',
              callback_data: `approve:${msg.approvalCard.approvalId}`,
            },
            {
              text: 'Cancel',
              callback_data: `reject:${msg.approvalCard.approvalId}`,
            },
          ],
        ],
      };
    }

    const res = await this.fetchImpl(this.apiUrl('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as { ok?: boolean; result?: { message_id?: number }; description?: string };
    if (!json.ok) {
      throw new Error(`Telegram sendMessage failed: ${json.description ?? res.status}`);
    }
    return {
      sent: true,
      externalMessageId: json.result?.message_id ? String(json.result.message_id) : undefined,
    };
  }

  async pollOnce(handlers: GatewayEventHandlers): Promise<number> {
    if (!this.secrets.telegramBotToken) return 0;
    const res = await this.fetchImpl(
      `${this.apiUrl('getUpdates')}?timeout=5&offset=${this.lastUpdateId + 1}`,
    );
    const json = (await res.json()) as {
      ok?: boolean;
      result?: Array<{
        update_id: number;
        message?: {
          message_id: number;
          text?: string;
          chat: { id: number };
          from?: { id: number; username?: string; first_name?: string };
        };
        callback_query?: {
          id: string;
          data?: string;
          from: { id: number; username?: string };
          message?: { chat: { id: number } };
        };
      }>;
    };
    if (!json.ok || !json.result) return 0;

    const allowedUsers = new Set(this.policy.gateway.telegram.allowedUserIds);
    let processed = 0;

    for (const upd of json.result) {
      this.lastUpdateId = Math.max(this.lastUpdateId, upd.update_id);

      if (upd.callback_query?.data) {
        const senderId = String(upd.callback_query.from.id);
        if (allowedUsers.size > 0 && !allowedUsers.has(senderId)) continue;
        const [decision, approvalId] = upd.callback_query.data.split(':');
        if ((decision === 'approve' || decision === 'reject') && approvalId) {
          await handlers.onApprovalAction({
            provider: 'telegram',
            roomId: String(upd.callback_query.message?.chat.id ?? this.defaultRoomId()),
            approvalId,
            decision,
            actorId: senderId,
            actorName: upd.callback_query.from.username,
          });
          await this.fetchImpl(this.apiUrl('answerCallbackQuery'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ callback_query_id: upd.callback_query.id }),
          }).catch(() => undefined);
          processed += 1;
        }
      } else if (upd.message?.text) {
        const senderId = String(upd.message.from?.id ?? '');
        if (allowedUsers.size > 0 && !allowedUsers.has(senderId)) continue;
        await handlers.onMessage({
          provider: 'telegram',
          roomId: String(upd.message.chat.id),
          messageId: String(upd.message.message_id),
          senderId,
          senderName: upd.message.from?.username ?? upd.message.from?.first_name,
          text: upd.message.text,
          timestamp: new Date().toISOString(),
        });
        processed += 1;
      }
    }

    return processed;
  }

  async start(handlers: GatewayEventHandlers): Promise<void> {
    if (this.polling || !this.secrets.telegramBotToken) return;
    this.polling = true;
    const loop = async () => {
      if (!this.polling) return;
      try {
        await this.pollOnce(handlers);
      } catch {
        // Retry on next tick
      }
      if (this.polling) {
        this.pollTimer = setTimeout(loop, 2000);
      }
    };
    this.pollTimer = setTimeout(loop, 100);
  }

  async stop(): Promise<void> {
    this.polling = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }
}
