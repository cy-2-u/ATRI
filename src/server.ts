import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, unlink } from 'node:fs/promises';
import { sniffMediaMime } from './body/wechat/media.js';
import { join } from 'node:path';
import QRCode from 'qrcode';
import type { AppConfig } from './config.js';
import { memorySalience, computeHeart } from './domain.js';
import { InboundUncertain, type LifeEngine } from './life.js';
import type { WechatBody } from './body/wechat-body.js';
import type { SandboxHand } from './environment/sandbox-hand.js';
import { TiebaBlocked, TiebaUnknown, type TiebaSense } from './environment/tieba.js';
import { Store } from './store.js';
import type { RuntimeSettings } from './settings.js';
import { listModels, probeModel } from './model-probe.js';
import { removeWorkIndexUnder } from './tools.js';
import type { ModelConfig } from './llm.js';
import type { Stickers } from './stickers.js';
import type { Wall } from './wall.js';
import type { WebDavBackup } from './webdav.js';
import type { RoutedModel } from './model-router.js';

const SESSION_MS = 12 * 60 * 60_000;
const BODY_LIMIT = 24_000;
const SANDBOX_BODY_LIMIT = 12 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return undefined; }
  }
  return undefined;
}

function boundedInteger(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

async function readJson(request: IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, '请求内容太大');
    chunks.push(buffer);
  }
  if (!size) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new HttpError(400, '请求内容不是有效 JSON'); }
}

export function requestAddress(request: IncomingMessage): string {
  const peer = request.socket.remoteAddress || 'unknown';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return peer;
  const forwarded = request.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',', 1)[0]?.trim();
  return first && first.length <= 100 ? first : peer;
}

function passwordMatches(expected: string, supplied: string): boolean {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(left, right);
}

