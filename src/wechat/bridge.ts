import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Journal, type Bubble } from '../storage/journal.js';
import { Runtime } from '../runtime/runtime.js';
import { WechatClient, WechatError, wechatBase, messageKey, type WechatSession } from './client.js';
import {
  extractMediaRefs,
  extractText,
  isVisionMime,
  sniffMediaMime,
  type WeixinMessage as WechatMessage,
} from './media.js';
import type { Stickers } from '../stickers.js';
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
  /** 微信客户端的工厂：只给回归测试用——门的开合不能拿真账号去试。 */
  newClient?(session: WechatSession): WechatClient;
}

export class WechatBridge {
  private session?: WechatSession;
  private polling?: { controller: AbortController; promise: Promise<void> };
  private loginTask?: { controller: AbortController; promise: Promise<void> };
  private state: { status: string; qr?: string; error?: string; lastPollAt?: number } = {
    status: '未登录',
  };
  private runtime?: Runtime;
  private stopped = true;
  /** 共享客户端：typing_ticket 的 20h 缓存在实例里，每次 new 等于缓存
   *  永远失效（每条气泡都先取一次 ticket）。换绑/重登才重建。 */
  private shared?: { session: WechatSession; client: WechatClient };
  /** 微信的门：他每说一句话给她十条回复额度（线上实测），用完或被拒
   *  （ret -14）即关——主动消息发不出去，他开口才重新开。落 settings：
   *  重启不把关着的门误当成开着的，再白撞一次。 */
  private doorClosedAt = 0;

  constructor(
    private readonly journal: Journal,
    private readonly onError: (error: unknown) => void,
    private readonly deps: BridgeDeps,
  ) {
    this.session = journal.setting<WechatSession | undefined>('wechat:session', undefined);
    if (this.session) this.state.status = '已连接';
    this.doorClosedAt = journal.setting<number>('wechat:doorClosedAt', 0);
  }

  get doorClosed(): boolean {
    return this.doorClosedAt > 0;
  }

  private setDoor(closed: boolean): void {
    if (closed === this.doorClosed) return;
    this.doorClosedAt = closed ? Date.now() : 0;
    this.journal.setSetting('wechat:doorClosedAt', this.doorClosedAt);
  }

  status() {
    return { ...this.state };
  }
  contacts(): Contact[] {
    const account = this.session?.account ?? this.journal.setting('wechat:account', '');
    return account ? this.journal.setting<Contact[]>(`wechat:contacts:${account}`, []) : [];
  }
  private saveContacts(contacts: Contact[]): void {
    const account = this.session?.account ?? this.journal.setting('wechat:account', '');
    if (!account) throw new Error('微信账号尚未确定');
    this.journal.setSetting(`wechat:contacts:${account}`, contacts);
  }
  peer(address: string): string {
    const account = this.session?.account ?? this.journal.setting('wechat:account', '');
    if (!account) throw new Error('微信账号尚未确定');
    return `wechat:${account}:${address}`;
  }

