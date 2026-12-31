import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelHub } from '../src/body/channels.js';
import type { Model } from '../src/llm.js';
import { LifeEngine } from '../src/life.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';
import { WorldSim } from '../src/environment/world.js';

const DAY = 86_400_000;

test('三十天假时钟全引擎：重启、提醒、日记、世界和收据保持长期一致', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-longevity-'));
  let now = Date.UTC(2026, 0, 1, 1);
  let store = new Store(join(dir, 'life.sqlite'), () => now);
  let modelCalls = 0;
  const sent: string[] = [];
  const hub = new ChannelHub([{ channel: 'wechat', async send(message) { sent.push(message.text); return { status: 'sent' as const }; } }]);
  const model: Model = { async complete(messages) {
    modelCalls++;
    const context = messages.map((message) => String(message.content)).join('\n');
    if (context.includes('整理这一天')) return { text: '今天的真实生活已经收好。', toolCalls: [] };
    if (context.includes('约定已经到期')) return { text: '约定的这件事处理完了。', toolCalls: [] };
    return { text: '这一天我听见了。', toolCalls: [] };
  } };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (let day = 0; day < 30; day++) {
    now = Date.UTC(2026, 0, 1 + day, 4);
    const tools = new ToolHost(store, { workDir: join(dir, 'artworks') }, () => now, hub);
    const world = new WorldSim(store, () => 'Asia/Shanghai', () => now);
    const life = new LifeEngine(store, model, tools, {
      timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 2, autonomousIntervalMs: 60 * 60_000, autonomousEnabled: false, wakeTime: '08:00', sleepTime: '00:00', diaryTime: '12:00',
    }, () => now, hub, world);
    await life.chat('同一句普通问候', 'wechat', [], `day-${day}`);
    await life.chat('同一句普通问候', 'wechat', [], `day-${day}`);
    if (day === 0) store.scheduleThought({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', thought: '第二天再看看这件事', dueAt: now + DAY, createdAt: now });
    await life.heartbeat();
    assert.equal(world.observe(now).date, `2026-01-${String(day + 1).padStart(2, '0')}`);
    if (day % 7 === 6) { store.close(); store = new Store(join(dir, 'life.sqlite'), () => now); }
  }
  assert.equal(store.countEvents('user_wechat', 0), 30);
  assert.equal(store.countEvents('diary', 0), 30);
  assert.equal(store.countEvents('reminder', 0), 1);
  assert.equal(sent.length, 30);
  assert.equal(store.inboundStatus('wechat:day-0'), 'complete');
  store.pruneOperationalData(now - 90 * DAY);
  assert.equal(store.unresolvedThoughts().length, 0);
  assert.ok(modelCalls <= 64);
});
