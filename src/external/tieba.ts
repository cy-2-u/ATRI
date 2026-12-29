import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { causeCode } from '../net.js';

/** 贴吧接入（她的世界：她想逛就逛的工具箱，没有时段——人怎么刷贴吧她就
 *  怎么逛，读与轻互动的频率由她自己拿捏；公开回帖受平台的防沉迷管着）。
 *  读：App 端 JSON 接口（c.tieba.baidu.com，tiebaclient 签名）；写：tiebac
 *  网关的 protobuf 发帖（cmd=309731，BDUSS 嵌 protobuf 体，请求零 Cookie
 *  零签名，UA aiotieba/4.8.1——2026-12-04 真机实证 errno=0；表单/带 Cookie
 *  形态全被「页面校验未通过」拦）。tbs 走网页接口且认网页 UA（App UA 实测
 *  is_login:0）。撞墙即熔断 8 小时：逆向接口风控第一，宁可今天不逛。
 *
 *  HTTP 出口统一走 curl 子进程而非 fetch：jar 语义 Cookie（网关按请求形态
 *  分级，同值手写 header 实测被归入未登录通道）fetch 做不了，curl 的 TLS
 *  指纹也是实证放行资产。四条通道（App 读/protobuf 发帖/网页表单/tbs）共用
 *  curl() 骨架，UA 与头各通道按实证形态传——三 UA 三版本串「不统一」是
 *  实证资产，别统一。 */

export interface TiebaThread {
  tid: string;
  title: string;
  excerpt: string;
  author: string;
  replies: number;
}

export interface TiebaFloor {
  pid: string;
  floor: number;
  author: string;
  content: string;
  /** 楼中楼回复的定位原料：作者 uid 与头像串（缺则该楼不可回）。 */
  uid?: number;
  portrait?: string;
}

/** 各拍共用一份世界：她每次逛吧都抓列表，短 TTL 缓存兜住短时间重复抓。 */
const FEED_TTL_MS = 10 * 60_000;
const APP_HOST = 'https://c.tieba.baidu.com';
const CLIENT_VERSION = '12.59.1.0';
/** App 接口的身份串：curl 直带的 UA 实测通过，保持朴素。 */
const APP_UA = `bdtb for Android ${CLIENT_VERSION}`;
/** 发帖体里的 client_version：写链路网关的 App 世代，与读接口不同源。 */
const WRITE_VERSION = '22.12.1.0';
/** 写链路身份串：tiebac 网关按此放行（真机实证）。 */
const WRITE_UA = 'aiotieba/4.8.1';
/** tbs 是网页接口，认网页 UA——App UA 实测 is_login:0。 */
const WEB_UA =
  'Mozilla/5.0 (Linux; Android 13; V2425A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const ADD_POST_URL = 'https://tiebac.baidu.com/c/c/post/add?cmd=309731&format=protobuf';
/** 风控熔断时长：撞墙即 8 小时不再尝试，宁可今天不逛。 */
const BLOCK_MS = 8 * 3_600_000;

export interface TiebaOptions {
  /** BDUSS 或完整 Cookie 串（含 BDUSS=）。 */
  cookie: () => string;
  /** 总开关：关着她不逛贴吧——读、写、热帖一个请求都不发。 */
  enabled: () => boolean;
  /** 回帖总闸（公开发言的开关）：关着她只能读与轻互动。 */
  replyEnabled: () => boolean;
  /** curl 出口的替身：拿到完整参数，返回 stdout 字节。只给回归测试用——
   *  熔断这种「撞了就不能再撞」的路径，不能拿真账号去试。 */
  transport?: (args: string[]) => Promise<Buffer>;
  /** 持久化熔断截止读取/写入（存 kernel_settings，重启不失效）。 */
  blockedUntilLoad?: () => number;
  onBlocked?: (until: number) => void;
}

/** tiebaclient 签名：参数按 key 排序拼接，尾部加盐取 MD5（社区公开算法）。 */
export function tiebaSign(params: Record<string, string>): string {
  const flat = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]!}`)
    .join('');
  return createHash('md5')
    .update(flat + 'tiebaclient!!!')
    .digest('hex')
    .toUpperCase();
}

/** PC 端写操作签名（签到/点赞的 web_sign_form 接口）：算法同 tiebaclient，
 *  盐换成 PC_SALT 且小写（aiotieba 实证）。 */
const PC_SALT = '36770b1f34c9bbf2e7d1a99d2b82fa9e';
export function pcSign(params: Record<string, string>): string {
  const flat = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]!}`)
    .join('');
  return createHash('md5')
    .update(flat + PC_SALT)
    .digest('hex');
}

/* ── 最小 protobuf 编解码：发帖请求与应答都是手搓 wire format，字段集
 *  照 App 客户端世代（真机实证同款），无第三方依赖。 ── */

