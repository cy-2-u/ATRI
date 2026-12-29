import Fastify from 'fastify';
import QRCode from 'qrcode';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { Store } from '../db/store.js';
import type { Settings } from '../settings.js';
import type { ModelGateway } from '../llm/gateway.js';
import type { WechatBridge } from '../external/wechat/bridge.js';
import type { Stickers } from '../media/stickers.js';
import type { Sandbox } from '../external/sandbox.js';
import type { Wall } from '../media/wall.js';
import type { WorldSim } from '../life/world.js';
import { chatLine } from '../life/people.js';
import { feltIntensity, liveFeelings, minutesUntilFade, renderFeelings } from '../life/mood.js';
import { dayKeyOf, inSleepWindow, minutesOfDay } from '../time.js';
import { ipv4Fetch } from '../net.js';
import { REPLY_PER_DAY } from '../external/tieba.js';
import type { LifeRuntime } from '../life/runtime.js';
import type { WebDavBackup } from '../life/backup.js';
import type { WorkIndex } from '../life/works.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

export interface ServerOptions {
  store: Store;
  settings: Settings;
  gateway: ModelGateway;
  bridge: WechatBridge;
  stickers: Stickers;
  sandbox?: Sandbox;
  wall: Wall;
  world: WorldSim;
  runtime: LifeRuntime;
  works?: WorkIndex;
  backup?: WebDavBackup;
  password: string;
  root: string;
  dataDir: string;
  staticRoot: string;
  secureCookie?: boolean;
  onError?: (err: unknown) => void;
}

