import type {
  ChannelAdapter,
  ChannelAvailability,
  ChannelMessage,
  ChannelName,
  DeliveryResult,
} from '../core/ports.js';

export class UnavailableChannel implements ChannelAdapter {
  constructor(
    readonly channel: ChannelName,
    private readonly reason: string,
  ) {}

  async send(_message: ChannelMessage, _signal?: AbortSignal): Promise<DeliveryResult> {
    return { status: 'failed', detail: this.reason };
  }

  availability(): ChannelAvailability {
    return {
      channel: this.channel,
      configured: false,
      connected: false,
      detail: this.reason,
    };
  }
}

export class ChannelHub {
  private readonly adapters = new Map<ChannelName, ChannelAdapter>();

  constructor(adapters: Iterable<ChannelAdapter> = []) {
    for (const adapter of adapters) this.adapters.set(adapter.channel, adapter);
  }

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.channel, adapter);
  }

  adapter(channel: ChannelName): ChannelAdapter {
    return this.adapters.get(channel) ?? new UnavailableChannel(channel, `${channel} 通道没有配置`);
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    return this.adapter(message.channel).send(message, signal);
  }

  async sendMany(messages: ChannelMessage[], signal?: AbortSignal): Promise<DeliveryResult[]> {
    // 只有调用方明确构造了多通道动作才会走这里；通道之间没有隐式 fallback。
    return Promise.all(messages.map((message) => this.send(message, signal)));
  }

  availability(): ChannelAvailability[] {
    return [...this.adapters.values()].map((adapter) => {
      const candidate = adapter as ChannelAdapter & {
        availability?: () => ChannelAvailability;
      };
      return candidate.availability?.() ?? {
        channel: adapter.channel,
        configured: true,
        connected: true,
      };
    });
  }
}