const pbVarint = (n: number): Buffer => {
  const out: number[] = [];
  let v = BigInt(Math.trunc(n));
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
};
const pbBytes = (no: number, buf: Buffer): Buffer =>
  Buffer.concat([pbVarint((no << 3) | 2), pbVarint(buf.length), buf]);
const pbInt = (no: number, n: number): Buffer => Buffer.concat([pbVarint(no << 3), pbVarint(n)]);
const pbStr = (no: number, s: string): Buffer => pbBytes(no, Buffer.from(s));

/** 发帖请求体主干：主楼与楼中楼共享同一字段集，差异只在尾巴
 *  （主楼带 55=13，楼中楼带引用定位四件套）。登录态全在体里
 *  （common.BDUSS/tbs），传输层零 Cookie 零签名。 */
const addPostBody = (
  fields: { fid: string; kw: string; tid: string; content: string; tbs: string; bduss: string },
  tail: Buffer,
): Buffer => {
  const common = Buffer.concat([
    pbInt(1, 2), // _client_type = 2 (Android)
    pbStr(2, WRITE_VERSION),
    pbStr(10, fields.bduss),
    pbStr(11, fields.tbs),
  ]);
  return pbBytes(
    1,
    Buffer.concat([
      pbBytes(1, common),
      pbStr(4, fields.tbs),
      pbStr(19, fields.content),
      pbStr(26, fields.fid),
      pbStr(30, fields.kw),
      pbStr(45, fields.tid),
      pbStr(48, '0'),
      pbStr(6, '1'),
      pbStr(18, '1'),
      pbStr(16, '12'),
      tail,
    ]),
  );
};

export function encodeAddFloor(fields: {
  tid: string;
  fid: string;
  kw: string;
  content: string;
  tbs: string;
  bduss: string;
}): Buffer {
  return addPostBody(fields, pbStr(55, '13'));
}

/** 楼中楼请求体：quoteId/repostid 双份是实证要求（缺 49 只会平铺不挂楼）。 */
export function encodeAddPost(fields: {
  tid: string;
  fid: string;
  kw: string;
  content: string;
  tbs: string;
  bduss: string;
  quoteId: string;
  subPostId: string;
  replyUid: string;
}): Buffer {
  return addPostBody(
    fields,
    Buffer.concat([
      pbStr(46, fields.quoteId),
      pbStr(49, fields.quoteId),
      pbStr(50, fields.subPostId),
      pbStr(20, fields.replyUid),
    ]),
  );
}

export interface AddPostResult {
  errno: number;
  errmsg: string;
  pid: string;
}

/** 解析发帖应答：field 1 = {1: errno, 2: errmsg}，field 2.3 = 新楼层 pid。 */
export function parseAddPost(buf: Buffer): AddPostResult {
  let errno = 0;
  let errmsg = '';
  let pid = '';
  for (const f of pbFields(buf)) {
    if (f.no === 1 && f.b) {
      for (const e of pbFields(f.b)) {
        if (e.no === 1 && e.wire === 0) errno = e.v ?? 0;
        else if (e.no === 2 && e.b) errmsg = e.b.toString('utf8');
      }
    } else if (f.no === 2 && f.b) {
      for (const d of pbFields(f.b)) if (d.no === 3 && d.b) pid = d.b.toString('utf8');
    }
  }
  return { errno, errmsg, pid };
}

function pbReadVarint(buf: Buffer, pos: number): { v: number; p: number } {
  let v = 0n;
  let shift = 0n;
  let p = pos;
  while (p < buf.length) {
    const b = buf[p++]!;
    v |= BigInt(b & 127) << shift;
    if (!(b & 128)) return { v: Number(v), p };
    shift += 7n;
    if (shift > 63n) break;
  }
  return { v: 0, p };
}

/** 解出 protobuf 字段流（应答解析与回归测试共用）。 */
export function pbFields(buf: Buffer): Array<{ no: number; wire: number; v?: number; b?: Buffer }> {
  const out: Array<{ no: number; wire: number; v?: number; b?: Buffer }> = [];
  let p = 0;
  while (p < buf.length) {
    const t = pbReadVarint(buf, p);
    if (t.p === p) break;
    const no = Math.floor(t.v / 8);
    const wire = t.v & 7;
    p = t.p;
    if (wire === 0) {
      const r = pbReadVarint(buf, p);
      out.push({ no, wire, v: r.v });
      p = r.p;
    } else if (wire === 2) {
      const l = pbReadVarint(buf, p);
      p = l.p;
      out.push({ no, wire, b: buf.subarray(p, p + l.v) });
      p += l.v;
    } else if (wire === 1) p += 8;
    else if (wire === 5) p += 4;
    else break;
  }
  return out;
}

/** 从凭证串剥出 BDUSS：完整 Cookie 形态取 BDUSS= 值，裸值直接认。 */
export function bdussOf(cookie: string): string {
  const m = /(?:^|;\s*)BDUSS=([^;\s]+)/.exec(cookie.trim());
  return m?.[1] ?? (cookie.includes('=') ? '' : cookie.trim());
}

