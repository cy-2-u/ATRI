import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import QRCode from 'qrcode';
import type { AppConfig } from './config.js';
import { memorySalience } from './domain.js';
import type { LifeEngine } from './life.js';
import type { WechatBody } from './body/wechat-body.js';
import type { SandboxHand } from './environment/sandbox-hand.js';
import { TiebaBlocked, TiebaUnknown, type TiebaSense } from './environment/tieba.js';
import type { ToolHost } from './tools.js';
import { Store } from './store.js';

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
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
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
  } catch {
    throw new HttpError(400, '请求内容不是有效 JSON');
  }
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
  if (error instanceof TiebaBlocked)
    return new HttpError(503, '贴吧暂时触发风控熔断，请人工处理后再检查');
  if (error instanceof TiebaUnknown)
    return new HttpError(502, '贴吧动作结果未知，未自动重试');
  if (error instanceof TypeError)
    return new HttpError(400, error.message.slice(0, 160));
  return new HttpError(502, '贴吧请求没有完成');
}

function engineHttpError(error: unknown, fallback: string): HttpError {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('模型尚未配置')) return new HttpError(503, message);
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
  sandbox?: Pick<SandboxHand, 'enabled' | 'isolationInfo' | 'usage' | 'list' | 'read' | 'readFile' | 'write' | 'writeBytes' | 'mkdir' | 'delete'>;
  tieba?: Pick<TiebaSense, 'status' | 'setCredential' | 'clearCredential' | 'setEnabled' | 'setReplyEnabled' | 'check' | 'browse' | 'read' | 'notices'>;
  tools?: Pick<ToolHost, 'execute'>;
}

