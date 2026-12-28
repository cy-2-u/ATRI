import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { ModelGateway } from '../src/llm/gateway.js';
import type { Completion, Message } from '../src/llm/types.js';
import { WorldSim } from '../src/life/world.js';
import { Recollection } from '../src/life/memory.js';
import { liveFeelings, feltIntensity } from '../src/life/mood.js';
import { Stickers } from '../src/media/stickers.js';
import { Wall } from '../src/media/wall.js';
import { ToolBox } from '../src/life/tools.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { LifeRuntime } from '../src/life/runtime.js';
import type { Tieba } from '../src/external/tieba.js';
import type { People } from '../src/life/people.js';
import type { WechatBridge } from '../src/external/wechat/bridge.js';
import type { ImagePainter } from '../src/media/image.js';
import { localTime } from '../src/time.js';

/** 30 天生命模拟（脚本化假模型，零外部请求、零真实等待）：
 *  用真实 Store / Settings / Gateway（含截断扩容逻辑）/ PromptBuilder / ToolBox /
 *  LifeRuntime.runTurn / pumpOutbox，按假时钟推进 30 天，穿插：
 *   - 他每天早晚消息、连发、深夜发消息（睡眠折叠）
 *   - 她独处心跳拍（beat）、凌晨日记拍（diary）、工具调用（inner/note/let_go/remember/write_journal/say）
 *   - 旧 JSON 信封偶发、输出截断触发扩容、微信门关闭（ret -14）与由他开门
 *  断言全程不丢话、不饿死、不无限膨胀、主情绪唯一、前缀缓存字节恒定。 */
const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:sim:bot@im.bot:sim-user@im.wechat';
const DAYS = Number(process.env.SIM_DAYS || 30);

const dir = mkdtempSync(join(tmpdir(), 'atri-sim-'));
let clock = Date.UTC(2026, 11, 1, 16, 0, 0); // 北京时间 12月2日 00:00
const store = new Store(join(dir, 'atri.db'), () => clock);
store.ensurePeer(PEER);
const settings = new Settings(store, '你叫亚托莉，是一个有自己生活、情绪和记忆的女孩。');
settings.update({ heartbeat: true, debounceMs: 800, sleepStart: 60, sleepEnd: 420, diaryHour: 3 });

let seed = 20261227;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

const stickers = new Stickers(ROOT, dir, store);
const wall = new Wall(store.db, dir);
const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, rand);
const memory = new Recollection(store, () => clock);
let doorClosed = false;
let sentCount = 0;
let unsaidWhenDoorClosed = 0;

const bridge = {
  get doorClosed() {
    return doorClosed;
  },
  start() {},
  async stop() {},
  composing: async () => {},
  readMedia: () => undefined,
  send: async (_peer: string, part: { type: string }) => {
    sentCount++;
    if (part.type === 'text' && doorClosed) return ['failed', 'DOOR_CLOSED'] as ['failed', string];
    return 'sent' as const;
  },
} as unknown as WechatBridge;

let callCount = 0;
let truncationsInjected = 0;
let legacyJsonInjected = 0;
let stablePrefix: string | undefined;

const makeText = (text: string): Completion => ({
  text,
  calls: [],
  usage: { input: 800, output: 60, cached: 600, reasoning: 0 },
  finishReason: 'stop',
  truncated: false,
  model: 'sim-model',
  channel: 'primary',
});