/** 从凭证串剥出 STOKEN（整串 Cookie 时可能带）：签到/点赞的 jar 要它。 */
export function stokenOf(cookie: string): string {
  return /(?:^|;\s*)STOKEN=([^;\s]+)/.exec(cookie.trim())?.[1] ?? '';
}

/** 她刷贴吧的节奏：最多六小时刷一次（一天最多四次）——人刷手机的大致
 *  频率，也是对读接口的礼貌。上次刷到的留着，不到点不重抓。 */
export const FEED_EVERY_MS = 6 * 3_600_000;
/** 贴吧的防沉迷：平台一天只放两条公开发言，过了她的午夜刷新。现实里新号
 *  就是这样（线上实录：小号一上午连撞验证码），提示词里也这么告诉她——
 *  她把它当平台的规矩来理解，不是谁的闸。 */
export const REPLY_PER_DAY = 2;
export interface TiebaHeadline {
  forum: string;
  tid: string;
  title: string;
}
export interface TiebaFeed {
  at: number;
  items: TiebaHeadline[];
}
export const feedDue = (feed: TiebaFeed | undefined, now: number): boolean =>
  feed === undefined || now - feed.at >= FEED_EVERY_MS;

/** 她收到的赞与回复（平台消息中心 replyme/agreeme 两接口的映射）：打开
 *  贴吧才拉——平时免打扰攒着，一打开全弹出来，像人解锁手机那样。 */
export interface TiebaNotice {
  /** 平台事件 id（回复的楼层号 / 赞的事件号）：水位防重的原料。 */
  id: string;
  kind: 'reply' | 'agree';
  /** 对方（社区昵称优先，用户名垫底）。 */
  who: string;
  forum: string;
  tid: string;
  title: string;
  /** 她的那一楼（被回复/被赞的楼层号），逛回去就落在原地。 */
  pid?: string;
  /** 对方说的话（回复才有；赞只有「谁赞了哪句」）。 */
  content?: string;
  /** 她的原文。 */
  quote?: string;
  at: number;
}

/** 风控熔断专用错误：上层据此区分「今天别再试」与普通失败。 */
export class TiebaBlocked extends Error {
  constructor(
    readonly until: number,
    reason = '刷不出页面',
  ) {
    super(`贴吧这会儿不让你进了（${reason}），今天先别逛了`);
    this.name = 'TiebaBlocked';
  }
}

/** curl stdout 的 HTTP code 尾注（curl -w 追加在响应体之后）。 */
const HTTP_MARK = '\n--HTTP:%{http_code}';

/** 从 curl stdout 字节级切出 HTTP code 与响应体：标记是纯 ASCII，切点即
 *  UTF-8 序列边界，先切再解码不会截断中文（字节找标记后字符串 slice 才会）。 */
const splitHttpMark = (buf: Buffer): { code: string; raw: Buffer } => {
  const at = buf.lastIndexOf(Buffer.from('\n--HTTP:'));
  return {
    code:
      at >= 0
        ? buf
            .subarray(at + 8)
            .toString()
            .trim()
        : '',
    raw: at >= 0 ? buf.subarray(0, at) : buf,
  };
};

export class Tieba {
  private readonly options: TiebaOptions;
  private blockedUntil = 0;
  private feedCache: { forum: string; at: number; threads: TiebaThread[]; fid: string } | undefined;
  private floorCache = new Map<string, { at: number; floors: TiebaFloor[] }>();
  private tbsCache: { value: string; at: number } | undefined;
  /** 在途请求去重：两个 peer 的世界拍同秒到期（排期同 hour）会并发双打——
   *  tbs 双查实测触发高频降级（is_login:0），读接口双打也是浪费。 */
  private inflight = new Map<string, Promise<unknown>>();

  constructor(options: TiebaOptions) {
    this.options = options;
  }

  /** 同刻去重：同 key 的并发调用共享同一次请求。失败也共享（一人失败全员
   *  拿同一个错误，重试由下一拍自然发生），完成后立即让位。 */
  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    const hit = this.inflight.get(key) as Promise<T> | undefined;
    if (hit) return hit;
    const p = run().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** curl 统一出口：超时、HTTP code 尾注、错误包装一次收口，四条通道只声明
   *  各自的差异参数。 */
  private curl(args: string[], label: string): Promise<Buffer> {
    if (this.options.transport) return this.options.transport(args);
    return new Promise((resolve, reject) => {
      execFile(
        'curl',
        ['-sS', '-m', '25', '-w', HTTP_MARK, ...args],
        { maxBuffer: 16 * 1024 * 1024, timeout: 30_000, encoding: 'buffer' },
        (error, stdout, stderr) => {
          if (error)
            reject(new Error(`${label}失败${causeCode(error)}${stderr.toString().slice(0, 120)}`));
          else resolve(stdout);
        },
      );
    });
  }

