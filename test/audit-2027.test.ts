import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { isPrivateAddress, isPrivateHostLiteral, publicIpv4Fetch } from '../src/net.js';
import { WebSense } from '../src/environment/web-sense.js';
import { SandboxHand } from '../src/environment/sandbox-hand.js';
import { Store } from '../src/store.js';
import { initialRuntimeConfig, RuntimeSettings } from '../src/settings.js';
import { loadConfig } from '../src/config.js';
import { OpenAIModel, type Model } from '../src/llm.js';
import { ToolHost } from '../src/tools.js';
import { LifeEngine } from '../src/life.js';
import { Wall } from '../src/wall.js';
import { createApp } from '../src/server.js';

function tempDir(t: { after(fn: () => void | Promise<void>): void }, prefix: string, close?: () => void | Promise<void>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    try { await close?.(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  return dir;
}

test('SSRF 一锤定音：IPv4-mapped hex、IPv4-compatible、NAT64 等 IPv6 私网编码被识别，且 publicIpv4Fetch 拒绝直连回环', async (t) => {
  for (const ip of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::7f00:1', '::a00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'fc00::1', 'fe80::1', 'ff02::1', '::', '::1']) {
    assert.equal(isPrivateAddress(ip), true, `应判为私网：${ip}`);
    assert.equal(isPrivateHostLiteral(ip), true, `字面主机应判为私网：${ip}`);
    assert.equal(isPrivateHostLiteral(`[${ip}]`), true, `带括号字面主机应判为私网：[${ip}]`);
  }
  for (const ip of ['::ffff:8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPrivateAddress(ip), false, `公网 IPv6 不应误杀：${ip}`);
  }
  assert.equal(isPrivateAddress('not-an-ip'), true, '无法解析为非 IPv4 的畸形地址保守拒绝');
  assert.equal(isPrivateAddress('192.168.1.1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);

  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.writeHead(200); res.end('INTERNAL'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  await assert.rejects(publicIpv4Fetch(`http://[::ffff:7f00:1]:${port}/admin`), /公开地址/);
  await assert.rejects(publicIpv4Fetch(`http://[::7f00:1]:${port}/admin`), /公开地址/);
  assert.equal(hits, 0, 'mapped 私网地址绝不能真实命中本地 HTTP 服务');

  const web = new WebSense(() => 'k');
  await assert.rejects(web.open('http://[::ffff:7f00:1]/admin'), /不是允许读取的公开网页/);
  assert.equal(hits, 0);
});

test('沙箱路径守卫：悬空/越界 junction 不能借写入或建目录逃逸到工作区外', async (t) => {
  const outer = tempDir(t, 'sandbox-outer-');
  const ws = join(outer, 'workspace');
  const outside = join(outer, 'outside-secret');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const hand = new SandboxHand(ws, { enabled: () => true, sizeLimitBytes: () => 1024 * 1024, network: () => false });
  t.after(() => hand.stop());

  // 1) junction 指向尚不存在的目录（Windows junction / Linux 悬空软链语义）：safePath 不能被 existsSync=false 跳过。
  const danglingTarget = join(outside, 'not-yet-created');
  symlinkSync(danglingTarget, join(ws, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => hand.safePath('dangling/sub/evil.txt'), /超出了你的工作目录|悬空链接/);
  await assert.rejects(hand.write('dangling/sub/evil.txt', '逃逸'), /超出了你的工作目录|悬空链接/);
  assert.throws(() => hand.mkdir('dangling/sub'), /超出了你的工作目录|悬空链接/);
  assert.equal(existsSync(danglingTarget), false, '外部不得被 mkdirSync(recursive) 越界建出目录');

  // 2) junction 指向已存在的外部目录：safePath 必须 realpath 拦截，openForWrite 不复核前也不会写入。
  symlinkSync(outside, join(ws, 'link-existing'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(hand.write('link-existing/pwn.txt', 'pwn'), /超出了你的工作目录/);
  assert.equal(existsSync(join(outside, 'pwn.txt')), false);

  // 3) 工作区内正常软链目录（指向 root 内部）仍然可用，避免误伤合法用法。
  mkdirSync(join(ws, 'real-dir'), { recursive: true });
  symlinkSync(join(ws, 'real-dir'), join(ws, 'inside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await hand.write('inside-link/ok.txt', '正常');
  assert.equal(readFileSync(join(ws, 'real-dir', 'ok.txt'), 'utf8'), '正常');
});

test('配置密钥契约：webdavPassword 留空沿用已保存密码，只有 clearWebdavPassword=true 才删除', (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'settings-webdav-', () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;

  const settings = new RuntimeSettings(store, initialRuntimeConfig(loadConfig({ DATA_DIR: dir })), () => 'local-test-secret-key');
  settings.update({ webdavUrl: 'https://dav.example/root', webdavUser: 'alice', webdavPassword: 'secret-dav-pass' });
  assert.equal(settings.get().webdavPassword, 'secret-dav-pass');
  settings.update({ webdavPassword: '', webdavUser: 'bob' });
  assert.equal(settings.get().webdavPassword, 'secret-dav-pass', '密钥留空必须沿用，不能被空串清除列表误删');
  assert.equal(settings.get().webdavUser, 'bob');
  settings.update({ clearWebdavPassword: true });
  assert.equal(settings.get().webdavPassword, undefined);
});

test('记忆去重：已被新事实取代的隐藏旧记忆不会吞掉后续再次写入的同文新事实', (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'memory-supersede-', () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;

  store.createMemory({ id: 'm-old', body: '她喝咖啡不加糖', kind: 'preference', tags: [], importance: 0.6 });
  store.createMemory({ id: 'm-new', body: '她最近开始喝黑咖啡不加奶', kind: 'event', tags: [], importance: 0.7 });
  assert.equal(store.supersedeMemory('m-old', 'm-new'), true);

  const reAdded = store.createMemory({ id: 'm-recheck', body: '她喝咖啡不加糖', kind: 'preference', tags: [], importance: 0.9 });
  assert.notEqual(reAdded.id, 'm-old', '不能把已取代记忆当作去重命中返回');
  assert.equal(reAdded.supersededBy, undefined);
  assert.equal(reAdded.id, 'm-recheck');
  assert.ok(store.memories().some((m) => m.id === 'm-recheck'), '新事实必须在活跃记忆列表中可见');
});

test('模型网关：同一渠道连续 400 拒绝 stream、reasoning_effort、temperature 后第 4 次修正请求成功且学习结果持久', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const model = new OpenAIModel(
    { baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm', timeoutMs: 5_000, reasoningEffort: 'high' },
    (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.stream) return new Response('parameter stream is not supported', { status: 400 });
      if (body.reasoning_effort) return new Response('Unsupported parameter: reasoning_effort', { status: 400 });
      if (body.temperature !== undefined) return new Response('temperature is unsupported for this model', { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '三次适配后成功' }, finish_reason: 'stop' }] }), { status: 200 });
    }) as typeof fetch,
  );
  const result = await model.complete([], [], 128);
  assert.equal(result.text, '三次适配后成功');
  assert.equal(bodies.length, 4);
  assert.equal('stream' in bodies[1]!, false, '第一发 400 拒绝 stream 后第二发就必须去掉 stream');
  assert.equal('stream' in bodies[3]!, false);
  assert.equal('reasoning_effort' in bodies[3]!, false);
  assert.equal('temperature' in bodies[3]!, false);
  await model.complete([], [], 128);
  assert.equal(bodies.length, 5, '学习结果必须缓存，下一轮不重复打 400 适配请求');
});

test('工具副作用与重放防护：schedule/publish/react 写入前调用 onEffectStart；提醒时间按页面时区严格解释', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'tools-effect-', () => holder.store?.close());
  let now = Date.UTC(2026, 0, 1, 12); // 北京时间 20:00
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  holder.store = store;
  const wall = new Wall(store, dir, () => now);
  const note = wall.post('him', '给我留句话');
  const host = new ToolHost(store, { workDir: join(dir, 'artworks'), wall, timeZone: () => 'Asia/Shanghai' }, () => now);

  let effects = 0;
  const context = { onEffectStart: () => { effects++; } };
  const scheduled = await host.execute('schedule', JSON.stringify({ at: '2026-01-02T08:30:15', thought: '喝水' }), context);
  assert.doesNotMatch(scheduled.text, /无效/, scheduled.text);
  assert.equal(effects, 1);
  assert.equal(store.pendingThoughts(10)[0]?.dueAt, Date.UTC(2026, 0, 2, 0, 30, 15), '无时区带秒时间按 Asia/Shanghai 解析而非容器 UTC');

  const badTime = await host.execute('schedule', JSON.stringify({ at: '2026-01-02 08:30', thought: '喝水' }), context);
  assert.match(badTime.text, /时间格式/);
  const naiveIso = await host.execute('schedule', JSON.stringify({ at: '2026-01-02T08:30', thought: '按页面时区' }), context);
  assert.doesNotMatch(naiveIso.text, /无效/);
  assert.equal(store.pendingThoughts(10).find((item) => item.thought === '按页面时区')?.dueAt, Date.UTC(2026, 0, 2, 0, 30));

  await host.execute('publish', JSON.stringify({ text: '窗边晚霞' }), context);
  assert.equal(effects, 3, 'publish 写库前必须触发 onEffectStart');
  await host.execute('react', JSON.stringify({ id: note.id, like: true }), context);
  assert.equal(effects, 4, 'react 写库前必须触发 onEffectStart');

  // 端到端验证：发完朋友圈后模型下一轮失败，入站不得被当作“无副作用失败”自动释放重放。
  let round = 0;
  const model: Model = { async complete() {
    round++;
    if (round === 1) return { text: '', toolCalls: [{ id: 'p1', name: 'publish', arguments: JSON.stringify({ text: '只想发一次的动态' }) }] };
    throw new Error('上游在工具后故障');
  } };
  const tools = new ToolHost(store, { workDir: join(dir, 'artworks'), wall, timeZone: () => 'Asia/Shanghai' }, () => now);
  const life = new LifeEngine(store, model, tools, { timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 3, autonomousIntervalMs: 3_600_000 }, () => now);
  await assert.rejects(life.chat('发个朋友圈', 'wechat', [], 'wall-after-fail'), /未确认|暂不自动重试/);
  assert.equal(store.inboundStatus('wechat:wall-after-fail'), 'uncertain');
});

test('亲密度日结窗口：中午之后才首次心跳仍统计昨天零点至今零点，不错算成前天', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'relation-window-', () => holder.store?.close());
  // Asia/Shanghai 1 月 2 日 20:00（UTC 12:00）才第一次跑心跳，昨天 1 月 1 日白天有互动。
  let now = Date.UTC(2026, 0, 2, 12, 0, 0);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  holder.store = store;

  // 旧窗口 now-36h = 1 月 1 日 08:00 UTC = 上海 16:00，会把昨天上午的互动漏掉、或退到前天零点。
  const yesterdayMorning = Date.UTC(2026, 0, 1, 2, 0, 0); // 上海 1/1 10:00
  store.appendEvent('user_wechat', '早安', yesterdayMorning);
  store.appendEvent('assistant', '早呀', yesterdayMorning + 60_000);
  store.appendEvent('user_wechat', '中午好', yesterdayMorning + 2 * 3_600_000);
  const beforeCloseness = store.readState().closeness;
  const model: Model = { async complete() { return { text: '今天很安静。', toolCalls: [] }; } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'art') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000, autonomousEnabled: false,
  }, () => now);
  await life.heartbeat();
  assert.equal(store.setting('life:relationDay', ''), '2026-01-02');
  assert.notEqual(store.readState().closeness, beforeCloseness);
  now += 60_000;
});

