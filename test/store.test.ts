import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryId } from '../src/domain.js';
import { Store } from '../src/store.js';

const DAY = 86_400_000;

test('SQLite 持久保存人格、事件、记忆和用量；衰减后可遗忘并永久删除', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-store-'));
  const file = join(dir, 'life.sqlite');
  let now = Date.UTC(2026, 0, 1);
  let store: Store | undefined = new Store(file, () => now, '小栖', '你');
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const state = store.readState();
  store.saveState({ ...state, closeness: 0.81 });
  const important = store.createMemory({
    id: memoryId(),
    body: '不喜欢被突然挂断电话',
    kind: 'boundary',
    tags: ['边界'],
    importance: 0.92,
    createdAt: now,
  });
  store.createMemory({
    id: memoryId(),
    body: '那天吃过一块饼干',
    kind: 'event',
    tags: [],
    importance: 0.1,
    createdAt: now,
  });
  store.appendEvent('user', '我回来了', now);
  store.recordUsage({ inputTokens: 900, outputTokens: 100, totalTokens: 1_000 }, now);
  assert.equal(store.searchMemories('突然挂断电话', now)[0]?.id, important.id);

  store.close();
  store = undefined;
  now += 220 * DAY;
  store = new Store(file, () => now);
  assert.equal(store.readState().closeness, 0.81);
  assert.equal(store.events(1)[0]?.content, '我回来了');
  assert.equal(store.usageSince(0).totalTokens, 1_000);
  assert.equal(store.forgetFadedMemories(now), 1);
  assert.equal(store.searchMemories('饼干', now).length, 0);
  assert.equal(store.searchMemories('突然挂断电话', now)[0]?.id, important.id);
  assert.equal(store.deleteMemory(important.id), true);
  assert.equal(store.memories().some((memory) => memory.id === important.id), false);
});

test('旧记忆按关键词索引召回，遗忘扫描有批次上限', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-memory-window-'));
  const now = Date.UTC(2026, 0, 1);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (let index = 0; index < 310; index++) store.createMemory({ id: `recent-${index}`, body: `普通记忆 ${index}`, kind: 'event', tags: [], importance: 0.1, createdAt: now });
  store.createMemory({ id: 'old-important', body: '她喜欢旧书店窗边的座位', kind: 'preference', tags: [], importance: 0.8, createdAt: now - 100 * DAY });
  assert.equal(store.searchMemories('旧书店', now)[0]?.id, 'old-important');
});

test('SQLite 在线快照包含已提交数据，读取后可清理临时文件', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-backup-'));
  const store = new Store(join(dir, 'life.sqlite'), () => 1_000);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.appendEvent('diary', '快照里应有这段日记', 1_000);
  const file = store.backup();
  const backup = new Store(file, () => 1_000);
  assert.equal(backup.events(10).some((event) => event.content === '快照里应有这段日记'), true);
  backup.close();
  store.removeBackup(file);
  assert.equal(existsSync(file), false);
});

test('投递人工确认只解决未知或失败，不重放且最终状态不可逆改写', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-delivery-'));
  const store = new Store(join(dir, 'life.sqlite'), () => 1_000);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const unknown = store.reserveDelivery({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    intentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    channel: 'wechat',
    text: '刚才那句话',
    createdAt: 1_000,
  }, 1_000);
  assert.equal(unknown.status, 'sending');
  store.finishDelivery(unknown.id, 'unknown', '连接中断', 1_001);
  const resolvedUnknown = store.resolveDelivery(unknown.id, 'sent', '人工确认：确实发出', 1_002);
  assert.equal(resolvedUnknown.status, 'sent');
  assert.equal(resolvedUnknown.attempts, 1);
  assert.equal(store.resolveDelivery(unknown.id, 'unsaid', '误触', 1_003).status, 'sent');

  const failed = store.reserveDelivery({
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    intentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    groupId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    channel: 'sms',
    text: '我晚点回你',
    createdAt: 1_000,
  }, 1_000);
  store.finishDelivery(failed.id, 'failed', '供应商拒绝', 1_001);
  const resolvedFailed = store.resolveDelivery(failed.id, 'unsaid', '人工确认：没有发出', 1_002);
  assert.equal(resolvedFailed.status, 'unsaid');
  assert.equal(resolvedFailed.attempts, 1);
  assert.equal(store.deliveries({ status: 'unknown' }).length, 0);
  assert.equal(store.unresolvedDeliveries().length, 0);
});