  /** netscape jar 语义的 Cookie 文件：网关按请求形态分级，同值手写 Cookie:
   *  header 实测被归入未登录通道（真机二分实证）。BDUSS 必写；STOKEN 可选
   *  （BDUSS-only 签到/点赞实证同样放行）。 */
  private async writeJar(bduss: string, stoken?: string): Promise<string> {
    const jar = join(tmpdir(), `atri-tieba-${Date.now()}-${randomBytes(4).toString('hex')}.jar`);
    await writeFile(
      jar,
      `.baidu.com\tTRUE\t/\tFALSE\t4102444800\tBDUSS\t${bduss}\n` +
        (stoken ? `.tieba.baidu.com\tTRUE\t/\tFALSE\t4102444800\tSTOKEN\t${stoken}\n` : ''),
    );
    return jar;
  }

  get configured(): boolean {
    return this.options.cookie().trim().length > 20;
  }

  get blocked(): boolean {
    const saved = this.options.blockedUntilLoad?.() ?? 0;
    if (saved > this.blockedUntil) this.blockedUntil = saved;
    return Date.now() < this.blockedUntil;
  }

  private trip(until: number, message?: string): never {
    this.blockedUntil = until;
    this.options.onBlocked?.(until);
    throw new TiebaBlocked(until, message);
  }

  private assertAlive(httpCode: string, raw: string): void {
    // 熔断条件：HTTP 异常或响应不是 JSON（风控墙/动态拒绝的两种形态）。
    // 业务错误（error_code 非 0 的 JSON）不算墙，由调用方报人话。
    if (httpCode !== '200' || !raw.trimStart().startsWith('{')) {
      this.trip(Date.now() + BLOCK_MS);
    }
  }

  /** 门口守卫：总开关关着一个请求都不发（管理页的开关此前存得进配置、
   *  没人读，关了她照样逛）；熔断期同样一个请求都不发（读接口也一样——
   *  宁可今天不逛）。 */
  private assertOpen(): void {
    if (!this.options.enabled()) throw new TypeError('你手机上的贴吧打不开了');
    if (this.blocked) throw new TiebaBlocked(this.blockedUntil);
  }

  /** App 接口统一通道：GET 拼签名进 query，POST 表单提交，签名覆盖一致。
   *  读接口实测不验登录（游客可逛），请求零 Cookie——BDUSS 只进需要登录
   *  态的参数体（回帖的表单）。 */
  private async app(
    path: string,
    params: Record<string, string>,
    init: { post?: boolean } = {},
  ): Promise<{ body: unknown }> {
    const signed = { ...params, sign: tiebaSign(params) };
    const payload = new URLSearchParams(signed).toString();
    const url = init.post ? `${APP_HOST}${path}` : `${APP_HOST}${path}?${payload}`;
    const out = await this.curl(
      [
        '-A',
        APP_UA,
        ...(init.post
          ? ['-H', 'Content-Type: application/x-www-form-urlencoded', '-d', payload]
          : []),
        '--',
        url,
      ],
      '贴吧连接',
    );
    const { code, raw } = splitHttpMark(out);
    const text = raw.toString('utf8');
    this.assertAlive(code, text);
    return { body: JSON.parse(text) };
  }

  /** 吧列表（App 接口 c/f/frs/page）：帖子 + 吧编号一次拿全。 */
  async fetchForum(forum: string): Promise<TiebaThread[]> {
    this.assertOpen();
    const cached = this.feedCache;
    if (cached && cached.forum === forum && Date.now() - cached.at < FEED_TTL_MS)
      return cached.threads;
    return this.once(`frs:${forum}`, async () => {
      const { body } = await this.app('/c/f/frs/page', {
        kw: forum,
        rn: '15',
        _client_version: CLIENT_VERSION,
        _phone_imei: '000000000000000',
      });
      const data = body as {
        error_code?: unknown;
        error_msg?: unknown;
        forum?: { id?: unknown };
        thread_list?: unknown[];
      };
      if (Number(data.error_code) !== 0)
        throw new Error(
          `贴吧接口拒绝（${data.error_code}）：${String(data.error_msg ?? '未知原因').slice(0, 80)}`,
        );
      const threads = mapForum(data.thread_list ?? []);
      this.feedCache = { forum, at: Date.now(), threads, fid: String(data.forum?.id ?? '') };
      return threads;
    });
  }

  /** 她刷到的热帖：每个常逛的吧取最上面三条。单个吧读不到就跳过——刷到
   *  一半断网，不至于整条都看不见；熔断照常上抛（今天别再刷）。 */
  async headlines(forums: string[]): Promise<TiebaHeadline[]> {
    // 开关与熔断先于一切：下面的 catch 只吞单个吧的读取失败，不能把这两样也吞了。
    this.assertOpen();
    const out: TiebaHeadline[] = [];
    for (const forum of forums)
      try {
        const threads = await this.fetchForum(forum);
        for (const thread of threads.slice(0, 3))
          out.push({ forum, tid: thread.tid, title: thread.title });
      } catch (error) {
        if (error instanceof TiebaBlocked) throw error;
      }
    return out;
  }