test('独处思考失败就地退避并记 thought_error，不中断心跳也不返回未写成的 diary=true', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'alone-fail-', () => holder.store?.close());
  let now = Date.UTC(2026, 0, 1, 15, 35); // 上海 23:35 触发日记
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  holder.store = store;

  store.setSetting('life:nextBeatAt', now);
  const model: Model = { async complete() { throw new Error('model outage in autonomous'); } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'art') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000,
  }, () => now);
  const result = await life.heartbeat();
  assert.equal(result.thought, false);
  assert.equal(result.diary, false, '日记失败时 diary 字段不能虚报 true');
  assert.equal(store.events(20).some((e) => e.kind === 'thought_error'), true);
  assert.ok(store.setting('life:nextBeatAt', 0) > now, 'nextBeatAt 必须向后退避防止下一拍立即重试');
});

test('运维清理：备份下载并发已删临时快照时 pruneOperationalData 不回滚 DB 清理也不抛错，且清理孤儿入站图片', (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'prune-race-', () => holder.store?.close());
  const now = 1_800_000_000_000;
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  holder.store = store;

  store.recordUsage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }, now - 100 * 86_400_000);
  store.saveInboundWork({ eventKey: 'wechat:keep-img', source: 'wechat', text: '带图', media: ['media/1790000000000-abc123.png'] }, now - 100 * 86_400_000);
  mkdirSync(join(dir, 'media'), { recursive: true });
  writeFileSync(join(dir, 'media', '1790000000000-abc123.png'), 'keep');
  writeFileSync(join(dir, 'media', '1790000000000-orphan.png'), 'orphan');
  utimesSync(join(dir, 'media', '1790000000000-abc123.png'), (now - 95 * 86_400_000) / 1000, (now - 95 * 86_400_000) / 1000);
  utimesSync(join(dir, 'media', '1790000000000-orphan.png'), (now - 95 * 86_400_000) / 1000, (now - 95 * 86_400_000) / 1000);
  // 模拟下载完成时文件已被并发清理：removeBackup 不抛 ENOENT，pruneOperationalData 正常提交。
  assert.doesNotThrow(() => store.removeBackup(join(dir, 'backup-11111111-2222-4333-8444-555555555555.sqlite')));
  assert.doesNotThrow(() => store.pruneOperationalData(now - 90 * 86_400_000));
  assert.equal(store.usageSince(0).calls, 0, 'DB 清理必须已提交');
  assert.equal(existsSync(join(dir, 'media', '1790000000000-orphan.png')), false, '过期孤儿入站图片被清理');
  assert.equal(existsSync(join(dir, 'media', '1790000000000-abc123.png')), true, '仍在持久待办引用的图片绝不误删');
});