function cookieHeader(sessionId: string, secure: boolean): string {
  return `life_session=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1_000}${secure ? '; Secure' : ''}`;
}
function clearCookieHeader(secure: boolean): string {
  return `life_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}
function secureHeaders(response: ServerResponse): void {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('cross-origin-resource-policy', 'same-origin');
  response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
}
function tiebaHttpError(error: unknown): HttpError {
  if (error instanceof TiebaBlocked) return new HttpError(503, '贴吧暂时触发风控熔断，请人工处理后再检查');
  if (error instanceof TiebaUnknown) return new HttpError(502, '贴吧动作结果未知，未自动重试');
  if (error instanceof TypeError) return new HttpError(400, error.message.slice(0, 160));
  return new HttpError(502, '贴吧请求没有完成');
}
function engineHttpError(error: unknown, fallback: string): HttpError {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('模型尚未配置') || message.startsWith('请先在系统')) return new HttpError(503, message);
  if (message === '消息不能为空') return new HttpError(400, message);
  return new HttpError(502, fallback);
}
function staticFile(path: string): { file: string; mime: string } | undefined {
  const files: Record<string, { file: string; mime: string }> = {
    '/': { file: 'index.html', mime: 'text/html; charset=utf-8' },
    '/app.css': { file: 'app.css', mime: 'text/css; charset=utf-8' },
    '/atri.webp': { file: 'atri.webp', mime: 'image/webp' },
    '/wall': { file: 'wall.html', mime: 'text/html; charset=utf-8' },
    '/wall.css': { file: 'wall.css', mime: 'text/css; charset=utf-8' },
    '/wall.js': { file: 'wall.js', mime: 'text/javascript; charset=utf-8' },
  };
  if (files[path]) return files[path];
  if (/^\/js\/[a-z]+\.js$/.test(path)) return { file: path.slice(1), mime: 'text/javascript; charset=utf-8' };
  return undefined;
}
function sandboxHttpError(error: unknown): HttpError {
  if (error instanceof TypeError || (error instanceof Error && /路径|文件|目录|只能|上限/.test(error.message)))
    return new HttpError(400, error.message.slice(0, 240));
  return new HttpError(503, '沙箱文件操作没有完成');
}

export interface AppServices {
  wechat?: Pick<WechatBody, 'status' | 'contacts' | 'login' | 'logout' | 'approve'>;
  sandbox?: Pick<SandboxHand, 'enabled' | 'isolationInfo' | 'status' | 'start' | 'stop' | 'usage' | 'list' | 'search' | 'read' | 'readFile' | 'write' | 'writeBytes' | 'mkdir' | 'delete'>;
  tieba?: Pick<TiebaSense, 'status' | 'setCredential' | 'clearCredential' | 'setEnabled' | 'setReplyEnabled' | 'check'>;
  settings?: RuntimeSettings;
  stickers?: Stickers;
  wall?: Wall;
  webdav?: WebDavBackup;
  model?: RoutedModel;
  vectors?: { status: () => { mode: string; model: string; vectorized: number; activeMemories: number; pending: number; lastError?: string } };
}

export function createApp(config: AppConfig, engine: LifeEngine, store: Store, services: AppServices = {}) {
  const sessions = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const settings = services.settings;
  const current = () => settings?.get() ?? {
    timeZone: config.timeZone,
    autonomousIntervalMs: config.autonomousIntervalMs,
    modelApiKey: config.modelApiKey,
    modelName: config.modelName,
    smsEndpoint: config.smsEndpoint,
    smsInboundToken: config.smsInboundToken,
    smsInboundSender: config.smsInboundSender,
    smsProvider: 'webhook' as const,
    tiebaDailyReplyLimit: 2,
    wakeTime: '08:00', sleepTime: '00:00', diaryTime: '23:30',
  };

  return createServer(async (request, response) => {
    secureHeaders(response);
    const now = Date.now();
    try {
      const host = request.headers.host || 'localhost';
      const url = new URL(request.url || '/', `http://${host}`);
      const path = url.pathname;
      const method = request.method || 'GET';
      if (method === 'GET' && path === '/health') { sendJson(response, 200, { ok: true }); return; }
      if (method === 'GET') {
        const file = staticFile(path);
        if (file) {
          const body = await readFile(join(config.publicDir, file.file));
          // 前端静态资源体量小且更新频繁，禁用启发式/内存缓存，保证刷新后立刻运行最新代码。
          response.writeHead(200, { 'content-type': file.mime, 'cache-control': 'no-store', 'content-length': body.length });
          response.end(body); return;
        }
      }
      if (method === 'GET' && path === '/api/session') {
        const sessionId = cookieValue(request.headers.cookie, 'life_session');
        const expiresAt = sessionId ? sessions.get(sessionId) : undefined;
        const authenticated = expiresAt !== undefined && expiresAt > now;
        if (sessionId && !authenticated) sessions.delete(sessionId);
        sendJson(response, 200, { authenticated, configured: Boolean(config.adminPassword) }); return;
      }
      if (method === 'POST' && path === '/api/login') {
        if (request.headers['x-life-request'] !== '1') throw new HttpError(403, '请求来源不允许');
        if (!config.adminPassword) throw new HttpError(503, '请先在服务环境设置 ADMIN_PASSWORD');
        const address = requestAddress(request);
        const attempt = loginAttempts.get(address);
        if (attempt && attempt.resetAt > now && attempt.count >= 8) throw new HttpError(429, '登录尝试过多，请稍后再试');
        const body = await readJson(request);
        const supplied = typeof body.password === 'string' ? body.password.slice(0, 1_024) : '';
        if (!passwordMatches(config.adminPassword, supplied)) {
          const currentAttempt = attempt && attempt.resetAt > now ? { count: attempt.count + 1, resetAt: attempt.resetAt } : { count: 1, resetAt: now + 10 * 60_000 };
          loginAttempts.set(address, currentAttempt);
          throw new HttpError(401, '密码不正确');
        }
        loginAttempts.delete(address);
        const sessionId = randomUUID();
        sessions.set(sessionId, now + SESSION_MS);
        response.setHeader('set-cookie', cookieHeader(sessionId, config.cookieSecure));
        sendJson(response, 200, { ok: true }); return;
      }
      if (method === 'POST' && path === '/api/sms/inbound') {
        const runtime = current();
        if (!runtime.smsInboundToken) throw new HttpError(404, '短信入站没有打开');
        const authorization = request.headers.authorization || '';
        const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
        if (!passwordMatches(runtime.smsInboundToken, supplied)) throw new HttpError(401, '短信入站凭证不正确');
        const body = await readJson(request);
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, 12_000) : '';
        const sender = typeof body.sender === 'string' ? body.sender.trim().slice(0, 200) : '';
        if (runtime.smsInboundSender && sender !== runtime.smsInboundSender) throw new HttpError(403, '短信发送方不允许');
        if (!text) throw new HttpError(400, '短信内容为空');
        const suppliedKey = typeof body.eventId === 'string' ? body.eventId.trim() : '';
        if (!suppliedKey || suppliedKey.length > 240 || !Number.isFinite(Number(body.receivedAt)))
          throw new HttpError(400, '短信入站必须提供稳定 eventId 和毫秒时间戳 receivedAt');
        const receivedAt = Number(body.receivedAt);
        if (Math.abs(receivedAt - now) > 24 * 3_600_000) throw new HttpError(400, '短信 receivedAt 不在允许的时间范围');
        const eventKey = suppliedKey;
        store.saveInboundWork({ eventKey: `sms:${eventKey}`, source: 'sms', text, media: [] });
        try {
          const result = await engine.chat(text, 'sms', [], eventKey);
          sendJson(response, 200, { ok: true, duplicate: result.duplicate === true, processing: result.processing === true, text: result.text });
        } catch (error) {
          if (error instanceof InboundUncertain) throw new HttpError(409, error.message);
          throw engineHttpError(error, '短信处理失败，可以使用同一 eventId 重试');
        }
        return;
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, '没有这个页面');
      const sessionId = cookieValue(request.headers.cookie, 'life_session');
      const expiresAt = sessionId ? sessions.get(sessionId) : undefined;
      if (!sessionId || expiresAt === undefined || expiresAt <= now) {
        if (sessionId) sessions.delete(sessionId);
        throw new HttpError(401, '需要重新登录');
      }
      sessions.set(sessionId, now + SESSION_MS);
      const isMutation = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
      if (isMutation && request.headers['x-life-request'] !== '1') throw new HttpError(403, '请求来源不允许');
      if (method === 'POST' && path === '/api/logout') {
        sessions.delete(sessionId);
        response.setHeader('set-cookie', clearCookieHeader(config.cookieSecure));
        sendJson(response, 200, { ok: true }); return;
      }

      if (method === 'GET' && path === '/api/settings') {
        if (!settings) throw new HttpError(503, '运行时配置尚未接入');
        sendJson(response, 200, {
          settings: settings.public(),
          deployment: {
            restartRequired: ['HOST', 'PORT', 'DATA_DIR', 'ADMIN_PASSWORD', 'COOKIE_SECURE'],
            sandboxProvisioned: true,
            sandboxMessage: 'Linux 镜像内置 bubblewrap 隔离；无需 Docker、宿主路径或第三方云。工作区与命令启停分开。',
            secretKeyConfigured: Boolean(config.settingsKey),
          },
        });
        return;
      }
      if (method === 'PUT' && path === '/api/settings') {
        if (!settings) throw new HttpError(503, '运行时配置尚未接入');
        try { settings.update(await readJson(request)); }
        catch (error) {
          if (error instanceof TypeError) throw new HttpError(400, error.message);
          if (error instanceof Error && /SETTINGS_KEY|ADMIN_PASSWORD|无法解密|配置数据损坏/.test(error.message)) throw new HttpError(503, error.message);
          throw error;
        }
        sendJson(response, 200, { ok: true, settings: settings.public(), applied: '下一轮模型、工具与后台生活立即使用新配置' });
        return;
      }
      if (method === 'GET' && path === '/api/llm-calls') {
        sendJson(response, 200, { calls: store.modelCalls(200), health: services.model?.status() }); return;
      }
      if (method === 'GET' && path === '/api/usage') {
        const days = boundedInteger(url.searchParams.get('days'), 7, 1, 90);
        sendJson(response, 200, { days: store.modelUsageDaily(now - days * 86_400_000, current().timeZone) }); return;
      }

      if (method === 'POST' && (path === '/api/settings/models' || path === '/api/settings/test-model')) {
        if (!settings) throw new HttpError(503, '运行时配置尚未接入');
        const body = await readJson(request);
        const saved = settings.get();
        const fallback = body.channel === 'fallback';
        const wantsModels = path.endsWith('/models');
        const normBase = (value: string) => value.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
        const baseUrl = normBase(typeof body.baseUrl === 'string' ? body.baseUrl : (fallback ? saved.fallbackBaseUrl || '' : saved.modelBaseUrl));
        if (!baseUrl || !/^https?:\/\/\S+/.test(baseUrl)) throw new HttpError(400, '模型地址无效');
        const sameBase = baseUrl === normBase(fallback ? saved.fallbackBaseUrl ?? '' : saved.modelBaseUrl);
        // 填好密钥就能拉取：地址与已保存的一致（忽略尾斜杠与 /chat/completions 后缀）时密钥框留空可沿用已保存密钥；
        // 拉模型列表本身不需要模型名称，只有“测试连接”才强制要求模型名（显式传空串尊重清空，不静默拿旧模型名去测）。
        const typedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        const apiKey = typedKey || (sameBase ? (fallback ? saved.fallbackApiKey : saved.modelApiKey) ?? '' : '');
        const model = (typeof body.model === 'string' ? body.model.trim() : (fallback ? saved.fallbackModelName : saved.modelName) ?? '').slice(0, 200);
        if (!apiKey) throw new HttpError(400, sameBase ? '请填写 API 密钥' : '地址已改变，请明确填写该服务对应的 API 密钥');
        if (!wantsModels && !model) throw new HttpError(400, '测试连接请先填写模型名称（可先点击拉取列表选择）');
        const rawEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined;
        // 备用模型生产请求不带 reasoning_effort（settings.fallbackModelConfig 无此字段），探测也不应回落主模型的推理强度误报备用不可用。
        const reasoningEffort = rawEffort !== undefined && ['low', 'medium', 'high'].includes(rawEffort)
          ? rawEffort
          : rawEffort === '' || fallback ? undefined : saved.reasoningEffort;
        const probe: ModelConfig = { baseUrl, apiKey, model, timeoutMs: fallback ? saved.fallbackTimeoutMs : saved.modelTimeoutMs, ...(reasoningEffort ? { reasoningEffort } : {}) };
        try {
          if (wantsModels) sendJson(response, 200, { models: await listModels(probe) });
          else sendJson(response, 200, { ok: true, ...(await probeModel(probe)) });
        } catch (error) {
          throw new HttpError(502, error instanceof Error ? error.message.slice(0, 240) : '模型检查没有完成');
        }
        return;
      }

      if (method === 'GET' && path === '/api/stickers') {
        sendJson(response, 200, { stickers: services.stickers?.list(true) ?? [] }); return;
      }
      if (method === 'POST' && path === '/api/stickers') {
        if (!services.stickers) throw new HttpError(503, '表情目录尚未接入');
        const body = await readJson(request, 5 * 1024 * 1024);
        if (typeof body.slug !== 'string' || typeof body.description !== 'string' || typeof body.base64 !== 'string' || !Array.isArray(body.tags)) throw new HttpError(400, '表情上传字段不完整');
        try { sendJson(response, 201, services.stickers.add({ slug: body.slug, description: body.description, tags: body.tags as string[], base64: body.base64, ...(typeof body.code === 'string' ? { code: body.code } : {}) })); }
        catch (error) { throw new HttpError(error instanceof TypeError ? 400 : 409, error instanceof Error ? error.message.slice(0, 240) : '表情没有保存'); }
        return;
      }
      if (/^\/api\/stickers\/[a-z0-9_-]{1,40}\/(?:enable|disable)$/.test(path) && method === 'POST') {
        if (!services.stickers) throw new HttpError(503, '表情目录尚未接入');
        const slash = path.lastIndexOf('/');
        const slug = path.slice('/api/stickers/'.length, slash);
        try { if (path.endsWith('/enable')) services.stickers.enable(slug); else services.stickers.disable(slug); sendJson(response, 200, { ok: true, stickers: services.stickers.list(true) }); }
        catch (error) { throw new HttpError(error instanceof TypeError ? 404 : 409, error instanceof Error ? error.message : '表情状态没有改变'); }
        return;
      }
      if (method === 'DELETE' && /^\/api\/stickers\/[a-z0-9_-]{1,40}$/.test(path)) {
        if (!services.stickers) throw new HttpError(503, '表情目录尚未接入');
        try { services.stickers.remove(path.slice('/api/stickers/'.length)); sendJson(response, 200, { ok: true }); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '表情没有删除'); }
        return;
      }
      if (method === 'GET' && /^\/api\/stickers\/[a-z0-9_-]{1,40}\/image$/.test(path)) {
        if (!services.stickers) throw new HttpError(503, '表情目录尚未接入');
        try {
          const bytes = services.stickers.bytes(path.slice('/api/stickers/'.length, -'/image'.length));
          response.writeHead(200, { 'content-type': sniffMediaMime(bytes) ?? 'application/octet-stream', 'cache-control': 'private, max-age=300', 'content-length': bytes.length }); response.end(bytes); return;
        } catch { throw new HttpError(404, '表情图片不存在'); }
      }
      if (method === 'GET' && path === '/api/webdav/status') { sendJson(response, 200, { backup: services.webdav?.status() ?? { configured: false, running: false } }); return; }
      if (method === 'POST' && path === '/api/webdav/backup') {
        if (!services.webdav) throw new HttpError(503, 'WebDAV 备份尚未接入');
        try { sendJson(response, 200, { ok: true, backup: await services.webdav.run() }); }
        catch (error) { throw new HttpError(409, error instanceof Error ? error.message.slice(0, 240) : '备份没有完成'); }
        return;
      }
      if (method === 'GET' && path === '/api/wall') {
        sendJson(response, 200, { notes: services.wall?.list() ?? [] }); return;
      }
      if (method === 'POST' && path === '/api/wall') {
        if (!services.wall) throw new HttpError(503, '朋友圈尚未接入');
        const body = await readJson(request, 8 * 1024 * 1024);
        const text = typeof body.text === 'string' ? body.text : '';
        try { sendJson(response, 201, { note: services.wall.post('him', text, typeof body.base64 === 'string' ? Buffer.from(body.base64, 'base64') : undefined) }); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '便签没有发布'); }
        return;
      }
      if (method === 'POST' && /^\/api\/wall\/[a-f0-9-]{4,36}\/(like|comment)$/i.test(path)) {
        if (!services.wall) throw new HttpError(503, '朋友圈尚未接入');
        const body = await readJson(request);
        const id = path.slice('/api/wall/'.length, path.lastIndexOf('/'));
        try {
          const note = path.endsWith('/like') ? services.wall.like(id, 'him', body.on !== false) : services.wall.comment(id, 'him', typeof body.text === 'string' ? body.text : '');
          sendJson(response, 200, { note }); return;
        } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '朋友圈回应没有保存'); }
      }
      if (method === 'GET' && /^\/api\/wall\/images\/[a-f0-9-]{36}\.(png|jpg|gif|webp)$/i.test(path)) {
        const bytes = services.wall?.imageBytes(path.slice('/api/wall/images/'.length));
        if (!bytes) throw new HttpError(404, '墙图片不存在或已过期');
        response.writeHead(200, { 'content-type': sniffMediaMime(bytes) ?? 'application/octet-stream', 'cache-control': 'private, max-age=300', 'content-length': bytes.length }); response.end(bytes); return;
      }

      if (method === 'GET' && path === '/api/state') {
        const state = store.readState();
        const runtime = current();
        const recentEvents = store.events(120);
        const heart = computeHeart({
          events: recentEvents,
          deliveries: store.deliveries({ limit: 80 }),
          lastContactAt: state.lastContactAt,
          closeness: state.closeness,
          connectionNeed: state.needs.connection,
          now,
        });
        sendJson(response, 200, {
          state, memoryCount: store.memoryCount(),
          forgottenCount: store.memoryCount(true),
          heart: { ...heart, feelings: state.feelings ?? { [state.mood.emotion]: { intensity: state.mood.intensity, reason: state.mood.reason, updatedAt: state.updatedAt } } },
          vectors: services.vectors?.status() ?? { mode: 'local', model: 'local:hash-ngram-512', vectorized: 0, activeMemories: store.memoryCount(), pending: store.memoryCount() },
          notes: {
            profile: store.setting<{ content?: string }>('memory:profile', {}).content ?? '',
            topics: store.setting<{ content?: string }>('memory:topics', {}).content ?? '',
          },
          unsaid: store.deliveries({ status: 'unsaid', limit: 10 }),
          usage24h: store.usageSince(now - 86_400_000), usageAll: store.usageSince(0),
          thoughts: store.pendingThoughts(100),
          recentLife: recentEvents.filter((event) => ['thought', 'diary', 'reminder', 'world_day', 'memory_saved', 'artwork', 'social'].includes(event.kind)),
          timeZone: runtime.timeZone, autonomousIntervalMs: runtime.autonomousIntervalMs,
          wakeTime: runtime.wakeTime, sleepTime: runtime.sleepTime, diaryTime: runtime.diaryTime,
          autonomousEnabled: settings?.get().autonomousEnabled ?? true,
          wechatConfigured: services.wechat?.status().status === '已连接', smsConfigured: runtime.smsProvider === 'timelynotify' ? Boolean(runtime.notifyUrl && runtime.notifyDeviceKey) : Boolean(runtime.smsEndpoint),
          deliveries: { recent: store.deliveries({ limit: 20 }), unresolved: store.unresolvedDeliveries(20) },
          issueCounts: { inbound: store.uncertainInboundWork().length, thoughts: store.unresolvedThoughts().length, deliveries: store.unresolvedDeliveries(500).length },
          sandbox: services.sandbox ? { enabled: services.sandbox.enabled, command: services.sandbox.status(), isolation: services.sandbox.isolationInfo(), usage: services.sandbox.usage() }
            : { enabled: false, command: { state: 'unsupported' }, isolation: { level: 'none', note: '沙箱身体尚未接入', network: '未知' }, usage: { files: 0, bytes: 0 } },
          modelConfigured: Boolean(runtime.modelApiKey && runtime.modelName),
        });
        return;
      }

      if (method === 'GET' && path === '/api/wechat/status') {
        const status = services.wechat?.status() ?? { status: '未接入', doorClosed: false };
        if (!status.qr) { sendJson(response, 200, status); return; }
        try { sendJson(response, 200, { ...status, qr: undefined, qrData: await QRCode.toDataURL(status.qr, { margin: 1, width: 220 }) }); }
        catch { sendJson(response, 200, { ...status, qr: undefined, error: '二维码生成失败' }); }
        return;
      }
      if (method === 'GET' && path === '/api/wechat/contacts') { sendJson(response, 200, { contacts: services.wechat?.contacts() ?? [] }); return; }
      if (method === 'POST' && path === '/api/wechat/login') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        services.wechat.login(); sendJson(response, 202, { ok: true, status: services.wechat.status() }); return;
      }
      if (method === 'POST' && path === '/api/wechat/logout') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        await services.wechat.logout(); sendJson(response, 200, { ok: true }); return;
      }
      if (method === 'POST' && path === '/api/wechat/approve') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        const body = await readJson(request);
        if (typeof body.address !== 'string' || !body.address.trim()) throw new HttpError(400, '联系人地址无效');
        services.wechat.approve(body.address.trim().slice(0, 300)); sendJson(response, 200, { ok: true }); return;
      }
      if (method === 'GET' && path === '/api/tieba/status') {
        sendJson(response, 200, services.tieba?.status() ?? { configured: false, enabled: false, replyEnabled: false, status: 'not_configured', blockedUntil: 0, checkedAt: 0 }); return;
      }
      if (method === 'POST' && path === '/api/tieba/credential') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const body = await readJson(request);
        if (typeof body.cookie !== 'string' || !body.cookie.trim()) throw new HttpError(400, '贴吧登录态不能为空');
        try { sendJson(response, 200, { ok: true, status: services.tieba.setCredential(body.cookie) }); } catch (error) { throw tiebaHttpError(error); } return;
      }
      if (method === 'DELETE' && path === '/api/tieba/credential') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        services.tieba.clearCredential(); sendJson(response, 200, { ok: true, status: services.tieba.status() }); return;
      }
      if (method === 'POST' && path === '/api/tieba/check') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        try { sendJson(response, 200, { ok: true, status: await services.tieba.check() }); } catch (error) { throw tiebaHttpError(error); } return;
      }
      if (method === 'POST' && path === '/api/tieba/settings') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const body = await readJson(request);
        const hasEnabled = typeof body.enabled === 'boolean';
        const hasReplyEnabled = typeof body.replyEnabled === 'boolean';
        const hasLimit = typeof body.dailyReplyLimit === 'number' || (typeof body.dailyReplyLimit === 'string' && body.dailyReplyLimit.trim() !== '');
        if (!hasEnabled && !hasReplyEnabled && !hasLimit) throw new HttpError(400, '贴吧设置内容为空');
        if (hasLimit) {
          if (!settings) throw new HttpError(503, '运行设置服务尚未接入');
          try { settings.update({ tiebaDailyReplyLimit: Number(body.dailyReplyLimit) }); }
          catch (error) { if (error instanceof TypeError) throw new HttpError(400, error.message); throw error; }
        }
        let status = services.tieba.status();
        if (hasEnabled) status = services.tieba.setEnabled(body.enabled as boolean);
        if (hasReplyEnabled) status = services.tieba.setReplyEnabled(body.replyEnabled as boolean);
        status = services.tieba.status();
        sendJson(response, 200, { ok: true, status }); return;
      }
      if (method === 'GET' && path === '/api/backup') {
        const backup = store.backup();
        try {
          const body = await readFile(backup);
          response.writeHead(200, {
            'content-type': 'application/vnd.sqlite3', 'cache-control': 'no-store', 'content-length': body.length,
            'content-disposition': `attachment; filename="little-life-${new Date(now).toISOString().slice(0, 10)}.sqlite"`,
          });
          response.end(body); return;
        } finally { store.removeBackup(backup); }
      }
      if (method === 'GET' && path === '/api/events') { sendJson(response, 200, { events: store.events(200), conversation: store.conversationEvents(300), deliveries: store.deliveries({ limit: 500 }) }); return; }
      if (method === 'GET' && path === '/api/thoughts') { sendJson(response, 200, { thoughts: store.pendingThoughts(100), unresolved: store.unresolvedThoughts(100) }); return; }
      if (method === 'POST' && /^\/api\/thoughts\/[a-f0-9-]{36}\/resolve$/i.test(path)) {
        const id = path.slice('/api/thoughts/'.length, -'/resolve'.length);
        const body = await readJson(request);
        const action = body.action === 'retry' ? 'retry' : body.action === 'done' ? 'done' : undefined;
        if (!action) throw new HttpError(400, '只能人工确认已完成，或明确重新处理');
        if (!store.resolveThought(id, action, now)) throw new HttpError(409, '这件心事不在待核对状态');
        sendJson(response, 200, { ok: true, action }); return;
      }
      if (method === 'GET' && path === '/api/inbound/issues') {
        sendJson(response, 200, { inbound: store.uncertainInboundWork(), thoughts: store.unresolvedThoughts() }); return;
      }
      if (method === 'POST' && path === '/api/inbound/resolve') {
        const body = await readJson(request);
        const eventKey = typeof body.eventKey === 'string' ? body.eventKey.trim() : '';
        if (!/^(?:wechat|sms):[^\r\n]{1,230}$/.test(eventKey)) throw new HttpError(400, '入站编号无效');
        const action = body.action === 'retry' ? 'retry' : body.action === 'done' ? 'done' : undefined;
        if (!action) throw new HttpError(400, '只能人工确认已处理，或明确重新处理');
        const changed = action === 'done'
          ? store.acknowledgeInbound(eventKey, '人工核对：不再自动处理这条入站', now)
          : store.retryInbound(eventKey, now);
        if (!changed) throw new HttpError(409, '这条入站不在可核对的待处理状态');
        sendJson(response, 200, { ok: true, action }); return;
      }
      if (method === 'DELETE' && path.startsWith('/api/thoughts/')) {
        const id = path.slice('/api/thoughts/'.length);
        if (!/^[a-f0-9-]{36}$/i.test(id) || !store.cancelThought(id, now)) throw new HttpError(404, '这件心事已经不在了');
        store.appendEvent('reminder_cancelled', id, now);
        sendJson(response, 200, { ok: true }); return;
      }
      if (path.startsWith('/api/sandbox/')) {
        const sandbox = services.sandbox;
        if (!sandbox?.enabled) throw new HttpError(503, '工作区未启用');
        try {
          if (method === 'POST' && path === '/api/sandbox/start') { await sandbox.start(); sendJson(response, 200, { status: sandbox.status() }); return; }
          if (method === 'POST' && path === '/api/sandbox/stop') { await sandbox.stop(); sendJson(response, 200, { status: sandbox.status() }); return; }
          if (method === 'GET' && path === '/api/sandbox/files') { sendJson(response, 200, await sandbox.list(url.searchParams.get('path') || '.')); return; }
          if (method === 'GET' && path === '/api/sandbox/search') { sendJson(response, 200, sandbox.search(url.searchParams.get('q') || '', url.searchParams.get('path') || '.')); return; }
          if (method === 'GET' && path === '/api/sandbox/file') {
            const pathValue = url.searchParams.get('path') || '';
            if (!pathValue) throw new HttpError(400, '缺文件路径');
            const result = await sandbox.read(pathValue); sendJson(response, 200, { ...result, truncated: false }); return;
          }
          if (method === 'GET' && path === '/api/sandbox/raw') {
            const pathValue = url.searchParams.get('path') || '';
            if (!pathValue) throw new HttpError(400, '缺文件路径');
            const result = await sandbox.readFile(pathValue, 32 * 1024 * 1024);
            const extension = result.path.split('.').pop()?.toLowerCase();
            const mime = extension === 'png' ? 'image/png' : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'gif' ? 'image/gif' : extension === 'webp' ? 'image/webp' : 'application/octet-stream';
            response.writeHead(200, { 'content-type': mime, 'cache-control': 'private, no-store', 'content-length': result.bytes.length, ...(url.searchParams.has('download') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.path.split('/').pop() || 'file')}` } : {}) });
            response.end(result.bytes); return;
          }
          if (method === 'PUT' && path === '/api/sandbox/file') {
            const body = await readJson(request, SANDBOX_BODY_LIMIT);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺文件路径');
            sendJson(response, 200, typeof body.base64 === 'string' ? await sandbox.writeBytes(body.path, Buffer.from(body.base64, 'base64')) : await sandbox.write(body.path, typeof body.content === 'string' ? body.content : '')); return;
          }
          if (method === 'POST' && path === '/api/sandbox/mkdir') {
            const body = await readJson(request);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺目录路径');
            sendJson(response, 200, sandbox.mkdir(body.path)); return;
          }
          if (method === 'POST' && path === '/api/sandbox/delete') {
            const body = await readJson(request);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺文件路径');
            const result = await sandbox.delete(body.path, body.recursive === true);
            removeWorkIndexUnder(store, result.path);
            sendJson(response, 200, result); return;
          }
        } catch (error) { if (error instanceof HttpError) throw error; throw sandboxHttpError(error); }
      }
      if (method === 'POST' && path.startsWith('/api/deliveries/') && path.endsWith('/resolve')) {
        const id = path.slice('/api/deliveries/'.length, -'/resolve'.length);
        if (!/^[a-f0-9-]{8,80}$/i.test(id)) throw new HttpError(400, '投递编号无效');
        const body = await readJson(request);
        const status = body.status === 'sent' || body.status === 'failed' || body.status === 'unsaid' ? body.status : undefined;
        if (!status) throw new HttpError(400, '人工确认状态无效');
        if (!store.delivery(id)) throw new HttpError(404, '投递记录不存在');
        const record = store.resolveDelivery(id, status, `人工确认：${status}`, now);
        store.appendEvent('delivery_manual_resolved', JSON.stringify({ id: record.id, status: record.status }), now);
        sendJson(response, 200, { ok: true, delivery: record }); return;
      }
      if (method === 'GET' && path === '/api/deliveries') {
        const rawChannel = url.searchParams.get('channel');
        const channel = rawChannel === 'wechat' || rawChannel === 'sms' ? rawChannel : undefined;
        sendJson(response, 200, { deliveries: store.deliveries({ channel, limit: 100 }), unresolved: store.unresolvedDeliveries(100) }); return;
      }
      if (method === 'GET' && path === '/api/memories') {
        sendJson(response, 200, { memories: store.memories({ limit: 200 }).map((memory) => ({ ...memory, score: memorySalience(memory, now) })) }); return;
      }
      if (method === 'DELETE' && path.startsWith('/api/memories/')) {
        const id = path.slice('/api/memories/'.length);
        if (!/^[a-z0-9-]{1,36}$/i.test(id)) throw new HttpError(400, '记忆编号无效');
        if (!store.deleteMemory(id)) throw new HttpError(404, '这条记忆已经不在了');
        store.appendEvent('memory_deleted', id, now); sendJson(response, 200, { ok: true }); return;
      }
      if (method === 'GET' && path === '/api/works') {
        const candidates = store.artworks(200, (url.searchParams.get('q') ?? '').slice(0, 100));
        const alive: typeof candidates = [];
        for (const work of candidates) {
          if (!/^[a-f0-9-]+\.(svg|png|jpe?g|gif|webp)$/i.test(work.fileName)) continue;
          try { await readFile(join(config.artworkDir, work.fileName)); alive.push(work); } catch { /* 磁盘文件已删的不展示 404 缩略图 */ }
        }
        sendJson(response, 200, { artworks: alive }); return;
      }
      if (method === 'DELETE' && path.startsWith('/api/works/')) {
        const id = path.slice('/api/works/'.length);
        if (!/^[a-f0-9-]{36}$/i.test(id)) throw new HttpError(400, '作品编号无效');
        const work = store.artwork(id);
        if (!work || !/^[a-f0-9-]+\.(svg|png|jpe?g|gif|webp)$/i.test(work.fileName)) throw new HttpError(404, '作品不存在');
        try { await unlink(join(config.artworkDir, work.fileName)); }
        catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
        if (!store.deleteArtwork(id)) throw new HttpError(409, '作品文件已删除，但数据库记录发生变化');
        store.appendEvent('artwork_deleted', id, now);
        sendJson(response, 200, { ok: true }); return;
      }
      if (method === 'GET' && path.startsWith('/api/works/')) {
        const id = path.slice('/api/works/'.length);
        if (!/^[a-f0-9-]{36}$/i.test(id)) throw new HttpError(400, '作品编号无效');
        const work = store.artwork(id);
        if (!work || !/^[a-f0-9-]+\.(svg|png|jpe?g|gif|webp)$/i.test(work.fileName)) throw new HttpError(404, '作品不存在');
        let body: Buffer;
        try { body = await readFile(join(config.artworkDir, work.fileName)); }
        catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') throw new HttpError(404, '作品文件不存在'); throw error; }
        response.writeHead(200, { 'content-type': work.mime, 'cache-control': 'private, max-age=300', 'content-length': body.length }); response.end(body); return;
      }
      throw new HttpError(404, '没有这个接口');
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : '服务暂时无法处理请求';
      sendJson(response, status, { error: message });
    }
  });
}
