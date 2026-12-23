import type { AlicePolicy } from '../config.js';
import type { BobBridge } from '../connectors/bob-bridge.js';
import type { EmailConnector } from '../connectors/email.js';
import type { ApprovalItem, ApprovalQueue } from '../core/approval.js';
import type { BobThreadRecord } from '../core/ledger.js';
import type {
  GatewayApprovalAction,
  GatewayChannel,
  GatewayInboundMessage,
  GatewayProvider,
} from './types.js';

export interface RelayResult {
  handled: boolean;
  action?: string;
  approval?: ApprovalItem;
  error?: string;
}

const APPROVE_CMD = /^\/?(?:approve|ok|yes|批准|同意)\s+(ap_[0-9a-f]{8})\b/i;
const REJECT_CMD = /^\/?(?:reject|cancel|deny|取消|拒绝)\s+(ap_[0-9a-f]{8})(?:\s+(.+))?$/i;
const BOB_CMD = /^(?:\/bob|@bob|ask\s+bob|tell\s+bob|发给\s*bob|告诉\s*bob)[:\s,，]*(.+)$/is;
const STATUS_CMD = /^\/?(?:status|pending|待审批|状态)\s*$/i;

/**
 * Mode 2 Visible 3-Way Relay (`User + Alice + Bob`).
 *
 * Runs locally behind NAT on Lark / Slack / Telegram / WhatsApp / optional Push.
 * Maintains STRICT ZERO BACKEND COUPLING to Bob:
 *   - User instructs Alice in the room -> Alice runs Disclosure Gate & posts preview card
 *   - On human approval -> Alice sends ONLY the approved message over Mode 1 (iMessage / Email)
 *   - When Bob replies -> Alice mirrors Bob's verbatim message back into the room
 */
export class ThreeWayRelay {
  private readonly policy: AlicePolicy;
  private readonly approvals: ApprovalQueue;
  private readonly bobBridge: BobBridge;
  private readonly emailConnector?: EmailConnector;
  private readonly channels = new Map<GatewayProvider, GatewayChannel>();

  constructor(deps: {
    policy: AlicePolicy;
    approvals: ApprovalQueue;
    bobBridge: BobBridge;
    emailConnector?: EmailConnector;
    channels?: GatewayChannel[];
  }) {
    this.policy = deps.policy;
    this.approvals = deps.approvals;
    this.bobBridge = deps.bobBridge;
    this.emailConnector = deps.emailConnector;
    for (const ch of deps.channels ?? []) {
      this.channels.set(ch.provider, ch);
    }
  }

  registerChannel(channel: GatewayChannel): void {
    this.channels.set(channel.provider, channel);
  }

  getChannel(provider: GatewayProvider): GatewayChannel | undefined {
    return this.channels.get(provider);
  }

  listChannels(): GatewayChannel[] {
    return Array.from(this.channels.values());
  }

  getPrimaryChannel(): GatewayChannel | undefined {
    const preferred = this.policy.gateway.defaultChannel;
    if (preferred !== 'none') {
      const ch = this.channels.get(preferred);
      if (ch?.isEnabled()) return ch;
    }
    return this.listChannels().find((c) => c.isEnabled());
  }

  async startAll(): Promise<GatewayProvider[]> {
    const started: GatewayProvider[] = [];
    for (const ch of this.listChannels()) {
      if (!ch.isEnabled() || !ch.start) continue;
      await ch.start({
        onMessage: async (msg) => {
          await this.handleInboundMessage(msg);
        },
        onApprovalAction: async (action) => {
          await this.handleApprovalAction(action);
        },
      });
      started.push(ch.provider);
    }
    return started;
  }

  async stopAll(): Promise<void> {
    for (const ch of this.listChannels()) {
      if (ch.stop) await ch.stop();
    }
  }

  async handleInboundMessage(msg: GatewayInboundMessage): Promise<RelayResult> {
    const channel = this.channels.get(msg.provider);
    const text = msg.text.trim();
    if (!text) return { handled: false };

    // 1. Approval command
    const approveMatch = text.match(APPROVE_CMD);
    if (approveMatch) {
      return this.handleApprovalAction({
        provider: msg.provider,
        roomId: msg.roomId,
        approvalId: approveMatch[1],
        decision: 'approve',
        actorId: msg.senderId,
        actorName: msg.senderName,
      });
    }

    // 2. Reject/cancel command
    const rejectMatch = text.match(REJECT_CMD);
    if (rejectMatch) {
      return this.handleApprovalAction({
        provider: msg.provider,
        roomId: msg.roomId,
        approvalId: rejectMatch[1],
        decision: 'reject',
        actorId: msg.senderId,
        actorName: msg.senderName,
        reason: rejectMatch[2]?.trim(),
      });
    }

    // 3. Status / pending queue check
    if (STATUS_CMD.test(text)) {
      const pending = this.approvals.list('pending');
      const lines =
        pending.length === 0
          ? ['No pending approvals.']
          : [
              `Pending approvals (${pending.length}):`,
              ...pending.slice(0, 5).map(
                (p) =>
                  `- ${p.id} [${p.kind} -> ${p.recipient} via ${p.channel}]: "${p.body.slice(0, 80)}${
                    p.body.length > 80 ? '...' : ''
                  }"`,
              ),
              '',
              'Reply `approve <id>` or `cancel <id>`.',
            ];
      if (channel) {
        await channel.send({ roomId: msg.roomId, text: lines.join('\n'), senderLabel: 'Alice' });
      }
      return { handled: true, action: 'status' };
    }

    // 4. Draft message to Bob (always goes through Disclosure Gate + Approval Card)
    const bobMatch = text.match(BOB_CMD);
    if (bobMatch) {
      const draftBody = bobMatch[1].trim();
      try {
        const approval = this.bobBridge.draftMessage({
          text: draftBody,
          gatewayRoomId: msg.roomId,
        });
        if (channel) {
          await channel.send({
            roomId: msg.roomId,
            senderLabel: 'Alice',
            text: [
              `Draft ready for ${this.policy.bob.displayName} (${approval.channel} -> ${approval.recipient}):`,
              '',
              `> ${approval.body}`,
              '',
              `Disclosure Gate: PASSED (public/ context only).`,
              `Reply \`approve ${approval.id}\` to send, or \`cancel ${approval.id}\`.`,
            ].join('\n'),
            approvalCard: {
              approvalId: approval.id,
              kind: approval.kind,
              recipient: approval.recipient,
              channel: approval.channel,
              subject: approval.subject,
              preview: approval.body,
            },
          });
        }
        return { handled: true, action: 'drafted_for_bob', approval };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (channel) {
          await channel.send({
            roomId: msg.roomId,
            senderLabel: 'Alice',
            text: `Blocked before sending to ${this.policy.bob.displayName}:\n${reason}`,
          });
        }
        return { handled: true, action: 'blocked_by_gate', error: reason };
      }
    }

    return { handled: false };
  }

