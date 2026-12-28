import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { ModelGateway } from '../src/llm/gateway.js';
import { Wall } from '../src/media/wall.js';
import { Stickers } from '../src/media/stickers.js';
import { WorldSim } from '../src/life/world.js';
import { createServer } from '../src/server/index.js';
import type { WechatBridge } from '../src/external/wechat/bridge.js';
import type { LifeRuntime } from '../src/life/runtime.js';

const ROOT = resolve(import.meta.dirname, '..');
const PASSWORD = 'test-password-123456';

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'atri-srv-test-'));
  const store = new Store(join(dir, 'atri.db'));
  store.setSetting('config', {
    primary: {
      format: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'saved-secret-key',
      model: 'm1',
      vision: true,
      timeoutMs: 45000,
      maxTokens: 8192,
      inputTokens: 256000,
    },
    heartbeat: true,
    timezone: 'Asia/Shanghai',
  });
  const settings = new Settings(store, '默认人设');
  const gateway = new ModelGateway(
    () => settings.routes(),
    async () => {
      throw new Error('no network in server test');
    },
  );
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store);
  const bridge = {
    status: () => ({ status: '未登录', doorClosed: false }),
    contacts: () => [],
    qrData: undefined,
    doorClosed: false,
  } as unknown as WechatBridge;
  const runtime = {
    notifyScheduled() {},
  } as unknown as LifeRuntime;
  const app = createServer({
    store,
    settings,
    gateway,
    bridge,
    stickers,
    wall,
    world,
    runtime,
    password: PASSWORD,
    root: ROOT,
    dataDir: dir,
    staticRoot: join(ROOT, 'public'),
    onError: () => {},
  });
  return {
    app,
    settings,
    async cleanup() {
      await app.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function login(app: ReturnType<typeof makeApp>['app']) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: PASSWORD },
  });
  assert.equal(res.statusCode, 200);
  const setCookie = res.headers['set-cookie'];
  const cookie = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
  return cookie.split(';')[0]!;
}

test('服务端：未登录全部管理 API 401、错误密码拒绝、登录后 cookie 可访问核心面板接口', async (t) => {
  const h = makeApp();
  t.after(() => h.cleanup());
  const { app } = h;

  const health = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(health.statusCode, 200);

  for (const url of [
    '/api/config',
    '/api/status',
    '/api/events',
    '/api/llm-calls',
    '/api/memories',
    '/api/wall',
  ]) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 401, `${url} 应 401`);
  }

  const bad = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'wrong-password' },
  });
  assert.equal(bad.statusCode, 401);

  const cookie = await login(app);
  const cfg = await app.inject({ method: 'GET', url: '/api/config', headers: { cookie } });
  assert.equal(cfg.statusCode, 200);
  assert.ok(!cfg.body.includes('saved-secret-key'), '公开配置绝不能回显 apiKey 原文');
  assert.equal(JSON.parse(cfg.body).primary.hasApiKey, true);

  const st = await app.inject({ method: 'GET', url: '/api/status', headers: { cookie } });
  assert.equal(st.statusCode, 200);
  const status = JSON.parse(st.body);
  for (const k of ['channel', 'self', 'mood', 'wechat', 'health', 'llm', 'life'])
    assert.ok(k in status, `status 缺 ${k}`);

  const llm = await app.inject({ method: 'GET', url: '/api/llm-calls', headers: { cookie } });
  assert.equal(llm.statusCode, 200);

  // CSP 不拦 ES module 与动态 style
  assert.ok(String(st.headers['content-security-policy']).includes('style-src'));
});

test('服务端：PUT /api/config 空密钥保留已保存 apiKey；跨源 Origin 写入被拒 403', async (t) => {
  const h = makeApp();
  t.after(() => h.cleanup());
  const cookie = await login(h.app);

  const cross = await h.app.inject({
    method: 'PUT',
    url: '/api/config',
    headers: { cookie, origin: 'https://evil.example.com' },
    payload: { persona: '被跨站改的人设' },
  });
  assert.equal(cross.statusCode, 403);
  assert.notEqual(h.settings.get().persona, '被跨站改的人设');

  const same = await h.app.inject({
    method: 'PUT',
    url: '/api/config',
    headers: { cookie, origin: 'http://localhost:3000', host: 'localhost:3000' },
    payload: { persona: '新的她', primary: { apiKey: '', model: 'm1-renamed' } },
  });
  assert.equal(same.statusCode, 200, same.body);
  assert.equal(h.settings.get().persona, '新的她');
  assert.equal(h.settings.get().primary.model, 'm1-renamed');
  assert.equal(h.settings.get().primary.apiKey, 'saved-secret-key');
});

test('服务端：登录限速 8 次/分钟触发 429；登出后 cookie 失效；静态首页与 ES module 可加载', async (t) => {
  const h = makeApp();
  t.after(() => h.cleanup());

  const cookie = await login(h.app);
  const index = await h.app.inject({ method: 'GET', url: '/', headers: { cookie } });
  assert.equal(index.statusCode, 200);
  assert.ok(index.body.includes('/js/main.js'));
  const mainJs = await h.app.inject({ method: 'GET', url: '/js/main.js' });
  assert.equal(mainJs.statusCode, 200);
  assert.match(String(mainJs.headers['content-type']), /javascript/);

  const wallPage = await h.app.inject({ method: 'GET', url: '/wall' });
  assert.equal(wallPage.statusCode, 200);
  assert.ok(wallPage.body.includes('登录后才能看'));
  const wallAuth = await h.app.inject({ method: 'GET', url: '/wall', headers: { cookie } });
  assert.ok(!wallAuth.body.includes('登录后才能看'));

  await h.app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } });
  const afterLogout = await h.app.inject({
    method: 'GET',
    url: '/api/config',
    headers: { cookie },
  });
  assert.equal(afterLogout.statusCode, 401);

  for (let i = 0; i < 8; i++)
    await h.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'bad-attempt-' + i },
    });
  const ninth = await h.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: PASSWORD },
  });
  assert.equal(ninth.statusCode, 429);
});