export function createApp(
  config: AppConfig,
  engine: LifeEngine,
  store: Store,
  services: AppServices = {},
) {
  const sessions = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  return createServer(async (request, response) => {
    secureHeaders(response);
    const now = Date.now();
    try {
      const host = request.headers.host || 'localhost';
      const url = new URL(request.url || '/', `http://${host}`);
      const path = url.pathname;
      const method = request.method || 'GET';

      if (method === 'GET' && path === '/health') {
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'GET') {
        const file = staticFile(path);
        if (file) {
          const body = await readFile(join(config.publicDir, file.file));
          response.writeHead(200, {
            'content-type': file.mime,
            'cache-control': 'no-cache',
            'content-length': body.length,
          });
          response.end(body);
          return;
        }
      }

      if (method === 'GET' && path === '/api/session') {
        const sessionId = cookieValue(request.headers.cookie, 'life_session');
        const expiresAt = sessionId ? sessions.get(sessionId) : undefined;
        const authenticated = expiresAt !== undefined && expiresAt > now;
        if (sessionId && !authenticated) sessions.delete(sessionId);
        sendJson(response, 200, { authenticated, configured: Boolean(config.adminPassword) });
        return;
      }

      if (method === 'POST' && path === '/api/login') {
        if (request.headers['x-life-request'] !== '1') throw new HttpError(403, '请求来源不允许');
        if (!config.adminPassword) throw new HttpError(503, '请先在服务环境设置 ADMIN_PASSWORD');
        const address = requestAddress(request);
        const attempt = loginAttempts.get(address);
        if (attempt && attempt.resetAt > now && attempt.count >= 8) {
          throw new HttpError(429, '登录尝试过多，请稍后再试');
        }
        const body = await readJson(request);
        const supplied = typeof body.password === 'string' ? body.password.slice(0, 1_024) : '';
        if (!passwordMatches(config.adminPassword, supplied)) {
          const current = attempt && attempt.resetAt > now
            ? { count: attempt.count + 1, resetAt: attempt.resetAt }
            : { count: 1, resetAt: now + 10 * 60_000 };
          loginAttempts.set(address, current);
          throw new HttpError(401, '密码不正确');
        }
        loginAttempts.delete(address);
        const sessionId = randomUUID();
        sessions.set(sessionId, now + SESSION_MS);
        response.setHeader('set-cookie', cookieHeader(sessionId, config.cookieSecure));
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/api/sms/inbound') {
        if (!config.smsInboundToken) throw new HttpError(404, '短信入站没有打开');
        const authorization = request.headers.authorization || '';
        const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
        if (!passwordMatches(config.smsInboundToken, supplied)) throw new HttpError(401, '短信入站凭证不正确');
        const body = await readJson(request);
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, 2_000) : '';
        const sender = typeof body.sender === 'string' ? body.sender.trim().slice(0, 200) : '';
        if (config.smsInboundSender && sender !== config.smsInboundSender) throw new HttpError(403, '短信发送方不允许');
        if (!text) throw new HttpError(400, '短信内容为空');
        const suppliedKey = typeof body.eventId === 'string' ? body.eventId.trim().slice(0, 240) : '';
        const eventKey = suppliedKey || createHash('sha256').update(`${sender}\n${text}\n${request.headers['x-event-id'] || ''}`).digest('hex');
        if (!store.recordInboundKey(`sms:${eventKey}`, now)) {
          sendJson(response, 200, { ok: true, duplicate: true });
          return;
        }
        try {
          const result = await engine.chat(text, 'sms');
          sendJson(response, 200, { ok: true, duplicate: false, text: result.text });
        } catch (error) {
          throw engineHttpError(error, '短信处理失败');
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
      if (isMutation && request.headers['x-life-request'] !== '1') {
        throw new HttpError(403, '请求来源不允许');
      }

      if (method === 'POST' && path === '/api/logout') {
        sessions.delete(sessionId);
        response.setHeader('set-cookie', clearCookieHeader(config.cookieSecure));
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'GET' && path === '/api/state') {
        const state = store.readState();
        const memories = store.memories({ limit: 500 });
        sendJson(response, 200, {
          state,
          memoryCount: memories.length,
          forgottenCount: store.memories({ includeForgotten: true, limit: 500 })
            .filter((memory) => memory.forgottenAt !== null).length,
          usage24h: store.usageSince(now - 86_400_000),
          usageAll: store.usageSince(0),
          artworks: store.artworks(Number.MAX_SAFE_INTEGER),
          thoughts: [
            ...store.pendingThoughts(100),
            ...Object.entries(store.settings('migration:untimedThought:')).flatMap(([key, value]) => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
              const thought = value as { thought?: unknown; createdAt?: unknown; resolvedAt?: unknown };
              if (thought.resolvedAt || typeof thought.thought !== 'string') return [];
              return [{
                id: key.slice('migration:untimedThought:'.length),
                thought: thought.thought,
                createdAt: typeof thought.createdAt === 'number' ? thought.createdAt : 0,
                legacy: true,
              }];
            }),
          ],
          recentLife: store.events(80).filter((event) => ['thought', 'reminder', 'world_day', 'memory_saved', 'artwork'].includes(event.kind)),
          persona: store.setting<string>('migration:persona', ''),
          timeZone: config.timeZone,
          autonomousIntervalMs: config.autonomousIntervalMs,
          wechatConfigured: Boolean(services.wechat),
          smsConfigured: Boolean(config.smsEndpoint),
          deliveries: {
            recent: store.deliveries({ limit: 20 }),
            unresolved: store.unresolvedDeliveries(20),
          },
          sandbox: services.sandbox
            ? {
                enabled: services.sandbox.enabled,
                isolation: services.sandbox.isolationInfo(),
                usage: services.sandbox.usage(),
              }
            : {
                enabled: false,
                isolation: { level: 'none', note: '沙箱身体尚未接入', network: '未知' },
                usage: { files: 0, bytes: 0 },
              },
          modelConfigured: Boolean(config.modelApiKey && config.modelName),
        });
        return;
      }

      if (method === 'GET' && path === '/api/wechat/status') {
        const status = services.wechat?.status() ?? { status: '未接入', doorClosed: false };
        if (!status.qr) {
          sendJson(response, 200, status);
          return;
        }
        try {
          sendJson(response, 200, { ...status, qr: undefined, qrData: await QRCode.toDataURL(status.qr, { margin: 1, width: 220 }) });
        } catch {
          sendJson(response, 200, { ...status, qr: undefined, error: '二维码生成失败' });
        }
        return;
      }

      if (method === 'GET' && path === '/api/wechat/contacts') {
        sendJson(response, 200, { contacts: services.wechat?.contacts() ?? [] });
        return;
      }

      if (method === 'POST' && path === '/api/wechat/login') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        services.wechat.login();
        sendJson(response, 202, { ok: true, status: services.wechat.status() });
        return;
      }

      if (method === 'POST' && path === '/api/wechat/logout') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        await services.wechat.logout();
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/api/wechat/approve') {
        if (!services.wechat) throw new HttpError(503, '微信身体尚未接入');
        const body = await readJson(request);
        if (typeof body.address !== 'string' || !body.address.trim()) throw new HttpError(400, '联系人地址无效');
        services.wechat.approve(body.address.trim().slice(0, 300));
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'GET' && path === '/api/tieba/status') {
        sendJson(response, 200, services.tieba?.status() ?? {
          configured: false,
          enabled: false,
          replyEnabled: false,
          status: 'not_configured',
          blockedUntil: 0,
          checkedAt: 0,
        });
        return;
      }

      if (method === 'POST' && path === '/api/tieba/credential') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const body = await readJson(request);
        if (typeof body.cookie !== 'string' || !body.cookie.trim()) throw new HttpError(400, '贴吧登录态不能为空');
        try {
          const status = services.tieba.setCredential(body.cookie);
          sendJson(response, 200, { ok: true, status });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'DELETE' && path === '/api/tieba/credential') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        services.tieba.clearCredential();
        sendJson(response, 200, { ok: true, status: services.tieba.status() });
        return;
      }

      if (method === 'POST' && path === '/api/tieba/check') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        try {
          sendJson(response, 200, { ok: true, status: await services.tieba.check() });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'POST' && path === '/api/tieba/settings') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const body = await readJson(request);
        const hasEnabled = typeof body.enabled === 'boolean';
        const hasReplyEnabled = typeof body.replyEnabled === 'boolean';
        if (!hasEnabled && !hasReplyEnabled) throw new HttpError(400, '贴吧设置内容为空');
        let status = services.tieba.status();
        if (hasEnabled) status = services.tieba.setEnabled(body.enabled as boolean);
        if (hasReplyEnabled) status = services.tieba.setReplyEnabled(body.replyEnabled as boolean);
        sendJson(response, 200, { ok: true, status });
        return;
      }

      if (method === 'GET' && path === '/api/tieba/browse') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const forum = url.searchParams.get('forum')?.trim() || '';
        if (!forum) throw new HttpError(400, '缺少吧名');
        try {
          sendJson(response, 200, { forum, threads: await services.tieba.browse(forum.slice(0, 80)) });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'GET' && path === '/api/tieba/read') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        const tid = url.searchParams.get('tid')?.trim() || '';
        const rawLimit = url.searchParams.get('limit');
        if (rawLimit !== null && !/^\d+$/.test(rawLimit.trim())) throw new HttpError(400, '楼层数量无效');
        const limit = boundedInteger(rawLimit, 12, 4, 30);
        if (!tid) throw new HttpError(400, '缺少帖子编号');
        try {
          sendJson(response, 200, { tid, floors: await services.tieba.read(tid.slice(0, 32), limit) });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'GET' && path === '/api/tieba/notices') {
        if (!services.tieba) throw new HttpError(503, '贴吧身体尚未接入');
        try {
          sendJson(response, 200, { notices: await services.tieba.notices() });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'POST' && path === '/api/tieba/action') {
        if (!services.tools) throw new HttpError(503, '贴吧工具尚未接入');
        const body = await readJson(request);
        const name = body.action === 'reply' || body.action === 'like' || body.action === 'sign' ? `tieba_${body.action}` : '';
        if (!name) throw new HttpError(400, '贴吧动作无效');
        const args = { ...body };
        delete args.action;
        try {
          const result = await services.tools.execute(name, JSON.stringify(args));
          sendJson(response, 200, { ok: true, text: result.text });
        } catch (error) {
          throw tiebaHttpError(error);
        }
        return;
      }

      if (method === 'GET' && path === '/api/events') {
        sendJson(response, 200, { events: store.events(200) });
        return;
      }

      if (method === 'GET' && path === '/api/thoughts') {
        const scheduled = store.pendingThoughts(100);
        const legacy = Object.entries(store.settings('migration:untimedThought:')).flatMap(([key, value]) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
          const thought = value as { thought?: unknown; createdAt?: unknown; resolvedAt?: unknown };
          if (thought.resolvedAt || typeof thought.thought !== 'string') return [];
          return [{ id: key.slice('migration:untimedThought:'.length), thought: thought.thought, createdAt: typeof thought.createdAt === 'number' ? thought.createdAt : 0, legacy: true }];
        });
        sendJson(response, 200, { thoughts: [...scheduled, ...legacy] });
        return;
      }

      if (path.startsWith('/api/sandbox/')) {
        const sandbox = services.sandbox;
        if (!sandbox?.enabled) throw new HttpError(503, '沙箱未启用');
        try {
          if (method === 'GET' && path === '/api/sandbox/files') {
            sendJson(response, 200, await sandbox.list(url.searchParams.get('path') || '.'));
            return;
          }
          if (method === 'GET' && path === '/api/sandbox/file') {
            const pathValue = url.searchParams.get('path') || '';
            if (!pathValue) throw new HttpError(400, '缺文件路径');
            const result = await sandbox.read(pathValue);
            sendJson(response, 200, { ...result, truncated: result.content.length >= 2 * 1024 * 1024 });
            return;
          }
          if (method === 'GET' && path === '/api/sandbox/raw') {
            const pathValue = url.searchParams.get('path') || '';
            if (!pathValue) throw new HttpError(400, '缺文件路径');
            const result = await sandbox.readFile(pathValue, 32 * 1024 * 1024);
            const extension = result.path.split('.').pop()?.toLowerCase();
            const mime = extension === 'png' ? 'image/png' : extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg'
              : extension === 'gif' ? 'image/gif' : extension === 'webp' ? 'image/webp' : 'application/octet-stream';
            response.writeHead(200, {
              'content-type': mime,
              'cache-control': 'private, no-store',
              'content-length': result.bytes.length,
              ...(url.searchParams.has('download') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.path.split('/').pop() || 'file')}` } : {}),
            });
            response.end(result.bytes);
            return;
          }
          if (method === 'PUT' && path === '/api/sandbox/file') {
            const body = await readJson(request, SANDBOX_BODY_LIMIT);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺文件路径');
            const result = typeof body.base64 === 'string'
              ? await sandbox.writeBytes(body.path, Buffer.from(body.base64, 'base64'))
              : await sandbox.write(body.path, typeof body.content === 'string' ? body.content : '');
            sendJson(response, 200, result);
            return;
          }
          if (method === 'POST' && path === '/api/sandbox/mkdir') {
            const body = await readJson(request);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺目录路径');
            sendJson(response, 200, sandbox.mkdir(body.path));
            return;
          }
          if (method === 'POST' && path === '/api/sandbox/delete') {
            const body = await readJson(request);
            if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺文件路径');
            sendJson(response, 200, await sandbox.delete(body.path, body.recursive === true));
            return;
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw sandboxHttpError(error);
        }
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
        sendJson(response, 200, { ok: true, delivery: record });
        return;
      }

      if (method === 'GET' && path === '/api/deliveries') {
        const rawChannel = url.searchParams.get('channel');
        const channel = rawChannel === 'wechat' || rawChannel === 'sms' ? rawChannel : undefined;
        sendJson(response, 200, {
          deliveries: store.deliveries({ channel, limit: 100 }),
          unresolved: store.unresolvedDeliveries(100),
        });
        return;
      }

      if (method === 'GET' && path === '/api/memories') {
        const memories = store.memories({ limit: 200 }).map((memory) => ({
          ...memory,
          score: memorySalience(memory, now),
        }));
        sendJson(response, 200, { memories });
        return;
      }

      if (method === 'DELETE' && path.startsWith('/api/memories/')) {
        const id = path.slice('/api/memories/'.length);
        if (!/^[a-z0-9-]{1,36}$/i.test(id)) throw new HttpError(400, '记忆编号无效');
        if (!store.deleteMemory(id)) throw new HttpError(404, '这条记忆已经不在了');
        store.appendEvent('memory_deleted', id, now);
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/api/chat') {
        const body = await readJson(request);
        if (typeof body.text !== 'string') throw new HttpError(400, '消息内容无效');
        try {
          const result = await engine.chat(body.text);
          sendJson(response, 200, result);
        } catch (error) {
          throw engineHttpError(error, '消息处理失败');
        }
        return;
      }

      if (method === 'POST' && path === '/api/think') {
        try {
          const result = await engine.thinkNow();
          sendJson(response, 200, result);
        } catch (error) {
          throw engineHttpError(error, '思考没有完成');
        }
        return;
      }

      if (method === 'GET' && path.startsWith('/api/works/')) {
        const id = path.slice('/api/works/'.length);
        if (!/^[a-f0-9-]{36}$/i.test(id)) throw new HttpError(400, '作品编号无效');
        const work = store.artwork(id);
        if (!work || !/^[a-f0-9-]+\.(svg|png|jpe?g|gif|webp)$/i.test(work.fileName)) throw new HttpError(404, '作品不存在');
        let body: Buffer;
        try {
          body = await readFile(join(config.workDir, work.fileName));
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
            throw new HttpError(404, '作品文件不存在');
          }
          throw error;
        }
        response.writeHead(200, {
          'content-type': work.mime,
          'cache-control': 'private, max-age=300',
          'content-length': body.length,
        });
        response.end(body);
        return;
      }

      throw new HttpError(404, '没有这个接口');
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : '服务暂时无法处理请求';
      sendJson(response, status, { error: message });
    }
  });
}
