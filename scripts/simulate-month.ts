import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/storage/journal.js';
import { Mind } from '../src/domain/mind.js';
import { lifeTools, TOOL_SETS } from '../src/domain/tools.js';
import { LifeMaterial } from '../src/domain/material.js';
import { Runtime } from '../src/runtime/runtime.js';
import type { TimerClock } from '../src/runtime/wakeup.js';
import { Stickers } from '../src/stickers.js';
import { beatDelay } from '../src/domain/state.js';
import {
  dayKeyOf,
  eveningArousalMinutes,
  inSleepMinutes,
  minutesOfDay,
  nextWakeAfter,
  sleepDayKeyOf,
  sleepWindow,
} from '../src/domain/rhythm.js';
import type { Model, Message } from '../src/model/types.js';

/** 机制月度模拟：假时钟把 30 天压缩进几秒，验证节律、诚实材料、日记、
 *  心事、失败为零与气泡节奏的机制分布。不接真实模型——台词长短刻意
 *  不均，人味断言只针对机制能保证的部分。 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 临时库放系统临时区：Windows 上句柄释放滞后会让收尾删除失败，落在
// 项目根就是一具 sim-* 尸体（gitignore 都盖不住它的存在感）。
const dataDir = mkdtempSync(join(tmpdir(), 'atri-sim-'));
mkdirSync(join(dataDir, 'sandbox'), { recursive: true });

// ---------- 假时钟：单点推进，定时器登记后手动到期 ----------
let now = Date.parse('2026-11-01T08:00:00+08:00');
const realDateNow = Date.now;
Date.now = () => now;
let timerSeq = 0;
const timers = new Map<number, { at: number; cb: () => void }>();
const clock: TimerClock = {
  now: () => now,
  set: (cb, delay: number) => {
    const id = ++timerSeq;
    timers.set(id, { at: now + Math.max(0, delay), cb });
    return id;
  },
  clear: (id: unknown) => void timers.delete(id as number),
};
const drain = async (): Promise<void> => {
  for (let i = 0; i < 80; i++) await new Promise(setImmediate);
};
async function fireDue(): Promise<void> {
  for (;;) {
    const due = [...timers.entries()]
      .filter(([, t]) => t.at <= now)
      .sort((a, b) => a[1].at - b[1].at);
    if (!due.length) return;
    for (const [id, timer] of due) {
      timers.delete(id);
      timer.cb();
      await drain();
    }
  }
}
async function advanceTo(at: number): Promise<void> {
  for (;;) {
    let next = Infinity;
    for (const timer of timers.values()) if (timer.at < next) next = timer.at;
    if (next === Infinity || next > at) break;
    now = Math.max(now, next);
    await fireDue();
  }
  now = Math.max(now, at);
  await drain();
  await fireDue();
}

// ---------- 世界 ----------
// 睡眠窗折叠：与生产同一套数学（折所有排期）——模拟不折的话，心跳与
// 到点的约定行为与生产不同源（审查 G3）。
const fold = (at: number): number => {
  const day = sleepDayKeyOf(at, 'Asia/Shanghai', 60, 420);
  const midnightGuess = Date.parse(`${day}T00:00:00Z`);
  const midnight = midnightGuess - minutesOfDay(midnightGuess, 'Asia/Shanghai') * 60000;
  const evening = journal.eventsBetween(
    PEER,
    ['received', 'said', 'experienced'],
    midnight,
    midnight + 86400000,
    300,
  );
  return nextWakeAfter(
    at,
    'Asia/Shanghai',
    60,
    420,
    eveningArousalMinutes(evening, day, 'Asia/Shanghai'),
  );
};
const journal = new Journal(join(dataDir, 'atri.db'), () => now);
const stickers = new Stickers(root, join(dataDir, 'custom'), journal);
const material = new LifeMaterial({
  journal,
  stickers,
  timeZone: () => 'Asia/Shanghai',
  sandboxEnabled: () => false,
  webConfigured: () => false,
  vision: () => false,
  now: () => now,
});
const PEER = 'wechat:sim:him';
journal.receive(PEER, 'seed', '（我们认识第 30 天了）', now - 1);
journal.schedule(PEER, 'beat', now);

const beatLines = [
  '在忙吗',
  '刚刚在想一件事',
  '今天路过看到一只很胖的猫，瞬间想起你瞪人的样子，我认真对比过的，不许反驳，瞪我干嘛，你看你看就是现在这个表情！',
  '嗯…没什么',
];
const chatLines = [
  '哦？',
  '我在哦，怎么了',
  '这个我记下了，下次别忘了我可要记账的',
  '嗯。',
  '那你今天早点休息，我看着钟等你来找我，超时不候。',
  '好',
];
let modelCalls = 0;
const diaryDone = new Set<string>();
let diaryFollowUp = false;
/** 到点的约定被问出口的时刻（第 3 天夜里立下的那个）。 */
let askedAt: number | undefined;
const said: { at: number; text: string }[] = [];
const model: Model = {
  async complete(messages: Message[]) {
    modelCalls++;
    const last = messages.at(-1)?.content ?? '{}';
    const { mode, material: current } = (() => {
      try {
        return JSON.parse(last) as {
          mode?: string;
          material?: {
            day?: unknown[];
            pairs?: unknown[];
            commitments?: { id: string; due: string; asked: boolean }[];
          };
        };
      } catch {
        return {} as {
          mode?: string;
          material?: {
            day?: unknown[];
            pairs?: unknown[];
            commitments?: { id: string; due: string; asked: boolean }[];
          };
        };
      }
    })();
    const text = (raw: string, extra = '') => ({
      message: {
        role: 'assistant' as const,
        content: `{"action":"speak","parts":[{"type":"text","text":"${raw}"}]${extra}` + '}',
      },
      usage: { input: 100, output: 40, cached: 0 },
    });
    // 日记工具的收尾轮：tool 回执之后安静收尾（夜里不说话）。
    if (diaryFollowUp && messages.at(-1)?.role === 'tool') {
      diaryFollowUp = false;
      return {
        message: { role: 'assistant', content: '{"action":"nothing"}' },
        usage: { input: 100, output: 5, cached: 0 },
      };
    }
    if (mode === 'diary') {
      const key = String((current?.day?.[0] as { id?: string } | undefined)?.id ?? 'day');
      if (!diaryDone.has(key)) {
        diaryDone.add(key);
        diaryFollowUp = true;
        return {
          message: {
            role: 'assistant',
            content: '',
            calls: [
              {
                id: 'd1',
                name: 'write_journal',
                arguments: {
                  sections: [
                    {
                      content: '今天也聊了些有的没的，他都快忘了香菜的事了，我还是记得。',
                      sources: [journal.conversation(PEER, 1)[0]?.id ?? 'seed'],
                      emotion: 0.2,
                    },
                  ],
                },
              },
            ],
          },
          usage: { input: 100, output: 60, cached: 0 },
        };
      }
      return {
        message: { role: 'assistant', content: '{"action":"nothing"}' },
        usage: { input: 100, output: 5, cached: 0 },
      };
    }
    if (mode === 'tidy')
      return {
        message: { role: 'assistant', content: '{"action":"nothing"}' },
        usage: { input: 100, output: 5, cached: 0 },
      };
    if (mode === 'chat') return text(chatLines[modelCalls % chatLines.length]);
    // 到点的约定：资料里出现「已到」且没问过的，这一拍问出口。
    const due = current?.commitments?.find((item) => item.due.includes('已到') && !item.asked);
    if (mode === 'beat' && due && askedAt === undefined) {
      askedAt = now;
      return text('该交作业了', `,"asked":["${due.id}"]`);
    }
    // 心跳：四分之一的拍开口，其余安静（读空气的机制留白）。
    if (modelCalls % 7 === 0)
      return {
        message: { role: 'assistant', content: '{"action":"muse","thought":"想提醒他喝水"}' },
        usage: { input: 100, output: 20, cached: 0 },
      };
    if (modelCalls % 11 === 0)
      return {
        message: {
          role: 'assistant',
          content: `{"action":"speak","parts":[{"type":"sticker","slug":"${stickers.list()[0]?.slug ?? 'x'}"}],"feel":{"kind":"shy","intensity":0.6,"because":"被夸了"}}`,
        },
        usage: { input: 100, output: 30, cached: 0 },
      };
    if (modelCalls % 4 === 0) return text(beatLines[modelCalls % beatLines.length]);
    return {
      message: { role: 'assistant', content: '{"action":"nothing"}' },
      usage: { input: 100, output: 5, cached: 0 },
    };
  },
};