  /** 客户端出口：生产是真客户端，回归测试注入替身——门的开合不能拿
   *  真账号去试（长轮询与发送共用，漏掉一边测试就会打到真接口）。 */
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
    this.runtime?.schedule(this.peer(address), Date.now() + 10 * 60_000);
  }

  start(runtime: Runtime): void {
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
        // 换绑/登出时旧轮询可能已经让位给新轮询：只清自己那格。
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
        await new Promise((resolve) => setTimeout(resolve, 1000));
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
        if (this.session && this.session.account !== account) {
          // 换绑账号：她的记忆与对话整体搬到新账号的 peer 下——账号变了，
          // 人没变，历史不能丢在新账号的白纸 peer 外面。旧账号的联系人册
          // 由 remapPeers 的 settings 键迁移一并处理。
          this.journal.remapPeers(this.session.account, account);
        }
        this.journal.setSetting('wechat:session', session);
        this.journal.setSetting('wechat:account', account);
        this.session = session;
        this.state = { status: '已连接' };
        this.polling?.controller.abort();
        this.startPoll();
        return;
      }
      if (result.status === 'expired') throw new Error('二维码已过期');
      if (result.status === 'scanned') this.state = { ...this.state, status: '请在微信确认登录' };
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error('扫码登录超时');
  }

  async logout(): Promise<void> {
    this.loginTask?.controller.abort();
    this.polling?.controller.abort();
    this.session = undefined;
    this.shared = undefined;
    this.journal.setSetting('wechat:session', null);
    this.state = { status: '未登录' };
    await Promise.allSettled([this.loginTask?.promise, this.polling?.promise]);
  }

  private async poll(session: WechatSession, signal: AbortSignal): Promise<void> {
    const client = this.makeClient(session);
    const key = `wechat:cursor:${session.account}`;
    // 空批自适应退避：聊天进行中 250ms 保温（他连发时秒进），持续安静
    // 逐步放宽到 2s——深夜与长无人时段省下近九成空轮询；任何消息一来
    // 立即回到 250ms。2s 的额外延迟在她的 debounce 与思考时间面前无感。
    let idleMs = 250;
    while (!signal.aborted && this.session === session) {
      try {
        const cursor = this.journal.setting(key, '');
        const result = await client.updates(cursor, signal);
        signal.throwIfAborted();
        if (this.session !== session) return;
        if (result.msgs !== undefined && !Array.isArray(result.msgs))
          throw new Error('微信消息批次无效');
        for (const [index, message] of (result.msgs ?? []).entries())
          await this.receive(message, cursor, index);
        const nextCursor =
          typeof result.get_updates_buf === 'string' ? result.get_updates_buf : cursor;
        if (typeof result.get_updates_buf === 'string')
          this.journal.setSetting(key, result.get_updates_buf);
        this.state = {
          ...this.state,
          status: this.loginTask ? this.state.status : '已连接',
          lastPollAt: Date.now(),
        };
        if (result.msgs?.length && nextCursor !== cursor) {
          idleMs = 250;
          // 让出宏任务：立即自旋的 resolved Promise 会让定时器与 abort 信号永远排不上队。
          await new Promise((resolve) => setTimeout(resolve, 0));
        } else {
          // 空批正常退避；游标未推进却反复吐消息（上游异常重投）也退避，不能裸奔死循环。
          await new Promise((resolve) => setTimeout(resolve, result.msgs?.length ? 1000 : idleMs));
          if (!result.msgs?.length) idleMs = Math.min(2000, idleMs * 2);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WechatError && error.expired) {
          this.session = undefined;
          this.journal.setSetting('wechat:session', null);
          this.state = { status: '登录已过期，请重新扫码' };
          return;
        }
        this.state = { ...this.state, status: '连接中断，正在重试' };
        this.onError(error);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  /** 收到一条消息：文本 + 可下载媒体。图片下载落盘（data/media），供
   *  视觉注入与回看；下载不了的媒体如实标记。 */
  private async receive(message: WechatMessage, cursor: string, index: number): Promise<void> {
    if (
      !message ||
      message.message_type !== 1 ||
      message.group_id ||
      typeof message.from_user_id !== 'string' ||
      !message.from_user_id
    )
      return;
    const contacts = this.contacts();
    // 她只属于一个人：已绑定其他联系人时，后来者的消息直接忽略。
    if (contacts.some((contact) => contact.approved && contact.address !== message.from_user_id))
      return;
    let contact = contacts.find((contact) => contact.address === message.from_user_id);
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
    // 幂等前置：上游重投或游标尚未推进时同一条会再来一遍——先查重，
    // 免得每轮都重新下载图片、落新文件制造孤儿垃圾，或把门状态按旧消息拨回。
    const key = messageKey(message, cursor, index);
    const peer = this.peer(contact.address);
    if (this.journal.hasEventKey(peer, key)) return;
    // 他开口了：门重新开——新的回复额度是跟着他的消息来的。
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

    // 先下载完所有图，再同步写盘 + 入账：若两张图之间 await，第一张已落盘
    // 而事件还没写，sweepMedia 会把刚下的图当无人引用的垃圾删掉。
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
        const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${file.mime.split('/')[1]}`;
        writeFileSync(join(dir, name), file.data);
        media.push({ path: `media/${name}`, mime: file.mime });
      }
    }
    // 先截 text 再序列化：直接对 JSON 字符串 slice 会把 media 结构从中间切断，
    // 长文带图时 JSON.parse 失败，管理页只能显示残缺 JSON 文本。
    const content = media.length
      ? JSON.stringify({ text: text.slice(0, 11500), media })
      : text.slice(0, 12000);
    this.runtime?.receive(peer, key, content);
  }

  /** 对方的"输入中"指示：气泡到达前的打字感。 */
  async composing(peer: string, active: boolean): Promise<void> {
    const contact = this.contacts().find(
      (item) => this.peer(item.address) === peer && item.approved,
    );
    if (!this.session || !contact?.context) return;
    // 门关着就别打「输入中」：她发不出话，指示却还在闪。
    if (this.doorClosed) return;
    await this.sharedClient().typing(contact.address, contact.context, active);
  }

  async send(
    peer: string,
    part: Bubble,
  ): Promise<'sent' | 'unknown' | 'failed' | ['unknown' | 'failed', string]> {
    const contact = this.contacts().find(
      (item) => this.peer(item.address) === peer && item.approved,
    );
    if (!this.session || !contact?.context) return ['failed', '微信会话未就绪'];
    // 门关着：一个请求都不发，如实告诉她为什么发不出去。
    if (this.doorClosed) return ['failed', '他不回你的时候你这边发不过去，得等他先开口'];
    const client = this.sharedClient();
    try {
      if (part.type === 'text')
        await client.sendText(contact.address, contact.context, part.text ?? '');
      else {
        let bytes: Buffer;
        if (part.type === 'sticker' && part.slug) {
          bytes = this.deps.stickers.bytes(part.slug);
        } else {
          // 她沙箱里的真实文件（图片气泡或沙箱图片当表情）：确定性失败
          // （没开沙箱/没有这个文件/不是图片）重试无意义，判死；只有
          // sendmessage 一环的错误保持不确定语义。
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
      // 回复额度用尽（ret -14）：门关上，直到他再开口。
      if (error instanceof WechatError && error.code === -14) this.setDoor(true);
      this.onError(error);
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof WechatError)
        return error.uncertain ? ['unknown', message] : ['failed', message];
      // 非 WechatError 的都是本地异常（沙箱读取失败等）：无已送达歧义，
      // 判死而不是挂起——一个 236 字节的死图不该封住整个队列。
      return ['failed', message];
    }
  }

  /** 读取收到的图片字节（视觉注入用）：路径限定在 data/media 内。 */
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
