import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { TiebaSense } from '../src/environment/tieba.js';
import { WebSense, timeRangeParam } from '../src/environment/web-sense.js';
import { WorldSim } from '../src/environment/world.js';

test('网页眼睛：搜索请求有界，时间范围映射正确，不读取私网地址', async () => {
  assert.equal(timeRangeParam('day'), 'd');
  assert.equal(timeRangeParam('month'), 'm');
  assert.equal(timeRangeParam('never'), undefined);
  let body: Record<string, unknown> | undefined;
  const web = new WebSense(
    () => 'test',
    (async (_input: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        results: [{ title: '公开结果', content: '一段资料摘要', url: 'https://example.com/a', published_date: '2026-12-30' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  );
  const results = await web.search('天气', 'day');
  assert.equal(results[0]?.title, '公开结果');
  assert.equal(body?.query, '天气');
  assert.equal(body?.time_range, 'd');
  await assert.rejects(web.open('http://127.0.0.1:3000'), /公开 HTTP/);
});

test('贴吧眼睛：默认关闭、只读并锁定百度贴吧域名', async (t) => {
  const opened: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'little-life-tieba-'));
  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tieba = new TiebaSense({
    enabled: () => true,
    store,
    credentialKey: () => 'local-test-admin-password',
    web: {
      async open(url) {
        opened.push(url);
        return { url, content: '贴吧内容', fetchedAt: '2026-12-30T00:00:00.000Z' };
      },
    },
  });
  const page = await tieba.search('猫猫', 2);
  assert.match(page.url, /tieba\.baidu\.com/);
  assert.match(page.url, /pn=10/);
  assert.deepEqual(opened, [page.url]);
  const disabled = new TiebaSense({
    enabled: () => false,
    store,
    credentialKey: () => 'local-test-admin-password',
    web: { open: async () => ({ url: '', content: '', fetchedAt: '' }) },
  });
  await assert.rejects(disabled.search('猫'), /还没有打开/);
});

test('世界模拟：同一天稳定、跨天持久记录，不依赖外部网络', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-world-'));
  let now = Date.UTC(2026, 11, 30, 10);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const world = new WorldSim(store, 'Asia/Shanghai', () => now);
  const first = world.observe();
  const second = world.observe(now + 20 * 60_000);
  assert.equal(first.date, second.date);
  assert.equal(first.weather, second.weather);
  assert.deepEqual(first.events, second.events);
  assert.equal(store.countEvents('world_day', 0), 1);
  now += 86_400_000;
  world.observe();
  assert.equal(store.countEvents('world_day', 0), 2);
});

test('世界模拟：学年按月日循环，下一年夏天不会永久停在寒假', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-world-cycle-'));
  let now = Date.UTC(2028, 6, 15, 10);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const world = new WorldSim(store, 'Asia/Shanghai', () => now);
  assert.equal(world.observe().term, '暑假');
});

test('世界模拟：连续三十天只推进持久世界，不额外消耗模型调用且会跨学期', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-world-30d-'));
  let now = Date.UTC(2026, 5, 20, 10);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const world = new WorldSim(store, 'Asia/Shanghai', () => now);
  const snapshots = [];
  for (let index = 0; index < 30; index++) {
    snapshots.push(world.observe());
    now += 86_400_000;
  }
  assert.ok(snapshots.some((snapshot) => snapshot.term === '春季学期'));
  assert.ok(snapshots.some((snapshot) => snapshot.term === '暑假'));
  assert.equal(store.countEvents('world_day', 0), 30);
  assert.equal(store.usageSince(0).calls, 0);
});
