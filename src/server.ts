import Fastify from 'fastify';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve, sep, extname, join } from 'node:path';
import QRCode from 'qrcode';
import { Settings } from './settings.js';
import { Journal } from './storage/journal.js';
import { ModelRouter } from './model/router.js';
import { Runtime } from './runtime/runtime.js';
import { WechatBridge } from './wechat/bridge.js';
import { Stickers } from './stickers.js';
import { Sandbox } from './sandbox.js';
import { feltIntensity, renderFeelings } from './domain/heart.js';

const MOOD_HALF_LIFE_MIN: Record<string, number> = {
  pout: 16,
  angry: 12,
  hurt: 18,
  jealous: 12,
  shy: 4,
  happy: 32,
  excited: 14,
  down: 42,
};
import { dayKeyOf, inSleepMinutes, minutesOfDay, sleepWindow } from './domain/rhythm.js';
import { PLACE_LABEL, type WorldSim } from './domain/world.js';
import { chatLine } from './domain/people.js';
import { REPLY_PER_DAY } from './tieba.js';
import { causeCode } from './net.js';
import type { Wall } from './wall.js';
import type { WebDavBackup } from './backup.js';

export interface ServerOptions {
  password: string;
  settings: Settings;
  journal: Journal;
  router: ModelRouter;
  runtime: Runtime;
  bridge: WechatBridge;
  stickers: Stickers;
  sandbox?: Sandbox;
  /** 配置落库后回调：心跳开关打开时这里立刻补种她的下一拍，不等维护定时器。 */
  onConfigChange?: () => void;
  /** 渠道体检：一个请求并行双测（连通延迟 + system 角色哨兵）。persona
   *  是角色探测结果；连通死亡时整体 {ok:false,error}。失败随结果对象
   *  返回（{ok:false,error}）——探针的诊断就是它的产出，不走服务端
   *  错误兜底。 */
  channelProbe(channel?: 'primary' | 'fallback'): Promise<
    | {
        ok: true;
        latencyMs: number;
        model: string;
        format: string;
        persona: { ok: boolean; reply: string } | { ok: false; error: string };
      }
    | { ok: false; error: string }
  >;
  embeddingProbe(): Promise<
    { ok: true; latencyMs: number; dims: number; model: string } | { ok: false; error: string }
  >;
  staticRoot: string;
  /** 表情等只读资产的根（仅放行 assets/stickers/ 前缀）。 */
  assetsRoot: string;
  /** 自定义表情文件的根（dataDir/custom）：管理页预览用。 */
  customStickersRoot: string;
  /** 他发来图片的落盘目录（dataDir/media）：对话页缩略图只读用。 */
  mediaDir?: string;
  /** 朋友圈（/wall，登录才看得到——这里只有他们俩）：她 publish、他直接发，
   *  两个人都能点赞评论。 */
  wall?: Wall;
  /** WebDAV 每日备份：管理页透出状态与"立即备份"。 */
  backup?: WebDavBackup;
  /** 她的世界（宿舍/课表/身边的人）：只读给对话侧栏「她此刻」渲染生活感。 */
  world?: WorldSim;
  /** 拉取模型列表用的 fetch（测试注入，生产走全局 fetch）。 */
  modelFetch?: typeof fetch;
  secureCookie?: boolean;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

/** 把经历渲染成一句生活片段（只留做成了的事，工具名与查询不出现）。 */
function lifeDeed(event: { kind: string; content: string }): string | undefined {
  if (event.kind !== 'experienced') return undefined;
  try {
    const parsed = JSON.parse(event.content) as { tool?: string; result?: Record<string, unknown> };
    const r = parsed.result ?? {};
    const short = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
    switch (parsed.tool) {
      case 'draw_image':
        return '画了一张画';
      case 'publish':
        return '发了一条朋友圈';
      case 'write_journal':
        return '写了一篇日记';
      case 'web_search':
        return `上网搜了「${
          short(
            Array.isArray(r.results) ? (r.results as { title?: unknown }[])[0]?.title : '',
            20,
          ) || '点东西'
        }」`;
      case 'open_page':
        return '读了一篇网页';
      case 'tieba_reply':
      case 'tieba_sign':
      case 'tieba_like':
        return '去贴吧逛了逛';
      case 'write_file':
        return short(r.path, 40) ? `写了个文件 ${short(r.path, 40)}` : undefined;
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

function lifeSnapshot(now: number, tz: string, options: ServerOptions, peer: string) {
  const config = options.settings.get();
  const win = sleepWindow(dayKeyOf(now, tz), config.sleepStart, config.sleepEnd, 0);
  const sleeping =
    win.startMin !== win.endMin && inSleepMinutes(minutesOfDay(now, tz), win.startMin, win.endMin);
  const presence = options.world?.presence(now, tz);
  const block = options.world?.block(now, tz);
  const deeds: { text: string; at: number }[] = [];
  for (const event of options.journal.experiences(peer, 40)) {
    const text = lifeDeed(event);
    if (text) deeds.push({ text, at: event.created_at });
  }
  const friendLines = options.journal
    .eventsBetween(peer, ['social'], now - 24 * 3_600_000, now + 1, 30)
    .map((row) => chatLine(row))
    .filter((line): line is NonNullable<typeof line> => Boolean(line) && line!.dir === 'in')
    .slice(-3)
    .reverse()
    .map((line) => ({ who: line.who, text: line.text.slice(0, 40), at: line.at }));
  const worries = options.journal.worries(peer);
  return {
    sleeping,
    place: block?.place ?? (presence ? PLACE_LABEL[presence.place] : ''),
    schedule: block?.schedule ?? '',
    nearby: presence?.people.map((p) => p.name) ?? [],
    closeness: options.journal.self().closeness,
    recent: deeds.slice(-3).reverse(),
    friendLines,
    unsaid: worries
      .filter((w) => w.unsaid)
      .slice(-2)
      .reverse()
      .map((w) => w.content.slice(0, 80)),
  };
}

export function createServer(options: ServerOptions) {
  if (options.password.length < 12) throw new Error('管理密码至少十二个字符');
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: false });
  const sessions = new Map<string, number>();
  const attempts = new Map<string, { count: number; resetAt: number }>();
  // 管理密码摘要用 scrypt 而不是裸 sha256：不存库（每次启动从 env 重算，
  // 换算法零迁移），登录路径多花 ~100ms——恰好是暴力破解的减速带，与
  // 8 次/分限速叠加后在线爆破成本翻四个数量级。
  const passwordHash = scryptSync(options.password, 'atri-admin', 32);
  const checkPassword = (value: string): boolean =>
    timingSafeEqual(scryptSync(value, 'atri-admin', 32), passwordHash);
  // cookie 里带的是会话令牌本身，不是"是否登录"布尔：过期/未知令牌在
  // sessions 里查不到，两种门禁（API 401、页面渲染表单）共用这一个事实。
  const sessionToken = (request: { headers: { cookie?: string } }) =>
    (request.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('atri_session='))
      ?.slice('atri_session='.length);
  const loggedIn = (request: { headers: { cookie?: string } }) => {
    const token = sessionToken(request);
    return token !== undefined && (sessions.get(token) ?? 0) > Date.now();
  };

  app.addHook('onRequest', async (request, reply) => {
    // API 不缓存（响应随状态实时变）；静态页走 no-cache——浏览器可存副本
    // 但每次用 ETag 验证，命中就是无 body 的 304，不再整页重拉。
    reply.header(
      'cache-control',
      request.url.startsWith('/api/') || request.url === '/healthz' ? 'no-store' : 'no-cache',
    );
    reply.header('x-content-type-options', 'nosniff');
    // 页面无内联脚本与样式：default-src 'self' 放行同源脚本/样式/请求，
    // img 加 data:（扫码二维码是 data URI）。此前的 default-src 'none'
    // 会把 app.js 与全部 fetch 一并拦死——管理页在浏览器里从未活过。
    reply.header(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
    );
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.origin;
      if (origin) {
        let host: string;
        try {
          host = new URL(origin).host;
        } catch {
          return reply.code(403).send({ error: '来源无效' });
        }
        if (host !== request.headers.host) return reply.code(403).send({ error: '来源不匹配' });
      }
    }
    if (
      request.url === '/healthz' ||
      request.url === '/api/login' ||
      !request.url.startsWith('/api/')
    )
      return;
    if (!loggedIn(request)) return reply.code(401).send({ error: '请先登录' });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof TypeError || error instanceof SyntaxError)
      return reply.code(400).send({ error: error.message });
    const statusCode =
      error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500)
      return reply.code(statusCode).send({ error: '请求无效' });
    return reply.code(500).send({ error: '操作失败' });
  });

  // 静态资源压缩缓存：管理页 4 秒轮询的静态请求与 304 复验不再每次读盘 + 同步 gzip。
  // 以 (mtimeMs, size) 判新鲜度，发布新文件后下一次请求自动重读。
  const staticCache = new Map<
    string,
    { mtimeMs: number; size: number; etag: string; bytes: Buffer; gzipped?: Buffer }
  >();
  app.get('/*', async (request, reply) => {
    if (request.url.startsWith('/api/') || request.url === '/healthz') return reply.callNotFound();
    const raw = request.url.split('?')[0]!;
    if (raw.startsWith('/assets/stickers/')) {
      // assetsRoot 本身就是 assets/stickers：剥壳必须剥到同层——只剥
      // '/assets/' 会多拼一层 stickers，全部表情图 404 成"（自定义文件）"。
      // 前端把 file 编码为 memes%2F002.jpg：resolve 前先解码（解码后的
      // 路径仍要过下面的越界检查，%2e%2e 同样被拦）。自定义表情的
      // custom/ 前缀落在数据目录（stickers.add 只写 dataDir/custom）。
      let rel: string;
      try {
        rel = decodeURIComponent(raw.slice('/assets/stickers/'.length));
      } catch {
        return reply.code(400).send({ error: '路径无效' });
      }
      const base = rel.startsWith('custom/')
        ? { root: options.customStickersRoot, rel: rel.slice('custom/'.length) }
        : { root: options.assetsRoot, rel };
      const target = resolve(base.root, base.rel);
      if (!target.startsWith(resolve(base.root) + sep))
        return reply.code(403).send({ error: '路径无效' });
      if (!existsSync(target) || !statSync(target).isFile())
        return reply.code(404).send({ error: '不存在' });
      return reply
        .header('content-type', MIME[extname(target)] ?? 'application/octet-stream')
        .header('cache-control', 'public, max-age=86400')
        .send(readFileSync(target));
    }
    const target = resolve(options.staticRoot, raw === '/' ? 'index.html' : raw.replace(/^\//, ''));
    if (target !== options.staticRoot && !target.startsWith(resolve(options.staticRoot) + sep))
      return reply.code(403).send({ error: '路径无效' });
    const stat = statSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile()) return reply.code(404).send({ error: '不存在' });
    // 文本资源 gzip（~1/4）+ ETag 304：管理页刷新只传空响应。
    const mime = MIME[extname(target)] ?? 'application/octet-stream';
    let cached = staticCache.get(target);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      const bytes = readFileSync(target);
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        etag: `"${createHash('sha1').update(bytes).digest('base64')}"`,
        bytes,
        gzipped: /^(text\/|application\/(json|javascript|xhtml))/i.test(mime)
          ? gzipSync(bytes)
          : undefined,
      };
      if (staticCache.size >= 64) staticCache.delete(staticCache.keys().next().value!);
      staticCache.set(target, cached);
    }
    const useGzip =
      Boolean(cached.gzipped) && String(request.headers['accept-encoding'] ?? '').includes('gzip');
    const etag = useGzip
      ? `"${createHash('sha1').update(cached.gzipped!).digest('base64')}"`
      : cached.etag;
    reply.header('etag', etag).header('vary', 'accept-encoding');
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    reply.header('content-type', mime);
    if (useGzip) reply.header('content-encoding', 'gzip');
    return reply.send(useGzip ? cached.gzipped! : cached.bytes);
  });

  app.get('/healthz', async () => ({ ok: true }));

  // ---------- 朋友圈：只有他们俩，看与写都要登录 ----------
  const wallRate = new Map<string, { count: number; resetAt: number }>();
  const wallHtml = (signedIn: boolean) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>我们的朋友圈</title>