test('HTTP 待处理角标与备用模型探测契约：/api/state.issueCounts 覆盖三类待核对，备用探测不带主模型 reasoningEffort', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'badge-probe-', () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;
  const settings = new RuntimeSettings(store, initialRuntimeConfig(loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'pw-probe-test' })), () => 'key-protect');
  settings.update({ modelBaseUrl: 'https://m.example/v1', modelName: 'main-m', modelApiKey: 'k1', reasoningEffort: 'high', fallbackBaseUrl: 'https://f.example/v1', fallbackModelName: 'f-m', fallbackApiKey: 'k2' });
  store.saveInboundWork({ eventKey: 'sms:unc-1', source: 'sms', text: '待核对', media: [] });
  store.claimInbound('sms:unc-1', 'o', 1);
  store.uncertainInbound('sms:unc-1', 'o', '中断', 2);
  store.markInboundWorkUncertain();
  store.scheduleThought({ id: '11111111-1111-4111-8111-111111111111', thought: '待核对提醒', dueAt: 1, createdAt: 1 });
  store.db.prepare("UPDATE scheduled_thoughts SET uncertain_at=? WHERE id=?").run(3, '11111111-1111-4111-8111-111111111111');

  const config = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'pw-probe-test' }), port: 0 };
  const engine = new LifeEngine(store, { async complete() { return { text: '好', toolCalls: [] }; } }, new ToolHost(store, { workDir: join(dir, 'art') }), { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000 });
  const server = createApp(config, engine, store, { settings });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'pw-probe-test' }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-life-request': '1' };

  const state = await (await fetch(`${origin}/api/state`, { headers })).json() as { issueCounts: { inbound: number; thoughts: number; deliveries: number } };
  assert.deepEqual(state.issueCounts, { inbound: 1, thoughts: 1, deliveries: 0 });

  // 本地 OpenAI 兼容桩充当备用模型：验证测试连接探测实际发出的请求体不带主模型 reasoning_effort，且走生产 OpenAIModel 成功。
  const seenBodies: Array<Record<string, unknown>> = [];
  const fakeModelServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}') as Record<string, unknown>;
    seenBodies.push(body);
    if (body.tools && !(Array.isArray(body.tools) && body.tools.length === 0)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'connection_check', arguments: '{"ok":true}' } }] } }] }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'SYSTEMOK' } }] }));
    }
  });
  await new Promise<void>((resolve) => fakeModelServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => { fakeModelServer.closeAllConnections(); fakeModelServer.close(() => resolve()); }));
  const fallbackProbe = await fetch(`${origin}/api/settings/test-model`, {
    method: 'POST', headers,
    body: JSON.stringify({ channel: 'fallback', baseUrl: `http://127.0.0.1:${(fakeModelServer.address() as AddressInfo).port}/v1`, model: 'f-m', apiKey: 'explicit-fallback-key' }),
  });
  assert.equal(fallbackProbe.status, 200, JSON.stringify(await fallbackProbe.clone().json().catch(() => null)));
  assert.equal(seenBodies.length, 2);
  for (const body of seenBodies) assert.equal('reasoning_effort' in body, false, '备用模型探测不得携带主模型的 reasoning_effort');
});

