import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ITEM_TYPE,
  UPLOAD_MEDIA_TYPE,
  isAllowedMediaUrl,
  type DownloadedMedia,
  type UploadMediaType,
  sniffMediaMime,
  type InboundMediaRef,
  type WeixinMessage,
} from './media.js';
import { causeCode, ipv4Fetch } from '../../net.js';

export interface WechatSession {
  token: string;
  baseUrl: string;
  account: string;
}

const DEFAULT_CDN = 'https://novac2c.cdn.weixin.qq.com/c2c';
/** typing_ticket 约 24 小时有效，取 20 小时留余量。 */
const TYPING_TICKET_TTL_MS = 20 * 60 * 60 * 1000;
/** 取 ticket 失败后的重试间隔。 */
const TICKET_RETRY_MS = 60 * 60 * 1000;
const MEDIA_MAX_BYTES = 12 * 1024 * 1024;
/** CDN 上传瞬时故障（5xx/超时/断连）的重试间隔：只重试一次，再失败照旧。 */
export const CDN_UPLOAD_RETRY_MS = 30_000;

interface Reply {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  typing_ticket?: string;
  upload_full_url?: string;
  upload_param?: string;
  [key: string]: unknown;
}

export class WechatError extends Error {
  constructor(
    message: string,
    readonly uncertain: boolean,
    readonly expired = false,
    /** 接口的拒绝码（ret/errcode 非 0 时）：-14 是「回复额度用尽」。 */
    readonly code?: number,
  ) {
    super(message);
    this.name = 'WechatError';
  }
}

export function wechatBase(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new TypeError('微信服务地址无效');
  if (url.hostname !== 'ilinkai.weixin.qq.com' && !url.hostname.endsWith('.weixin.qq.com'))
    throw new TypeError('微信服务主机无效');
  return url.toString().replace(/\/+$/, '');
}

// ---------- CDN 媒体加密（微信图片通道：AES-128-ECB + c2c CDN） ----------

