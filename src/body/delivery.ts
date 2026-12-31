import { randomUUID } from 'node:crypto';
import type { Store } from '../store.js';
import type { ChannelHub } from './channels.js';
import type {
  ChannelMessage,
  ChannelName,
  DeliveryRecord,
  DeliveryResult,
  DeliveryStatus,
} from '../core/ports.js';

type DeliveryInput = Omit<ChannelMessage, 'id' | 'createdAt'> & Partial<Pick<ChannelMessage, 'id' | 'createdAt'>>;
type DeliverySender = (message: ChannelMessage, signal?: AbortSignal) => Promise<DeliveryResult>;

const FINAL: readonly DeliveryStatus[] = ['sent', 'failed', 'unknown', 'unsaid'];

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 240) : '通道执行失败';
}

export class DeliveryLedger {
  constructor(
    private readonly store: Store,
    private readonly channels: ChannelHub,
    private readonly now: () => number = Date.now,
  ) {}

  async deliver(input: DeliveryInput, signal?: AbortSignal, onEffectStart?: () => void): Promise<DeliveryRecord> {
    return this.deliverWith(input, (message, sendSignal) => this.channels.send(message, sendSignal), signal, onEffectStart);
  }

  async deliverWith(
    input: DeliveryInput,
    sender: DeliverySender,
    signal?: AbortSignal,
    onEffectStart?: () => void,
  ): Promise<DeliveryRecord> {
    const message: ChannelMessage = {
      id: input.id ?? randomUUID(),
      intentId: input.intentId || randomUUID(),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      channel: input.channel,
      text: input.text,
      createdAt: input.createdAt ?? this.now(),
    };
    const existing = this.store.delivery(message.id);
    if (existing && FINAL.includes(existing.status)) return existing;
    if (existing?.status === 'sending') {
      const record = this.store.finishDelivery(
        message.id,
        'unknown',
        '上次进程中断时正在投递，结果未确认',
        this.now(),
      );
      this.store.appendEvent(
        'delivery_unknown',
        JSON.stringify({ id: message.id, channel: message.channel, text: message.text, reason: record.detail }),
        this.now(),
      );
      return record;
    }

    this.store.reserveDelivery(message);
    onEffectStart?.();
    let result: DeliveryResult;
    try {
      result = await sender(message, signal);
    } catch (error) {
      result = { status: 'failed', detail: detailOf(error) };
    }
    const record = this.store.finishDelivery(
      message.id,
      result.status,
      result.detail,
      this.now(),
      result.remoteId,
    );
    this.store.appendEvent(
      `delivery_${result.status}`,
      JSON.stringify({
        id: record.id,
        intentId: record.intentId,
        groupId: record.groupId,
        channel: record.channel,
        text: record.text,
        detail: record.detail,
      }),
      record.updatedAt,
    );
    return record;
  }

  async sendMany(
    messages: DeliveryInput[],
    signal?: AbortSignal,
    onEffectStart?: () => void,
  ): Promise<DeliveryRecord[]> {
    // 同一组多通道动作可以并行；任何一个失败都不会替另一个通道发消息。
    return Promise.all(messages.map((message) => this.deliver(message, signal, onEffectStart)));
  }

  async markUnsaid(id: string, reason: string): Promise<DeliveryRecord> {
    const record = this.store.finishDelivery(id, 'unsaid', reason.slice(0, 240), this.now());
    this.store.appendEvent(
      'delivery_unsaid',
      JSON.stringify({ id: record.id, channel: record.channel, text: record.text, detail: record.detail }),
      record.updatedAt,
    );
    return record;
  }

  list(channel?: ChannelName, limit = 100): DeliveryRecord[] {
    return this.store.deliveries({ channel, limit });
  }
}