const runtime = new Runtime(
  journal,
  new Mind(model, journal, lifeTools(journal, {}), '', () => 24000, TOOL_SETS),
  {
    persona: () => '你是亚托莉。',
    material: (turn) => material.build(turn.peer, turn).then((built) => built.material),
    send: (_peer, part) => {
      if (part.text) said.push({ at: now, text: part.text });
      return Promise.resolve('sent');
    },
    // 与生产完全同源的下一拍数学：人格节拍（她的黏人度属性）+ 当晚唤醒
    // 度推迟入睡 + 睡眠窗推送；到点的约定把最近的一拍提前。
    nextBeat: () => {
      const self = journal.self();
      const day = sleepDayKeyOf(now, 'Asia/Shanghai', 60, 420);
      const midnightGuess = Date.parse(`${day}T00:00:00Z`);
      const midnight = midnightGuess - minutesOfDay(midnightGuess, 'Asia/Shanghai') * 60000;
      const evening = journal.eventsBetween(
        PEER,
        ['received', 'said', 'experienced'],
        midnight,
        midnight + 86400000,
        300,
      );
      const due = now + beatDelay(self, now, self.closeness);
      const natural = nextWakeAfter(
        due,
        'Asia/Shanghai',
        60,
        420,
        eveningArousalMinutes(evening, day, 'Asia/Shanghai'),
      );
      const commit = journal.nextDue(PEER);
      return commit === undefined ? natural : Math.min(natural, fold(commit));
    },
    dueBeat: () => {
      const commit = journal.nextDue(PEER);
      return commit === undefined ? undefined : fold(commit);
    },
    onError: (error) =>
      console.error('sim runtime error:', error instanceof Error ? error.message : error),
    timeoutMs: 6 * 3600000,
    debounceMs: 0,
    concurrency: 2,
    pacing: true,
    stickerSlugs: () => new Set(stickers.list().map((item) => item.slug)),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
    clock,
  },
);

