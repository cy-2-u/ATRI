import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ChannelHub } from '../src/body/channels.js';
import { LifeEngine } from '../src/life.js';
import type { Completion, Model, ChatMessage } from '../src/llm.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';
import { Stickers } from '../src/stickers.js';
import { Wall } from '../src/wall.js';
import { MemoryIndex, EmbeddingClient } from '../src/memory-vectors.js';
import { PromptBuilder } from '../src/prompt.js';
import { createApp } from '../src/server.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { initialRuntimeConfig, RuntimeSettings } from '../src/settings.js';
import type { ChannelMessage, DeliveryResult } from '../src/core/ports.js';

interface SimEnv {
  dir: string;
  now: number;
  store: Store;
  hub: ChannelHub;
  sentText: string[];
  sentImages: Buffer[];
  smsText: string[];
  doorOpen: { value: boolean };
  tools: ToolHost;
  stickers: Stickers;
  wall: Wall;
  reopen: () => void;
  close: () => void;
}

function makeEnv(t: { after(fn: () => void): void }, label: string, startIso = '2027-01-01T04:00:00Z'): SimEnv {
  const dir = mkdtempSync(join(tmpdir(), `sim-${label}-`));
  let clock = Date.parse(startIso);
  const file = join(dir, 'life.sqlite');
  const store = new Store(file, () => clock);
  const sentText: string[] = [];
  const sentImages: Buffer[] = [];
  const smsText: string[] = [];
  const doorOpen = { value: true };
  const hub = new ChannelHub([
    {
      channel: 'wechat',
      async send(m: ChannelMessage): Promise<DeliveryResult> {
        if (!doorOpen.value) return { status: 'failed', detail: 'DOOR_CLOSED' };
        sentText.push(m.text);
        return { status: 'sent' };
      },
    },
    {
      channel: 'sms',
      async send(m: ChannelMessage): Promise<DeliveryResult> {
        smsText.push(m.text);
        return { status: 'sent' };
      },
    },
  ]);
  const stickers = new Stickers(resolve(import.meta.dirname, '../assets'), dir, store);
  const wall = new Wall(store, dir, () => clock);
  let activeStore = store;
  const tools = new ToolHost(store, {
    workDir: join(dir, 'artworks'),
    timeZone: () => 'Asia/Shanghai',
    stickers,
    wall,
    wechatImage: { async sendImage(bytes: Buffer) { sentImages.push(bytes); return { status: 'sent' as const }; } },
  }, () => clock, hub);
  const env: SimEnv = {
    dir,
    get now() { return clock; },
    set now(v: number) { clock = v; },
    store,
    hub, sentText, sentImages, smsText, doorOpen, tools, stickers, wall,
    reopen() {
      activeStore.close();
      activeStore = new Store(file, () => clock);
      activeStore.recoverThoughtClaims(clock);
      activeStore.recoverInterruptedDeliveries(clock);
      activeStore.markInboundWorkUncertain();
    },
    close() {
      try { activeStore.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  Object.defineProperty(env, 'store', { get: () => activeStore });
  t.after(() => env.close());
  return env;
}

function scriptedModel(steps: Completion[], seenMessages?: ChatMessage[][]): Model {
  return {
    async complete(messages: ChatMessage[]): Promise<Completion> {
      if (seenMessages) seenMessages.push(messages.map((m) => ({ ...m })));
      const next = steps.shift();
      if (!next) throw new Error('模拟模型脚本耗尽');
      return next;
    },
  };
}

function makeLife(env: SimEnv, model: Model, overrides: Record<string, unknown> = {}, tools?: ToolHost): LifeEngine {
  return new LifeEngine(env.store, model, tools ?? env.tools, {
    timeZone: 'Asia/Shanghai',
    maxTokens: 1024,
    maxToolRounds: 4,
    autonomousIntervalMs: 90 * 60_000,
    autonomousEnabled: false,
    wakeTime: '08:00',
    sleepTime: '00:00',
    diaryTime: '23:30',
    ...overrides,
  }, () => env.now, env.hub, undefined, { stickers: env.stickers, wall: env.wall });
}

test('SIM-1 崩溃重启遗留 processing 入站：不自动重放，但必须进入人工待核对列表且可确认/重试', (t) => {
  const env = makeEnv(t, 'inbound-restart');
  env.store.saveInboundWork({ eventKey: 'wechat:crash-1', source: 'wechat', text: '重启前正在处理的消息', media: [] });
  assert.equal(env.store.claimInbound('wechat:crash-1', 'owner-before-crash', env.now), 'claimed');

  env.reopen();
  env.now += 60_000; // 越过 30 秒合并批避让窗口

  assert.equal(env.store.inboundStatus('wechat:crash-1'), 'uncertain');
  assert.deepEqual(env.store.uncertainInboundWork().map((i) => i.eventKey), ['wechat:crash-1']);
  assert.deepEqual(env.store.recoverableInboundWork(50, env.now - 30_000), [], '已产生过处理过程的消息绝不自动重放');
  assert.equal(env.store.retryInbound('wechat:crash-1', env.now), true, '人工点击重试必须生效');
  assert.deepEqual(env.store.recoverableInboundWork(50, env.now - 30_000).map((i) => i.eventKey), ['wechat:crash-1']);

  // 认领超过 30 分钟自动转 uncertain 时，inbound_work 也同步转 uncertain（不留下永远卡在 pending 的尾巴）
  env.store.saveInboundWork({ eventKey: 'wechat:timeout', source: 'wechat', text: '超时消息', media: [] });
  env.store.claimInbound('wechat:timeout', 'owner-slow', env.now);
  env.store.claimInbound('wechat:timeout', 'owner-next', env.now + 31 * 60_000);
  assert.equal(env.store.inboundStatus('wechat:timeout'), 'uncertain');
  assert.ok(env.store.uncertainInboundWork().some((i) => i.eventKey === 'wechat:timeout'), '超时转 uncertain 后必须出现在待核对列表');
});

test('SIM-2 模型上下文对话窗口不被投递回执或模拟社交事件挤空，也不把模拟室友的话混进“最近几段对话”', async (t) => {
  const env = makeEnv(t, 'context-window');
  for (let i = 0; i < 12; i++) {
    env.now += 1000;
    env.store.appendEvent('social', `米卡（模拟室友）：第 ${i} 条日常小事`, env.now);
  }
  env.now += 1000;
  env.store.appendEvent('user_wechat', '第一条问题', env.now);
  env.now += 1000;
  for (let i = 1; i <= 5; i++) {
    env.now += 1000;
    env.store.appendEvent('assistant', `第${i}条回答`, env.now, 'wechat');
    env.store.appendEvent('delivery_sent', '{"text":"回答"}', env.now);
    env.now += 1000;
    env.store.appendEvent('user_wechat', `第${i + 1}条问题`, env.now);
  }
  env.now += 1000;
  const life = makeLife(env, scriptedModel([{ text: '好的', toolCalls: [] }]));
  await life.chat('最新问题', 'wechat', [], 'ctx-new');

  const pb = new PromptBuilder(env.store, 'Asia/Shanghai');
  const built = pb.build({ state: env.store.readState(), mode: 'conversation', now: env.now, currentText: '最新问题' });
  const contextText = built.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
  const historyBlock = contextText.match(/最近几段对话：\n([\s\S]*?)\n还没完成的提醒/)?.[1] ?? contextText.match(/最近几段对话：\n([\s\S]*)/)?.[1] ?? '';
  assert.ok(historyBlock.includes('第一条问题'), `上下文必须包含早期真实对话，实际历史：\n${historyBlock}`);
  assert.ok(historyBlock.includes('第5条回答'), '上下文必须包含近期助手回复');
  assert.ok(!historyBlock.includes('米卡（模拟室友）'), '模拟室友生活事件不能混进最近对话');
  assert.ok(!historyBlock.includes('对方(微信)：最新问题'), '当前输入不应在历史里重复');
  assert.equal(built.at(-1)?.role, 'user');
  assert.equal(built.at(-1)?.content, '最新问题');
});

test('SIM-3 单字查询记忆召回：本地哈希向量与纯 SQL 检索都能搜到“猫”，遗忘后不再召回', async (t) => {
  const env = makeEnv(t, 'memory-single-char');
  const vectors = new MemoryIndex(env.store, new EmbeddingClient(() => ({})), () => env.now);
  const tools = new ToolHost(env.store, {
    workDir: join(env.dir, 'art'),
    onMemorySaved: (m) => vectors.indexLocal(m),
    memorySearch: (q, limit) => vectors.search(q, limit, env.now).map((m) => ({ id: m.id, kind: m.kind, body: m.body })),
  }, () => env.now);

  await tools.execute('remember', JSON.stringify({ fact: '对方家里养了一只叫雪球的橘猫', kind: 'other', importance: 0.8 }), {});
  const byVector = await tools.execute('search_memory', JSON.stringify({ query: '猫' }), {});
  assert.match(byVector.text, /雪球/, `向量检索必须命中单字“猫”，实际：${byVector.text}`);
  const bySql = env.store.searchMemories('猫', env.now, 5);
  assert.equal(bySql.length, 1, '纯 SQL 回退检索也必须命中单字');

  const id = bySql[0]!.id;
  await tools.execute('forget_memory', JSON.stringify({ memory_id: id }), {});
  const afterForget = await tools.execute('search_memory', JSON.stringify({ query: '猫' }), {});
  assert.ok(!afterForget.text.includes(id), '遗忘后的记忆不能再被检索出来');
});

test('SIM-4 内联表情归属最终回复轮：中间工具轮的标签不被误发；工具发过表情时不重复补发', async (t) => {
  const env = makeEnv(t, 'inline-final-round');
  const model = scriptedModel([
    { text: '我想想 [表情：委屈]', toolCalls: [{ id: 'm1', name: 'remember', arguments: JSON.stringify({ fact: '喜欢下雨天' }) }] },
    { text: '好啦，就这么说定。', toolCalls: [] },
  ]);
  const life = makeLife(env, model);
  await life.chat('我们约定一下', 'wechat', [], 'inl-1');
  assert.equal(env.sentImages.length, 0, '中间工具轮的过渡表情不应发给用户');
  assert.deepEqual(env.sentText, ['好啦，就这么说定。']);

  const model2 = scriptedModel([
    { text: '', toolCalls: [{ id: 'st', name: 'send_sticker', arguments: JSON.stringify({ slug: '偷瞄' }) }] },
    { text: '再看这个 [表情：抱抱]', toolCalls: [] },
  ]);
  const life2 = makeLife(env, model2);
  await life2.chat('再发一个看看', 'wechat', [], 'inl-2');
  assert.equal(env.sentImages.length, 1, '工具轮已发表情，收尾不再自动补发内联表情');
  const assistants = env.store.events(50).filter((e) => e.kind === 'assistant').map((e) => e.content);
  assert.ok(assistants.at(-1)?.includes('[表情：偷瞄]') && !assistants.at(-1)?.includes('抱抱'));
});

test('SIM-5 跨工具轮幂等：同一轮思考里跨多个工具轮重复 publish / react 不会重复发朋友圈或重复评论', async (t) => {
  const env = makeEnv(t, 'cross-round-idempotent');
  const note = env.wall.post('him', '今天天气真好');
  const model = scriptedModel([
    { text: '', toolCalls: [{ id: 'p1', name: 'publish', arguments: JSON.stringify({ text: '窗外下雪了' }) }] },
    { text: '', toolCalls: [
      { id: 'p2', name: 'publish', arguments: JSON.stringify({ text: '窗外下雪了' }) },
      { id: 'r1', name: 'react', arguments: JSON.stringify({ id: note.id, like: true, text: '是呀' }) },
    ] },
    { text: '', toolCalls: [{ id: 'r2', name: 'react', arguments: JSON.stringify({ id: note.id, like: true, text: '是呀' }) }] },
    { text: '发好了', toolCalls: [] },
  ]);
  const life = makeLife(env, model);
  await life.chat('发一条朋友圈吧', 'wechat', [], 'idem-1');
  const herNotes = env.wall.list().filter((n) => n.from === 'her' && n.text === '窗外下雪了');
  assert.equal(herNotes.length, 1, '跨工具轮重试 publish 不得产生重复便签');
  const freshNote = env.wall.note(note.id)!;
  assert.equal(freshNote.comments.filter((c) => c.text === '是呀').length, 1, '跨工具轮重试评论不得发两遍');
});

test('SIM-6 朋友圈游标：指定 read_wall(id) 或 react 一条便签不会把其他未读便签/互动一并吞掉', async (t) => {
  const env = makeEnv(t, 'wall-cursor');
  env.now = 10_000;
  const first = env.wall.post('him', '第一条便签');
  env.now = 20_000;
  const second = env.wall.post('him', '第二条未读便签');
  env.now = 25_000;
  const herNote = env.wall.post('her', '她的便签');
  env.wall.like(herNote.id, 'him');
  env.now = 26_000;
  env.wall.comment(herNote.id, 'him', '给她的评论');

  assert.equal(env.wall.unseenByHer().count, 2);
  const beforeReactions = env.wall.reactionsForHer().length;
  assert.ok(beforeReactions >= 2);

  await env.tools.execute('read_wall', JSON.stringify({ id: first.id }), { turnId: 'w1' });
  assert.equal(env.wall.unseenByHer().count, 2, '指定 id 读单条不能推进全局便签游标');
  assert.equal(env.wall.reactionsForHer().length, beforeReactions, '读便签不应动互动游标');

  await env.tools.execute('react', JSON.stringify({ id: second.id, like: true }), { turnId: 'w2' });
  assert.equal(env.wall.unseenByHer().count, 2, '回应单条便签不能把其他未读便签标成已读');

  await env.tools.execute('read_wall', JSON.stringify({ limit: 10 }), { turnId: 'w3' });
  assert.equal(env.wall.unseenByHer().count, 0);
});

test('SIM-7 门关闭 unsaid 全链路：话发不出时不伪装成已说出口，模型后续能通过 read_history 查到这句未说出口的话', async (t) => {
  const env = makeEnv(t, 'door-unsaid-history');
  env.doorOpen.value = false;
  const model = scriptedModel([{ text: '门关了但我想说晚安', toolCalls: [] }]);
  const life = makeLife(env, model);
  await life.chat('睡了吗', 'wechat', [], 'door-1');
  assert.deepEqual(env.sentText, []);
  const assistantEvents = env.store.events(20).filter((e) => e.kind === 'assistant');
  assert.equal(assistantEvents.length, 0, '门关闭未送达的话绝不能记成 assistant 已说出口');

  const toolsPlain = new ToolHost(env.store, { workDir: join(env.dir, 'art') }, () => env.now);
  const history = await toolsPlain.execute('read_history', JSON.stringify({ limit: 10 }), {});
  assert.ok(history.text.includes('门关了但我想说晚安'), `read_history 必须能查到未说出口的话，实际：${history.text}`);
  assert.ok(history.text.includes('未说出口'));
});

test('SIM-8 提醒与约定：提示词里列出待办编号，模型能按编号取消待核对或普通提醒', async (t) => {
  const env = makeEnv(t, 'reminder-cancel');
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  env.store.scheduleThought({ id, thought: '提醒带伞', dueAt: env.now + 600_000, createdAt: env.now });
  const pb = new PromptBuilder(env.store, 'Asia/Shanghai');
  const conv = pb.build({ state: env.store.readState(), mode: 'conversation', now: env.now, currentText: '帮我改改提醒' });
  const sys = conv.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
  assert.ok(sys.includes(id), '对话上下文必须能看到待办编号才能调用 cancel_schedule');
  const reminderBuild = pb.build({ state: env.store.readState(), mode: 'reminder', now: env.now, currentText: '提醒带伞', reminderId: id });
  assert.ok(reminderBuild.some((m) => String(m.content).includes(id)), '提醒触发时也必须带上本条约定编号以便改期');

  assert.equal(env.store.claimThought(id, 'owner', env.now + 600_000), true);
  env.store.releaseThought(id, 'owner', '中断', env.now + 600_100, true);
  assert.equal(env.store.unresolvedThoughts().length, 1);
  const cancelled = await env.tools.execute('cancel_schedule', JSON.stringify({ id }), { turnId: 'c1' });
  assert.match(cancelled.text, /已经放下这件心事/);
  assert.equal(env.store.unresolvedThoughts().length, 0);
});

test('SIM-9 聊天页数据源全链路：微信/短信来信都进入对话流，账本清理后 assistant 摘要不会“复活”成重复气泡', async (t) => {
  const env = makeEnv(t, 'chat-page-source', '2026-01-01T04:00:00Z');
  const baseCfg: AppConfig = { ...loadConfig({ DATA_DIR: env.dir, ADMIN_PASSWORD: 'sim-pw-123' }), port: 0, publicDir: resolve(import.meta.dirname, '../public') };
  const settings = new RuntimeSettings(env.store, initialRuntimeConfig(baseCfg), () => 'sim-secret-key');
  settings.update({ smsInboundToken: 'sms-inbound-token-sim' });
  const model = scriptedModel([
    { text: '微信回复第一条', toolCalls: [] },
    { text: '短信回复第二条', toolCalls: [] },
  ]);
  const life = makeLife(env, model);
  const server = createApp(baseCfg, life, env.store, { settings, stickers: env.stickers });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((resolveP) => { server.closeAllConnections(); server.close(() => resolveP()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await life.chat('微信发来的早安', 'wechat', [], 'wx-msg-1');
  const smsPayload = { text: '短信发来的午安', eventId: 'sms-msg-1', receivedAt: Date.now(), sender: '+8613800000000' };
  const smsRes = await fetch(`${origin}/api/sms/inbound`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sms-inbound-token-sim' }, body: JSON.stringify(smsPayload) });
  assert.equal(smsRes.status, 200);
  const smsRetry = await fetch(`${origin}/api/sms/inbound`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sms-inbound-token-sim' }, body: JSON.stringify(smsPayload) });
  assert.equal((await smsRetry.json()).duplicate, true);

  const badLogin = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'sim-pw-123' }) });
  assert.equal(badLogin.status, 403);
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'sim-pw-123' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  const pageData = await (await fetch(`${origin}/api/events`, { headers: { cookie } })).json() as { conversation: Array<{ kind: string; channel?: string | null; createdAt: number }>; deliveries: unknown[] };

  const bubbles = (events: typeof pageData.conversation, deliveries: Array<{ status: string; createdAt: number }>) => [
    ...events.filter((e) => {
      if (e.kind === 'user' || e.kind === 'user_wechat' || e.kind === 'user_sms') return true;
      if (e.kind !== 'assistant' || e.channel) return false;
      return !deliveries.some((d) => (d.status === 'sent' || d.status === 'unknown') && Math.abs(d.createdAt - e.createdAt) <= 60_000);
    }),
    ...deliveries.filter((d) => d.status === 'sent' || d.status === 'unknown').map(() => ({ kind: 'deliver' })),
  ];
  const before = bubbles(pageData.conversation, env.store.deliveries({ limit: 500 }));
  assert.equal(before.length, 4, `对话页应同时包含对方来信与她的话（2 来 + 2 回），实际 ${before.length} 条`);
  assert.ok(before.some((e) => e.kind === 'user_wechat') && before.some((e) => e.kind === 'user_sms'), '微信与短信来信都必须展示在对话页');
  assert.ok(!before.some((e) => e.kind === 'assistant'), '非网页回复的 assistant 账本摘要不重复展示');

  env.now += 100 * 86_400_000;
  env.store.pruneOperationalData(env.now - 90 * 86_400_000);
  assert.equal(env.store.deliveries({ limit: 500 }).length, 0);
  const after = bubbles(pageData.conversation, []);
  assert.equal(after.length, 2, '账本清理后非网页 assistant 摘要绝不能冒出来变成额外气泡（只剩 2 条对方来信）');
  for (let i = 0; i < 20; i++) env.store.appendEvent('social', `日常小事 ${i}`, env.now + i);
  assert.equal(env.store.conversationEvents(300).length, 4, '专用对话事件流只含 2 条来信与 2 条回复摘要，不含 20 条社交噪声');
});

test('SIM-10 沙箱文件读写 + 多通道门状态 + 短信剥标签全链路实跑', async (t) => {
  const { SandboxHand } = await import('../src/environment/sandbox-hand.js');
  const env = makeEnv(t, 'sandbox-tools');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(env.dir, 'notes'), { recursive: true });
  writeFileSync(join(env.dir, 'todo.txt'), '初始内容');
  const hand = new SandboxHand(env.dir, { enabled: () => true, sizeLimitBytes: () => 5 * 1024 * 1024, network: () => false });
  const tools = new ToolHost(env.store, {
    workDir: join(env.dir, 'art'),
    sandbox: hand,
    timeZone: () => 'Asia/Shanghai',
    stickers: env.stickers,
  }, () => env.now, env.hub);

  const written = await tools.execute('write_file', JSON.stringify({ path: 'todo.txt', content: '买牛奶' }), { turnId: 's1' });
  assert.ok(!/失败|没有/.test(written.text), `写文件应成功：${written.text}`);
  const readBack = await tools.execute('read_file', JSON.stringify({ path: 'todo.txt' }), { turnId: 's1' });
  assert.match(readBack.text, /买牛奶/);

  env.doorOpen.value = false;
  await tools.execute('send_sms', JSON.stringify({ text: '短信里别带标签 [表情：爱心]' }), { turnId: 's2' });
  assert.deepEqual(env.smsText, ['短信里别带标签']);
  await tools.execute('send_wechat', JSON.stringify({ text: '这句会卡在门外' }), { turnId: 's3' });
  assert.deepEqual(env.sentText, []);
  assert.equal(env.store.deliveries({ status: 'unsaid' }).length, 1);
});