test('模型拉取体验：不保存渠道或模型名，只填接口地址和密钥即可拉取列表，留空沿用仅限同地址', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, 'fetch-models-', () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;

  const auths: string[] = [];
  const upstream = http.createServer((req, res) => {
    auths.push(String(req.headers.authorization || ''));
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-demo' }, { id: 'claude-demo' }] }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;

  const settings = new RuntimeSettings(store, initialRuntimeConfig(loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'pw-models-test' })), () => 'key-protect');
  settings.update({ modelBaseUrl: `${upstreamBase}/`, modelName: 'saved-model', modelApiKey: 'saved-primary-key' });

  const config = { ...loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'pw-models-test' }), port: 0 };
  const engine = new LifeEngine(store, { async complete() { return { text: '好', toolCalls: [] }; } }, new ToolHost(store, { workDir: join(dir, 'art') }), { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000 });
  const server = createApp(config, engine, store, { settings });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'pw-models-test' }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-life-request': '1' };
  const post = (path: string, body: unknown) => fetch(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

  // 1) 全新未保存的渠道：模型名留空、只填地址和新密钥，直接拉取成功（改前必报 400）。
  const fresh = await post('/api/settings/models', { channel: 'fallback', baseUrl: `${upstreamBase}/`, model: '', apiKey: ' brand-new-key ' });
  assert.equal(fresh.status, 200, JSON.stringify(await fresh.clone().json()));
  assert.deepEqual((await fresh.json()).models, ['gpt-demo', 'claude-demo']);
  assert.equal(auths.at(-1), 'Bearer brand-new-key');
  assert.equal(settings.get().fallbackApiKey, undefined, '拉取列表不得隐式保存渠道或密钥');

  // 2) 已保存地址带尾斜杠，用户粘贴完整 /chat/completions 端点且密钥框留空：规范化视为同地址并沿用已保存密钥。
  const reuse = await post('/api/settings/models', { channel: 'primary', baseUrl: `${upstreamBase}/chat/completions`, model: '', apiKey: '' });
  assert.equal(reuse.status, 200, JSON.stringify(await reuse.clone().json()));
  assert.equal(auths.at(-1), 'Bearer saved-primary-key', '同地址留空密钥应沿用已保存密钥');

  // 3) 地址变了但密钥留空：必须 400 拒绝，绝不把已保存密钥发往新地址。
  const before = auths.length;
  const wrongKeyReuse = await post('/api/settings/models', { channel: 'primary', baseUrl: 'http://127.0.0.1:9/v1', model: '', apiKey: '' });
  assert.equal(wrongKeyReuse.status, 400);
  assert.equal(auths.length, before, '预检失败不得发出任何上游请求');

  // 4) 测试连接仍要求模型名：新地址+密钥但模型名为空返回 400 明确提示。
  const noModel = await post('/api/settings/test-model', { channel: 'primary', baseUrl: upstreamBase, model: '', apiKey: 'k' });
  assert.equal(noModel.status, 400);
  assert.match((await noModel.json()).error, /模型名称/);
});