export function createServer(options: ServerOptions) {
  if (options.password.length < 12) throw new Error('管理密码至少十二个字符');
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: false });
  const sessions = new Map<string, number>();
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const passwordHash = scryptSync(options.password, 'atri-admin', 32);
  const checkPassword = (value: string): boolean =>
    timingSafeEqual(scryptSync(value, 'atri-admin', 32), passwordHash);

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
    reply.header(
      'cache-control',
      request.url.startsWith('/api/') || request.url === '/healthz' ? 'no-store' : 'no-cache',
    );
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    reply.header(
      'content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    );
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.origin;
      if (origin) {
        let host = '';
        try {
          host = new URL(origin).host;
        } catch {
          return reply.code(403).send({ error: '来源无效' });
        }
        if (host !== request.headers.host) return reply.code(403).send({ error: '来源不匹配' });
      }
    }
    if (request.url.startsWith('/api/') && request.url !== '/api/login') {
      if (!loggedIn(request)) return reply.code(401).send({ error: '请先登录' });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    options.onError?.(error);
    const err = error as { message?: string; statusCode?: number } | null;
    const msg = err?.message ?? String(error);
    if (err instanceof TypeError || err instanceof SyntaxError)
      return reply.code(400).send({ error: msg.slice(0, 300) });
    const code = err?.statusCode;
    if (code && code >= 400 && code < 500)
      return reply.code(code).send({ error: msg.slice(0, 300) });
    reply.code(500).send({ error: '操作失败' });
  });

  app.get('/healthz', async () => ({ ok: true }));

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
${signedIn ? `<div id="lightbox" hidden><img alt="朋友圈里的图片" src=""><span class="tip">长按图片可保存 · 点任意处关闭</span></div>` : ''}
<script src="/wall.js"></script></body></html>`;

  const wallRate = new Map<string, { count: number; resetAt: number }>();
  const wallLimit = (
    ip: string,
    reply: { code: (n: number) => { send: (v: unknown) => unknown } },
    weight = 1,
  ) => {
    const now = Date.now();
    for (const [key, value] of wallRate) if (value.resetAt <= now) wallRate.delete(key);
    if (wallRate.size >= 1024 && !wallRate.has(ip)) wallRate.delete(wallRate.keys().next().value!);
    const bucket = wallRate.get(ip) ?? { count: 0, resetAt: now + 60_000 };
    if (bucket.count + weight > 5) return reply.code(429).send({ error: '太快了，歇一会' });
    bucket.count += weight;
    wallRate.set(ip, bucket);
    return undefined;
  };

  app.get('/wall', async (request, reply) => {
    reply.header('content-type', 'text/html; charset=utf-8');
    return wallHtml(loggedIn(request));
  });
  app.get('/api/wall', async (request, reply) => {
    if (wallLimit(request.ip, reply, 0.2) !== undefined) return;
    options.wall.markHisView();
    return options.wall.list();
  });
  app.post('/api/wall', async (request, reply) => {
    if (wallLimit(request.ip, reply) !== undefined) return;
    const body = request.body as { text?: unknown } | undefined;
    if (typeof body?.text !== 'string' || !body.text.trim())
      throw new TypeError('留言必须是非空文本');
    if (body.text.length > 500) throw new TypeError('留言最长 500 字');
    return options.wall.post('him', body.text);
  });
  app.post<{ Params: { id: string } }>('/api/wall/:id/like', async (request, reply) => {
    if (wallLimit(request.ip, reply) !== undefined) return;
    const body = request.body as { on?: unknown } | undefined;
    return options.wall.like(String(request.params.id), 'him', body?.on !== false);
  });
  app.post<{ Params: { id: string } }>('/api/wall/:id/comment', async (request, reply) => {
    if (wallLimit(request.ip, reply) !== undefined) return;
    const body = request.body as { text?: unknown } | undefined;
    if (typeof body?.text !== 'string' || !body.text.trim())
      throw new TypeError('评论必须是非空文本');
    return options.wall.comment(String(request.params.id), 'him', body.text);
  });
  app.get('/api/wall/images/:name', async (request, reply) => {
    const name = String((request.params as { name: string }).name);
    const file = options.wall.imageFile(name);
    if (!file) return reply.code(404).send({ error: '不存在' });
    const bytes = readFileSync(file);
    const etag = `"${createHash('sha1').update(bytes).digest('base64')}"`;
    if (request.headers['if-none-match'] === etag)
      return reply.code(304).header('etag', etag).send();
    return reply
      .header('content-type', MIME[extname(file).toLowerCase()] ?? 'application/octet-stream')
      .header('etag', etag)
      .send(bytes);
  });

  // ---------- 登录 / 会话 ----------
  app.post('/api/login', async (request, reply) => {
    const now = Date.now();
    for (const [key, value] of attempts) if (value.resetAt <= now) attempts.delete(key);
    const bucket = attempts.get(request.ip) ?? { count: 0, resetAt: now + 60_000 };
    if (bucket.count >= 8) return reply.code(429).send({ error: '试得太频繁了，过一分钟再来' });
    bucket.count++;
    attempts.set(request.ip, bucket);
    const body = request.body as { password?: unknown } | undefined;
    if (typeof body?.password !== 'string' || !checkPassword(body.password)) {
      return reply.code(401).send({ error: '密码不对' });
    }
    attempts.delete(request.ip);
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
    reply.header('set-cookie', 'atri_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return { ok: true };
  });

  // ---------- 配置与模型渠道 ----------
  app.get('/api/config', async () => options.settings.public());
  app.put('/api/config', async (request) => {
    options.settings.update(request.body);
    const patch = (request.body ?? {}) as { closeness?: unknown; sandbox?: unknown };
    if (typeof patch.closeness === 'number' && Number.isFinite(patch.closeness))
      options.store.saveSelf({
        ...options.store.self(),
        closeness: Math.min(1, Math.max(0, patch.closeness / 100)),
      });
    // 改了沙箱配置（开关/镜像/网络/内存）后台核对并重建容器窝
    if (patch.sandbox && typeof patch.sandbox === 'object') {
      options.sandbox?.ready().catch((e) => options.onError?.(e));
    }
    options.gateway.resetCircuit();
    options.runtime.notifyScheduled();
    return settingsPublicSafe(options.settings);
  });
  app.post('/api/test-llm', async (request) => {
    const ch =
      (request.body as { channel?: unknown } | undefined)?.channel === 'fallback'
        ? 'fallback'
        : 'primary';
    return options.gateway.probe(ch);
  });
  app.post('/api/test-embedding', async () => {
    const emb = options.settings.get().embedding;
    if (!emb?.baseUrl || !emb.apiKey) return { ok: false, error: '向量服务未配置' };
    try {
      const base = emb.baseUrl.replace(/\/+$/, '').replace(/\/embeddings$/, '');
      const url = `${/\/v\d+$/.test(base) ? base : base + '/v1'}/embeddings`;
      const started = Date.now();
      const res = await ipv4Fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${emb.apiKey}` },
        body: JSON.stringify({ model: emb.model, input: ['测试'] }),
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const data = (await res.json()) as { data?: { embedding?: number[] }[] };
      const len = data.data?.[0]?.embedding?.length ?? 0;
      return len
        ? { ok: true, latencyMs: Date.now() - started, dims: len }
        : { ok: false, error: '返回里没有向量' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  app.get('/api/models', async (request) => {
    const channel =
      (request.query as { channel?: string })?.channel === 'fallback' ? 'fallback' : 'primary';
    const ep =
      channel === 'fallback' ? options.settings.get().fallback : options.settings.get().primary;
    if (!ep) return { models: [] };
    const base = ep.baseUrl.replace(/\/+$/, '');
    const v1 = base.endsWith('/v1') ? base : base + '/v1';
    try {
      const res = await ipv4Fetch(`${v1}/models`, {
        headers: { authorization: `Bearer ${ep.apiKey}` },
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      if (!res.ok) return { models: [], error: `HTTP ${res.status}` };
      const data = (await res.json()) as { data?: { id?: string }[] };
      return {
        models: (data.data ?? [])
          .map((m) => m.id)
          .filter((x): x is string => typeof x === 'string')
          .sort(),
      };
    } catch (e) {
      return { models: [], error: e instanceof Error ? e.message : String(e) };
    }
  });
  app.post('/api/models', async (request) => {
    // 前端只传 channel 或临时凭据；绝不回显密钥
    const b = (request.body ?? {}) as { channel?: string; baseUrl?: string; apiKey?: string };
    const saved =
      b.channel === 'fallback' ? options.settings.get().fallback : options.settings.get().primary;
    const base = (b.baseUrl || saved?.baseUrl || '').replace(/\/+$/, '');
    // 只在用户没改 baseUrl 时才沿用已存密钥，防把已存 apiKey 带去陌生主机
    const sameBase = !b.baseUrl || base === (saved?.baseUrl || '').replace(/\/+$/, '');
    const key = b.apiKey || (sameBase ? saved?.apiKey || '' : '');
    if (!base) return { models: [], error: '先填地址' };
    const v1 = base.endsWith('/v1') ? base : base + '/v1';
    try {
      const res = await ipv4Fetch(`${v1}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(20_000),
        redirect: 'error',
      });
      if (!res.ok) return { models: [], error: `HTTP ${res.status}` };
      const data = (await res.json()) as { data?: { id?: string }[] };
      return {
        models: (data.data ?? [])
          .map((m) => m.id)
          .filter((x): x is string => typeof x === 'string')
          .sort(),
      };
    } catch (e) {
      return { models: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ---------- 运行状态 / 内心 ----------
  const firstPeer = () =>
    (options.store.peers()[0] ?? options.bridge.contacts().find((c) => c.approved))
      ? (options.store.peers()[0] ??
        options.bridge.peer(options.bridge.contacts().find((c) => c.approved)!.address))
      : 'wechat:default';

  app.get('/api/status', async () => {
    const now = Date.now();
    const peer = firstPeer();
    const cfg = options.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    const moods = options.store.moods(peer);
    const live = liveFeelings(moods, now);
    const today = dayKeyOf(now, tz);
    const replied = options.store
      .setting<number[]>('tieba:replied-at', [])
      .filter((at) => dayKeyOf(at, tz) === today);
    const worries = options.store.worries(peer);
    const timed = worries.filter((w) => w.dueAt !== undefined);
    const presence = options.world.presence(now, tz);
    const wb = options.world.block(now, tz);
    const minNow = minutesOfDay(now, tz);
    const sleeping = inSleepWindow(minNow, cfg.sleepStart, cfg.sleepEnd);
    // 她最近真正做成的事来自工具账本（此前查从不写入的 experienced 事件，永远空）
    const deeds = options.store
      .recentTools(60)
      .filter((t) => t.ok && footprintLabel(t.name))
      .slice(0, 4);
    const friendLines = options.store
      .eventsBetween(peer, ['social'], now - 24 * 3_600_000, now + 1, 30)
      .map((r) => chatLine(r))
      .filter((l): l is NonNullable<typeof l> => Boolean(l && l.dir === 'in'))
      .slice(-3)
      .reverse()
      .map((l) => ({ who: l.who, text: l.text.slice(0, 40), at: l.at }));

    return {
      channel: options.gateway.status(),
      self: options.store.self(),
      feelings: renderFeelings(moods, now),
      mood: live.map((item) => {
        const decayed = feltIntensity(item, now);
        return {
          kind: item.kind,
          intensity: Math.round(decayed * 100) / 100,
          because: item.because ?? '',
          leftMin: minutesUntilFade(item, now),
        };
      }),
      jobs: options.store.jobs(),
      wechat: options.bridge.status(),
      worriesSummary: {
        total: worries.length,
        dueCount: timed.length,
        nextDueAt: timed.length ? Math.min(...timed.map((w) => w.dueAt!)) : undefined,
      },
      tieba: {
        posted: replied.length,
        quota: REPLY_PER_DAY,
        likeCooldownUntil: Number(options.store.setting('tieba:like-cooldown', 0)),
      },
      health: options.store.healthStats(),
      llm: options.store.llmSummary(24),
      life: {
        sleeping,
        place:
          wb.place ||
          (presence.place === 'class'
            ? '教室'
            : presence.place === 'cafeteria'
              ? '食堂'
              : presence.place === 'home'
                ? '家'
                : '宿舍'),
        schedule: wb.schedule,
        nearby: presence.people.map((p) => p.name),
        closeness: options.store.self().closeness,
        activity: options.store.self().activity,
        recent: deeds.map((d) => ({ text: footprintLabel(d.name)!, at: d.at })),
        friendLines,
        unsaid: worries
          .filter((w) => w.unsaid)
          .slice(-2)
          .reverse()
          .map((w) => w.content.slice(0, 80)),
      },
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
    const q = request.query as { peer?: string; kinds?: string; limit?: string };
    const peer = q.peer || firstPeer();
    const kinds = String(q.kinds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const limit = Math.max(1, Math.min(2000, Number(q.limit) || 500));
    return options.store.events(peer, kinds.length ? kinds : undefined, limit);
  });
  app.get('/api/memories', async (request) => {
    const peer = (request.query as { peer?: string })?.peer || firstPeer();
    return options.store.memories(peer, true);
  });
  app.get('/api/worries', async (request) => {
    const peer = (request.query as { peer?: string })?.peer || firstPeer();
    return options.store.worries(peer);
  });
  app.get('/api/footprint', async () => {
    const tools = options.store.recentTools(80);
    return tools.map((t) => ({ ...t, label: footprintLabel(t.name) }));
  });
  app.get('/api/deliveries', async (request) => {
    const peer = (request.query as { peer?: string })?.peer || firstPeer();
    return options.store.unresolvedDeliveries(peer);
  });
  app.post<{ Params: { id: string } }>('/api/deliveries/:id/resolve', async (request, reply) => {
    const status = (request.body as { status?: unknown })?.status;
    if (status !== 'sent' && status !== 'failed')
      return reply.code(400).send({ error: '状态无效' });
    return { ok: options.store.resolveDelivery(String(request.params.id), status) };
  });
  app.get('/api/chat-media/:name', async (request, reply) => {
    const name = String((request.params as { name: string }).name);
    if (!/^[\w.-]+$/.test(name)) return reply.code(400).send({ error: '路径无效' });
    const full = join(options.dataDir, 'media', name);
    if (!existsSync(full)) return reply.code(404).send({ error: '不存在' });
    return reply
      .header('content-type', MIME[extname(full).toLowerCase()] ?? 'application/octet-stream')
      .send(readFileSync(full));
  });

  // ---------- 模型调用实况（新） ----------
  app.get('/api/llm-calls', async (request) => {
    const q = request.query as { limit?: string };
    const limit = Math.min(300, Math.max(1, Number(q.limit) || 80));
    return {
      summary: options.store.llmSummary(24),
      calls: options.store.recentLlmCalls(limit),
      channel: options.gateway.status(),
    };
  });

  // ---------- 表情 ----------
  app.get('/api/stickers', async () => options.stickers.list(true));
  app.post('/api/stickers', { bodyLimit: 5 * 1024 * 1024 }, async (request) => {
    options.stickers.add(
      request.body as {
        slug: string;
        code?: string;
        description: string;
        tags: string[];
        base64: string;
      },
    );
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

  // ---------- 沙箱 ----------
  let sandboxCache: { at: number; value: unknown } | undefined;
  app.get('/api/sandbox', async () => {
    if (!options.sandbox) return { enabled: false };
    const now = Date.now();
    if (!sandboxCache || now - sandboxCache.at > 15_000)
      sandboxCache = { at: now, value: options.sandbox.usage() };
    return {
      enabled: options.sandbox.enabled,
      usage: sandboxCache.value,
      sizeLimit: options.sandbox.sizeLimit,
      ...options.sandbox.isolationInfo(),
    };
  });
  app.get('/api/sandbox/files', async (request) => {
    if (!options.sandbox?.enabled) throw new TypeError('沙箱未启用');
    return options.sandbox.list(String((request.query as { path?: string })?.path || '.'));
  });
  app.get('/api/sandbox/file', async (request) => {
    if (!options.sandbox?.enabled) throw new TypeError('沙箱未启用');
    const path = String((request.query as { path?: string })?.path || '');
    if (!path) throw new TypeError('缺文件路径');
    const { content, path: rel } = await options.sandbox.read(path);
    return { path: rel, content: content.slice(0, 200_000), truncated: content.length > 200_000 };
  });
  app.get('/api/sandbox/raw', async (request, reply) => {
    if (!options.sandbox?.enabled) return reply.code(400).send({ error: '沙箱未启用' });
    const q = request.query as { path?: string; download?: string };
    const path = String(q?.path || '');
    if (!path) return reply.code(400).send({ error: '缺文件路径' });
    try {
      const { bytes, path: rel } = await options.sandbox.readFile(path, 32 * 1024 * 1024);
      const mime = MIME[extname(rel).toLowerCase()] ?? 'application/octet-stream';
      reply.header(
        'content-type',
        mime.startsWith('image/svg') ? 'text/plain; charset=utf-8' : mime,
      );
      reply.header(
        'content-security-policy',
        "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      );
      if (q?.download)
        reply.header(
          'content-disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(rel.split('/').pop() || 'file')}`,
        );
      return reply.send(Buffer.from(bytes));
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : '读取失败' });
    }
  });
  app.put('/api/sandbox/file', { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
    if (!options.sandbox?.enabled) throw new TypeError('沙箱未启用');
    const b = request.body as { path?: string; content?: string; base64?: string };
    if (!b?.path) throw new TypeError('缺路径');
    if (typeof b.base64 === 'string')
      return options.sandbox.writeBytes(b.path, Buffer.from(b.base64, 'base64'));
    return options.sandbox.write(b.path, String(b.content ?? ''));
  });
  app.post('/api/sandbox/delete', async (request) => {
    if (!options.sandbox?.enabled) throw new TypeError('沙箱未启用');
    const b = (request.body ?? {}) as { path?: string; recursive?: boolean };
    const r = await options.sandbox.delete(String(b.path || ''), b.recursive === true);
    options.works?.removeUnder(r.path);
    return r;
  });
  app.post('/api/sandbox/mkdir', async (request) => {
    if (!options.sandbox?.enabled) throw new TypeError('沙箱未启用');
    return options.sandbox.mkdir(String((request.body as { path?: string })?.path || ''));
  });

  // ---------- 用量 / 向量 / 备份 ----------
  app.get('/api/usage', async (request) => {
    const days = Number((request.query as { days?: string })?.days ?? 7);
    return options.store.usage(Number.isFinite(days) ? days : 7, options.settings.get().timezone);
  });
  app.get('/api/embeddings', async (request) => {
    const model = options.settings.get().embedding?.model ?? '';
    if (!model) return { model: '', pending: 0 };
    void request;
    return { model, pending: options.store.pendingEmbeddingCount(model) };
  });
  app.get('/api/backup', async () => ({
    configured: options.backup?.configured ?? false,
    state: options.backup?.state ?? {},
  }));
  app.post('/api/backup', async () => {
    if (!options.backup?.configured) throw new Error('WebDAV 尚未配置');
    await options.backup.run(Date.now());
    return { ok: true, state: options.backup.state };
  });

  // ---------- 静态资源与前端模块 ----------
  app.get('/*', async (request, reply) => {
    const raw = request.url.split('?')[0]!;
    if (raw.startsWith('/assets/stickers/')) {
      let rel: string;
      try {
        rel = decodeURIComponent(raw.slice('/assets/stickers/'.length));
      } catch {
        return reply.code(400).send({ error: '路径无效' });
      }
      const base = rel.startsWith('custom/')
        ? { root: join(options.dataDir, 'custom'), rel: rel.slice('custom/'.length) }
        : { root: join(options.root, 'assets', 'stickers'), rel };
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
    const staticRoot = resolve(options.staticRoot);
    const target = resolve(staticRoot, raw === '/' ? 'index.html' : raw.replace(/^\//, ''));
    if (!target.startsWith(staticRoot + sep) && target !== staticRoot)
      return reply.code(403).send({ error: '路径无效' });
    const stat = statSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile()) return reply.code(404).send({ error: '不存在' });
    const bytes = readFileSync(target);
    const etag = `"${createHash('sha1').update(bytes).digest('base64')}"`;
    if (request.headers['if-none-match'] === etag)
      return reply.code(304).header('etag', etag).send();
    return reply
      .header('content-type', MIME[extname(target)] ?? 'application/octet-stream')
      .header('etag', etag)
      .send(bytes);
  });

  return app;
}

function settingsPublicSafe(s: Settings) {
  return s.public();
}

function footprintLabel(name: string): string | undefined {
  switch (name) {
    case 'draw_image':
      return '画了一张画';
    case 'publish':
      return '发了一条朋友圈';
    case 'write_journal':
      return '写了一篇日记';
    case 'web_search':
      return '上网查了点东西';
    case 'open_page':
      return '读了一篇网页';
    case 'tieba_reply':
    case 'tieba_sign':
    case 'tieba_like':
      return '去贴吧逛了逛';
    case 'write_file':
      return '写了个文件';
    case 'remember':
      return '记住了点重要的事';
    default:
      return undefined;
  }
}