function encryptAes128Ecb(plaintext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`);
  const cipher = createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}
function decryptAes128Ecb(ciphertext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error(`AES-128 key must be 16 bytes, got ${key.length}`);
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
const md5Hex = (buf: Buffer) => createHash('md5').update(buf).digest('hex');
const aesEcbPaddedSize = (size: number) => Math.ceil((size + 1) / 16) * 16;
const randomAesKey = () => randomBytes(16);
const randomFileKey = () => randomBytes(16).toString('hex');
/** 出站 image_item 的 aes_key 使用 16 字节随机密钥的 32 位 hex 文本。 */
const encodeAesKeyField = (aesKey: Buffer) =>
  Buffer.from(aesKey.toString('hex'), 'utf8').toString('base64');
/** 入站 aes_key 兼容三种形态：base64(裸 16 字节)/base64(hex 文本)/裸 hex。 */
function parseAesKey(aesKeyField: string): Buffer {
  const raw = aesKeyField.trim();
  if (/^[0-9a-fA-F]{32}$/.test(raw)) return Buffer.from(raw, 'hex');
  const decoded = Buffer.from(raw, 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32) {
    const asAscii = decoded.toString('ascii');
    if (/^[0-9a-fA-F]{32}$/.test(asAscii)) return Buffer.from(asAscii, 'hex');
  }
  throw new Error(
    `aes_key must decode to 16 raw bytes or 32-char hex, got ${decoded.length} bytes`,
  );
}
const cdnUploadUrl = (cdn: string, uploadParam: string, filekey: string) =>
  `${cdn.replace(/\/$/, '')}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
const cdnDownloadUrl = (cdn: string, encryptedQueryParam: string) =>
  `${cdn.replace(/\/$/, '')}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;

function retCodeOf(raw: unknown): number | string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as { ret?: unknown; errcode?: unknown };
  const code = v.ret !== undefined && v.ret !== 0 ? v.ret : v.errcode;
  if (typeof code === 'number' && code !== 0) return code;
  if (typeof code === 'string' && code.trim() && Number(code) !== 0) return code;
  return undefined;
}

/** 读取响应体并尝试解析 JSON：非 JSON（如网关 HTML 502 页冒充 200）单独报错，
 *  不混进「连接失败」把确定性的协议异常误标成 uncertain。 */
async function readJsonBody(
  response: Response,
  nonJsonUncertain: boolean,
): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new WechatError('微信接口响应为空', false);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 4 * 1024 * 1024) {
        await reader.cancel();
        throw new WechatError('微信接口响应过大', false);
      }
      chunks.push(chunk.value);
    }
  } catch (error) {
    if (error instanceof WechatError) throw error;
    // 读流中途超时或断连：响应没收全，发送结果确实不确定。
    throw error;
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new WechatError(
      `微信接口返回非 JSON 内容（HTTP ${response.status}，疑似网关错误页）`,
      nonJsonUncertain,
    );
  }
}

export class WechatClient {
  /** typing_ticket 单缓存：联系人是个位数，无需淘汰（TTL 读时判定）。 */
  private typingTicket?: { ticket: string; expiresAt: number };
  /** 上次取 ticket 失败的时刻：一小时内的气泡不再为它多打一次请求。 */
  private ticketFailedAt = 0;

  constructor(
    private readonly session?: WechatSession,
    private readonly fetcher: typeof fetch = ipv4Fetch,
    private readonly cdnBaseUrl: string = DEFAULT_CDN,
    /** CDN 5xx 重试间隔（测试注入用，生产走常量）。 */
    private readonly uploadRetryMs: number = CDN_UPLOAD_RETRY_MS,
    /** 单次 CDN 上传超时（重试必须是新的一次超时，否则等完重试间隔信号早过期）。 */
    private readonly uploadTimeoutMs: number = 30_000,
  ) {}

  private async request(
    path: string,
    body: unknown,
    signal?: AbortSignal,
    sending = false,
    timeoutMs = 40_000,
  ): Promise<Reply> {
    signal?.throwIfAborted();
    const base = wechatBase(this.session?.baseUrl ?? 'https://ilinkai.weixin.qq.com');
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.fetcher(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal: combined,
        headers: {
          'content-type': 'application/json',
          AuthorizationType: 'ilink_bot_token',
          // 随机 X-WECHAT-UIN（uint32 十进制文本再 base64，逐请求防重放）。
          'X-WECHAT-UIN': Buffer.from(String(randomInt(0, 0xffffffff)), 'utf8').toString('base64'),
          ...(this.session ? { Authorization: `Bearer ${this.session.token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await readJsonBody(response, sending && response.status >= 500);
      if (!response.ok) {
        // 非 2xx 也可能是微信业务拒绝（如 ret=-14 门额度用完）：先读 JSON 拒绝码再报 HTTP。
        const code = retCodeOf(raw);
        if (code !== undefined) {
          throw new WechatError(
            `微信接口拒绝请求（HTTP ${response.status}，ret ${String(code)}）`,
            false,
            Number(code) === -14,
            Number(code),
          );
        }
        throw new WechatError(
          `微信接口 HTTP ${response.status}${raw ? '（非 JSON 响应）' : ''}`,
          sending && response.status >= 500,
          response.status === 401 || response.status === 403,
        );
      }
      const value = raw as Reply;
      const code = value.ret !== undefined && value.ret !== 0 ? value.ret : value.errcode;
      if (code !== undefined && code !== 0)
        // 拒绝码随错误走：此前一律报「微信接口拒绝请求」，主动推送被
        // 拒（ret -14）与其它拒绝在管理页和她的材料里长得一模一样，
        // 24 条失败的主动气泡被当成了偶发。
        throw new WechatError(`微信接口拒绝请求（ret ${String(code)}）`, false, code === -14, code);
      return value;
    } catch (error) {
      if (error instanceof WechatError) throw error;
      if (!sending) signal?.throwIfAborted();
      throw new WechatError(
        timeout.aborted ? '微信接口超时' : `微信接口连接失败${causeCode(error)}`,
        sending,
      );
    }
  }

  qr(signal?: AbortSignal): Promise<Reply> {
    return this.request('/ilink/bot/get_bot_qrcode?bot_type=3', undefined, signal);
  }

  qrStatus(code: string, signal?: AbortSignal): Promise<Reply> {
    return this.request(
      `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(code)}`,
      undefined,
      signal,
      false,
      90_000,
    );
  }

  updates(
    cursor: string,
    signal?: AbortSignal,
  ): Promise<Reply & { msgs?: WeixinMessage[]; get_updates_buf?: string }> {
    if (!this.session) throw new WechatError('微信尚未登录', false);
    return this.request(
      '/ilink/bot/getupdates',
      { get_updates_buf: cursor, base_info: { channel_version: '1.0.2' } },
      signal,
    );
  }

  async sendText(
    address: string,
    context: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.session || !address || !context || !text.trim())
      throw new WechatError('微信发送缺少必要上下文', false);
    await this.request(
      '/ilink/bot/sendmessage',
      {
        msg: {
          from_user_id: '',
          to_user_id: address,
          client_id: `little-life-${randomUUID()}`,
          message_type: 2,
          message_state: 2,
          context_token: context,
          item_list: [{ type: ITEM_TYPE.text, text_item: { text } }],
        },
        base_info: { channel_version: '1.0.2' },
      },
      signal,
      true,
      20_000,
    );
  }

  // ---------- typing 指示 ----------

  /** 会话级 typing ticket：必须按联系人（带会话上下文）取——v6 重写时
   *  丢了 ilink_user_id/context_token 三个字段，上游 ret=-2 拒发，指示
   *  从未生效。缓存 20 小时，过期重取；取不到就一小时后再试——指示是
   *  装饰，不能挡住真消息，但也不该因为头一回网络抖了一下就永久失效。 */
  private async ticket(
    address: string,
    context: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const cached = this.typingTicket;
    if (cached && cached.expiresAt > Date.now()) return cached.ticket;
    if (Date.now() - this.ticketFailedAt < TICKET_RETRY_MS) return undefined;
    try {
      const reply = await this.request(
        '/ilink/bot/getconfig',
        {
          ilink_user_id: address,
          to_user_id: address,
          context_token: context,
          base_info: { channel_version: '1.0.2' },
        },
        signal,
        false,
        15_000,
      );
      if (typeof reply.typing_ticket === 'string' && reply.typing_ticket) {
        this.typingTicket = {
          ticket: reply.typing_ticket,
          expiresAt: Date.now() + TYPING_TICKET_TTL_MS,
        };
        return this.typingTicket.ticket;
      }
    } catch {
      // 拿不到 ticket 就不显示"输入中"。
      this.ticketFailedAt = Date.now();
    }
    return undefined;
  }

  /** 1 开始"对方正在输入中"，2 清除。 */
  async typing(
    address: string,
    context: string,
    active: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.session || !address || !context) return;
    const ticket = active ? await this.ticket(address, context, signal) : undefined;
    try {
      await this.request(
        '/ilink/bot/sendtyping',
        {
          ilink_user_id: address,
          to_user_id: address,
          context_token: context,
          status: active ? 1 : 2,
          ...(ticket ? { typing_ticket: ticket } : {}),
        },
        signal,
        false,
        10_000,
      );
    } catch {
      // 指示失败静默：真消息没有理由因为装饰失败而不发。
    }
  }

  // ---------- 图片通道 ----------

  private requireSession(): WechatSession {
    if (!this.session) throw new WechatError('微信尚未登录', false);
    return this.session;
  }

  /** 加密并 POST 到微信 CDN；响应头 x-encrypted-param 即下载坐标。
   *  上传 URL 来自服务端响应而非自家配置，走与入站媒体同一主机白名单；
   *  重定向可能跳到白名单没查过的主机，CDN 上传合法场景不需要重定向。
   *  上传没完成消息必然没发出去：任何失败（含 5xx/超时/断连）都是
   *  确定性失败，uncertain 语义只留给 sendmessage 一环。 */
  private async uploadToCdn(params: {
    plaintext: Buffer;
    aesKey: Buffer;
    filekey: string;
    uploadFullUrl?: string;
    uploadParam?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const ciphertext = encryptAes128Ecb(params.plaintext, params.aesKey);
    let url: string | undefined;
    if (params.uploadFullUrl?.trim()) {
      const candidate = params.uploadFullUrl.trim();
      if (!isAllowedMediaUrl(candidate, { cdnBaseUrl: this.cdnBaseUrl }))
        throw new WechatError('CDN 上传地址不在白名单内', false);
      url = candidate;
    } else if (params.uploadParam) {
      url = cdnUploadUrl(this.cdnBaseUrl, params.uploadParam, params.filekey);
    }
    if (!url) throw new WechatError('微信未返回上传坐标', false);
    // 5xx / 超时 / 连接层抖动都是 CDN 边缘的瞬时故障（2026-12 实录：三天
    // 各孤发一次 HTTP 500，另一次 30s 上传超时，同日其余几十件全通）：
    // 上传没完成消息必然没发出去，CDN_UPLOAD_RETRY_MS 后重发同一文件重试
    // 一次能吃掉大半；4xx、坐标缺失是确定性失败，重试换不来不同结果，直抛。
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(this.uploadTimeoutMs);
      const combined = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
      try {
        const res = await this.fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(ciphertext),
          signal: combined,
          redirect: 'error',
        });
        if (!res.ok) {
          const msg = res.headers.get('x-error-message') || `HTTP ${res.status}`;
          // 5xx（服务端拒收/内部错误）发生在收货前：消息必然未上传成功，
          // 重发同一文件才有意义，不是"结果未知"。
          if (res.status >= 500 && attempt === 0 && !params.signal?.aborted) {
            await res.body?.cancel();
            await delay(this.uploadRetryMs, params.signal);
            continue;
          }
          throw new WechatError(`CDN 上传失败：${msg}`, false);
        }
        const dl = res.headers.get('x-encrypted-param');
        if (!dl) throw new WechatError('CDN 上传响应缺少下载坐标', false);
        return dl;
      } catch (error) {
        if (error instanceof WechatError) throw error;
        if (params.signal?.aborted) throw params.signal.reason;
        // 单次超时/断连同属瞬时故障：同样只重试一次（新请求拿新超时窗口）。
        if (attempt === 0) {
          await delay(this.uploadRetryMs, params.signal).catch(() => undefined);
          if (params.signal?.aborted) throw params.signal.reason;
          continue;
        }
        throw new WechatError(
          timeout.aborted ? 'CDN 上传超时' : `CDN 上传连接失败${causeCode(error)}`,
          false,
        );
      }
    }
  }

  private async uploadBytes(
    toUserId: string,
    plaintext: Buffer,
    mediaType: UploadMediaType,
    signal?: AbortSignal,
  ): Promise<{ downloadParam: string; aesKey: Buffer; cipherSize: number }> {
    this.requireSession();
    const aesKey = randomAesKey();
    const filekey = randomFileKey();
    // 上传阶段（取坐标 + CDN 收货）失败必然是"消息没发出去"——不存在
    // 已送达歧义，一律确定性失败；只有下面 sendmessage 一环才可能
    // "服务器可能已投递"，那才是 unknown 的地盘。
    let upload: Reply;
    try {
      upload = await this.request(
        '/ilink/bot/getuploadurl',
        {
          filekey,
          media_type: mediaType,
          to_user_id: toUserId,
          rawsize: plaintext.length,
          rawfilemd5: md5Hex(plaintext),
          filesize: aesEcbPaddedSize(plaintext.length),
          aeskey: aesKey.toString('hex'),
          no_need_thumb: true,
          base_info: { channel_version: '1.0.2' },
        },
        signal,
      );
    } catch (error) {
      throw error instanceof WechatError
        ? new WechatError(`取上传坐标失败：${error.message}`, false, error.expired)
        : error;
    }
    const downloadParam = await this.uploadToCdn({
      plaintext,
      aesKey,
      filekey,
      uploadFullUrl:
        typeof upload.upload_full_url === 'string' ? upload.upload_full_url : undefined,
      uploadParam: typeof upload.upload_param === 'string' ? upload.upload_param : undefined,
      signal,
    });
    return { downloadParam, aesKey, cipherSize: aesEcbPaddedSize(plaintext.length) };
  }

  /** 发一张图片（表情与沙箱产物共用）：5MB 是微信图片通道的实践上限。 */
  async sendImage(
    address: string,
    context: string,
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.session || !address || !context)
      throw new WechatError('微信发送缺少必要上下文', false);
    if (!image?.length) throw new WechatError('图片内容为空', false);
    if (image.length > 5 * 1024 * 1024)
      throw new WechatError(
        `图片超过 5 MB 上限（${Math.round(image.length / 1024 / 1024)} MB）`,
        false,
      );
    const uploaded = await this.uploadBytes(address, image, UPLOAD_MEDIA_TYPE.image, signal);
    await this.request(
      '/ilink/bot/sendmessage',
      {
        msg: {
          from_user_id: '',
          to_user_id: address,
          client_id: `little-life-${randomUUID()}`,
          message_type: 2,
          message_state: 2,
          context_token: context,
          item_list: [
            {
              type: ITEM_TYPE.image,
              image_item: {
                media: {
                  encrypt_query_param: uploaded.downloadParam,
                  aes_key: encodeAesKeyField(uploaded.aesKey),
                  encrypt_type: 1,
                },
                mid_size: uploaded.cipherSize,
              },
            },
          ],
        },
        base_info: { channel_version: '1.0.2' },
      },
      signal,
      true,
      20_000,
    );
  }

  /** 下载并解密一条入站附件。流式限量读取，不跟随重定向（只有第一个主机过了白名单）。 */
  async downloadMedia(
    ref: InboundMediaRef,
    opts: { maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<DownloadedMedia> {
    const maxBytes = Math.max(1024, opts.maxBytes ?? MEDIA_MAX_BYTES);
    if (ref.cipherSize && ref.cipherSize > maxBytes) throw new WechatError('附件过大', false);
    const fullUrlOk =
      Boolean(ref.fullUrl) && isAllowedMediaUrl(ref.fullUrl!, { cdnBaseUrl: this.cdnBaseUrl });
    if (ref.fullUrl && !fullUrlOk && !ref.encryptQueryParam)
      throw new WechatError('附件地址不在白名单内', false);
    const url = fullUrlOk
      ? ref.fullUrl!
      : ref.encryptQueryParam
        ? cdnDownloadUrl(this.cdnBaseUrl, ref.encryptQueryParam)
        : undefined;
    if (!url) throw new WechatError('附件缺少下载坐标', false);
    const timeout = AbortSignal.timeout(30_000);
    const combined = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let raw: Buffer;
    try {
      const res = await this.fetcher(url, { method: 'GET', signal: combined, redirect: 'error' });
      if (!res.ok) throw new WechatError(`CDN 下载失败：HTTP ${res.status}`, res.status >= 500);
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > maxBytes)
        throw new WechatError('附件过大', false);
      const body = res.body;
      if (!body) {
        raw = Buffer.from(await res.arrayBuffer());
        if (raw.length > maxBytes) throw new WechatError('附件过大', false);
      } else {
        const reader = body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new WechatError('附件过大', false);
          }
          chunks.push(Buffer.from(value));
        }
        raw = Buffer.concat(chunks);
      }
    } catch (error) {
      if (error instanceof WechatError) throw error;
      if (opts.signal?.aborted) throw opts.signal.reason;
      throw new WechatError('附件下载失败', true);
    }
    let data = raw;
    if (ref.aesKey && ref.encryptType !== 0) {
      try {
        data = decryptAes128Ecb(raw, parseAesKey(ref.aesKey));
      } catch {
        // 个别载荷带着残留 aes_key 却是明文：只有确实嗅探出媒体形态才接受。
        if (!sniffMediaMime(raw)) throw new WechatError('附件解密失败', false);
        data = raw;
      }
    }
    return { kind: ref.kind, data, mime: sniffMediaMime(data), fileName: ref.fileName };
  }
}

export function messageKey(message: WeixinMessage, cursor: string, index: number): string {
  const stable = message.message_id ?? message.msg_id ?? message.id;
  return typeof stable === 'string' || typeof stable === 'number'
    ? `id:${stable}`
    : `h:${createHash('sha256')
        .update(
          JSON.stringify([
            message.from_user_id,
            message.create_time_ms ?? `${cursor}:${index}`,
            message.item_list,
          ]),
        )
        .digest('hex')
        .slice(0, 24)}`;
}
