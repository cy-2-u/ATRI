import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Completion, Model, ChatMessage, ToolDefinition } from '../src/llm.js';
import type { AppConfig } from '../src/config.js';
import { LifeEngine } from '../src/life.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';
import { SandboxHand } from '../src/environment/sandbox-hand.js';

class ReplyModel implements Model {
  async complete(_messages: ChatMessage[], _tools: ToolDefinition[], _maxTokens: number): Promise<Completion> {
    return { text: '我听见了。', toolCalls: [] };
  }
}

test('HTTP 登录、同源写操作校验、受保护状态和真实入站闭环', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-http-'));
  const now = Date.UTC(2026, 0, 1, 12);
  const accessValue = `${now}-local-test-access`;
  const modelSentinel = `${now}-configured-model-test`;
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const unknownDeliveryId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  store.reserveDelivery({
    id: unknownDeliveryId,
    intentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    channel: 'wechat',
    text: '投递结果未知',
    createdAt: now,
  }, now);
  store.finishDelivery(unknownDeliveryId, 'unknown', '连接中断', now + 1);
  const failedDeliveryId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  store.reserveDelivery({
    id: failedDeliveryId,
    intentId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    channel: 'sms',
    text: '投递失败',
    createdAt: now,
  }, now);
  store.finishDelivery(failedDeliveryId, 'failed', '供应商拒绝', now + 1);
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    workDir: join(dir, 'workspace'),
    artworkDir: join(dir, 'artworks'),
    publicDir: resolve(import.meta.dirname, '../public'),
    adminPassword: accessValue,
    cookieSecure: false,
    timeZone: 'Asia/Shanghai',
    personaName: '小栖',
    relationshipName: '你',
    modelBaseUrl: 'http://127.0.0.1:9999/v1',
    modelApiKey: modelSentinel,
    modelName: 'test-model',
    modelTimeoutMs: 5_000,
    smsInboundToken: modelSentinel,
    maxTokens: 200,
    maxToolRounds: 1,
    autonomousIntervalMs: 3_600_000,
  };
  const artworkId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  mkdirSync(config.artworkDir, { recursive: true });
  writeFileSync(join(config.artworkDir, `${artworkId}.svg`), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  store.saveArtwork({
    id: artworkId,
    title: '测试作品',
    fileName: `${artworkId}.svg`,
    mime: 'image/svg+xml',
    createdAt: now,
  });
  const tools = new ToolHost(store, { workDir: config.workDir }, () => now);
  const engine = new LifeEngine(store, new ReplyModel(), tools, {
    timeZone: config.timeZone,
    maxTokens: config.maxTokens,
    maxToolRounds: config.maxToolRounds,
    autonomousIntervalMs: config.autonomousIntervalMs,
  }, () => now);
  const server = createApp(config, engine, store, {
    sandbox: new SandboxHand(config.workDir, {
      enabled: () => true,
      sizeLimitBytes: () => 1024 * 1024,
      network: () => false,
    }),
    wechat: {
      status: () => ({ status: '等待扫码', qr: 'local-test-qr', doorClosed: false }),
      contacts: () => [],
      login: () => {},
      logout: async () => {},
      approve: () => {},
    },
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);

  const privateState = await fetch(`${origin}/api/state`);
  assert.equal(privateState.status, 401);

  const unauthenticatedResolve = await fetch(`${origin}/api/deliveries/${unknownDeliveryId}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(unauthenticatedResolve.status, 401);

  const rejectedLogin = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ password: 'not-the-password' }),
  });
  assert.equal(rejectedLogin.status, 401);

  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ password: accessValue }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie);

  const state = await fetch(`${origin}/api/state`, { headers: { cookie } });
  assert.equal(state.status, 200);
  const statePayload = await state.json() as {
    modelConfigured: boolean;
    sandbox: { enabled: boolean; isolation: { level: string } };
  };
  assert.equal(statePayload.modelConfigured, true);
  assert.equal(statePayload.sandbox.enabled, true);
  assert.equal(statePayload.sandbox.isolation.level, 'files-only');

  for (const asset of ['/app.css', '/atri.webp', '/js/main.js', '/wall', '/wall.css', '/wall.js']) {
    const response = await fetch(`${origin}${asset}`);
    assert.equal(response.status, 200, asset);
    assert.ok(Number(response.headers.get('content-length')) > 0, asset);
  }
  assert.equal((await fetch(`${origin}/js/../src/server.ts`)).status, 404);
  assert.equal((await fetch(`${origin}/api/works/${artworkId}`)).status, 401);
  const wall = await fetch(`${origin}/wall`, { headers: { cookie } });
  assert.match(await wall.text(), /她的朋友圈/);
  const qrStatus = await fetch(`${origin}/api/wechat/status`, { headers: { cookie } });
  const qrPayload = await qrStatus.json() as { qr?: string; qrData?: string };
  assert.equal(qrPayload.qr, undefined);
  assert.match(qrPayload.qrData || '', /^data:image\/png;base64,/);

  store.scheduleThought({ id: 'future-thought', thought: '记得看晚霞', dueAt: now + 60000, createdAt: now });
  const thoughts = await fetch(`${origin}/api/thoughts`, { headers: { cookie } });
  const thoughtPayload = await thoughts.json() as { thoughts: Array<{ id: string; thought: string; dueAt: number }> };
  assert.deepEqual(thoughtPayload.thoughts, [{ id: 'future-thought', thought: '记得看晚霞', dueAt: now + 60000, createdAt: now }]);
  const stateWithThoughts = await (await fetch(`${origin}/api/state`, { headers: { cookie } })).json() as { thoughts: unknown[]; state: { name: string; relationshipName: string }; persona?: unknown };
  assert.equal(stateWithThoughts.thoughts.length, 1);
  assert.equal(stateWithThoughts.state.name, '小栖');
  assert.equal(stateWithThoughts.state.relationshipName, '你');
  assert.equal(Object.hasOwn(stateWithThoughts, 'persona'), false);

  const createdFile = await fetch(`${origin}/api/sandbox/file`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ path: 'notes/today.txt', content: '一张便签' }),
  });
  assert.equal(createdFile.status, 200);
  const listedFiles = await fetch(`${origin}/api/sandbox/files?path=notes`, { headers: { cookie } });
  assert.equal(listedFiles.status, 200);
  assert.equal((await listedFiles.json() as { entries: Array<{ name: string }> }).entries[0]?.name, 'today.txt');
  const searchedFiles = await fetch(`${origin}/api/sandbox/search?q=today`, { headers: { cookie } });
  assert.equal((await searchedFiles.json() as { entries: Array<{ path: string }> }).entries[0]?.path, 'notes/today.txt');
  assert.equal((await fetch(`${origin}/api/backup`)).status, 401);
  const backup = await fetch(`${origin}/api/backup`, { headers: { cookie } });
  assert.equal(backup.status, 200);
  assert.equal(backup.headers.get('content-type'), 'application/vnd.sqlite3');
  assert.ok((await backup.arrayBuffer()).byteLength > 4096);
  const readFile = await fetch(`${origin}/api/sandbox/file?path=notes%2Ftoday.txt`, { headers: { cookie } });
  assert.equal((await readFile.json() as { content: string }).content, '一张便签');
  const rawFile = await fetch(`${origin}/api/sandbox/raw?path=notes%2Ftoday.txt&download=1`, { headers: { cookie } });
  assert.equal(rawFile.status, 200);
  assert.match(rawFile.headers.get('content-disposition') || '', /attachment/);
  const escapedFile = await fetch(`${origin}/api/sandbox/file`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ path: '../../outside.txt', content: '不许写' }),
  });
  assert.equal(escapedFile.status, 400);
  const deletedFile = await fetch(`${origin}/api/sandbox/delete`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ path: 'notes/today.txt' }),
  });
  assert.equal(deletedFile.status, 200);

  const deliveryCsrfRejected = await fetch(`${origin}/api/deliveries/${unknownDeliveryId}/resolve`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(deliveryCsrfRejected.status, 403);

  const resolvedUnknown = await fetch(`${origin}/api/deliveries/${unknownDeliveryId}/resolve`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(resolvedUnknown.status, 200);
  const resolvedUnknownPayload = await resolvedUnknown.json() as { delivery: { status: string; attempts: number } };
  assert.equal(resolvedUnknownPayload.delivery.status, 'sent');
  assert.equal(resolvedUnknownPayload.delivery.attempts, 1);

  const resolvedFailed = await fetch(`${origin}/api/deliveries/${failedDeliveryId}/resolve`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ status: 'unsaid' }),
  });
  assert.equal(resolvedFailed.status, 200);
  assert.equal((await resolvedFailed.json() as { delivery: { status: string } }).delivery.status, 'unsaid');

  const finalStateCannotChange = await fetch(`${origin}/api/deliveries/${unknownDeliveryId}/resolve`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ status: 'unsaid' }),
  });
  assert.equal(finalStateCannotChange.status, 200);
  assert.equal((await finalStateCannotChange.json() as { delivery: { status: string } }).delivery.status, 'sent');

  const artwork = await fetch(`${origin}/api/works/${artworkId}`, { headers: { cookie } });
  assert.equal(artwork.status, 200);
  assert.equal(artwork.headers.get('content-type'), 'image/svg+xml');
  assert.match(await artwork.text(), /<svg/);
  const jpegId = 'abababab-abab-4bab-8bab-abababababab';
  writeFileSync(join(config.artworkDir, `${jpegId}.jpeg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  store.saveArtwork({ id: jpegId, title: 'JPEG 作品', fileName: `${jpegId}.jpeg`, mime: 'image/jpeg', createdAt: now });
  const jpeg = await fetch(`${origin}/api/works/${jpegId}`, { headers: { cookie } });
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');

  const missingArtwork = await fetch(`${origin}/api/works/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`, { headers: { cookie } });
  assert.equal(missingArtwork.status, 404);

  const missingDelivery = await fetch(`${origin}/api/deliveries/99999999-9999-4999-8999-999999999999/resolve`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(missingDelivery.status, 404);

  const malformedCookie = await fetch(`${origin}/api/state`, { headers: { cookie: '%E0%A4%A' } });
  assert.equal(malformedCookie.status, 401);

  const csrfRejected = await fetch(`${origin}/api/think`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(csrfRejected.status, 403);

  for (const path of ['/api/think', '/api/chat', '/api/tieba/action']) {
    const removedEndpoint: Response = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
      body: JSON.stringify({ text: '不应执行', action: 'reply' }),
    });
    assert.equal(removedEndpoint.status, 404, path);
  }

  store.saveInboundWork({ eventKey: 'sms:manual', source: 'sms', text: '待人工核对', media: [] });
  store.claimInbound('sms:manual', 'owner', now);
  store.uncertainInbound('sms:manual', 'owner', '处理中断', now);
  assert.equal(store.markInboundWorkUncertain(), 1);
  const issues = await fetch(`${origin}/api/inbound/issues`, { headers: { cookie } });
  assert.equal((await issues.json() as { inbound: Array<{ eventKey: string }> }).inbound[0]?.eventKey, 'sms:manual');
  const manualRetry = await fetch(`${origin}/api/inbound/resolve`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ eventKey: 'sms:manual', action: 'retry' }),
  });
  assert.equal(manualRetry.status, 200);
  assert.deepEqual(store.recoverableInboundWork().map((item) => item.eventKey), ['sms:manual']);
  const manualDone = await fetch(`${origin}/api/inbound/resolve`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' },
    body: JSON.stringify({ eventKey: 'sms:manual', action: 'done' }),
  });
  assert.equal(manualDone.status, 409);

  const inboundRejected = await fetch(`${origin}/api/sms/inbound`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: 'sms-1', receivedAt: Date.now(), text: '短信入站' }),
  });
  assert.equal(inboundRejected.status, 401);

  const inbound = await fetch(`${origin}/api/sms/inbound`, {
    method: 'POST',
    headers: { authorization: `Bearer ${modelSentinel}`, 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: 'sms-1', receivedAt: Date.now(), text: '短信入站' }),
  });
  assert.equal(inbound.status, 200);
  assert.equal((await inbound.json() as { duplicate: boolean }).duplicate, false);
  const duplicate = await fetch(`${origin}/api/sms/inbound`, {
    method: 'POST',
    headers: { authorization: `Bearer ${modelSentinel}`, 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: 'sms-1', receivedAt: Date.now(), text: '短信入站' }),
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
});
