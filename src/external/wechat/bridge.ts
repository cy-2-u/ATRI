import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, Bubble } from '../../db/store.js';
import { WechatClient, WechatError, wechatBase, messageKey, type WechatSession } from './client.js';
import {
  extractMediaRefs,
  extractText,
  isVisionMime,
  sniffMediaMime,
  type WeixinMessage as WechatMessage,
} from './media.js';
import type { Stickers } from '../../media/stickers.js';
import type { Sandbox } from '../sandbox.js';

interface Contact {
  address: string;
  context: string;
  approved: boolean;
}

export interface BridgeDeps {
  stickers: Stickers;
  sandbox?: Sandbox;
  dataDir: string;
  now?: () => number;
  newClient?: (session: WechatSession) => WechatClient;
}

export class WechatBridge {
  private session?: WechatSession;
  private polling?: { controller: AbortController; promise: Promise<void> };
  private loginTask?: { controller: AbortController; promise: Promise<void> };
  private state: { status: string; qr?: string; error?: string; lastPollAt?: number } = {
    status: '未登录',
  };
  private runtime?: {
    receive(peer: string, eventKey: string, content: string): void;
    notifyScheduled(): void;
  };
  private stopped = true;
  private shared?: { session: WechatSession; client: WechatClient };
  private doorClosedAt = 0;
  private readonly now: () => number;

  constructor(
    private readonly store: Store,
    private readonly onError: (error: unknown) => void,
    private readonly deps: BridgeDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.session = store.setting<WechatSession | undefined>('wechat:session', undefined);
    if (this.session) this.state.status = '已连接';
    this.doorClosedAt = store.setting<number>('wechat:doorClosedAt', 0);
  }

  get doorClosed(): boolean {
    return this.doorClosedAt > 0;
  }

  private setDoor(closed: boolean): void {
    if (closed === this.doorClosed) return;
    this.doorClosedAt = closed ? this.now() : 0;
    this.store.setSetting('wechat:doorClosedAt', this.doorClosedAt);
  }

  status() {
    return { ...this.state, doorClosed: this.doorClosed };
  }

  contacts(): Contact[] {
    const account = this.session?.account ?? this.store.setting('wechat:account', '');
    return account ? this.store.setting<Contact[]>(`wechat:contacts:${account}`, []) : [];
  }

  private saveContacts(contacts: Contact[]): void {
    const account = this.session?.account ?? this.store.setting('wechat:account', '');
    if (!account) throw new Error('微信账号尚未确定');
    this.store.setSetting(`wechat:contacts:${account}`, contacts);
  }

  peer(address: string): string {
    const account = this.session?.account ?? this.store.setting('wechat:account', '');
    if (!account) throw new Error('微信账号尚未确定');
    return `wechat:${account}:${address}`;
  }

  private makeClient(session: WechatSession): WechatClient {
    return this.deps.newClient ? this.deps.newClient(session) : new WechatClient(session);
  }

  private sharedClient(): WechatClient {
    if (!this.session) throw new Error('微信账号尚未确定');
    if (!this.shared || this.shared.session !== this.session)
      this.shared = { session: this.session, client: this.makeClient(this.session) };
    return this.shared.client;
  }

  approve(address: string): void {
    const contacts = this.contacts();
    const contact = contacts.find((item) => item.address === address);
    if (!contact) throw new TypeError('联系人不存在');
    if (contacts.some((item) => item.approved && item.address !== address))
      throw new TypeError('当前已绑定另一位联系人');
    contact.approved = true;
    this.saveContacts(contacts);
    this.runtime?.notifyScheduled();
  }

  start(runtime: {
    receive(peer: string, eventKey: string, content: string): void;
    notifyScheduled(): void;
  }): void {
    this.runtime = runtime;
    this.stopped = false;
    this.startPoll();
  }

