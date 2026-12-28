import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Memory } from '../src/db/store.js';
import { restore } from '../scripts/restore.js';

function withStore(fn: (store: Store, tick: (ms: number) => void) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'atri-store-test-'));
  let clock = 1_700_000_000_000;
  const store = new Store(join(dir, 'atri.db'), () => clock);
  try {
    fn(store, (ms) => {
      clock += ms;
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('存储兼容：schema 全部 kernel_* 表齐备，事件编码与老格式一致', () => {
  withStore((store) => {
    const tables = (
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    for (const t of [
      'kernel_peers',
      'kernel_turns',
      'kernel_events',
      'kernel_outbox',
      'kernel_memories',
      'kernel_settings',
      'kernel_jobs',
      'kernel_embeddings',
      'kernel_usage',
      'kernel_wall',
      'kernel_wall_reactions',
      'kernel_tool_runs',
      'llm_calls',
      'tool_ledger',
    ])
      assert.ok(tables.includes(t), `缺少表 ${t}`);

    const peer = 'wechat:acc:him@im.wechat';
    store.receive(
      peer,
      'msg-1',
      JSON.stringify({ text: '早安', media: [{ path: 'media/a.png', mime: 'image/png' }] }),
      Date.now() + 1000,
    );
    // 纯字符串收到事件也兼容
    store.appendEvent(peer, 'diary', { content: '今天很开心', emotion: 0.6 });
    const turn = store.beginTurn(peer, 'chat');
    store.endTurn(turn.id, 'failed', 'HTTP 503 upstream down');
    store.appendEvent(peer, 'said', { type: 'sticker', slug: 'happy' });

    const rows = store.eventsAscending(peer, [], 20);
    const received = rows.find((r) => r.kind === 'received')!;
    assert.equal(JSON.parse(received.content).text, '早安');
    const diary = rows.find((r) => r.kind === 'diary')!;
    assert.equal(JSON.parse(diary.content).emotion, 0.6);
    // failure 必须是裸字符串（老格式契约），不能被包成 {"text":...}
    const failure = rows.find((r) => r.kind === 'failure')!;
    assert.equal(failure.content, 'HTTP 503 upstream down');
    const said = rows.find((r) => r.kind === 'said')!;
    assert.deepEqual(JSON.parse(said.content), { type: 'sticker', slug: 'happy' });
  });
});

test('存储：他新发来的消息绝不取消她已排队的 outbox 气泡', () => {
  withStore((store, tick) => {
    const peer = 'wechat:a:b';
    const q = store.enqueueBubbles(peer, 'turn-1', [
      { type: 'text', text: '第一句' },
      { type: 'text', text: '第二句' },
    ]);
    assert.equal(q.length, 2);
    // 排队途中他发来新消息
    tick(1000);
    store.receive(peer, 'k1', '等等我想说一下', Date.now() + 5000);
    assert.deepEqual(
      store.pendingOutbox(peer).map((x) => x.part.text),
      ['第一句', '第二句'],
    );
  });
});

test('存储：claimOutbox 原子抢占、sent 写 said 事件、unknown 不阻塞后续气泡并自动过期', () => {
  withStore((store, tick) => {
    const peer = 'wechat:a:b';
    const q = store.enqueueBubbles(peer, 'turn-1', [
      { type: 'text', text: 'A' },
      { type: 'text', text: 'B' },
      { type: 'text', text: 'C' },
    ]);
    assert.equal(store.claimOutbox(q[0]!.id), true);
    assert.equal(store.claimOutbox(q[0]!.id), false);
    store.finishOutbox(q[0]!.id, 'sent');
    // 第二条 unknown
    assert.equal(store.claimOutbox(q[1]!.id), true);
    store.finishOutbox(q[1]!.id, 'unknown', '网络抖动');
    // unknown 不挡第三条 pending 被领取发送
    assert.equal(store.claimOutbox(q[2]!.id), true);
    store.finishOutbox(q[2]!.id, 'sent');
    const said = store.eventsAscending(peer, ['said'], 10);
    assert.equal(said.length, 2);
    assert.equal(store.unresolvedDeliveries(peer).length, 1);

    tick(130_000);
    assert.ok(store.expireStaleOutbox(120_000) >= 1);
    assert.equal(store.allOutbox(peer, 10).find((o) => o.id === q[1]!.id)?.status, 'failed');
  });
});

test('存储：超过 1 小时的陈旧 pending 自动取消并留一条 unsaid 心事，不变成僵尸消息轰炸', () => {
  withStore((store, tick) => {
    const peer = 'wechat:a:b';
    store.enqueueBubbles(peer, 'turn-old', [{ type: 'text', text: '几小时前想说的话' }]);
    tick(3_700_000);
    store.expireStaleOutbox(120_000);
    assert.equal(store.pendingOutbox(peer).length, 0);
    const unsaid = store.worries(peer).filter((w) => w.unsaid);
    assert.equal(unsaid.length, 1);
    assert.ok(unsaid[0]!.content.includes('几小时前想说的话'));
  });
});

test('存储：心事按关键词放下、记忆取代（supersede）、remapPeers 迁移账号身份与设置键', () => {
  withStore((store) => {
    const oldPeer = 'wechat:old@im.bot:him1@im.wechat';
    const newPeer = 'wechat:new@im.bot:him1@im.wechat';
    const wid = store.addWorry(oldPeer, { content: '明天提醒他带伞' });
    store.addWorry(oldPeer, { content: '门关了没说出口的话', unsaid: true });
    assert.equal(store.worries(oldPeer).length, 2);
    assert.deepEqual(store.releaseWorries(oldPeer, ['带伞']), [wid]);
    assert.equal(store.worries(oldPeer).length, 1);

    const m1: Memory = {
      id: 'm1',
      content: '他不喜欢吃香菜',
      gist: '不吃香菜',
      kind: 'stated',
      sources: [],
      status: 'active',
      detail: 0.8,
      importance: 0.7,
      emotion: 0,
      consolidation: 0.3,
      createdAt: 1,
      evaluatedAt: 1,
      lastRehearsedAt: 1,
    };
    store.saveMemory(oldPeer, m1);
    const m2: Memory = { ...m1, id: 'm2', content: '他现在吃香菜了' };
    store.saveMemory(oldPeer, m2, ['m1']);
    assert.deepEqual(
      store.memories(oldPeer).map((m) => m.id),
      ['m2'],
    );
    assert.equal(store.memories(oldPeer, true).find((m) => m.id === 'm1')?.status, 'superseded');

    store.setSetting('notes:' + oldPeer, '他的专属备注');
    store.enqueueBubbles(oldPeer, 'turn-r', [{ type: 'text', text: '待投递' }]);
    store.remapPeers('old@im.bot', 'new@im.bot');
    assert.equal(store.memories(newPeer).length, 1);
    assert.equal(store.pendingOutbox(newPeer).length, 1);
    assert.equal(store.setting<string>(`notes:${newPeer}`, ''), '他的专属备注');
    assert.equal(store.events(newPeer).length > 0, true);
  });
});

test('恢复脚本：目标已有数据库时拒绝恢复且不动原文件；备份文件含自定义表数据', () => {
  const base = mkdtempSync(join(tmpdir(), 'atri-restore-test-'));
  try {
    const srcData = join(base, 'src');
    const backupDir = join(base, 'backup');
    mkdirSyncSafe(srcData);
    mkdirSyncSafe(join(backupDir, 'custom'));
    const s1 = new Store(join(srcData, 'atri.db'));
    s1.setSetting('marker', 'hello');
    s1.close();
    copyFileSyncSafe(join(srcData, 'atri.db'), join(backupDir, 'atri.db'));
    requireWriteFile(join(backupDir, 'custom', 'a.txt'), 'sticker');

    const dstData = join(base, 'dst');
    restore(backupDir, dstData);
    const s2 = new Store(join(dstData, 'atri.db'));
    assert.equal(s2.setting('marker', ''), 'hello');
    s2.close();
    assert.ok(existsSync(join(dstData, 'custom', 'a.txt')));

    assert.throws(() => restore(backupDir, dstData), /拒绝恢复/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
function mkdirSyncSafe(p: string) {
  mkdirSync(p, { recursive: true });
}
function copyFileSyncSafe(a: string, b: string) {
  copyFileSync(a, b);
}
function requireWriteFile(p: string, s: string) {
  writeFileSync(p, s);
}
