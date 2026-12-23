import type { AlicePolicy, AliceSecrets } from '../config.js';
import { makeDoctorResult, type ConnectorDoctorResult } from '../core/verify.js';
import type {
  GatewayChannel,
  GatewayInboundMessage,
  GatewayOutboundMessage,
} from './types.js';

export function parseWhatsAppWebhook(body: Record<string, unknown>): GatewayInboundMessage[] {
  const out: GatewayInboundMessage[] = [];
  const entries = (body.entry as Array<Record<string, unknown>>) ?? [];
  for (const entry of entries) {
    const changes = (entry.changes as Array<Record<string, unknown>>) ?? [];
    for (const change of changes) {
      const val = (change.value as Record<string, unknown>) ?? {};
      const messages = (val.messages as Array<Record<string, unknown>>) ?? [];
      for (const m of messages) {
        const textObj = (m.text as Record<string, unknown>) ?? {};
        if (typeof textObj.body !== 'string') continue;
        out.push({
          provider: 'whatsapp',
          roomId: String(m.from ?? ''),
          messageId: String(m.id ?? Date.now()),
          senderId: String(m.from ?? ''),
          text: textObj.body,
          timestamp: m.timestamp
            ? new Date(Number(m.timestamp) * 1000).toISOString()
            : new Date().toISOString(),
        });
      }
    }
  }
  return out;
}

/**
 * WhatsApp Gateway Channel — supports Meta WhatsApp Cloud API or a user-hosted local bridge URL.
 */
export class WhatsAppGatewayChannel implements GatewayChannel {
  readonly name = 'gateway:whatsapp';
  readonly provider = 'whatsapp' as const;
  private readonly policy: AlicePolicy;
  private readonly secrets: AliceSecrets;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: { policy: AlicePolicy; secrets: AliceSecrets; fetchImpl?: typeof fetch }) {
    this.policy = deps.policy;
    this.secrets = deps.secrets;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  isEnabled(): boolean {
    return this.policy.gateway.enabled && this.policy.gateway.whatsapp.enabled;
  }

  defaultRoomId(): string {
    return this.policy.gateway.whatsapp.recipientPhone || this.policy.gateway.roomId;
  }

  async doctor(): Promise<ConnectorDoctorResult> {
    if (!this.isEnabled()) {
      return makeDoctorResult(this.name, 'disabled', 'WhatsApp gateway is disabled in policy.yaml.');
    }
    const wa = this.policy.gateway.whatsapp;
    if (wa.bridgeUrl) {
      try {
        const res = await this.fetchImpl(`${wa.bridgeUrl.replace(/\/+$/, '')}/health`);
        if (res.ok) {
          return makeDoctorResult(this.name, 'ok', `WhatsApp local bridge healthy at ${wa.bridgeUrl}.`, {
            mode: 'bridge',
            bridgeUrl: wa.bridgeUrl,
          });
        }
        return makeDoctorResult(this.name, 'failed', `WhatsApp bridge returned ${res.status}.`);
      } catch (err) {
        return makeDoctorResult(
          this.name,
          'failed',
          `Cannot reach WhatsApp bridge ${wa.bridgeUrl}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (wa.phoneNumberId && this.secrets.whatsappAccessToken) {
      const res = await this.fetchImpl(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}`,
        { headers: { Authorization: `Bearer ${this.secrets.whatsappAccessToken}` } },
      );
      if (res.ok) {
        const json = (await res.json()) as { display_phone_number?: string };
        return makeDoctorResult(
          this.name,
          'ok',
          `WhatsApp Cloud API ready (${json.display_phone_number ?? wa.phoneNumberId}).`,
          { mode: 'cloud_api', phoneNumberId: wa.phoneNumberId },
        );
      }
      return makeDoctorResult(this.name, 'failed', `WhatsApp Cloud API check failed (${res.status}).`);
    }

    return makeDoctorResult(
      this.name,
      'misconfigured',
      'WhatsApp gateway enabled, but neither bridgeUrl nor (phoneNumberId + whatsappAccessToken) is configured.',
    );
  }

  async send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }> {
    const wa = this.policy.gateway.whatsapp;
    const to = msg.roomId || this.defaultRoomId();
    if (wa.bridgeUrl) {
      const res = await this.fetchImpl(`${wa.bridgeUrl.replace(/\/+$/, '')}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, text: msg.text, approvalCard: msg.approvalCard }),
      });
      if (!res.ok) throw new Error(`WhatsApp bridge send failed (${res.status})`);
      return { sent: true };
    }

    if (!wa.phoneNumberId || !this.secrets.whatsappAccessToken) {
      throw new Error('WhatsApp Cloud API credentials are not configured.');
    }
    const res = await this.fetchImpl(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(wa.phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.secrets.whatsappAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: msg.text },
        }),
      },
    );
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`WhatsApp Cloud API send failed (${res.status}): ${errTxt}`);
    }
    const json = (await res.json()) as { messages?: Array<{ id?: string }> };
    return { sent: true, externalMessageId: json.messages?.[0]?.id };
  }
}