  private startPoll(): void {
    if (this.stopped || !this.session || this.polling) return;
    const controller = new AbortController();
    const session = this.session;
    const promise = Promise.resolve()
      .then(() => this.poll(session, controller.signal))
      .catch((error) => {
        if (!controller.signal.aborted) this.onError(error);
      })
      .finally(() => {
        if (this.polling?.controller === controller) this.polling = undefined;
        if (!this.stopped && this.session && this.session !== session) this.startPoll();
      });
    this.polling = { controller, promise };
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

  private async scanLogin(signal: AbortSignal): Promise<void> {
    const client = new WechatClient();
    this.state = { status: '正在获取二维码' };
    const qr = await client.qr(signal);
    if (typeof qr.qrcode !== 'string' || !qr.qrcode) throw new Error('微信未返回二维码');
    const content = qr.qrcode_url ?? qr.qrcode_img_content ?? qr.qrcode;
    if (typeof content !== 'string') throw new Error('微信二维码内容无效');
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
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (result.status === 'confirmed') {
        if (typeof result.bot_token !== 'string' || !result.bot_token)
          throw new Error('微信登录缺少令牌');
        const account = result.account_id ?? result.ilink_bot_id;
        if (typeof account !== 'string' || !account) throw new Error('微信登录缺少账号标识');
        const session: WechatSession = {
          token: result.bot_token,
          account,
          baseUrl: wechatBase(
            typeof result.baseurl === 'string' ? result.baseurl : 'https://ilinkai.weixin.qq.com',
          ),
        };
        signal.throwIfAborted();
        if (this.session && this.session.account !== account)
          this.store.remapPeers(this.session.account, account);
        this.store.setSetting('wechat:session', session);
        this.store.setSetting('wechat:account', account);
        this.session = session;
        this.state = { status: '已连接' };
        this.polling?.controller.abort();
        this.startPoll();
        return;
      }
      if (result.status === 'expired') throw new Error('二维码已过期');
      if (result.status === 'scanned') this.state = { ...this.state, status: '请在微信确认登录' };
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('扫码登录超时');
  }

  async logout(): Promise<void> {
    this.loginTask?.controller.abort();
    this.polling?.controller.abort();
    this.session = undefined;
    this.shared = undefined;
    this.store.setSetting('wechat:session', null);
    this.state = { status: '未登录' };
    await Promise.allSettled([this.loginTask?.promise, this.polling?.promise]);
  }

  private async poll(session: WechatSession, signal: AbortSignal): Promise<void> {
    const client = this.makeClient(session);
    const key = `wechat:cursor:${session.account}`;
    let idleMs = 250;
    while (!signal.aborted && this.session === session) {
      try {
        const cursor = this.store.setting(key, '');
        const result = await client.updates(cursor, signal);
        signal.throwIfAborted();
        if (this.session !== session) return;
        if (result.msgs !== undefined && !Array.isArray(result.msgs))
          throw new Error('微信消息批次无效');
        for (const [index, message] of (result.msgs ?? []).entries())
          await this.receiveOne(message, cursor, index);
        const nextCursor =
          typeof result.get_updates_buf === 'string' ? result.get_updates_buf : cursor;
        if (typeof result.get_updates_buf === 'string')
          this.store.setSetting(key, result.get_updates_buf);
        this.state = {
          ...this.state,
          status: this.loginTask ? this.state.status : '已连接',
          lastPollAt: this.now(),
        };
        if (result.msgs?.length && nextCursor !== cursor) {
          idleMs = 250;
          await new Promise((r) => setTimeout(r, 0));
        } else {
          await new Promise((r) => setTimeout(r, result.msgs?.length ? 1000 : idleMs));
          if (!result.msgs?.length) idleMs = Math.min(2000, idleMs * 2);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WechatError && error.expired) {
          this.session = undefined;
          this.store.setSetting('wechat:session', null);
          this.state = { status: '登录已过期，请重新扫码' };
          return;
        }
        this.state = { ...this.state, status: '连接中断，正在重试' };
        this.onError(error);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  private async receiveOne(message: WechatMessage, cursor: string, index: number): Promise<void> {
    if (
      !message ||
      message.message_type !== 1 ||
      message.group_id ||
      typeof message.from_user_id !== 'string' ||
      !message.from_user_id
    )
      return;
    const contacts = this.contacts();
    if (contacts.some((c) => c.approved && c.address !== message.from_user_id)) return;
    let contact = contacts.find((c) => c.address === message.from_user_id);
    let changed = false;
    if (!contact) {
      contact = { address: message.from_user_id, context: '', approved: false };
      contacts.push(contact);
      changed = true;
    }
    if (
      typeof message.context_token === 'string' &&
      message.context_token &&
      contact.context !== message.context_token
    ) {
      contact.context = message.context_token;
      changed = true;
    }
    if (changed) this.saveContacts(contacts);
    if (!contact.approved) return;

    const key = messageKey(message, cursor, index);
    const peer = this.peer(contact.address);
    if (this.store.hasEventKey(peer, key)) return;
    this.setDoor(false);

    const refs = extractMediaRefs(message);
    const text =
      extractText(message) ||
      refs
        .map((ref) =>
          ref.kind === 'image'
            ? '[图片]'
            : ref.kind === 'voice'
              ? '[语音，微信未提供文字转写]'
              : `[${ref.kind}附件]`,
        )
        .join('\n');
    if (!text.trim()) return;

    const downloaded: { data: Buffer; mime: string }[] = [];
    const client = this.session ? this.sharedClient() : undefined;
    for (const ref of refs.filter((item) => item.kind === 'image').slice(0, 2)) {
      if (!client) break;
      try {
        const file = await client.downloadMedia(ref, { maxBytes: 5 * 1024 * 1024 });
        if (!isVisionMime(file.mime)) continue;
        downloaded.push({ data: file.data, mime: file.mime! });
      } catch (error) {
        if (error instanceof WechatError && error.uncertain) this.onError(error);
      }
    }
    const media: { path: string; mime: string }[] = [];
    if (downloaded.length) {
      const dir = join(this.deps.dataDir, 'media');
      mkdirSync(dir, { recursive: true });
      for (const file of downloaded) {
        const name = `${this.now()}-${Math.random().toString(36).slice(2, 8)}.${file.mime.split('/')[1]}`;
        writeFileSync(join(dir, name), file.data);
        media.push({ path: `media/${name}`, mime: file.mime });
      }
    }
    const content = media.length
      ? JSON.stringify({ text: text.slice(0, 11_500), media })
      : text.slice(0, 12_000);
    this.runtime?.receive(peer, key, content);
  }

  async composing(peer: string, active: boolean): Promise<void> {
    if (!this.session) return;
    const contact = this.contacts().find(
      (item) => this.peer(item.address) === peer && item.approved,
    );
    if (!contact?.context || this.doorClosed) return;
    await this.sharedClient().typing(contact.address, contact.context, active);
  }

  async send(
    peer: string,
    part: Bubble,
  ): Promise<'sent' | 'unknown' | 'failed' | ['unknown' | 'failed', string]> {
    if (!this.session) return ['failed', '微信会话未就绪'];
    const contact = this.contacts().find(
      (item) => this.peer(item.address) === peer && item.approved,
    );
    if (!contact?.context) return ['failed', '微信会话未就绪'];
    if (this.doorClosed) return ['failed', 'DOOR_CLOSED'];
    const client = this.sharedClient();
    try {
      if (part.type === 'text')
        await client.sendText(contact.address, contact.context, part.text ?? '');
      else {
        let bytes: Buffer;
        if (part.type === 'sticker' && part.slug) bytes = this.deps.stickers.bytes(part.slug);
        else {
          if (!part.path) throw new WechatError('气泡内容无效', false);
          if (!this.deps.sandbox?.enabled) throw new WechatError('沙箱未启用，图片发不出去', false);
          const file = await this.deps.sandbox.readFile(part.path, 5 * 1024 * 1024);
          const mime = sniffMediaMime(file.bytes);
          if (!mime?.startsWith('image/'))
            throw new WechatError(`不是图片文件：${part.path}`, false);
          bytes = file.bytes;
        }
        await client.sendImage(contact.address, contact.context, bytes);
      }
      return 'sent';
    } catch (error) {
      if (error instanceof WechatError && error.code === -14) {
        this.setDoor(true);
        // 与 runtime.pumpOutboxSerial 的门关闭契约对齐：当前气泡与剩余队列全部转 unsaid，不当普通失败丢弃
        return ['failed', 'DOOR_CLOSED'];
      }
      this.onError(error);
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof WechatError)
        return error.uncertain ? ['unknown', message] : ['failed', message];
      return ['failed', message];
    }
  }

  readMedia(path: string, maxBytes: number): Buffer | undefined {
    if (!path.startsWith('media/') || path.includes('..')) return undefined;
    try {
      const bytes = readFileSync(join(this.deps.dataDir, path));
      return bytes.length <= maxBytes ? bytes : undefined;
    } catch {
      return undefined;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.loginTask?.controller.abort();
    this.polling?.controller.abort();
    await Promise.allSettled([this.loginTask?.promise, this.polling?.promise]);
  }
}
