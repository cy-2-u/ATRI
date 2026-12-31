import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { initialRuntimeConfig, RuntimeSettings } from '../src/settings.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { LifeEngine } from '../src/life.js';
import type { Model } from '../src/llm.js';
import { ToolHost } from '../src/tools.js';

function configOf(dir: string, password: string) {
  return loadConfig({
    DATA_DIR: dir, ADMIN_PASSWORD: password, MODEL_API_KEY: '', MODEL_NAME: '', SMS_INBOUND_TOKEN: 'local-inbound-token',
  });
}

test('HTTP 配置：登录与同源校验、公开配置不含密钥、保存热更新、短信失败重试与完成去重', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-runtime-http-'));
  const config = configOf(dir, 'local-test-password');
  const store = new Store(join(dir, 'life.sqlite'));
  const settings = new RuntimeSettings(store, initialRuntimeConfig(config), () => config.adminPassword ?? '');
  let fail = true;
  let calls = 0;
  const model: Model = {
    async complete() {
      calls++;
      if (fail) throw new Error('local model outage');
      return { text: '收到了', toolCalls: [] };
    },
  };
  const engine = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'artworks') }), () => {
    const current = settings.get();
    return { timeZone: current.timeZone, maxTokens: current.maxTokens, maxToolRounds: current.maxToolRounds, autonomousIntervalMs: current.autonomousIntervalMs, autonomousEnabled: current.autonomousEnabled };
  });
  const server = createApp(config, engine, store, { settings });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    store.close(); rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await fetch(`${origin}/api/settings`)).status, 401);
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: config.adminPassword }) });
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  const initial = await (await fetch(`${origin}/api/settings`, { headers: { cookie } })).json() as { settings: Record<string, unknown> };
  assert.equal(Object.hasOwn(initial.settings, 'smsInboundToken'), false);
  assert.equal(initial.settings.hasSmsInboundToken, true);
  const save = await fetch(`${origin}/api/settings`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ modelName: 'runtime-model', modelApiKey: 'runtime-secret', maxTokens: 321, personaName: '亚托莉' }) });
  assert.equal(save.status, 200);
  assert.equal(JSON.stringify(await save.json()).includes('runtime-secret'), false);
  assert.equal(settings.get().maxTokens, 321);
  assert.equal(store.readState().name, '亚托莉');
  assert.equal((await (await fetch(`${origin}/api/state`, { headers: { cookie } })).json() as { modelConfigured: boolean }).modelConfigured, true);
  const requestInbound = () => fetch(`${origin}/api/sms/inbound`, { method: 'POST', headers: { authorization: 'Bearer local-inbound-token', 'content-type': 'application/json' }, body: JSON.stringify({ eventId: 'stable-event', receivedAt: Date.now(), text: '你好', sender: 'local-test' }) });
  assert.equal((await requestInbound()).status, 502);
  fail = false;
  assert.equal((await requestInbound()).status, 200);
  const duplicate = await requestInbound();
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
  assert.equal(calls, 2);
  assert.deepEqual(store.events(20).filter((event) => event.kind === 'user_sms').map((event) => event.content), ['你好']);
  assert.equal(store.inboundStatus('sms:stable-event'), 'complete');
});

test('入站收据：失败可再领取，完成幂等，处理中不会被并发领取；过期项有清理边界', () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-inbound-'));
  const store = new Store(join(dir, 'life.sqlite'));
  try {
    assert.equal(store.claimInbound('wechat:event', 'owner-1', 1_000), 'claimed');
    assert.equal(store.claimInbound('wechat:event', 'owner-2', 1_001), 'processing');
    store.releaseInbound('wechat:event', 'owner-1');
    assert.equal(store.claimInbound('wechat:event', 'owner-2', 1_002), 'claimed');
    assert.equal(store.completeInbound('wechat:event', 'owner-2', 1_003), true);
    assert.equal(store.claimInbound('wechat:event', 'owner-3', 1_004), 'duplicate');
    store.claimInbound('old:event', 'owner-old', 10);
    assert.equal(store.pruneInbound(100), 0);
    assert.equal(store.completeInbound('old:event', 'owner-old', 11), true);
    assert.equal(store.pruneInbound(100), 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
