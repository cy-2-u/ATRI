import type { ChannelAdapter, ChannelAvailability, ChannelMessage, DeliveryResult } from '../core/ports.js';
import { ipv4Fetch } from '../net.js';
import { readBoundedText } from '../llm.js';

export interface SmsChannelConfig {
  endpoint?: string;
  token?: string;
  timeoutMs?: number;
  provider?: 'webhook' | 'timelynotify';
  notifyUrl?: string;
  notifyDeviceKey?: string;
  notifyTitle?: string;
}

export class SmsChannel implements ChannelAdapter {
  readonly channel = 'sms' as const;
  constructor(private readonly configSource: SmsChannelConfig | (() => SmsChannelConfig), private readonly fetcher: typeof fetch = ipv4Fetch) {}
  private get config(): SmsChannelConfig { return typeof this.configSource === 'function' ? this.configSource() : this.configSource; }
  availability(): ChannelAvailability {
    const config = this.config;
    const timely = config.provider === 'timelynotify';
    const configured = timely ? Boolean(config.notifyUrl && config.notifyDeviceKey) : Boolean(config.endpoint);
    return { channel: this.channel, configured, connected: configured, ...(configured ? { detail: timely ? 'timelynotify 推送' : '通用短信 webhook' } : { detail: '短信通道还没有配置' }) };
  }
  async send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    const config = this.config;
    const timely = config.provider === 'timelynotify';
    const endpoint = timely ? config.notifyUrl : config.endpoint;
    if (!endpoint || timely && !config.notifyDeviceKey) return { status: 'failed', detail: '短信通道还没有配置' };
    if (!message.text.trim()) return { status: 'failed', detail: '短信内容为空' };
    const timeout = AbortSignal.timeout(Math.max(1_000, Math.min(config.timeoutMs ?? 15_000, 120_000)));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const url = new URL(endpoint);
      if (timely) {
        url.searchParams.set('key', config.notifyDeviceKey!);
        url.searchParams.set('title', config.notifyTitle || '来自小栖的短信');
        url.searchParams.set('content', message.text.slice(0, 300));
      }
      if (timely && Array.from(message.text).length > 300) return { status: 'failed', detail: 'timelynotify 内容上限 300 字，超长未发送' };
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(!timely && config.token ? { authorization: `Bearer ${config.token}` } : {}) },
        body: JSON.stringify({ text: message.text, channel: 'sms', intentId: message.intentId, ...(message.groupId ? { groupId: message.groupId } : {}) }),
        signal: combined, redirect: 'error',
      });
      const raw = await readBoundedText(response, 64 * 1024).catch(() => { throw new Error('短信服务响应无法确认'); });
      if (!response.ok) return { status: 'failed', detail: `短信通道返回 HTTP ${response.status}` };
      if (timely) {
        const text = raw.trim();
        try {
          const value: unknown = JSON.parse(text);
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const item = value as { success?: unknown; code?: unknown; message?: unknown };
            if (item.success === false || item.code !== undefined && item.code !== 0 && item.code !== 200 && item.code !== '0' && item.code !== '200')
              return { status: 'failed', detail: `timelynotify 明确拒绝${typeof item.message === 'string' ? `：${item.message.slice(0, 100)}` : ''}` };
          }
        } catch { if (!/^(?:ok|success)$/i.test(text)) return { status: 'unknown', detail: 'timelynotify 返回了无法确认的结果' }; }
      }
      return { status: 'sent' };
    } catch (error) {
      return { status: 'unknown', detail: `短信投递结果未知：${error instanceof Error ? error.message.slice(0, 180) : '连接中断'}` };
    }
  }
}
