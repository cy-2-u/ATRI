import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, type Bubble } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { ModelGateway } from '../src/llm/gateway.js';
import type { Completion, ToolDef } from '../src/llm/types.js';
import { WorldSim } from '../src/life/world.js';
import { Recollection } from '../src/life/memory.js';
import { Stickers } from '../src/media/stickers.js';
import { Wall } from '../src/media/wall.js';
import { ToolBox } from '../src/life/tools.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { LifeRuntime } from '../src/life/runtime.js';
import type { Tieba } from '../src/external/tieba.js';
import type { People } from '../src/life/people.js';
import type { WechatBridge } from '../src/external/wechat/bridge.js';
import type { ImagePainter } from '../src/media/image.js';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:test:him@im.wechat';

interface HarnessOpts {
  onSend?: (bubble: Bubble) => 'sent' | 'unknown' | ['failed', string];
  tieba?: Tieba;
  respond: (
    round: number,
    callsSeen: number,
    messages: { role: string; content: string }[],
  ) => Completion;
}

function setup(opts: HarnessOpts) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-rt-test-'));
  let clock = Date.UTC(2026, 11, 28, 4, 0, 0); // 北京时间 12:00 白天
  const store = new Store(join(dir, 'atri.db'), () => clock);
  store.ensurePeer(PEER);
  const settings = new Settings(store, '你叫亚托莉，是住在小世界里的女孩。');
  const stickers = new Stickers(ROOT, dir, store);
  const realSlug = stickers.list()[0]?.slug ?? '';
  const wall = new Wall(store.db, dir);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const memory = new Recollection(store, () => clock);

  let sentBubbles: Bubble[] = [];
  let doorClosed = false;
  const bridge = {
    get doorClosed() {
      return doorClosed;
    },
    start() {},
    async stop() {},
    composing: async () => {},
    readMedia: () => undefined,
    send: async (_peer: string, part: Bubble) => {
      sentBubbles.push(part);
      return opts.onSend ? opts.onSend(part) : 'sent';
    },
  } as unknown as WechatBridge;

  let round = 0;
  const transport = async (
    _ep: unknown,
    messages: { role: string; content: string }[],
    _tools: ToolDef[],
  ) => {
    const callsSeen = messages.filter((m) => m.role === 'tool').length;
    return opts.respond(round++, callsSeen, messages);
  };
  const gateway = new ModelGateway(
    () => settings.routes(),
    transport as never,
    {},
    { now: () => clock, sleep: async () => {} },
  );
  const people = {
    knows: () => false,
    talk: async () => ({ via: 'text' as const }),
    deliver: async () => undefined,
    people: () => [],
  } as unknown as People;
  const tieba =
    opts.tieba ??
    ({
      enabled: false,
      headlines: async () => [],
    } as unknown as Tieba);
  const painter = {
    configured: false,
    paint: async () => {
      throw new Error('未配置画笔');
    },
  } as unknown as ImagePainter;

  const prompt = new PromptBuilder({
    store,
    settings,
    world,
    people,
    memory,
    stickers,
    wall,
    tieba,
    doorClosed: () => doorClosed,
    now: () => clock,
  });
  const tools = new ToolBox({
    store,
    memory,
    world,
    people,
    stickers,
    wall,
    tieba,
    web: { search: async () => [], open: async () => '' } as never,
    painter,
    settings,
  });
  const errors: string[] = [];
  const runtime = new LifeRuntime({
    store,
    settings,
    gateway,
    prompt,
    tools,
    memory,
    world,
    people,
    stickers,
    wall,
    bridge,
    tieba,
    dataDir: dir,
    now: () => clock,
    random: () => 0.1,
    sleep: async () => {},
    onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
    log: () => {},
  });
  void realSlug;
  return {
    dir,
    store,
    runtime,
    prompt,
    stickers,
    sent: () => sentBubbles,
    setDoorClosed: (v: boolean) => {
      doorClosed = v;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    errors,
    cleanup: async () => {
      await runtime.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('运行时：工具多轮往返中说的中间话不丢、inner 心情落账、note 约定落库、幂等防重', async () => {
  const h = setup({
    respond: (round) => {
      if (round === 0)
        return {
          text: `等等哦，我先把明天提醒你的事记下来。\n\n[表情：cat002]`,
          calls: [
            { id: 'c1', name: 'note', arguments: { content: '提醒他带伞', inMinutes: 120 } },
            {
              id: 'c2',
              name: 'inner',
              arguments: { kind: 'happy', intensity: 0.7, because: '他主动找我' },
            },
          ],
          usage: { input: 10, output: 20, cached: 0, reasoning: 0 },
          finishReason: 'tool_calls',
          truncated: false,
          model: 'm',
          channel: 'primary',
        };
      return {
        text: '记好啦！明天中午前我喊你带伞。',
        calls: [],
        usage: { input: 20, output: 10, cached: 0, reasoning: 0 },
        finishReason: 'stop',
        truncated: false,
        model: 'm',
        channel: 'primary',
      };
    },
  });
  try {
    const r = await h.runtime.runTurn(PEER, 'chat');
    assert.ok(r.text.includes('记好啦'));
    await h.runtime.pumpOutbox();
    const texts = h
      .sent()
      .filter((b) => b.type === 'text')
      .map((b) => b.text);
    assert.ok(texts.some((t) => t?.includes('等等哦，我先把明天提醒你的事记下来')));
    assert.ok(texts.some((t) => t?.includes('记好啦')));
    const stickersSent = h.sent().filter((b) => b.type === 'sticker');
    assert.equal(stickersSent.length, 1);
    assert.equal(h.store.worries(PEER).length, 1);
    assert.equal(h.store.worries(PEER)[0]!.content, '提醒他带伞');
    assert.equal(h.store.moods(PEER)[0]?.kind, 'happy');
  } finally {
    await h.cleanup();
  }
});

test('运行时：思考期间他发来新消息，她已写好的气泡照样入队照发，绝不因 version 变化丢弃', async () => {
  const h = setup({
    respond: (_r, _c, messages) => {
      // 模拟在她思考途中收到他第二条消息：在模型返回前把消息塞进 store
      if (!messages.some((m) => m.content.includes('等等还有一句')))
        h.runtime.receive(PEER, 'incoming-during-think', '等等还有一句');
      return {
        text: '好，连你那句一起回你。',
        calls: [],
        usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
        finishReason: 'stop',
        truncated: false,
        model: 'm',
        channel: 'primary',
      };
    },
  });
  try {
    h.runtime.receive(PEER, 'first-msg', '在干嘛');
    await h.runtime.runTurn(PEER, 'chat');
    await h.runtime.pumpOutbox();
    assert.equal(h.sent().filter((b) => b.type === 'text').length, 1);
    assert.equal(h.store.pendingOutbox(PEER).length, 0);
    assert.equal(h.store.events(PEER, ['received'], 10).length, 2);
  } finally {
    await h.cleanup();
  }
});

test('运行时：门关着（ret -14 / 额度用完）时独处想说的话存为 unsaid 心事，不硬撞也不丢', async () => {
  const h = setup({
    respond: () => ({
      text: '外面下雪了，有点想他。',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
  });
  try {
    h.setDoorClosed(true);
    await h.runtime.runTurn(PEER, 'beat');
    assert.equal(h.sent().length, 0);
    assert.equal(h.store.pendingOutbox(PEER).length, 0);
    const unsaid = h.store.worries(PEER).filter((w) => w.unsaid);
    assert.equal(unsaid.length, 1);
    assert.ok(unsaid[0]!.content.includes('下雪'));
  } finally {
    await h.cleanup();
  }
});

test('运行时：投递遇 unknown 不阻塞队列后续气泡；日记拍正文兜底写入日记且不发给他', async () => {
  let call = 0;
  const h = setup({
    onSend: () => (call++ === 0 ? 'unknown' : 'sent'),
    respond: () => ({
      text: '夜里很安静，今天他夸了我的画，我在本子上记下这一笔。',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
  });
  try {
    h.store.enqueueBubbles(PEER, 't1', [
      { type: 'text', text: '第一条可能悬' },
      { type: 'text', text: '第二条照常到' },
    ]);
    await h.runtime.pumpOutbox();
    assert.equal(h.sent().length, 2);
    assert.equal(h.store.events(PEER, ['said'], 10).length, 1);

    await h.runtime.runTurn(PEER, 'diary');
    const diaries = h.store.events(PEER, ['diary'], 10);
    assert.equal(diaries.length, 1);
    assert.ok(JSON.parse(diaries[0]!.content).content.includes('夜里很安静'));
    // diary 模式不产生新的 outbox
    assert.equal(h.store.allOutbox(PEER, 20).filter((o) => o.turn_id !== 't1').length, 0);
  } finally {
    await h.cleanup();
  }
});

test('运行时：PromptBuilder 稳定前缀字节恒定，不受工具往返与新消息影响（吃满前缀缓存）', async () => {
  const h = setup({
    respond: () => ({
      text: '嗯',
      calls: [],
      usage: { input: 1, output: 1, cached: 1, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
  });
  try {
    const s1 = h.prompt.stableSystem();
    h.store.receive(PEER, 'x1', '在吗', Date.now());
    h.store.appendEvent(PEER, 'said', { type: 'text', text: '在呀' });
    h.advance(60_000);
    const s2 = h.prompt.stableSystem();
    assert.equal(s1, s2);
    const { messages } = await h.prompt.build(PEER, 'chat');
    assert.equal(messages[0]?.role, 'system');
    assert.equal(messages[0]?.content, s1);
    assert.ok(messages.length >= 2);
  } finally {
    await h.cleanup();
  }
});

test('运行时：贴吧拉取卡 10 秒也不阻塞到期的聊天回复（外部慢维护后台单飞）', async () => {
  let releaseTieba!: () => void;
  const tiebaGate = new Promise<void>((r) => {
    releaseTieba = r;
  });
  const fakeTieba = {
    enabled: true,
    headlines: async () => {
      await tiebaGate;
      return [{ forum: '画画', tid: '1', title: ' t ' }];
    },
  } as unknown as Tieba;
  const h = setup({
    tieba: fakeTieba,
    respond: () => ({
      text: '马上回你',
      calls: [],
      usage: { input: 5, output: 5, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
  });
  try {
    const nowMs = Date.UTC(2026, 11, 28, 4, 0, 0);
    h.store.receive(PEER, 'm-block', '在吗', nowMs);
    h.store.setJob(PEER, 'chat', nowMs);
    let gateStillClosed = true;
    void tiebaGate.then(() => {
      gateStillClosed = false;
    });
    await h.runtime.tick();
    assert.equal(gateStillClosed, true, 'tick 不应等待贴吧请求完成就返回');
    await h.runtime.pumpOutbox();
    assert.ok(
      h.sent().some((b) => b.type === 'text' && b.text?.includes('马上回你')),
      '贴吧未返回时聊天回复也必须已经生成并投递',
    );
    releaseTieba();
  } finally {
    releaseTieba();
    await h.cleanup();
  }
});

test('运行时：投递途中并发再调 pumpOutbox，共享同一串行任务不漏发也不重发', async () => {
  let concurrentSends = 0;
  let inFlightSend = 0;
  const h = setup({
    respond: () => ({
      text: 'hi',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
  });
  try {
    for (let i = 0; i < 4; i++)
      h.store.enqueueBubbles(PEER, `t${i}`, [{ type: 'text', text: `第${i}条` }]);
    const originalSend = h.runtime as unknown as { d: { bridge: WechatBridge } };
    const bridge = originalSend.d.bridge;
    const origSend = bridge.send.bind(bridge);
    bridge.send = async (peer: string, part: Bubble) => {
      inFlightSend++;
      if (inFlightSend > 1) concurrentSends++;
      await new Promise((r) => setTimeout(r, 10));
      inFlightSend--;
      return origSend(peer, part);
    };
    await Promise.all([h.runtime.pumpOutbox(), h.runtime.pumpOutbox(), h.runtime.pumpOutbox()]);
    // 并发调用返回后再补入一条，调用 pumpOutbox 也应完整投出
    h.store.enqueueBubbles(PEER, 't-extra', [{ type: 'text', text: '第4条' }]);
    await h.runtime.pumpOutbox();
    const texts = h.sent().map((b) => b.text);
    assert.deepEqual(texts, ['第0条', '第1条', '第2条', '第3条', '第4条']);
    assert.equal(concurrentSends, 0);
  } finally {
    await h.cleanup();
  }
});
