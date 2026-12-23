import type { VerifiableConnector } from '../core/verify.js';

export type GatewayProvider = 'lark' | 'slack' | 'telegram' | 'whatsapp' | 'push';

export interface GatewayInboundMessage {
  provider: GatewayProvider;
  roomId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  timestamp: string;
}

export interface GatewayApprovalAction {
  provider: GatewayProvider;
  roomId: string;
  approvalId: string;
  decision: 'approve' | 'reject';
  actorId: string;
  actorName?: string;
  reason?: string;
}

export interface GatewayApprovalCard {
  approvalId: string;
  kind: string;
  recipient: string;
  channel: string;
  subject?: string;
  preview: string;
  sourceUrls?: string[];
}

export interface GatewayOutboundMessage {
  roomId: string;
  text: string;
  senderLabel?: string;
  approvalCard?: GatewayApprovalCard;
}

export interface GatewayEventHandlers {
  onMessage: (msg: GatewayInboundMessage) => Promise<void>;
  onApprovalAction: (action: GatewayApprovalAction) => Promise<void>;
}

export interface GatewayChannel extends VerifiableConnector {
  readonly provider: GatewayProvider;
  isEnabled(): boolean;
  defaultRoomId(): string;
  send(msg: GatewayOutboundMessage): Promise<{ externalMessageId?: string; sent: boolean }>;
  start?(handlers: GatewayEventHandlers): Promise<void>;
  stop?(): Promise<void>;
}