  /** 帖子楼层（App 接口 c/f/pb/page）：前几楼足够她读懂帖子。 */
  async fetchThread(tid: string, limit = 6): Promise<TiebaFloor[]> {
    this.assertOpen();
    const cached = this.floorCache.get(tid);
    if (cached && Date.now() - cached.at < FEED_TTL_MS) return cached.floors.slice(0, limit);
    return this.once(`pb:${tid}`, async () => {
      const { body } = await this.app('/c/f/pb/page', {
        kz: tid,
        rn: String(Math.max(4, Math.min(30, limit))),
        _client_version: CLIENT_VERSION,
        _phone_imei: '000000000000000',
      });
      const data = body as { error_code?: unknown; error_msg?: unknown; post_list?: unknown[] };
      if (Number(data.error_code) !== 0)
        throw new Error(
          `贴吧接口拒绝（${data.error_code}）：${String(data.error_msg ?? '未知原因').slice(0, 80)}`,
        );
      const floors = mapThread(data.post_list ?? []).slice(0, limit);
      this.floorCache.set(tid, { at: Date.now(), floors });
      if (this.floorCache.size > 32)
        this.floorCache.delete(this.floorCache.keys().next().value as string);
      return floors;
    });
  }

  /** 她的消息中心（c/u/feed/replyme + agreeme）：回复我的与赞我的。两个
   *  App 读接口把 BDUSS 放进签名参数即认登录态（真机实证 GET/表单同收，
   *  传参——一律 POST 表单传，绝不挂 URL query 或走明文 HTTP）。打开贴吧才拉，频率由她的动作决定；
   *  两个接口并发一次拿全，同刻双打由 once 去重。 */
  async notices(): Promise<TiebaNotice[]> {
    this.assertOpen();
    const bduss = bdussOf(this.options.cookie());
    if (!bduss) throw new TypeError('你的贴吧号没登着');
    return this.once('notices', async () => {
      const [replies, agrees] = await Promise.all([
        this.feedMe('/c/u/feed/replyme', bduss, 'reply_list', mapReplyMe),
        this.feedMe('/c/u/feed/agreeme', bduss, 'agree_list', mapAgreeMe),
      ]);
      return [...replies, ...agrees].sort((a, b) => a.at - b.at);
    });
  }

  /** 消息单接口：error_code 非 0 照常报人话；列表缺省视为空（平台的空
   *  消息中心就是不返回这个 key）。BDUSS 走 POST 表单，不挂进 URL query。 */
  private async feedMe(
    path: string,
    bduss: string,
    key: string,
    map: (list: unknown[]) => TiebaNotice[],
  ): Promise<TiebaNotice[]> {
    const { body } = await this.app(
      path,
      {
        BDUSS: bduss,
        _client_version: CLIENT_VERSION,
        _phone_imei: '000000000000000',
      },
      { post: true },
    );
    const data = body as { error_code?: unknown; error_msg?: unknown };
    if (data.error_code !== undefined && Number(data.error_code) !== 0)
      throw new Error(
        `贴吧消息拉取被拒（${data.error_code}）：${String(data.error_msg ?? '未知原因').slice(0, 80)}`,
      );
    const list = (body as Record<string, unknown>)[key];
    return Array.isArray(list) ? map(list) : [];
  }