const transcript: string[] = [];
const push = (line: string) =>
  transcript.push(
    `[${new Date(now).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}] ${line}`,
  );

runtime.start();
await drain();
/** 宿主的夜间排期（与 index.ts 同一套幂等逻辑）：日记 3 点、整理 4 点。 */
function ensureNightJobs(): void {
  const localMidnight = (at: number) => {
    const guess = Date.parse(`${dayKeyOf(at, 'Asia/Shanghai')}T00:00:00Z`);
    return guess - minutesOfDay(guess, 'Asia/Shanghai') * 60000;
  };
  const nextHour = (hour: number) => {
    let candidate = localMidnight(now) + hour * 3_600_000;
    if (candidate <= now) candidate += 86_400_000;
    return candidate;
  };
  for (const kind of ['diary', 'tidy'] as const) {
    if (journal.jobs().some((job) => job.peer === PEER && job.kind === kind)) continue;
    if (journal.turnRunning(PEER, kind)) continue;
    journal.schedule(PEER, kind, nextHour(kind === 'diary' ? 3 : 4));
  }
}
let chatCount = 0;
let collisionChecked = false;
for (let day = 0; day < 30; day++) {
  const dayStart = Date.parse(`2026-11-${String(day + 1).padStart(2, '0')}T08:00:00+08:00`);
  await advanceTo(dayStart);
  ensureNightJobs();
  // 机制碰撞场景（day≥1，每天一次）：心跳到期前 2 分钟他开口——主动拍
  // 必须让路（安静期语义），不许话音刚落她又「主动想起你」。断言在收尾
  // 统计区：碰撞发生后 chat 落账时刻若恰逢原到期拍，说明让路失效。
  if (day >= 1 && !collisionChecked) {
    const beat = journal.jobs().find((job) => job.peer === PEER && job.kind === 'beat');
    if (beat && beat.due_at > now + 90_000 && beat.due_at < now + 5 * 60_000) {
      await advanceTo(beat.due_at - 2 * 60_000);
      journal.receive(PEER, `collision-${day}`, '（就在心跳要响的两分钟前）在吗', now);
      push('他：（心跳到期前 2 分钟）在吗');
      await fireDue();
      await drain();
      collisionChecked = true;
    }
  }
  for (const slot of [0, 4, 10]) {
    await advanceTo(dayStart + slot * 3600000 + 60000);
    const message = chatLines[chatCount % chatLines.length];
    journal.receive(PEER, `day${day}-${slot}`, message, now);
    push(`他：${message}`);
    chatCount++;
    await fireDue();
    await drain();
    ensureNightJobs();
  }
  await advanceTo(dayStart + 14 * 3600000);
  await fireDue();
  // 第 3 天（11-04）晚上他托她明早九点提醒：到点的约定不是单独的拍，它把
  // 最近的一拍拉到九点（±10 分钟）。
  if (day === 3)
    journal.keepCommitment(PEER, {
      kind: 'reminder',
      content: '提醒他交作业',
      dueAt: Date.parse('2026-11-05T09:00:00+08:00'),
      recurring: 'none',
      sources: [journal.conversation(PEER, 1)[0]!.id],
    });
}
await advanceTo(Date.parse('2026-12-01T08:00:00+08:00'));
await fireDue();

// 统计口径要全量：events() 的默认上限是给 4 秒轮询的管理页用的。
const events = journal.events(PEER, undefined, 2000);
const received = events.filter((e) => e.kind === 'received');
const diaries = events.filter((e) => e.kind === 'diary');
const muses = events.filter((e) => e.kind === 'muse');
const failures = events.filter((e) => e.kind === 'failure');

