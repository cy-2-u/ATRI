import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../store.js';
import type { ChannelAvailability, ChannelMessage, DeliveryResult } from '../core/ports.js';
import { WechatChannel, type WechatChannelConfig, type WechatContact } from './wechat.js';
import {
  WechatClient,
  WechatError,
  wechatBase,
  messageKey,
  type WechatSession,
} from './wechat/client.js';
import {
  extractMediaRefs,
  extractText,
  isVisionMime,
  type WeixinMessage,
} from './wechat/media.js';

export interface WechatStoredContact extends WechatContact {
  approved: boolean;
}

export interface WechatInbound {
  text: string;
  eventKey: string;
  media?: Array<{ path: string; mime: string }>;
}

export interface WechatBodyDeps {
  dataDir: string;
  now?: () => number;
  /** 用管理密码保护 bot token、联系人上下文和更新游标；未配置时只在内存保留登录态。 */
  credentialKey?: () => string;
  newClient?: (session?: WechatSession) => WechatClient;
  onError?: (error: unknown) => void;
}

interface ProtectedBlob {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

function deriveWechatKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, Buffer.concat([Buffer.from('little-life:wechat:v1:'), salt]), 32);
}

function sealWechatValue<T>(value: T, secret: string): ProtectedBlob | undefined {
  if (!secret) return undefined;
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveWechatKey(secret, salt), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    version: 1,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function openWechatValue<T>(raw: unknown, secret: string): T | undefined {
  if (!secret || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const blob = raw as Partial<ProtectedBlob>;
  if (blob.version !== 1 || typeof blob.salt !== 'string' || typeof blob.iv !== 'string' ||
      typeof blob.tag !== 'string' || typeof blob.data !== 'string') return undefined;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      deriveWechatKey(secret, Buffer.from(blob.salt, 'base64')),
      Buffer.from(blob.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    const json = Buffer.concat([
      decipher.update(Buffer.from(blob.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    return undefined;
  }
}

interface BodyState {
  status: string;
  qr?: string;
  error?: string;
  lastPollAt?: number;
}

export class WechatBody {
  readonly channel = 'wechat' as const;
  private readonly now: () => number;
  private session?: WechatSession;
  private doorClosedAt: number;
  private stopped = true;
  private polling?: { controller: AbortController; promise: Promise<void> };
  private loginTask?: { controller: AbortController; promise: Promise<void> };
  private state: BodyState = { status: '未登录' };
  private receiver?: (message: WechatInbound) => Promise<void> | void;
  private readonly channelConfig: WechatChannelConfig;
  private adapter: WechatChannel;

  constructor(
    private readonly store: Store,
    private readonly deps: WechatBodyDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.session = this.readProtected<WechatSession>('wechat:session');
    if (this.session && !this.session.token.trim()) this.session = undefined;
    this.doorClosedAt = store.setting<number>('wechat:doorClosedAt', 0);
    if (this.session) this.state = { status: '已连接' };
    this.channelConfig = {
      doorClosed: () => this.doorClosed,
      setDoorClosed: (closed) => this.setDoor(closed),
      newClient: (session) => this.makeClient(session),
    };
    this.adapter = new WechatChannel(this.channelConfig);
    this.syncChannel();
  }

  get doorClosed(): boolean {
    return this.doorClosedAt > 0;
  }

  setReceiver(receiver: (message: WechatInbound) => Promise<void> | void): void {
    this.receiver = receiver;
  }

  status(): BodyState & { doorClosed: boolean } {
    return { ...this.state, doorClosed: this.doorClosed };
  }

  availability(): ChannelAvailability {
    return this.adapter.availability();
  }

  contacts(): WechatStoredContact[] {
    const account = this.session?.account;
    if (!account) return [];
    const raw = this.readProtected<unknown>(`wechat:contacts:${account}`) ?? [];
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item): WechatStoredContact[] => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return [];
      const value = item as { address?: unknown; context?: unknown; approved?: unknown };
      if (typeof value.address !== 'string' || typeof value.context !== 'string') return [];
      return [{ address: value.address, context: value.context, approved: value.approved === true }];
    });
  }

  approve(address: string): void {
    const contacts = this.contacts();
    const contact = contacts.find((item) => item.address === address);
    if (!contact) throw new TypeError('联系人不存在');
    if (contacts.some((item) => item.approved && item.address !== address))
      throw new TypeError('当前只允许批准一位联系人');
    contact.approved = true;
    this.saveContacts(contacts);
    this.syncChannel();
  }

  login(): void {
    if (this.loginTask) return;
    const controller = new AbortController();
    const promise = this.scanLogin(controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted) {
          this.state = {
            status: this.session ? '已连接' : '登录失败',
            error: error instanceof Error ? error.message : '登录失败',
          };
        }
      })
      .finally(() => {
        this.loginTask = undefined;
      });
    this.loginTask = { controller, promise };
  }

  async logout(): Promise<void> {
    this.loginTask?.controller.abort();
    this.polling?.controller.abort();
    this.clearSession();
    this.state = { status: '未登录' };
    this.syncChannel();
    await Promise.allSettled([this.loginTask?.promise, this.polling?.promise]);
  }

  start(): void {
    this.stopped = false;
    this.startPoll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.loginTask?.controller.abort();
    this.polling?.controller.abort();
    await Promise.allSettled([this.loginTask?.promise, this.polling?.promise]);
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<DeliveryResult> {
    return this.adapter.send(message, signal);
  }

  async sendImage(image: Buffer, signal?: AbortSignal): Promise<DeliveryResult> {
    return this.adapter.sendImage(image, signal);
  }

  private setDoor(closed: boolean): void {
    if (closed === this.doorClosed) return;
    this.doorClosedAt = closed ? this.now() : 0;
    this.store.setSetting('wechat:doorClosedAt', this.doorClosedAt);
    this.syncChannel();
  }

  private credentialKey(): string {
    return this.deps.credentialKey?.() || '';
  }

  private readProtected<T>(key: string): T | undefined {
    return openWechatValue<T>(this.store.setting<unknown>(key, undefined), this.credentialKey());
  }

  private writeProtected<T>(key: string, value: T): void {
    const blob = sealWechatValue(value, this.credentialKey());
    if (blob) this.store.setSetting(key, blob);
    else this.store.setSetting(key, null);
  }

  private clearSession(): void {
    this.session = undefined;
    this.store.setSetting('wechat:session', null);
    this.store.setSetting('wechat:account', null);
    // 保留已批准联系人与游标：重新扫码（同账号）后无需对方再发一条消息才能恢复联系。
  }

  private saveContacts(contacts: WechatStoredContact[]): void {
    const account = this.session?.account;
    if (!account) throw new Error('微信账号尚未确定');
    this.writeProtected(`wechat:contacts:${account}`, contacts);
  }

  private syncChannel(): void {
    this.channelConfig.session = this.session;
    const approved = this.contacts().find((contact) => contact.approved && contact.context);
    if (approved) this.channelConfig.contact = { address: approved.address, context: approved.context };
    else delete this.channelConfig.contact;
    this.adapter = new WechatChannel(this.channelConfig);
  }

  private makeClient(session?: WechatSession): WechatClient {
    return this.deps.newClient ? this.deps.newClient(session) : new WechatClient(session);
  }

  private startPoll(): void {
    if (this.stopped || !this.session || this.polling) return;
    const session = this.session;
    const controller = new AbortController();
    const promise = this.poll(session, controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted) this.deps.onError?.(error);
      })
      .finally(() => {
        if (this.polling?.controller === controller) this.polling = undefined;
        if (!this.stopped && this.session && this.session === session) this.startPoll();
      });
    this.polling = { controller, promise };
  }

  private async scanLogin(signal: AbortSignal): Promise<void> {
    const client = this.makeClient();
    this.state = { status: '正在获取二维码' };
    const qr = await client.qr(signal);
    if (typeof qr.qrcode !== 'string' || !qr.qrcode) throw new Error('微信未返回二维码');
    const content = qr.qrcode_url ?? qr.qrcode_img_content ?? qr.qrcode;
    if (typeof content !== 'string' || !content) throw new Error('微信二维码内容无效');
    this.state = { status: '等待扫码', qr: content };
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      let result;
      try {
        result = await client.qrStatus(qr.qrcode, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof WechatError) || error.expired) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      if (result.status === 'confirmed') {
        if (typeof result.bot_token !== 'string' || !result.bot_token) throw new Error('微信登录缺少令牌');
        const account = result.account_id ?? result.ilink_bot_id;
        if (typeof account !== 'string' || !account) throw new Error('微信登录缺少账号标识');
        this.session = {
          token: result.bot_token,
          account,
          baseUrl: wechatBase(
            typeof result.baseurl === 'string' ? result.baseurl : 'https://ilinkai.weixin.qq.com',
          ),
        };
        this.writeProtected('wechat:session', this.session);
        this.state = { status: '已连接' };
        this.syncChannel();
        this.polling?.controller.abort();
        this.startPoll();
        return;
      }
      if (result.status === 'expired') throw new Error('二维码已过期');
      if (result.status === 'scanned') this.state = { ...this.state, status: '请在微信确认登录' };
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error('扫码登录超时');
  }

  private async poll(session: WechatSession, signal: AbortSignal): Promise<void> {
    const client = this.makeClient(session);
    const cursorKey = `wechat:cursor:${session.account}`;
    let idleMs = 250;
    while (!signal.aborted && this.session === session) {
      try {
        const cursor = this.readProtected<string>(cursorKey) ?? '';
        const result = await client.updates(cursor, signal);
        signal.throwIfAborted();
        for (const [index, message] of (result.msgs ?? []).entries()) {
          try {
            await this.receiveOne(message, cursor, index, client);
          } catch (error) {
            // 登录过期必须中止并重新扫码；单条消息入队/下载异常不能阻断游标推进，否则该批会被无限重拉、后续消息全部卡死。
            if (error instanceof WechatError && error.expired) throw error;
            this.deps.onError?.(error);
            try {
              this.store.appendEvent('wechat_ingest_error', (error instanceof Error ? error.message : '消息入队失败').slice(0, 240), this.now());
            } catch { /* 记录失败不影响游标推进 */ }
          }
        }
        if (typeof result.get_updates_buf === 'string') this.writeProtected(cursorKey, result.get_updates_buf);
        this.state = { ...this.state, status: '已连接', lastPollAt: this.now() };
        if (result.msgs?.length) {
          idleMs = 250;
          await new Promise((resolve) => setTimeout(resolve, 0));
        } else {
          await new Promise((resolve) => setTimeout(resolve, idleMs));
          idleMs = Math.min(2_000, idleMs * 2);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WechatError && error.expired) {
          this.clearSession();
          this.state = { status: '登录已过期，请重新扫码' };
          this.syncChannel();
          return;
        }
        this.state = { ...this.state, status: '连接中断，正在重试' };
        this.deps.onError?.(error);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }

  /** 包内调用与回归测试共享同一接收路径，生产路由仍只从受控轮询进入。 */
  async receiveOne(
    message: WeixinMessage,
    cursor: string,
    index: number,
    client: WechatClient,
  ): Promise<void> {
    if (!message || message.message_type !== 1 || message.group_id || typeof message.from_user_id !== 'string') return;
    const contacts = this.contacts();
    if (contacts.some((contact) => contact.approved && contact.address !== message.from_user_id)) return;
    let contact = contacts.find((item) => item.address === message.from_user_id);
    if (!contact) {
      contact = { address: message.from_user_id, context: '', approved: false };
      contacts.push(contact);
    }
    if (typeof message.context_token === 'string' && message.context_token && contact.context !== message.context_token) {
      contact.context = message.context_token;
      this.saveContacts(contacts);
      this.syncChannel();
    }
    if (!contact.approved) return;
    const eventKey = messageKey(message, cursor, index);
    this.setDoor(false);
    const refs = extractMediaRefs(message);
    const text = extractText(message) || refs.map((ref) => ref.kind === 'image' ? '[图片]' : `[${ref.kind}附件]`).join('\n');
    if (!text.trim() || !this.receiver) return;
    const media: Array<{ path: string; mime: string }> = [];
    for (const ref of refs.filter((item) => item.kind === 'image').slice(0, 2)) {
      try {
        const file = await client.downloadMedia(ref, { maxBytes: 5 * 1024 * 1024 });
        const mime = file.mime;
        if (!isVisionMime(mime) || !mime) continue;
        const dir = join(this.deps.dataDir, 'media');
        await mkdir(dir, { recursive: true });
        const name = `${this.now()}-${Math.random().toString(36).slice(2, 8)}.${mime.split('/')[1]}`;
        await writeFile(join(dir, name), file.data, { flag: 'wx' });
        media.push({ path: `media/${name}`, mime });
      } catch (error) {
        if (error instanceof WechatError && error.uncertain) this.deps.onError?.(error);
      }
    }
    await this.receiver({
      text: text.slice(0, 12_000),
      eventKey,
      ...(media.length ? { media } : {}),
    });
  }
}