  /** 回帖（tiebac protobuf 发帖）：开关闸在这里收口（回复频率由她自己拿
   *  捏，提示词里带一句别频繁刷屏）。请求零 Cookie 零签名，BDUSS 嵌
   *  protobuf 体——表单/带 Cookie 形态全被「页面校验未通过」拦（真机
   *  实证），别改回去。带 quotePid 时回的是某一楼（楼中楼），楼层信息从
   *  读帖缓存定位；楼层太深定位不到时降级回主楼并在返回值里说明
   *  （fallback 非 undefined），让她如实知道。 */
  async reply(
    forum: string,
    tid: string,
    content: string,
    quotePid?: string,
  ): Promise<{ fallback?: string }> {
    this.assertOpen();
    if (!this.options.replyEnabled()) throw new TypeError('这个号现在发不了帖，只能看');
    if (content.length > 200) throw new TypeError('回帖太长了：两百字以内');
    const fid = await this.forumFid(forum);
    const tbs = await this.tbs();
    const bduss = bdussOf(this.options.cookie());
    if (!bduss) throw new TypeError('你的贴吧号没登着，回不了帖');
    let body: Buffer;
    let fallback: string | undefined;
    if (quotePid) {
      const hit = await this.floorFor(tid, quotePid).catch(() => undefined);
      if (hit) {
        const name = hit.author.replace(/[()]/g, '');
        const text = `回复 #(reply, ${hit.portrait}, ${name}) :${content}`;
        body = encodeAddPost({
          tid,
          fid,
          kw: forum,
          content: text,
          tbs,
          bduss,
          quoteId: quotePid,
          subPostId: quotePid,
          replyUid: String(hit.uid ?? 0),
        });
      } else {
        body = encodeAddFloor({ tid, fid, kw: forum, content, tbs, bduss });
        fallback = '要回的楼层太深没定位到，改回了主楼';
      }
    } else {
      body = encodeAddFloor({ tid, fid, kw: forum, content, tbs, bduss });
    }
    const bin = join(tmpdir(), `atri-tieba-${Date.now()}-${randomBytes(4).toString('hex')}.bin`);
    await writeFile(bin, body);
    try {
      // protobuf 是二进制：HTTP code 尾注用字节级切分（标记是 ASCII，不伤体）。
      // -F 本身就是 multipart POST，不必再 -X 声明。
      // Host header 与 curl 自动值相同但别删：它是真机实证放行形态的一部分。
      const out = await this.curl(
        [
          '-A',
          WRITE_UA,
          '-H',
          'x_bd_data_type: protobuf',
          '-H',
          'Host: tiebac.baidu.com',
          '-F',
          `data=@${bin};filename=file`,
          '--',
          ADD_POST_URL,
        ],
        '贴吧发帖',
      );
      const { code, raw } = splitHttpMark(out);
      // 墙检测独立于 assertAlive：应答是 protobuf 不是 JSON，'{' 门槛会把
      // 一切成功请求误判成墙。
      if (code !== '200' || raw.subarray(0, 1).toString() === '<') {
        this.trip(Date.now() + BLOCK_MS);
      }
      const result = parseAddPost(raw);
      if (result.errno !== 0) {
        // 验证码挑战是风控的直接信号，不是普通业务错误：撞了还一拍一拍地
        // 重试就是在往封号上走（实录：小号一上午连撞 4 次）。熔断，等人工
        // 在手机上把验证过掉。自动识别验证码不属于这里——那是规避平台
        // 的人机验证，识别错一次代价更大。
        if (result.errno === 5 || /验证码/.test(result.errmsg)) {
          this.trip(Date.now() + BLOCK_MS, '回帖被要求验证码，得先在手机上把验证过掉');
        }
        throw new Error(
          `贴吧回帖被拒（${result.errno}）：${result.errmsg.slice(0, 80) || '未知原因'}`,
        );
      }
    } finally {
      await unlink(bin).catch(() => {});
    }
    return fallback ? { fallback } : {};
  }

  /** 楼中楼定位：pid → 楼层（缓存未命中补抓一次全量楼层）。 */
  private async floorFor(tid: string, pid: string): Promise<TiebaFloor> {
    const cached = this.floorCache.get(tid)?.floors;
    const floors = cached?.length ? cached : await this.fetchThread(tid, 30);
    const hit = floors.find((floor) => floor.pid === pid);
    if (!hit?.uid || !hit.portrait) throw new TypeError('要回复的楼层不在已读范围内，请先读帖');
    return hit;
  }

  /** 网页表单写通道（签到/点赞）：jar 形态 Cookie（与 tbs 同款实证），UA 与
   *  头按各接口的实证形态传。 */
  private async webForm(
    url: string,
    body: Record<string, string>,
    init: { ua: string; referer?: string; cacheControl?: boolean },
  ): Promise<Record<string, unknown>> {
    this.assertOpen();
    const cookie = this.options.cookie().trim();
    const bduss = bdussOf(cookie);
    if (!bduss) throw new TypeError('你的贴吧号没登着');
    const jar = await this.writeJar(bduss, stokenOf(cookie));
    try {
      const out = await this.curl(
        [
          '-L',
          '-A',
          init.ua,
          '-b',
          jar,
          '-c',
          jar,
          ...(init.referer ? ['-H', `Referer: ${init.referer}`] : []),
          ...(init.cacheControl ? ['-H', 'Cache-Control: no-cache'] : []),
          '-H',
          'Content-Type: application/x-www-form-urlencoded',
          '-d',
          new URLSearchParams(body).toString(),
          '--',
          url,
        ],
        '贴吧写操作',
      );
      const { code, raw } = splitHttpMark(out);
      const text = raw.toString('utf8');
      this.assertAlive(code, text);
      return JSON.parse(text) as Record<string, unknown>;
    } finally {
      await unlink(jar).catch(() => {});
    }
  }