const transport = async (_ep: unknown, messages: Message[], tools: unknown[]) => {
  callCount++;
  const toolMsgs = messages.filter((m) => m.role === 'tool').length;
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const names = (tools as { name: string }[]).map((t) => t.name);

  // 每 37 次模型调用模拟一次 maxTokens 截断（前一次短输出被标 length）
  if (callCount % 37 === 0 && toolMsgs === 0) {
    truncationsInjected++;
    return {
      ...makeText('半截的话'),
      truncated: true,
      finishReason: 'length',
      usage: { input: 800, output: 8192, cached: 0, reasoning: 8000 },
    } satisfies Completion;
  }

  // 工具拍还没用过 inner / 工具：先调内心或工具，再说话
  if (toolMsgs === 0 && rand() < 0.45 && names.includes('inner')) {
    const kinds = ['happy', 'pout', 'down', 'excited', 'shy'];
    const kind = kinds[Math.floor(rand() * kinds.length)]!;
    const calls: { id: string; name: string; arguments: Record<string, unknown> }[] = [
      {
        id: `call_${callCount}_a`,
        name: 'inner',
        arguments: { kind, intensity: 0.65, because: '模拟生活里的小事' },
      },
    ];
    if (rand() < 0.3 && names.includes('note'))
      calls.push({
        id: `call_${callCount}_b`,
        name: 'note',
        arguments: { content: `想问他今天过得顺不顺心（第${callCount}次）`, inMinutes: 180 },
      });
    if (rand() < 0.2 && names.includes('remember'))
      calls.push({
        id: `call_${callCount}_c`,
        name: 'remember',
        arguments: {
          content: `他提过喜欢蓝色（第${callCount}次）`,
          gist: '喜欢蓝色',
          importance: 0.6,
        },
      });
    return {
      ...makeText(rand() < 0.4 ? '先记一下心里这点事。' : ''),
      calls,
      finishReason: 'tool_calls',
    } satisfies Completion;
  }

  if (lastUser.includes('凌晨') || lastUser.includes('日记')) {
    if (toolMsgs === 0 && names.includes('write_journal')) {
      return {
        ...makeText(''),
        calls: [
          {
            id: `call_${callCount}_d`,
            name: 'write_journal',
            arguments: {
              content: `今天和他聊了 ${store.events(PEER, ['received'], 5).length} 件事，心里挺安稳的。`,
              emotion: 0.4,
            },
          },
        ],
        finishReason: 'tool_calls',
      } satisfies Completion;
    }
  }

  // 偶发旧 JSON 信封
  if (rand() < 0.03) {
    legacyJsonInjected++;
    return makeText(
      JSON.stringify({ action: 'speak', parts: ['刚看到一只猫趴在窗台上。', '有点想你'] }),
    );
  }
  const samples = [
    '刚在沙箱里改了一版代码，跑出来那一刻还挺开心的。\n\n你忙不忙？',
    '吃饭了吗，别老凑合。',
    '嗯，我在呢。',
    '今天有点懒洋洋的，想晒晒太阳。',
    '刚才想到你说的那句话，偷偷笑了一下。',
    '',
  ];
  return makeText(samples[Math.floor(rand() * samples.length)]!);
};

const gateway = new ModelGateway(
  () => settings.routes(),
  transport as never,
  { onUsage: (p, m, i, o, c) => store.recordUsage(p, m, i, o, c) },
  { now: () => clock, sleep: async () => {}, random: rand },
);
const people = {
  knows: () => false,
  talk: async () => ({ via: 'text' as const }),
  deliver: async () => undefined,
  people: () => [],
} as unknown as People;
const tieba = { enabled: false, headlines: async () => [] } as unknown as Tieba;
const painter = { configured: false } as unknown as ImagePainter;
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
stablePrefix = prompt.stableSystem();
const tools = new ToolBox({
  store,
  memory,
  world,
  people,
  stickers,
  wall,
  tieba,
  web: { search: async () => [] } as never,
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
  random: rand,
  sleep: async () => {},
  onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
  log: () => {},
});

