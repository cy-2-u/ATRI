export type ChannelName = 'wechat' | 'sms';

export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'unsaid';

export interface ChannelMessage {
  id: string;
  intentId: string;
  groupId?: string;
  channel: ChannelName;
  text: string;
  createdAt: number;
}

export interface DeliveryResult {
  status: Exclude<DeliveryStatus, 'pending' | 'sending' | 'unsaid'>;
  detail?: string;
  remoteId?: string;
}

export interface DeliveryRecord extends ChannelMessage {
  status: DeliveryStatus;
  detail: string | null;
  remoteId: string | null;
  attempts: number;
  updatedAt: number;
}

export interface ChannelAdapter {
  readonly channel: ChannelName;
  send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult>;
}

export interface ChannelAvailability {
  channel: ChannelName;
  configured: boolean;
  connected: boolean;
  detail?: string;
}

export type EffectStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown';

export interface EffectRecord {
  key: string;
  kind: string;
  payload: string;
  status: EffectStatus;
  detail: string | null;
  remoteId: string | null;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}