  /** 签到（网页 /sign/add——App 端同款接口 300004 死了，网页实证通）：
   *  她的吧民日常，接口天然一天一次。返回今日第几个签到。 */
  async sign(forum: string): Promise<{ count: number }> {
    const tbs = await this.tbs();
    const body = await this.webForm(
      'https://tieba.baidu.com/sign/add',
      { ie: 'utf-8', kw: forum, tbs },
      { ua: WEB_UA, referer: `https://tieba.baidu.com/f?kw=${encodeURIComponent(forum)}` },
    );
    const data = body as {
      no?: unknown;
      error?: unknown;
      data?: { errno?: unknown; errmsg?: unknown; current_rank_info?: { sign_count?: unknown } };
    };
    if (Number(data.no) !== 0 || Number(data.data?.errno) !== 0)
      throw new Error(
        `签到被拒（${data.no}）：${String(data.error ?? data.data?.errmsg ?? '未知原因').slice(0, 80)}`,
      );
    return { count: Number(data.data?.current_rank_info?.sign_count) || 0 };
  }

  /** 点赞（c/c/agree/opAgree）：楼层（带 pid）或主题帖。tbs 必填——aiotieba
   *  HEAD 缺它报 300004（真机实证）。 */
  async like(tid: string, pid?: string): Promise<void> {
    const tbs = await this.tbs();
    const params = {
      agree_type: '2',
      content_type: pid ? '1' : '3',
      op_type: '0',
      post_id: pid || '0',
      thread_id: tid,
      tbs,
      _client_version: WRITE_VERSION,
      _client_type: '20',
    };
    const body = await this.webForm(
      'https://tiebac.baidu.com/c/c/agree/opAgree',
      { ...params, sign: pcSign(params) },
      { ua: WRITE_UA, cacheControl: true },
    );
    const data = body as { error_code?: unknown; error_msg?: unknown };
    if (Number(data.error_code) !== 0)
      throw new Error(
        `点赞被拒（${data.error_code}）：${String(data.error_msg ?? '未知原因').slice(0, 80)}`,
      );
  }

  /** fid 从吧列表缓存取（列表接口自带 forum.id），没有现抓一次。 */
  private async forumFid(forum: string): Promise<string> {
    if (this.feedCache?.forum === forum && this.feedCache.fid) return this.feedCache.fid;
    await this.fetchForum(forum);
    const fid = this.feedCache?.fid;
    if (!fid) throw new Error('没找到这个吧：名字是不是写错了');
    return fid;
  }

  /** tbs 令牌：签到/点赞/回帖共用的登录态门票。三个坑（都真机实测过）：
   *  认网页 UA 不认 App UA；认 jar 语义的 Cookie 不认手写 header；短时间
   *  高频查询会被降级成 is_login:0——所以缓存 10 分钟，一次逛吧的
   *  签到+点赞只查一次。 */

  private async tbs(): Promise<string> {
    this.assertOpen();
    const cached = this.tbsCache;
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
    return this.once('tbs', async () => {
      const bduss = bdussOf(this.options.cookie());
      if (!bduss) throw new TypeError('你的贴吧号没登着');
      const jar = await this.writeJar(bduss);
      try {
        const out = await this.curl(
          [
            '-L',
            '-A',
            WEB_UA,
            '-b',
            jar,
            '-c',
            jar,
            '-H',
            'Accept-Language: zh-CN,zh;q=0.9',
            '-H',
            'Referer: https://tieba.baidu.com/',
            '--',
            'https://tieba.baidu.com/dc/common/tbs',
          ],
          'tbs 获取',
        );
        const { code, raw } = splitHttpMark(out);
        // 其他三条通道撞墙都熔断，tbs 也不例外——它是签到/点赞/回帖的前置，
        // 撞墙不熔断的话每次写操作都先白撞一次。
        this.assertAlive(code, raw.toString('utf8'));
        const text = raw.toString('utf8');
        let data: { tbs?: unknown; is_login?: unknown };
        try {
          data = JSON.parse(text);
        } catch {
          // assertAlive 已滤掉大半（code 200 且 { 开头），这里兜残余的截断响应
          throw new Error('贴吧这会儿不搭理你，过会儿再试');
        }
        if (!data.is_login || typeof data.tbs !== 'string' || !data.tbs)
          throw new Error('你的贴吧号掉登录了（或者被限制了），得重新登一下');
        this.tbsCache = { value: data.tbs, at: Date.now() };
        return data.tbs;
      } finally {
        await unlink(jar).catch(() => {});
      }
    });
  }
}

/** 回复我的（replyme 的 reply_list）：谁回了她的哪一楼，楼号与双方原话
 *  都随行。pid 取 quote_pid——那是被回复的她的楼，逛回去正落在原地。 */
export function mapReplyMe(list: unknown[]): TiebaNotice[] {
  const out: TiebaNotice[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const id = String(item.post_id ?? '');
    const tid = String(item.thread_id ?? '');
    const at = Number(item.time) * 1000;
    if (!id || !tid || !Number.isFinite(at)) continue;
    const who = replyer(item);
    out.push({
      id,
      kind: 'reply',
      who,
      forum: String(item.fname ?? '').trim(),
      tid,
      title: String(item.title ?? '').trim(),
      pid: String(item.quote_pid ?? '') || id,
      content: String(item.content ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120),
      quote: String(item.quote_content ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120),
      at,
    });
  }
  return out;
}