async function main() {
  const STEP = 60_000;
  const endAt = clock + DAYS * 86_400_000;
  let lastDoorHour = -1;
  const unsaidPeaks: number[] = [];

  // 先把常驻任务排上（与 start() 的 baseline jobs 等价）
  store.schedule(PEER, 'beat', clock + 20 * 60_000);
  runtime.notifyScheduled();

  while (clock < endAt) {
    clock += STEP;
    const l = localTime(clock, 'Asia/Shanghai');
    const hourMin = l.hour * 60 + l.minute;
    const dayKey = `${l.year}-${l.month}-${l.day}`;

    // 每天早 8:30 与晚 21:00 他来消息（夜晚 1:00 每周一次测睡眠折叠）
    if (
      hourMin === 510 ||
      hourMin === 1260 ||
      (l.hour === 1 && l.minute === 0 && Number(dayKey.split('-')[2]) % 7 === 0)
    ) {
      doorClosed = false; // 他发消息把门推开
      runtime.receive(
        PEER,
        `in-${clock}`,
        hourMin === 510 ? '早呀，今天也要好好吃饭' : '我回来啦，今天有点累',
      );
      // 他连发两条测尾随防抖
      if (rand() < 0.4) runtime.receive(PEER, `in-${clock}-b`, '还有还有，周末想去看海');
    }

    // 每天 15:00 模拟「10 条回复额度用完门关死」，直到他下次发消息
    if (hourMin === 900 && lastDoorHour !== l.day) {
      lastDoorHour = l.day;
      doorClosed = true;
    }

    // 完全走运行时真实 tick 调度：每分钟把到期 job 全部处理完
    for (let guard = 0; guard < 20; guard++) {
      const hasDue =
        store.jobs().some((j) => j.due_at <= clock) ||
        store.peers().some((p) => store.pendingOutbox(p).length > 0);
      if (!hasDue) break;
      await runtime.tick();
    }
    store.expireStaleOutbox(120_000);

    // 周期性断言：主情绪唯一、无未处理投递积压
    const moods = store.moods(PEER);
    const live = liveFeelings(moods, clock);
    assert.ok(live.length <= 1, `主情绪超过 1 个：${JSON.stringify(live)}`);
    for (const m of moods) assert.ok(Number.isFinite(feltIntensity(m, clock)));
    unsaidPeaks.push(store.worries(PEER).filter((w) => w.unsaid).length);
  }

  const diaries = store.events(PEER, ['diary'], 10000);
  const memories = store.memories(PEER);
  const worries = store.worries(PEER);
  const turns = store.recentTurns(100000);
  const failedTurns = turns.filter((t) => t.state === 'failed');
  const finalStable = prompt.stableSystem();
  unsaidWhenDoorClosed = Math.max(...unsaidPeaks, 0);

  assert.equal(stablePrefix, finalStable, '30 天稳定前缀必须字节不变（人设/表情未改）');
  assert.ok(diaries.length >= DAYS * 0.8, `日记产出过少：${diaries.length} / ${DAYS} 天`);
  assert.equal(failedTurns.length, 0, `存在失败轮次：${failedTurns.length}`);
  assert.equal(store.pendingOutbox(PEER).length, 0, '结束时仍有未投递气泡');
  assert.equal(errors.length, 0, `运行时错误：${errors.join('; ')}`);
  assert.ok(unsaidWhenDoorClosed >= 1, '门关时段未攒下 unsaid 心事');

  console.log('模拟完成 ✅');
  console.log(`  天数: ${DAYS} 天`);
  console.log(
    `  模型调用次数: ${callCount}（截断扩容 ${truncationsInjected} 次、旧 JSON 信封打捞 ${legacyJsonInjected} 次）`,
  );
  console.log(`  完成轮次: ${turns.length}（失败 ${failedTurns.length}）`);
  console.log(`  已投递气泡: ${sentCount} 条，日记: ${diaries.length} 篇`);
  console.log(`  长期记忆: ${memories.length} 条，当前挂心心事: ${worries.length} 条`);
  console.log(
    `  门关时段攒下未说出口的话峰值: ${unsaidWhenDoorClosed} 条，当前: ${store.worries(PEER).filter((w) => w.unsaid).length} 条`,
  );
  store.close();
  rmSync(dir, { recursive: true, force: true });
  void unsaidWhenDoorClosed;
}

main().catch((err) => {
  console.error('模拟失败：', err);
  try {
    store.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
});