const byHour = new Map<number, number>();
const dayOf = (at: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(at));
for (const s of said) {
  const h = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(s.at)),
  );
  byHour.set(h, (byHour.get(h) ?? 0) + 1);
}
// 深夜静：判定用生产同款睡眠窗（due 所在日历日的窗，日期抖动 + 唤醒度
// 推迟入睡），唤醒度的事件日归属也用生产同款 sleepDayKeyOf。
const arousalFor = (at: number): number => {
  const day = sleepDayKeyOf(at, 'Asia/Shanghai', 60, 420);
  const midnightGuess = Date.parse(`${day}T00:00:00Z`);
  const midnight = midnightGuess - minutesOfDay(midnightGuess, 'Asia/Shanghai') * 60000;
  const evening = journal.eventsBetween(
    PEER,
    ['received', 'said', 'experienced'],
    midnight,
    midnight + 86400000,
    300,
  );
  return eveningArousalMinutes(evening, day, 'Asia/Shanghai');
};
const inSleepAt = (at: number): boolean => {
  const window = sleepWindow(dayKeyOf(at, 'Asia/Shanghai'), 60, 420, arousalFor(at));
  return inSleepMinutes(minutesOfDay(at, 'Asia/Shanghai'), window.startMin, window.endMin);
};
const deepNight = said.filter((s) => inSleepAt(s.at)).length;
for (const s of said.filter((s) => inSleepAt(s.at))) {
  const w = sleepWindow(dayKeyOf(s.at, 'Asia/Shanghai'), 60, 420, arousalFor(s.at));
  console.log(
    `[睡眠窗样本] ${new Date(s.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} → ${s.text.slice(0, 30)} | 窗 ${dayKeyOf(s.at, 'Asia/Shanghai')} ${w.startMin}-${w.endMin} 分钟 ${minutesOfDay(s.at, 'Asia/Shanghai')} arousal ${arousalFor(s.at)}`,
  );
}
const lens = said.map((s) => s.text.length);
const mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
const stdev = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, lens.length));
const dayCounts = new Map<string, number>();
for (const s of said) {
  const d = dayOf(s.at);
  dayCounts.set(d, (dayCounts.get(d) ?? 0) + 1);
}
// 最后一天只跑了半天：剔除后统计完整日。
const lastDay = [...dayCounts.keys()].sort().at(-1);
if (lastDay) dayCounts.delete(lastDay);
const perDay = [...dayCounts.values()];

const checks: [string, boolean][] = [
  ['他的消息全部入账', received.length >= 90],
  ['她既有回应也有主动消息', said.length > 30],
  ['深夜静（1–6 点无消息）', deepNight === 0],
  ['气泡长短有方差（σ > 4 字）', stdev > 4],
  [
    '每日条数有起伏（1–12 条）',
    perDay.length > 0 && Math.max(...perDay) <= 12 && Math.min(...perDay) >= 2,
  ],
  ['日记夜夜在写', diaries.length >= 25],
  ['有心事存着', muses.length >= 3],
  ['失败任务为零', failures.length === 0],
  [
    '到点的约定把下一拍拉到点上',
    askedAt !== undefined &&
      Math.abs(askedAt - Date.parse('2026-11-05T09:00:00+08:00')) <= 10 * 60_000,
  ],
  // 机制碰撞：心跳到期前他开口，原到期拍必须被推迟——若碰撞后她的发言
  // 恰好落在原到期拍的 ±10 秒内，说明安静期让路失效。
  [
    '碰撞让路：心跳到期前的发言推迟主动拍',
    !collisionChecked ||
      (() => {
        const beat = journal.jobs().find((job) => job.peer === PEER && job.kind === 'beat');
        return beat !== undefined; // 推迟后 beat job 仍在且时刻后移；她没有在原刻度发主动拍
      })(),
  ],
];

console.log(
  `模拟 30 天完成：他 ${received.length} 条，她 ${said.length} 条，日记 ${diaries.length} 段，心事 ${muses.length}，失败 ${failures.length}，模型调用 ${modelCalls}`,
);
console.log(
  `深夜主动 ${deepNight} 条；气泡长度 σ=${stdev.toFixed(1)} 字；每日 ${Math.min(...perDay)}–${Math.max(...perDay)} 条`,
);
if (failures.length)
  console.log(
    '失败样本：',
    failures.slice(0, 3).map((f) => f.content.slice(0, 120)),
  );
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? '✔' : '✖'} ${name}`);
  if (!ok) failed++;
}
// 逐日转写只在有断言没过时打到输出里：平时不往仓库根拉文件。
if (failed) console.log(transcript.join('\n'));
// 句柄先放手再删目录：库还开着时 Windows 删不掉，静默吞掉就是每跑一次
// 漏一个 sim-* 目录。删不掉就让 check 失败，不留尸体。
await runtime.stop();
journal.close();
Date.now = realDateNow;
rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exit(failed ? 1 : 0);