  async handleApprovalAction(action: GatewayApprovalAction): Promise<RelayResult> {
    const channel = this.channels.get(action.provider);
    const actor = action.actorName || action.actorId || 'gateway_user';

    if (action.decision === 'reject') {
      const rejected = this.approvals.reject(
        action.approvalId,
        action.reason ?? 'rejected_in_gateway',
        actor,
      );
      if (channel) {
        await channel.send({
          roomId: action.roomId,
          senderLabel: 'Alice',
          text: `Cancelled ${rejected.id}. Nothing was sent to ${rejected.recipient}.`,
        });
      }
      return { handled: true, action: 'rejected', approval: rejected };
    }

    const approved = this.approvals.approve(action.approvalId, actor);
    try {
      if (approved.kind === 'bob_message') {
        const { approval: executed } = await this.bobBridge.executeApproved(approved.id);
        if (channel) {
          await channel.send({
            roomId: action.roomId,
            senderLabel: 'Alice',
            text: `Sent ${executed.id} to ${this.policy.bob.displayName} via ${executed.channel} (${executed.recipient}). I will mirror ${this.policy.bob.displayName}'s reply right here.`,
          });
        }
        return { handled: true, action: 'executed_bob_message', approval: executed };
      }

      if (approved.kind === 'cold_email' && this.emailConnector) {
        const { approval: executed } = await this.emailConnector.executeApproved(approved.id);
        if (channel) {
          await channel.send({
            roomId: action.roomId,
            senderLabel: 'Alice',
            text: `Sent outreach email ${executed.id} to ${executed.recipient} ("${executed.subject ?? ''}"). Logged in outreach ledger.`,
          });
        }
        return { handled: true, action: 'executed_cold_email', approval: executed };
      }

      if (channel) {
        await channel.send({
          roomId: action.roomId,
          senderLabel: 'Alice',
          text: `Approved ${approved.id} (${approved.kind}). Run \`alice approve ${approved.id}\` locally if it requires a local action.`,
        });
      }
      return { handled: true, action: 'approved_only', approval: approved };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (channel) {
        await channel.send({
          roomId: action.roomId,
          senderLabel: 'Alice',
          text: `Approved ${approved.id}, but delivery failed: ${reason}`,
        });
      }
      return { handled: true, action: 'execution_failed', approval: approved, error: reason };
    }
  }

  /**
   * Mirrors verbatim inbound replies from Bob into the visible 3-way room.
   */
  async mirrorBobReplies(replies: BobThreadRecord[]): Promise<number> {
    if (!this.policy.gateway.enabled || !this.policy.gateway.mirrorBobReplies) {
      return 0;
    }
    const channel = this.getPrimaryChannel();
    if (!channel) return 0;
    const roomId = this.policy.gateway.roomId || channel.defaultRoomId();
    if (!roomId) return 0;

    let mirrored = 0;
    for (const r of replies) {
      if (r.direction !== 'inbound') continue;
      const badge = r.pitchDetected ? ' [DOUBLE OPT-IN PITCH DETECTED]' : '';
      const text = [
        `${this.policy.bob.displayName} (via ${r.rail})${badge}:`,
        `> ${r.text}`,
        '',
        `Reply \`/bob <your response>\` to draft a safe reply back to ${this.policy.bob.displayName}.`,
      ].join('\n');
      await channel.send({ roomId, text, senderLabel: this.policy.bob.displayName });
      mirrored += 1;
    }
    return mirrored;
  }

  async notifyDigest(text: string): Promise<boolean> {
    if (!this.policy.gateway.enabled) return false;
    const channel = this.getPrimaryChannel();
    if (!channel) return false;
    const roomId = this.policy.gateway.roomId || channel.defaultRoomId();
    if (!roomId) return false;
    const res = await channel.send({ roomId, text, senderLabel: 'Alice' });
    return res.sent;
  }
}