<link rel="stylesheet" href="/wall.css"></head>
<body data-tz="${options.settings.get().timezone}"><main id="app">
<header class="head"><h1>我们的朋友圈</h1><p class="sub">这里只有你们俩：随手发一条，有画就晒出来。</p></header>
${
  signedIn
    ? `<ol id="notes" aria-live="polite"></ol>
<form id="post"><textarea id="text" maxlength="500" rows="2" placeholder="发点什么…" required></textarea>
<button type="submit">发出去</button></form>`
    : `<form id="signin" class="signin">
<p class="signin-title">登录后才能看</p>
<input id="password" type="password" placeholder="管理密码" autocomplete="current-password" required>
<button type="submit">登录</button>
<p id="signin-error" class="signin-error" hidden></p>
</form>`
}</main>
${
  signedIn
    ? `<div id="lightbox" hidden><img alt="朋友圈里的图片" src=""><span class="tip">长按图片可保存 · 点任意处关闭</span></div>`
    : ''
}
<script src="/wall.js"></script></body></html>`;
  app.get('/wall', async (request, reply) => {
    reply.header('content-type', 'text/html; charset=utf-8');
    return wallHtml(loggedIn(request));
  });
  const wallLimit = (
    request: { ip: string },
    reply: { code: (n: number) => { send: (v: unknown) => unknown } },
    weight = 1,
  ) => {
    // 伪造 IP 只会让驱逐逻辑踢掉假桶，真桶计数不受影响（与 login 同款上限）。
    const now = Date.now();
    for (const [key, value] of wallRate) if (value.resetAt <= now) wallRate.delete(key);
    if (wallRate.size >= 1024 && !wallRate.has(request.ip))
      wallRate.delete(wallRate.keys().next().value!);
    const bucket = wallRate.get(request.ip) ?? { count: 0, resetAt: now + 60_000 };
    if (bucket.count + weight > 5) return reply.code(429).send({ error: '太快了，歇一会' });
    bucket.count += weight;
    wallRate.set(request.ip, bucket);
    return undefined;
  };
  app.get('/api/wall', async (request, reply) => {
    if (!options.wall) return reply.code(404).send({ error: '没有墙' });
    // 读也要限速：列表是一次 SQL 查询 + 整张反应表。
    if (wallLimit(request, reply, 0.2) !== undefined) return;
    // 登录后每次浏览都是「他看过墙」的事实：她作品的回执数据面。
    options.wall.markHisView();
    return options.wall.list();
  });
  app.post('/api/wall', async (request, reply) => {
    if (!options.wall) return reply.code(404).send({ error: '没有墙' });
    if (wallLimit(request, reply) !== undefined) return;
    const body = request.body as { text?: unknown } | undefined;
    if (typeof body?.text !== 'string' || !body.text.trim())
      throw new TypeError('留言必须是非空文本');
    if (body.text.length > 500) throw new TypeError('留言最长 500 字');
    return options.wall.post('him', body.text);
  });
  app.post<{ Params: { id: string } }>('/api/wall/:id/like', async (request, reply) => {
    if (!options.wall) return reply.code(404).send({ error: '没有墙' });
    if (wallLimit(request, reply) !== undefined) return;
    const body = request.body as { on?: unknown } | undefined;
    return options.wall.like(String(request.params.id), 'him', body?.on !== false);
  });
  app.post<{ Params: { id: string } }>('/api/wall/:id/comment', async (request, reply) => {
    if (!options.wall) return reply.code(404).send({ error: '没有墙' });
    if (wallLimit(request, reply) !== undefined) return;
    const body = request.body as { text?: unknown } | undefined;
    if (typeof body?.text !== 'string' || !body.text.trim())
      throw new TypeError('评论必须是非空文本');
    return options.wall.comment(String(request.params.id), 'him', body.text);
  });
  app.get('/api/wall/images/:name', async (request, reply) => {
    const name = String((request.params as { name: string }).name);
    const file = options.wall?.imageFile(name);
    if (!file) return reply.code(404).send({ error: '不存在' });
    // no-cache + ETag：图可被原位替换（修复重传），长 max-age 会让浏览器
    // 拿着旧字节演 24 小时（真机实锤：换图后用户端仍冻结）。ETag 命中即 304。
    const bytes = readFileSync(file);
    const etag = `"${createHash('sha1').update(bytes).digest('base64')}"`;
    if (request.headers['if-none-match'] === etag)
      return reply.code(304).header('etag', etag).header('cache-control', 'no-cache').send();
    // 扩展名决定 content-type：表情包 jpg/gif/webp 上墙后浏览器要按真类型渲染。
    const types: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
    };
    return reply
      .header('content-type', types[file.split('.').pop() ?? ''] ?? 'image/png')
      .header('etag', etag)
      .header('cache-control', 'no-cache')
      .send(bytes);
  });

  app.post('/api/login', async (request, reply) => {
    const now = Date.now();
    for (const [token, expiry] of sessions) if (expiry <= now) sessions.delete(token);
    for (const [address, value] of attempts) if (value.resetAt <= now) attempts.delete(address);
    const attempt = attempts.get(request.ip) ?? { count: 0, resetAt: now + 60_000 };
    if (attempt.count >= 8) return reply.code(429).send({ error: '登录过于频繁' });
    const body = request.body as { password?: unknown } | undefined;
    if (typeof body?.password !== 'string' || !checkPassword(body.password)) {
      attempt.count++;
      if (attempts.size >= 1024 && !attempts.has(request.ip))
        attempts.delete(attempts.keys().next().value!);
      attempts.set(request.ip, attempt);
      return reply.code(401).send({ error: '密码错误' });
    }
    attempts.delete(request.ip);
    if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
    const token = randomBytes(32).toString('hex');
    sessions.set(token, now + 12 * 3_600_000);
    reply.header(
      'set-cookie',
      `atri_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${options.secureCookie ? '; Secure' : ''}`,
    );
    return { ok: true };
  });
  app.post('/api/logout', async (request, reply) => {
    const token = sessionToken(request);
    if (token) sessions.delete(token);
    reply.header(
      'set-cookie',
      `atri_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${options.secureCookie ? '; Secure' : ''}`,
    );
    return { ok: true };
  });

  // 配置
  app.get('/api/config', async () => options.settings.public());
  app.put('/api/config', async (request) => {
    options.settings.update(request.body);
    options.onConfigChange?.();
    return options.settings.public();
  });

  // 渠道体检（v5 时代的按钮回归）：走与真实轮次同一套 transport，测的
  // 就是聊天真正会走的那条路。body.channel 可选，备用渠道面板测自己的路。
  const probeChannel = (body: unknown): 'primary' | 'fallback' => {
    const channel = (body as { channel?: unknown } | undefined)?.channel;
    if (channel === undefined || channel === null || channel === '') return 'primary';
    if (channel === 'primary' || channel === 'fallback') return channel;
    throw new TypeError('channel 必须是 primary 或 fallback');
  };
  app.post('/api/test-llm', async (request) => options.channelProbe(probeChannel(request.body)));
  app.post('/api/test-embedding', async () => options.embeddingProbe());

  // WebDAV 备份：状态给管理页，"立即备份"绕过每日闸门当场跑一轮。
  // 失败随 200 返回 {ok:false,error}——真实诊断就是产出，不走 500 兜底。
  app.get('/api/backup', async () => ({
    configured: options.backup?.configured ?? false,
    ...(options.backup?.state ?? {}),
  }));
  app.post('/api/backup', async () => {
    if (!options.backup) throw new TypeError('备份未装配');
    if (!options.backup.configured) throw new TypeError('请先在系统设置里填写 WebDAV');
    try {
      await options.backup.run(Date.now());
      return { ok: true, ...options.backup.state };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // 拉取模型列表（v5 回归）：OpenAI 兼容接口才有 /models。POST 允许把
  // 管理页表单里尚未保存的协议/地址/密钥带过来直接拉——密钥留空则回退
  // 已保存的值；GET 保留旧语义（只用已保存配置），备用渠道面板各拉各的。
  const modelChannel = (value: unknown): 'primary' | 'fallback' => {
    if (value === undefined || value === null || value === '') return 'primary';
    if (value === 'primary' || value === 'fallback') return value;
    throw new TypeError('channel 必须是 primary 或 fallback');
  };
  const modelSource = (channel: 'primary' | 'fallback', input: unknown) => {
    const body =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const saved = options.settings.get();
    const target = channel === 'fallback' ? saved.fallback : saved.primary;
    const format = text(body.format) ?? target?.format;
    if (!format) throw new TypeError('请先启用并保存备用渠道');
    // /v1/models 是 OpenAI 系通用端点，openai 与 responses 同源。
    if (format !== 'openai' && format !== 'responses')
      throw new TypeError('模型列表拉取仅支持 OpenAI 兼容接口');
    const rawUrl = text(body.baseUrl) ?? target?.baseUrl;
    if (!rawUrl)
      throw new TypeError(
        channel === 'fallback' && !target ? '请先启用并保存备用渠道' : '请填写渠道地址',
      );
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new TypeError('渠道地址无效');
    }
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new TypeError('渠道地址必须是无凭据、查询参数和片段的 HTTP 地址');
    const apiKey = text(body.apiKey) ?? target?.apiKey;
    if (!apiKey) throw new TypeError('请先填写或保存模型密钥');
    return {
      format,
      baseUrl: parsed.toString().replace(/\/+$/, ''),
      apiKey,
    };
  };
  const listModels = async (channelRaw: unknown, input?: unknown) => {
    const channel = modelChannel(channelRaw);
    const source = modelSource(channel, input);
    const base = source.baseUrl.replace(/\/+$/, '');
    const url = /\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`;
    let response: Response;
    try {
      response = await (options.modelFetch ?? fetch)(url, {
        headers: { authorization: `Bearer ${source.apiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new TypeError('拉取模型列表超时');
      throw new TypeError(`拉取模型列表连接失败${causeCode(error)}`);
    }
    // 读一次再用：response.json() 会吃掉 body，错误分支的 text() 只剩空串。
    const raw = await response.text().catch(() => '');
    type ModelListBody = { data?: { id?: unknown }[]; error?: { message?: unknown } };
    let body: ModelListBody | null = null;
    try {
      body = raw ? (JSON.parse(raw) as ModelListBody) : null;
    } catch {
      body = null;
    }
    if (!response.ok)
      throw new TypeError(
        `拉取模型列表失败（HTTP ${response.status}）：${(body?.error?.message as string) || raw.slice(0, 200) || '无响应内容'}`,
      );
    const ids = (body?.data ?? [])
      .filter((m): m is { id: string } => typeof m?.id === 'string')
      .map((m) => m.id);
    return { models: [...new Set(ids)].sort((a, b) => a.localeCompare(b)) };
  };
  app.get('/api/models', async (request) =>
    listModels((request.query as { channel?: string } | undefined)?.channel),
  );
  app.post('/api/models', async (request) => {
    const body = request.body;
    return listModels(
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { channel?: unknown }).channel
        : undefined,
      body,
    );
  });

  // 她的生活（单联系人主用第一个 peer）
  const firstPeer = () => options.journal.peers()[0] ?? '';

  // 状态总览
  app.get('/api/status', async () => {
    const now = Date.now();
    const peer = firstPeer();
    const tz = options.settings.get().timezone || 'Asia/Shanghai';
    const activeFeelings = options.journal.feelings(peer);
    const today = dayKeyOf(now, tz);
    const replied = options.journal
      .setting<unknown[]>('tieba:replied-at', [])
      .filter((at): at is number => typeof at === 'number' && dayKeyOf(at, tz) === today);
    const worries = options.journal.worries(peer);
    const timed = worries.filter((w) => w.dueAt !== undefined);
    return {
      channel: options.router.status(),
      self: options.journal.self(),
      // 心里的情绪（她看到的那几句原文）：空 = 平静。
      feelings: renderFeelings(activeFeelings, now),
      mood: activeFeelings.map((item) => {
        const decayed = feltIntensity(item, now);
        // 按当前半衰期估算「淡下一档」还要多久，不再画死一个从没动过的假倒计时。
        const halfLifeMin = MOOD_HALF_LIFE_MIN[item.kind] ?? 20;
        const nextStepMin =
          decayed > 0.62
            ? Math.ceil(halfLifeMin * Math.log2(decayed / 0.62))
            : decayed > 0.32
              ? Math.ceil(halfLifeMin * Math.log2(decayed / 0.32))
              : Math.ceil(halfLifeMin * Math.log2(decayed / 0.16));
        return {
          kind: item.kind,
          intensity: Math.round(decayed * 100) / 100,
          because: item.because ?? '',
          leftMin: Math.max(1, Math.min(Math.round((item.until - now) / 60_000), nextStepMin)),
        };
      }),
      jobs: options.journal.jobs(),
      wechat: options.bridge.status(),
      worriesSummary: {
        total: worries.length,
        dueCount: timed.length,
        nextDueAt: timed.length ? Math.min(...timed.map((w) => w.dueAt!)) : undefined,
      },
      tieba: {
        posted: replied.length,
        quota: REPLY_PER_DAY,
        likeCooldownUntil: Number(options.journal.setting<number>('tieba:like-cooldown', 0)),
      },
      health: options.journal.healthStats(peer),
      // 「她此刻」侧栏的生活视图：只给生活事实，不带渠道/Token/工具统计等运维指标。
      life: lifeSnapshot(now, tz, options, peer),
    };
  });

  // 微信
  app.post('/api/wechat/login', async () => {
    options.bridge.login();
    return { ok: true };
  });
  app.get('/api/wechat/status', async () => {
    const status = options.bridge.status();
    if (!status.qr) return status;
    // 二维码服务端渲染成 data URI：管理页不依赖任何外部服务。
    try {
      return { ...status, qrData: await QRCode.toDataURL(status.qr, { margin: 1, width: 220 }) };
    } catch {
      return status;
    }
  });
  app.post('/api/wechat/logout', async () => {
    await options.bridge.logout();
    return { ok: true };
  });
  app.get('/api/wechat/contacts', async () => options.bridge.contacts());
  app.post('/api/wechat/approve', async (request) => {
    const body = request.body as { address?: unknown } | undefined;
    options.bridge.approve(String(body?.address ?? ''));
    return { ok: true };
  });

  app.get('/api/events', async (request) => {
    const peer = (request.query as { peer?: string } | undefined)?.peer || firstPeer();
    // kinds 过滤：管理页"内心"各分区只要自己那类事件，别让一次切换拖全量。
    const requested = String((request.query as { kinds?: string } | undefined)?.kinds ?? '');
    const kinds = requested
      .split(',')
      .map((kind) => kind.trim())
      .filter((kind) =>
        ['received', 'said', 'diary', 'muse', 'failure', 'experienced', 'attempted'].includes(kind),
      );
    // kinds=failure 单独放开 200 条以内：运行足迹面板只拉失败记录。
    const rawLimit = Number((request.query as { limit?: string } | undefined)?.limit ?? 500);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(2000, Math.floor(rawLimit)))
      : 500;
    return options.journal.events(peer, kinds.length ? kinds : undefined, limit);
  });
  app.get('/api/memories', async (request) => {
    const peer = (request.query as { peer?: string } | undefined)?.peer || firstPeer();
    return options.journal.memories(peer);
  });
  app.get('/api/worries', async (request) => {
    const peer = (request.query as { peer?: string } | undefined)?.peer || firstPeer();
    return options.journal.worries(peer);
  });
  app.get('/api/deliveries', async (request) => {
    const peer = (request.query as { peer?: string } | undefined)?.peer || firstPeer();
    return options.journal.unresolved(peer);
  });
  app.post<{ Params: { id: string } }>('/api/deliveries/:id/resolve', async (request, reply) => {
    const status = (request.body as { status?: unknown } | undefined)?.status;
    if (status !== 'sent' && status !== 'failed')
      throw new TypeError('必须明确确认已送达或发送失败');
    const changed = options.runtime.resolveDelivery(request.params.id, status);
    return changed ? { ok: true } : reply.code(409).send({ error: '当前状态不能确认' });
  });

  // 表情
  // 对话页原图：文件名严格白名单（bridge 落盘为 时间戳-随机串.位图扩展名），只读不外传路径。
  app.get('/api/chat-media/:name', async (request, reply) => {
    const name = String((request.params as { name: string }).name);
    if (!options.mediaDir || !/^[\w-]{1,80}\.(png|jpe?g|gif|webp)$/i.test(name))
      return reply.code(404).send({ error: '不存在' });
    const base = resolve(options.mediaDir);
    const file = join(base, name);
    if (!existsSync(file) || !statSync(file).isFile())
      return reply.code(404).send({ error: '不存在' });
    const ext = extname(file).toLowerCase();
    const mime =
      ext === '.png'
        ? 'image/png'
        : ext === '.gif'
          ? 'image/gif'
          : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';
    return reply
      .header('content-type', mime)
      .header('cache-control', 'private, max-age=86400')
      .send(readFileSync(file));
  });
  app.get('/api/stickers', async () => options.stickers.list(true));
  // 表情上传走 base64：3MB 原图编码后约 4MB，必须单独放宽 body 上限，
  // 否则全局 256KB 门禁把合法图片直接 413 掉。
  app.post('/api/stickers', { bodyLimit: 5 * 1024 * 1024 }, async (request) => {
    const body = request.body as
      { slug?: unknown; description?: unknown; tags?: unknown; base64?: unknown } | undefined;
    options.stickers.add({
      slug: String(body?.slug ?? ''),
      description: String(body?.description ?? ''),
      tags: Array.isArray(body?.tags) ? body.tags.map((tag) => String(tag)) : [],
      base64: String(body?.base64 ?? ''),
    });
    return { ok: true };
  });
  app.post<{ Params: { slug: string } }>('/api/stickers/:slug/disable', async (request) => {
    options.stickers.disable(request.params.slug);
    return { ok: true };
  });
  app.post<{ Params: { slug: string } }>('/api/stickers/:slug/enable', async (request) => {
    options.stickers.enable(request.params.slug);
    return { ok: true };
  });
  app.delete<{ Params: { slug: string } }>('/api/stickers/:slug', async (request) => {
    options.stickers.remove(request.params.slug);
    return { ok: true };
  });

  // 沙箱（她的手）与用量：目录用量走查有 I/O 成本，管理页每 4 秒轮询
  // 不必每次都扫全树——15 秒内的结果复用；配置变更/有文件操作后最多
  // 晚 15 秒反映，管理页本身也已是轮询视图。
  let sandboxUsage: { at: number; value: { files: number; bytes: number } } | undefined;
  app.get('/api/sandbox', async () => {
    if (!options.sandbox) return { enabled: false };
    const now = Date.now();
    if (!sandboxUsage || now - sandboxUsage.at > 15_000)
      sandboxUsage = { at: now, value: options.sandbox.usage() };
    return {
      enabled: options.sandbox.enabled,
      usage: sandboxUsage.value,
      sizeLimit: options.sandbox.sizeLimit,
      ...options.sandbox.isolationInfo(),
    };
  });
  app.get('/api/sandbox/files', async (request) => {
    if (!options.sandbox) throw new TypeError('沙箱未启用');
    const path = (request.query as { path?: string } | undefined)?.path || '.';
    return options.sandbox.list(path);
  });
  app.get('/api/sandbox/file', async (request) => {
    if (!options.sandbox) throw new TypeError('沙箱未启用');
    const path = String((request.query as { path?: string } | undefined)?.path || '');
    if (!path) throw new TypeError('缺文件路径');
    const { content, path: rel } = await options.sandbox.read(path);
    return { path: rel, content: content.slice(0, 200_000), truncated: content.length > 200_000 };
  });
  // 原图预览与下载：读原始字节而不是 utf8 解码，复用 readFile 的路径与符号链接守卫。
  const sandboxMime = (p: string): string =>
    ({
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.avif': 'image/avif',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.pdf': 'application/pdf',
      '.json': 'application/json; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.md': 'text/plain; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    })[extname(p).toLowerCase()] ?? 'application/octet-stream';
  app.get('/api/sandbox/raw', async (request, reply) => {
    if (!options.sandbox) return reply.code(400).send({ error: '沙箱未启用' });
    const q = request.query as { path?: string; download?: string } | undefined;
    const path = String(q?.path || '');
    if (!path) return reply.code(400).send({ error: '缺文件路径' });
    try {
      const { bytes, path: rel } = await options.sandbox.readFile(path, 32 * 1024 * 1024);
      const mime = sandboxMime(rel);
      // SVG 与 HTML 同源直开可执行脚本：图片预览与下载一律当附件或强制安全类型；
      // HTML 加 sandbox CSP，即便直接开新标签访问也禁掉脚本与同源权限（不影响 <img> 图片预览）。
      const safeMime = mime.startsWith('image/svg') ? 'text/plain; charset=utf-8' : mime;
      reply.header('content-type', safeMime);
      reply.header(
        'content-security-policy',
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      );
      reply.header('cache-control', 'private, max-age=15');
      if (q?.download)
        reply.header(
          'content-disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(rel.split('/').pop() || 'file')}`,
        );
      return reply.send(bytes);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '读取失败' });
    }
  });
  app.put('/api/sandbox/file', { bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    if (!options.sandbox) return reply.code(400).send({ error: '沙箱未启用' });
    const body = request.body as
      { path?: unknown; content?: unknown; base64?: unknown } | undefined;
    const path = String(body?.path ?? '').trim();
    if (!path) return reply.code(400).send({ error: '缺文件路径' });
    try {
      const out =
        typeof body?.base64 === 'string'
          ? await options.sandbox.writeBytes(path, Buffer.from(body.base64, 'base64'))
          : await options.sandbox.write(path, String(body?.content ?? ''));
      return { ok: true, ...out };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '保存失败' });
    }
  });
  app.post('/api/sandbox/delete', async (request, reply) => {
    if (!options.sandbox) return reply.code(400).send({ error: '沙箱未启用' });
    const body = request.body as { path?: unknown; recursive?: unknown } | undefined;
    const path = String(body?.path ?? '').trim();
    if (!path || path === '.') return reply.code(400).send({ error: '不能删除工作目录本身' });
    try {
      return await options.sandbox.delete(path, Boolean(body?.recursive));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '删除失败' });
    }
  });
  app.post('/api/sandbox/mkdir', async (request, reply) => {
    if (!options.sandbox) return reply.code(400).send({ error: '沙箱未启用' });
    const path = String((request.body as { path?: unknown } | undefined)?.path ?? '').trim();
    if (!path) return reply.code(400).send({ error: '缺目录名' });
    try {
      return { ok: true, ...options.sandbox.mkdir(path) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '新建失败' });
    }
  });
  app.get('/api/usage', async (request) => {
    const days = Number((request.query as { days?: string } | undefined)?.days ?? 7);
    return options.journal.usage(Number.isFinite(days) ? days : 7, options.settings.get().timezone);
  });
  app.get('/api/embeddings', async (request) => {
    const peer = (request.query as { peer?: string } | undefined)?.peer || firstPeer();
    const model = options.settings.get().embedding?.model ?? '';
    if (!model) return { model: '', pending: 0 };
    return { model, pending: options.journal.searchablePendingCount(peer, model) };
  });

  return app;
}