/** 赞我的（agreeme 的 agree_list）：谁赞了她的哪一楼。被赞的楼全文在
 *  post_info.content 的 text 段（与楼层正文同款形态）；平台标了 is_del
 *  的跳过——删了的赞不该再响。 */
export function mapAgreeMe(list: unknown[]): TiebaNotice[] {
  const out: TiebaNotice[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const id = String(item.id ?? '');
    const tid = String(item.thread_id ?? '');
    const at = Number(item.time ?? item.op_time) * 1000;
    if (!id || !tid || !Number.isFinite(at) || String(item.is_del ?? '0') === '1') continue;
    const who =
      item.agreeer && typeof item.agreeer === 'object'
        ? String(
            (item.agreeer as { name_show?: unknown }).name_show ||
              (item.agreeer as { name?: unknown }).name ||
              '',
          ).trim()
        : '';
    const info =
      item.thread_info && typeof item.thread_info === 'object'
        ? (item.thread_info as Record<string, unknown>)
        : {};
    const post =
      item.post_info && typeof item.post_info === 'object'
        ? (item.post_info as { content?: unknown })
        : undefined;
    const quote = Array.isArray(post?.content)
      ? (post!.content as unknown[])
          .map((part) =>
            part && typeof part === 'object'
              ? String((part as { text?: unknown }).text ?? '')
              : String(part),
          )
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
      : '';
    out.push({
      id,
      kind: 'agree',
      who,
      forum: String(info.fname ?? '').trim(),
      tid,
      title: String(info.title ?? '').trim(),
      pid: String(item.post_id ?? '') || undefined,
      quote,
      at,
    });
  }
  return out;
}

const replyer = (item: Record<string, unknown>): string =>
  item.replyer && typeof item.replyer === 'object'
    ? String(
        (item.replyer as { name_show?: unknown }).name_show ||
          (item.replyer as { name?: unknown }).name ||
          '',
      ).trim()
    : '';

/** 水位：只弹上次没见过的。首拉只立基线不弹历史（接入那刻之前攒的旧账
 *  不算「攒下的」）；同秒多条靠平台事件 id 防重；账本封顶，来回滚不膨胀。 */
export const SEEN_MAX = 100;
export interface TiebaSeen {
  at: number;
  ids: string[];
}
export function pickNotices(
  fresh: TiebaNotice[],
  seen: TiebaSeen | undefined,
  now: number,
): { notices: TiebaNotice[]; seen: TiebaSeen } {
  const known = new Set(seen?.ids ?? []);
  const notices = seen === undefined ? [] : fresh.filter((n) => !known.has(n.id));
  const ids = [...new Set([...fresh.map((n) => n.id), ...known])].slice(-SEEN_MAX);
  return { notices, seen: { at: now, ids } };
}

/** App 响应映射为她的世界素材：abstract 是段落数组或字符串（两种形态
 *  实测并存），正文 content 数组按 text 逐段拼。 */
export function mapForum(list: unknown[]): TiebaThread[] {
  const threads: TiebaThread[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const tid = String(item.id ?? '');
    const title = String(item.title ?? '').trim();
    if (!tid || !title || seen.has(tid)) continue;
    seen.add(tid);
    const abstract = Array.isArray(item.abstract)
      ? item.abstract
          .map((part) =>
            part && typeof part === 'object'
              ? String((part as { text?: unknown }).text ?? '')
              : String(part),
          )
          .join(' ')
      : String(item.abstract ?? '');
    const author =
      item.author && typeof item.author === 'object'
        ? String((item.author as { name?: unknown }).name ?? '')
        : '';
    threads.push({
      tid,
      title,
      excerpt: abstract.replace(/\s+/g, ' ').trim().slice(0, 120),
      author: author.trim(),
      replies: Number(item.reply_num) || 0,
    });
    if (threads.length >= 20) break;
  }
  return threads;
}

export function mapThread(list: unknown[]): TiebaFloor[] {
  const floors: TiebaFloor[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const content = Array.isArray(item.content)
      ? item.content
          .map((part) =>
            part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : '',
          )
          .join('')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
    if (content.length < 2) continue;
    const author =
      item.author && typeof item.author === 'object'
        ? (item.author as Record<string, unknown>)
        : {};
    const show = String(author.name_show ?? '').trim();
    floors.push({
      pid: String(item.id ?? ''),
      floor: Number(item.floor) || 0,
      author: show || String(author.name ?? '').trim() || '匿名',
      content: content.slice(0, 800),
      ...(Number(author.id) ? { uid: Number(author.id) } : {}),
      ...(String(author.portrait ?? '').trim() ? { portrait: String(author.portrait).trim() } : {}),
    });
    if (floors.length >= 30) break;
  }
  return floors;
}
