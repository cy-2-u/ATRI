import type { ChannelAdapter, ChannelAvailability, ChannelMessage, DeliveryResult } from '../core/ports.js';
import { ipv4Fetch } from '../net.js';

export interface SmsChannelConfig {
  endpoint?: string;
  token?: string;
  timeoutMs?: number;
}

export class SmsChannel implements ChannelAdapter {
  readonly channel = 'sms' as const;

  constructor(
    private readonly configSource: SmsChannelConfig | (() => SmsChannelConfig),
    private readonly fetcher: typeof fetch = ipv4Fetch,
  ) {}

  private get config(): SmsChannelConfig {
    return typeof this.configSource === 'function' ? this.configSource() : this.configSource;
  }

  availability(): ChannelAvailability {
    const configured = Boolean(this.config.endpoint);
    return {
      channel: this.channel,
      configured,
      connected: configured,
      ...(configured ? {} : { detail: '短信通道还没有配置' }),
    };
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    if (!this.config.endpoint) return { status: 'failed', detail: '短信通道还没有配置' };
    if (!message.text.trim()) return { status: 'failed', detail: '短信内容为空' };

    const timeout = Math.max(1_000, Math.min(this.config.timeoutMs ?? 15_000, 120_000));
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error('短信通道超时')), timeout);
    const onAbort = () => timeoutController.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await this.fetcher(this.config.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}),
        },
        body: JSON.stringify({
          text: message.text,
          channel: 'sms',
          intentId: message.intentId,
          ...(message.groupId ? { groupId: message.groupId } : {}),
        }),
        signal: timeoutController.signal,
      });
      if (!response.ok) return { status: 'failed', detail: `短信通道返回 HTTP ${response.status}` };
      return { status: 'sent' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : '短信通道连接中断';
      // 请求是否已经抵达服务商无法从断流中判断，诚实记录 unknown，绝不擅自改发微信。
      return { status: 'unknown', detail: `短信投递结果未知：${detail}` };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
