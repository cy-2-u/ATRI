import type { ChannelAdapter, ChannelAvailability, ChannelMessage, DeliveryResult } from '../core/ports.js';
import { WechatClient, WechatError, type WechatSession } from './wechat/client.js';

export interface WechatContact {
  address: string;
  context: string;
}

export interface WechatImageSender {
  sendImage(image: Buffer, signal?: AbortSignal): Promise<DeliveryResult>;
}

export interface WechatChannelConfig {
  session?: WechatSession;
  contact?: WechatContact;
  doorClosed?: boolean | (() => boolean);
  setDoorClosed?: (closed: boolean) => void;
  newClient?: (session: WechatSession) => WechatClient;
}

function isClosed(config: WechatChannelConfig): boolean {
  return typeof config.doorClosed === 'function' ? config.doorClosed() : Boolean(config.doorClosed);
}

export class WechatChannel implements ChannelAdapter {
  readonly channel = 'wechat' as const;
  private client?: WechatClient;

  constructor(private readonly config: WechatChannelConfig) {}

  availability(): ChannelAvailability {
    const configured = Boolean(this.config.session && this.config.contact?.address && this.config.contact.context);
    return {
      channel: this.channel,
      configured,
      connected: configured && !isClosed(this.config),
      detail: !this.config.session
        ? '微信尚未登录'
        : !this.config.contact?.address || !this.config.contact.context
          ? '微信联系人尚未批准'
          : isClosed(this.config)
            ? '微信主动发送门暂时关闭'
            : undefined,
    };
  }

  private getClient(): WechatClient {
    const session = this.config.session;
    if (!session) throw new WechatError('微信尚未登录', false);
    if (!this.client) this.client = this.config.newClient?.(session) ?? new WechatClient(session);
    return this.client;
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    const contact = this.config.contact;
    if (!this.config.session || !contact?.address || !contact.context)
      return { status: 'failed', detail: '微信会话未就绪' };
    if (isClosed(this.config)) return { status: 'failed', detail: 'DOOR_CLOSED' };
    try {
      await this.getClient().sendText(contact.address, contact.context, message.text, signal);
      return { status: 'sent' };
    } catch (error) {
      return this.failure(error);
    }
  }

  async sendImage(image: Buffer, signal?: AbortSignal): Promise<DeliveryResult> {
    const contact = this.config.contact;
    if (!this.config.session || !contact?.address || !contact.context)
      return { status: 'failed', detail: '微信会话未就绪' };
    if (isClosed(this.config)) return { status: 'failed', detail: 'DOOR_CLOSED' };
    try {
      await this.getClient().sendImage(contact.address, contact.context, image, signal);
      return { status: 'sent' };
    } catch (error) {
      return this.failure(error);
    }
  }

  private failure(error: unknown): DeliveryResult {
    if (error instanceof WechatError && error.code === -14) {
      this.config.setDoorClosed?.(true);
      return { status: 'failed', detail: 'DOOR_CLOSED' };
    }
    if (error instanceof WechatError) {
      return {
        status: error.uncertain ? 'unknown' : 'failed',
        detail: error.message,
      };
    }
    return {
      status: 'failed',
      detail: error instanceof Error ? error.message : '微信发送失败',
    };
  }
}
