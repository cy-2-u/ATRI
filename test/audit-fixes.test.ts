import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { LifeEngine, TurnBudget } from '../src/life.js';
import type { Model } from '../src/llm.js';
import { ToolHost } from '../src/tools.js';
import { ChannelHub } from '../src/body/channels.js';
import { SmsChannel } from '../src/body/sms.js';
import { WechatBody } from '../src/body/wechat-body.js';
import { WechatClient, WechatError } from '../src/body/wechat/client.js';
import { OpenAIModel } from '../src/llm.js';
import { RuntimeSettings, initialRuntimeConfig } from '../src/settings.js';
import { loadConfig } from '../src/config.js';
import { SandboxHand } from '../src/environment/sandbox-hand.js';
import { Stickers } from '../src/stickers.js';
import { WebDavBackup } from '../src/webdav.js';
import { createApp } from '../src/server.js';

const closers = new Map<string, Array<() => void>>();
function tempDir(t: { after: (fn: () => void | Promise<void>) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  closers.set(dir, []);
  t.after(async () => {
    for (const close of closers.get(dir) ?? []) { try { await close(); } catch { /* 已关闭 */ } }
    closers.delete(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}
function trackClose(dir: string, close: () => void | Promise<void>): void {
  closers.get(dir)?.push(close);
}
function openStore(dir: string, now?: () => number): Store {
  const store = new Store(join(dir, 'life.sqlite'), now);
  trackClose(dir, () => store.close());
  return store;
}

const okModel: Model = { async complete() { return { text: '好。', toolCalls: [] }; } };

function makeEngine(store: Store, dir: string, model: Model): LifeEngine {
  const tools = new ToolHost(store, { workDir: join(dir, 'artworks') }, Date.now, new ChannelHub());
  return new LifeEngine(store, model, tools, {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  });
}

test('向量表：复合主键让本地与远端向量共存，并从旧 memory_id 单列主键无损迁移', (t) => {
  const dir = tempDir(t, 'audit-vectors-');
  const dbFile = join(dir, 'life.sqlite');
  const store = openStore(dir);
  store.createMemory({ id: 'm1', body: '第一条', kind: 'preference', tags: [], importance: 0.5 });
  const localVec = new Float32Array([0.1, 0.2]);
  const remoteVec = new Float32Array([0.9, 0.8, 0.7]);
  store.saveMemoryVector('m1', localVec, 'local:hash-ngram-512');
  store.saveMemoryVector('m1', remoteVec, 'remote:https://emb.example:v1');
  assert.equal(store.readMemoryVectors('local:hash-ngram-512').get('m1')?.length, 2);
  assert.equal(store.readMemoryVectors('remote:https://emb.example:v1').get('m1')?.length, 3);
  assert.equal(store.missingVectorMemoryIds('remote:https://emb.example:v1').length, 0);
  assert.equal(store.missingVectorMemoryIds('local:hash-ngram-512').length, 0);
  store.close();

  // 模拟旧版（memory_id 单列 PRIMARY KEY）库文件重开迁移，已有向量不丢。
  const raw = new Store(dbFile);
  raw.db.exec(`ALTER TABLE memory_vectors RENAME TO mv_new; DROP TABLE mv_new;
    CREATE TABLE memory_vectors (memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE, dim INTEGER NOT NULL, vector BLOB NOT NULL, model TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO memory_vectors VALUES('m1',2,x'00000000','local:hash-ngram-512',1);
    PRAGMA user_version=5;`);
  raw.close();
  const migrated = new Store(dbFile);
  trackClose(dir, () => migrated.close());
  const pk = (migrated.db.prepare('PRAGMA table_info(memory_vectors)').all() as Array<{ name: string; pk: number }>).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepEqual(pk, ['memory_id', 'model']);
  migrated.saveMemoryVector('m1', remoteVec, 'remote:https://emb.example:v1');
  assert.equal(migrated.vectorCount(), 2);
});

test('入站可靠性：无副作用失败保留 inbound_work 供自动恢复；合并批次补齐收据防微信重推重复回复', async (t) => {
  const dir = tempDir(t, 'audit-inbound-');
  let clock = 1_800_000_000_000;
  const store = openStore(dir, () => clock);
  let shouldFail = true;
  const failingModel: Model = { async complete() { if (shouldFail) throw new Error('上游 503 瞬时故障'); return { text: '回来了', toolCalls: [] }; } };
  const engine = makeEngine(store, dir, failingModel);

  store.saveInboundWork({ eventKey: 'wechat:m1', source: 'wechat', text: '第一条', media: [] }, clock);
  store.saveInboundWork({ eventKey: 'wechat:m2', source: 'wechat', text: '第二条', media: [] }, clock + 100);
  await assert.rejects(engine.chat('第一条', 'wechat', [], 'm1', ['m2']), /503/);
  assert.equal(store.inboundStatus('wechat:m1'), undefined, '无副作用失败释放收据');
  assert.deepEqual(store.recoverableInboundWork(20).map((i) => i.eventKey).sort(), ['wechat:m1', 'wechat:m2'], 'inbound_work 持久待办仍在');

  shouldFail = false;
  clock += 60_000;
  const result = await engine.chat('第一条\n第二条', 'wechat', [], 'm1', ['m2']);
  assert.equal(result.text, '回来了');
  assert.equal(store.inboundStatus('wechat:m1'), 'complete');
  assert.equal(store.inboundStatus('wechat:m2'), 'complete', '被合并消息也写入 complete 收据');
  assert.equal(store.recoverableInboundWork(20).length, 0);
  const replay = await engine.chat('第二条', 'wechat', [], 'm2');
  assert.equal(replay.duplicate, true, '微信重推次条消息被幂等拦截');
});

test('TurnBudget.done 移除父信号监听器，长驻 shutdown 信号不随轮次累积监听', () => {
  const controller = new AbortController();
  const before = getEventListeners(controller.signal, 'abort').length;
  for (let i = 0; i < 50; i++) {
    const budget = new TurnBudget(60_000, controller.signal);
    budget.done();
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, before, '50 次 TurnBudget.done() 后父信号监听器数量零增长');
  const active = new TurnBudget(60_000, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, before + 1, '未结束预算保持父监听');
  controller.abort(new Error('shutdown'));
  assert.equal(active.signal.aborted, true);
});

test('工具：write_file 在写入前触发 onEffectStart 防 append 重试双写；send_to_channels 轮内去重；remember kind 白名单', async (t) => {
  const dir = tempDir(t, 'audit-tools-');
  const store = openStore(dir);
  const sent: string[] = [];
  const hub = new ChannelHub([{
    channel: 'wechat',
    async send(message) { sent.push(message.text); return { status: 'sent' as const }; },
  }]);
  const sandbox = new SandboxHand(join(dir, 'ws'), { enabled: () => true, sizeLimitBytes: () => 1024 * 1024, network: () => false });
  const host = new ToolHost(store, { workDir: join(dir, 'artworks'), sandbox }, Date.now, hub);
  const turnSeen = new Map();
  let effectStarted = 0;
  const onEffectStart = () => { effectStarted++; };
  await host.execute('write_file', JSON.stringify({ path: 'a.txt', content: '一', append: true }), { onEffectStart });
  assert.equal(effectStarted, 1, 'write_file 写入前必须登记现实副作用开始');
  assert.equal(readFileSync(join(dir, 'ws', 'a.txt'), 'utf8'), '一');

  const args = JSON.stringify({ messages: [{ channel: 'wechat', text: '同一句' }] });
  await host.execute('send_to_channels', args, { turnSeen });
  const second = await host.execute('send_to_channels', args, { turnSeen });
  assert.equal(sent.length, 1, 'send_to_channels 同轮相同参数只真实发送一次');
  assert.match(second.text, /本轮相同动作已执行过/);

  const badKind = await host.execute('remember', JSON.stringify({ fact: '测试', kind: 'profile', importance: 0.5 }));
  assert.match(badKind.text, /不认识记忆类型/);
  assert.equal(store.memories().length, 0);
  const goodKind = await host.execute('remember', JSON.stringify({ fact: '怕打雷', kind: 'boundary', importance: 0.7 }));
  assert.doesNotMatch(goodKind.text, /不认识/);
});

test('记忆与投递账本：被取代记忆不计入活跃 memoryCount；unresolvedDeliveries 不被最新已发送记录挤出', (t) => {
  const dir = tempDir(t, 'audit-store-');
  const store = openStore(dir);
  store.createMemory({ id: 'old1', body: '旧事实', kind: 'event', tags: [], importance: 0.5 });
  store.createMemory({ id: 'new1', body: '新事实', kind: 'event', tags: [], importance: 0.5 });
  store.supersedeMemory('old1', 'new1');
  assert.equal(store.memoryCount(), 1);
  assert.equal(store.memories().length, 1);
  assert.equal(store.activeMemoryCount(), 1);

  // 先产生 1 条失败投递，再产生 25 条 sent：先 LIMIT 20 再过滤的旧实现会漏掉这条 failed。
  const base = 1_700_000_000_000;
  store.reserveDelivery({ id: 'fail-0', intentId: 'i0', channel: 'sms', text: '失败', createdAt: base }, base);
  store.finishDelivery('fail-0', 'failed', '拒收', base);
  for (let i = 1; i <= 25; i++) {
    store.reserveDelivery({ id: `sent-${i}`, intentId: `i${i}`, channel: 'sms', text: `ok${i}`, createdAt: base + i * 1000 }, base + i * 1000);
    store.finishDelivery(`sent-${i}`, 'sent', undefined, base + i * 1000);
  }
  assert.deepEqual(store.unresolvedDeliveries(20).map((d) => d.id), ['fail-0']);
});

test('备用模型半配置不拖垮主模型；reasoningEffort 枚举收紧', async (t) => {
  const { RoutedModel } = await import('../src/model-router.js');
  const dir = tempDir(t, 'audit-settings-');
  const store = openStore(dir);
  const settings = new RuntimeSettings(store, initialRuntimeConfig(loadConfig({ DATA_DIR: dir })), () => 'key');
  settings.update({ modelBaseUrl: 'https://primary.example/v1', modelName: 'main-m', modelApiKey: 'main-key' });
  settings.update({ fallbackBaseUrl: 'https://fallback.example/v1' });
  assert.equal(settings.fallbackModelConfig(), undefined);
  assert.equal(settings.fallbackIncomplete, true);
  assert.throws(() => settings.update({ reasoningEffort: 'ultra' }), /推理强度/);

  let hits = 0;
  const routed = new RoutedModel(() => ({ primary: settings.modelConfig(), ...(settings.fallbackModelConfig() ? { fallback: settings.fallbackModelConfig() } : {}) }), (async () => {
    hits++;
    return new Response(JSON.stringify({ choices: [{ message: { content: '主模型正常' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  const result = await routed.complete([], [], 100);
  assert.equal(result.text, '主模型正常');
  assert.equal(hits, 1);
});

test('OpenAIModel 能力适配重试共享单次 requestTimeoutMs 预算而非每轮重置满额', async () => {
  // requestTimeoutMs=120ms：第一次请求在 80ms 后回 400 触发能力降级，剩余仅 ~40ms，第二次请求应因预算耗尽快速失败而非再等满 120ms。
  let calls = 0;
  const model = new OpenAIModel({ baseUrl: 'https://p.example/v1', apiKey: 'k', model: 'm', timeoutMs: 10_000, reasoningEffort: 'high' }, (async (_url: unknown, init: RequestInit | undefined) => {
    calls++;
    if (calls === 1) {
      await new Promise((r) => setTimeout(r, 80));
      return new Response('stream is not supported', { status: 400 });
    }
    // 第二次请求若拿到满额预算会挂起 2000ms，验证共享预算时会被 40ms 剩余预算 abort。
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
    });
  }) as typeof fetch);
  const started = Date.now();
  await assert.rejects(model.complete([], [], 100, undefined, { requestTimeoutMs: 120, stream: true }));
  const elapsed = Date.now() - started;
  assert.equal(calls, 2);
  assert.ok(elapsed < 600, `两次适配请求应在共享 ~120ms 预算内结束，实际耗时 ${elapsed}ms`);
});

test('配置环境变量下限与运行时校验一致：SANDBOX_SIZE_LIMIT_MB=0 / SANDBOX_TIMEOUT_SECONDS=0 被拒绝', () => {
  assert.throws(() => loadConfig({ SANDBOX_SIZE_LIMIT_MB: '0' }), /SANDBOX_SIZE_LIMIT_MB/);
  assert.throws(() => loadConfig({ SANDBOX_TIMEOUT_SECONDS: '0' }), /SANDBOX_TIMEOUT_SECONDS/);
  const ok = initialRuntimeConfig(loadConfig({ SANDBOX_SIZE_LIMIT_MB: '64', SANDBOX_TIMEOUT_SECONDS: '30' }));
  assert.equal(ok.sandboxSizeLimitBytes, 64 * 1024 * 1024);
});

test('微信：-14 是门额度拒绝而非登录过期；过期/退出清理 session 但保留已批准联系人', async (t) => {
  const dir = tempDir(t, 'audit-wechat-');
  const store = openStore(dir);
  const client = new WechatClient({ token: 'tok', account: 'acc1', baseUrl: 'https://ilinkai.weixin.qq.com' }, (async () =>
    new Response(JSON.stringify({ ret: -14, errmsg: 'reply limit' }), { headers: { 'content-type': 'application/json' } })) as typeof fetch);
  await assert.rejects(client.updates('', undefined), (error: unknown) => {
    assert.ok(error instanceof WechatError);
    assert.equal(error.code, -14);
    assert.equal(error.expired, false, '-14 绝不能标记为登录过期');
    return true;
  });

  const body = new WechatBody(store, { dataDir: dir, credentialKey: () => 'ck' });
  const internals = body as unknown as { session: { token: string; account: string; baseUrl: string }; saveContacts: (c: Array<{ address: string; context: string; approved: boolean }>) => void; syncChannel: () => void };
  internals.session = { token: 'tok', account: 'acc1', baseUrl: 'https://ilinkai.weixin.qq.com' };
  internals.saveContacts([{ address: 'user-a', context: 'ctx-1', approved: true }]);
  internals.syncChannel();
  assert.equal(body.contacts().find((c) => c.approved)?.address, 'user-a');
  await body.logout();
  assert.equal(body.status().status, '未登录');
  internals.session = { token: 'tok2', account: 'acc1', baseUrl: 'https://ilinkai.weixin.qq.com' };
  internals.syncChannel();
  assert.equal(body.contacts().find((c) => c.approved)?.address, 'user-a');
});

test('timelynotify 带 query 的地址保留原参数并追加 key/title/content；WebDAV 成功响应主动释放流', async (t) => {
  let requested = '';
  const sms = new SmsChannel({ provider: 'timelynotify', notifyUrl: 'https://notify.example/push?channel=wecom', notifyDeviceKey: 'dk', notifyTitle: 'T' }, (async (url: string | URL | Request) => { requested = String(url); return new Response('ok'); }) as typeof fetch);
  const result = await sms.send({ id: 's1', intentId: 'i1', channel: 'sms', text: 'hi', createdAt: 1 });
  assert.equal(result.status, 'sent');
  const parsed = new URL(requested);
  assert.equal(parsed.searchParams.get('channel'), 'wecom');
  assert.equal(parsed.searchParams.get('key'), 'dk');
  assert.equal(parsed.searchParams.get('title'), 'T');
  assert.equal(parsed.searchParams.get('content'), 'hi');

  const dir = tempDir(t, 'audit-webdav-');
  const store = openStore(dir);
  let cancelled = 0;
  const makeRes = () => ({ ok: true, status: 200, body: { cancel: async () => { cancelled++; } } }) as unknown as Response;
  const dav = new WebDavBackup(store, dir, () => ({ webdavUrl: 'https://dav.example', webdavUser: 'u', webdavPassword: 'p', timeZone: 'Asia/Shanghai' }), (async () => makeRes()) as typeof fetch);
  await dav.run(Date.UTC(2026, 5, 1, 20));
  assert.ok(cancelled >= 3, `MKCOL/PUT/DELETE 等成功响应必须取消 body 释放连接（实际取消 ${cancelled} 次）`);
});

test('表情包去重：enable 抛错时不吞异常也不写入重复副本', (t) => {
  const dir = tempDir(t, 'audit-stickers-');
  const store = openStore(dir);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=', 'base64');
  const assetRoot = resolve(import.meta.dirname, '../assets');
  const stickers = new Stickers(assetRoot, dir, store);
  const first = stickers.add({ slug: 'custom_a', description: '测试表情', tags: [], base64: png.toString('base64') });
  assert.equal(first.duplicate, false);
  stickers.disable('custom_a');
  const beforeFiles = readdirSync(join(dir, 'custom')).length;
  const originalEnable = stickers.enable.bind(stickers);
  stickers.enable = (slug: string) => { if (slug === 'custom_a') throw new Error('启用位已满'); return originalEnable(slug); };
  assert.throws(() => stickers.add({ slug: 'custom_b', description: '重复图', tags: [], base64: png.toString('base64') }), /启用位已满/);
  assert.equal(readdirSync(join(dir, 'custom')).length, beforeFiles, '失败去重不得留下重复图片文件');
  assert.equal(stickers.list(true).filter((i) => i.custom).length, 1, '失败去重不得追加第二条 custom 记录');
});

test('HTTP 反向契约：/api/tieba/settings 非法上限返回具体 400；孤儿作品删除自愈；清空必填模型地址返回 400', async (t) => {
  const dir = tempDir(t, 'audit-http-');
  const store = openStore(dir);
  const settings = new RuntimeSettings(store, initialRuntimeConfig(loadConfig({ DATA_DIR: dir })), () => 'k');
  const config = { ...loadConfig({ DATA_DIR: dir }), port: 0, adminPassword: 'pw-audit-123' };
  const tools = new ToolHost(store, { workDir: config.artworkDir });
  const engine = new LifeEngine(store, okModel, tools, { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000 });
  const server = createApp(config, engine, store, {
    settings,
    tieba: {
      status: () => ({ enabled: false, replyEnabled: false, configured: false, dailyReplyLimit: settings.get().tiebaDailyReplyLimit, todayReplies: 0 }),
      setCredential: () => ({}), clearCredential: () => ({}), setEnabled: () => ({}), setReplyEnabled: () => ({}), check: async () => ({}),
    } as never,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  trackClose(dir, () => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'pw-audit-123' }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-life-request': '1' };

  const badLimit = await fetch(`${origin}/api/tieba/settings`, { method: 'POST', headers, body: JSON.stringify({ dailyReplyLimit: 99 }) });
  assert.equal(badLimit.status, 400);
  assert.match((await badLimit.json() as { error: string }).error, /贴吧每日回帖次数必须是 0 到 50 之间的整数/);

  const id = '11111111-2222-4333-8444-555555555555';
  mkdirSync(config.artworkDir, { recursive: true });
  writeFileSync(join(config.artworkDir, `${id}.svg`), '<svg/>');
  store.saveArtwork({ id, title: '孤儿测试', fileName: `${id}.svg`, mime: 'image/svg+xml', createdAt: Date.now() });
  unlinkSync(join(config.artworkDir, `${id}.svg`));
  const del = await fetch(`${origin}/api/works/${id}`, { method: 'DELETE', headers });
  assert.equal(del.status, 200);
  assert.equal(store.artwork(id), undefined);

  const clearRequired = await fetch(`${origin}/api/settings`, { method: 'PUT', headers, body: JSON.stringify({ modelBaseUrl: '' }) });
  assert.equal(clearRequired.status, 400);
  assert.match((await clearRequired.json() as { error: string }).error, /模型地址不能为空/);
});

test('全部前端脚本通过 node --check 语法校验（防括号缺失让 ES module 整链静默白屏）', () => {
  const root = join(import.meta.dirname, '..', 'public');
  const files = [
    ...readdirSync(join(root, 'js')).filter((name) => name.endsWith('.js')).map((name) => join(root, 'js', name)),
    join(root, 'wall.js'),
  ];
  assert.ok(files.length >= 10);
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  }
});

test('前端合约断言：清空必填文本不被静默丢弃、沙箱刷新走 loadSandbox、墙页处理 401、journal kind 中文映射', () => {
  const settingsJs = readFileSync(join(import.meta.dirname, '../public/js/settings.js'), 'utf8');
  assert.match(settingsJs, /typeof value === 'string'\) body\[name\] = value/);
  const systemJs = readFileSync(join(import.meta.dirname, '../public/js/system.js'), 'utf8');
  assert.match(systemJs, /\$\('sandbox-refresh'\)\.onclick = async \(\) => \{[\s\S]*?await refreshSandboxList\(\)/);
  assert.match(systemJs, /无法在线预览：\$\{error\.message\}/);
  assert.match(systemJs, /appendDownloadAction\(preview, path\)/);
  assert.match(systemJs, /recursive: true/);
  assert.match(systemJs, /views\.scrollTop = 0/);
  assert.match(systemJs, /\$\('tieba-bduss'\)\.placeholder = status\.configured \? '••••••••••••' : ''/);
  // 已保存密钥显示小黑点占位但真实 value 留空；模型建议列表完整渲染不再截断 60 条。
  assert.match(settingsJs, /SECRET_DOTS_PLACEHOLDER = '••••••••••••'/);
  assert.match(settingsJs, /syncSecretPlaceholders\(\);/);
  assert.doesNotMatch(settingsJs, /slice\(0, 60\)|model-suggest-hint/);
  const indexHtml = readFileSync(join(import.meta.dirname, '../public/index.html'), 'utf8');
  assert.match(indexHtml, /id="download-backup" href="\/api\/backup" download>下载本地快照<\/a>/);
  const probeTs = readFileSync(join(import.meta.dirname, '../src/model-probe.ts'), 'utf8');
  assert.doesNotMatch(probeTs, /slice\(0, 300\)/);
  const wallJs = readFileSync(join(import.meta.dirname, '../public/wall.js'), 'utf8');
  assert.match(wallJs, /addEventListener\('atri:unauthorized'/);
  const journalJs = readFileSync(join(import.meta.dirname, '../public/js/journal.js'), 'utf8');
  assert.match(journalJs, /boundary: '相处边界'/);
});

test('系统页滚动合约：分区不做内层定高滚动容器，底部为保存条与移动导航预留空间', () => {
  const css = readFileSync(join(import.meta.dirname, '../public/app.css'), 'utf8');
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(clean, /@media[^{]*\{[^{}]*\.view\[data-panel='settings'\][^{}]*\{[^}]*overflow:\s*hidden/s);
  const sysPanelBlock = clean.match(/\.sys-panel\s*\{([^}]*)\}/)?.[1] || '';
  assert.doesNotMatch(sysPanelBlock, /overflow-y\s*:|height\s*:\s*100%/);
  const sysContentBlock = clean.match(/\.sys-content\s*\{([^}]*)\}/)?.[1] || '';
  assert.doesNotMatch(sysContentBlock, /height\s*:\s*clamp/);
  assert.match(clean, /\.view\[data-panel='settings'\]\s*\{\s*padding-bottom:\s*96px;\s*\}/);
  assert.match(clean, /@media \(max-width: 960px\)[\s\S]*\.view\[data-panel='settings'\]\s*\{\s*padding-bottom:\s*calc\(168px \+ env\(safe-area-inset-bottom\)\);\s*\}/);
  // 聊天气泡配色契约：己方深底白字、对方浅底且不带白字覆盖，防止替换样式时把 .msg.mine .bubble 误改导致白字白底。
  assert.match(clean, /\.msg\.mine \.bubble\s*\{[^}]*color:\s*var\(--on-accent\)/);
  assert.doesNotMatch(clean, /^\.bubble\s*\{[^}]*color:\s*var\(--on-accent\)/m);
  assert.match(clean, /\.msg\.her \.bubble\s*\{[^}]*background:/);
  assert.match(clean, /\.bubble-sticker\s*\{[^}]*max-width:/);
});

test('单条到期提醒失败不会饿死同批后续提醒，也不会吞掉本轮自主思考', async (t) => {
  const dir = tempDir(t, 'life-reminder-isolation-');
  const now = Date.UTC(2026, 0, 1, 12); // 北京时间 20:00，处于清醒时段
  const store = openStore(dir, () => now);
  store.scheduleThought({ id: '11111111-1111-4111-8111-111111111111', thought: '第一条会失败的任务', dueAt: now - 60_000, createdAt: now - 120_000 });
  store.scheduleThought({ id: '22222222-2222-4222-8222-222222222222', thought: '第二条要成功的任务', dueAt: now - 30_000, createdAt: now - 60_000 });
  store.setSetting('life:nextBeatAt', now);
  const seenPrompts: string[] = [];
  const model: Model = { async complete(messages) {
    const text = messages.map((m) => String(m.content)).join('\n');
    if (text.includes('第一条会失败的任务')) { seenPrompts.push('first'); throw new Error('第一条提醒模型超时'); }
    if (text.includes('第二条要成功的任务')) { seenPrompts.push('second'); return { text: '第二条提醒正常完成', toolCalls: [] }; }
    seenPrompts.push('alone');
    return { text: '自主思考照常执行', toolCalls: [] };
  } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'artworks') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  }, () => now);
  const result = await life.heartbeat();
  assert.equal(result.thought, true);
  assert.deepEqual(seenPrompts, ['first', 'second', 'alone']);
  const rows = store.db.prepare('SELECT id, completed_at, last_error FROM scheduled_thoughts ORDER BY due_at').all() as Array<{ id: string; completed_at: number | null; last_error: string | null }>;
  assert.equal(rows[0]?.completed_at, null);
  assert.match(rows[0]?.last_error || '', /第一条提醒模型超时/);
  assert.notEqual(rows[1]?.completed_at, null);
  const kinds = store.events(20).map((e) => e.kind);
  assert.ok(kinds.includes('reminder_error'));
  assert.ok(kinds.includes('thought'));
});

test('路由模型缓存键包含超时：只改 timeoutMs 下一次请求立即按新超时生效', async () => {
  const { RoutedModel } = await import('../src/model-router.js');
  let timeoutMs = 50_000;
  const timeouts: number[] = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = ((ms: number) => { timeouts.push(ms); return original(ms); }) as typeof AbortSignal.timeout;
  const fetcher = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    const router = new RoutedModel(() => ({ primary: { baseUrl: 'https://primary.example/v1', apiKey: 'k', model: 'm', timeoutMs } }), fetcher);
    await router.complete([{ role: 'user', content: 'hi' }], [], 50, undefined, { stream: false, requestTimeoutMs: 50_000 });
    timeoutMs = 10_000;
    await router.complete([{ role: 'user', content: 'hi' }], [], 50, undefined, { stream: false, requestTimeoutMs: 50_000 });
    assert.ok(timeouts[0]! > 45_000, `首次应接近 50s：${timeouts[0]}`);
    assert.ok(timeouts[1]! <= 10_000, `改小后应不超过 10s：${timeouts[1]}`);
  } finally { AbortSignal.timeout = original; }
});

test('朋友圈互动游标只由 reactions-seen 决定不倒退，评论失败落 failed 账本', async (t) => {
  const { Wall } = await import('../src/wall.js');
  const dir = tempDir(t, 'wall-cursor-');
  let now = 10_000;
  const store = openStore(dir, () => now);
  const wall = new Wall(store, dir, () => now);
  const note = wall.post('her', '她的便签');
  now = 20_000;
  wall.comment(note.id, 'him', '他的评论');
  now = 30_000;
  wall.markSeen({ notes: false, reactions: true });
  assert.equal(wall.reactionsForHer().length, 0);
  // 只读便签推进 wall:seen 或 wall:seen 仍为 0 时，互动都不应重复出现。
  assert.equal(store.setting('wall:seen', 0), 0);
  now = 40_000;
  assert.equal(wall.reactionsForHer().length, 0, '互动游标不能被较小的便签游标拉回去重播');

  const commentKey = 'test-wall-comment-fail';
  store.db.exec("CREATE TRIGGER fail_comment_insert BEFORE INSERT ON wall_comments BEGIN SELECT RAISE(ABORT, 'comment insert boom'); END");
  assert.throws(() => wall.comment(note.id, 'her', '会失败的评论', commentKey), /comment insert boom/);
  assert.equal(store.effect(commentKey)?.status, 'failed');
});

test('模型列表拉取超过 300 条完整返回不截断；AppArmor profile 与 compose 配置一致', async () => {
  const { listModels } = await import('../src/model-probe.js');
  const ids = Array.from({ length: 350 }, (_, i) => `model-${i}`);
  const fetcher = (async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 })) as typeof fetch;
  const models = await listModels({ baseUrl: 'https://models.example/v1', apiKey: 'k', model: '', timeoutMs: 5000 }, fetcher);
  assert.equal(models.length, 350);
  assert.equal(models.at(-1), 'model-349');

  const root = join(import.meta.dirname, '..');
  const profile = readFileSync(join(root, 'deploy/apparmor/little-life-bwrap'), 'utf8');
  assert.match(profile, /^profile little-life-bwrap flags=/m);
  assert.match(profile, /\n  mount,\n/);
  const compose = readFileSync(join(root, 'compose.yaml'), 'utf8');
  assert.match(compose, /- apparmor:\$\{APPARMOR_PROFILE:-docker-default\}/);
});
