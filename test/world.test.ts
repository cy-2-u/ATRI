import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { WorldSim } from '../src/domain/world.js';
import { LifeMaterial } from '../src/domain/material.js';
import type { Stickers } from '../src/stickers.js';

const TZ = 'Asia/Shanghai';
// 2026-12-04 是周五；上午 09:00 落在 08:00-09:40 的课内，12:30 是空档。
const FRI_CLASS = Date.parse('2026-12-04T09:00:00+08:00');
const FRI_NOON = Date.parse('2026-12-04T12:30:00+08:00');
const FRI_LATER = Date.parse('2026-12-04T18:00:00+08:00');
const SAT = Date.parse('2026-12-05T10:00:00+08:00');
const NEXT_FRI = Date.parse('2026-12-11T09:00:00+08:00');
const NEXT_NEXT_FRI = Date.parse('2026-12-18T09:00:00+08:00');

const DATA = {
  cast: [{ name: '林小雨', role: '室友', trait: '爱凑热闹' }],
  schedule: {
    term: '大一上学期',
    days: [
      [], // 周日
      [{ start: '08:00', end: '09:40', what: '高数' }], // 周一
      [],
      [],
      [],
      [
        { start: '08:00', end: '09:40', what: '高数' },
        { start: '14:00', end: '15:40', what: '英语' },
      ], // 周五
      [], // 周六
    ],
  },
  arcs: [
    {
      id: 'arc-a',
      title: '测试弧A',
      weight: 0.9,
      stages: ['阶段零：事情开始', '阶段一：事情推进', '阶段二：收尾'],
    },
    {
      id: 'arc-b',
      title: '测试弧B',
      weight: 0.9,
      stages: ['B阶段零', 'B阶段一'],
    },
  ],
  drips: ['琐事甲', '琐事乙', '琐事丙'],
};

function fixture(): { journal: Journal; root: string; path: string } {
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-world-'));
  const path = join(root, 'world.json');
  writeFileSync(path, JSON.stringify(DATA), 'utf8');
  return { journal, root, path };
}

const seq = (...values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

test('世界的钟：beat 拍幂等推进，同日多次 step 只走一步', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, seq(0.01, 0.5));
    world.step(FRI_CLASS, TZ);
    const first = world.block(FRI_CLASS, TZ);
    const events1 = first.today.length;
    assert.ok(events1 >= 1, '第一次 step 应有事件');
    world.step(FRI_LATER, TZ);
    world.step(FRI_LATER, TZ);
    const second = world.block(FRI_LATER, TZ);
    assert.deepEqual(second.today, first.today, '同日重复 step 不再推进：事件集合稳定');
    const dripCount = second.today.filter((e) => DATA.drips.includes(e)).length;
    assert.ok(dripCount <= 2, '琐事一天最多两条');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('叙事弧：开线→推进→收尾退场→冷却不重开', () => {
  const { journal, root, path } = fixture();
  try {
    // 恒真 random：弧A 开线（weight*0.5=0.45 < 0.99？不——random < p 判定，
    // random 恒 0.01 恒小于任何概率 → 全推进。琐事也必出。）
    const world = new WorldSim(path, journal, () => 0.01);
    world.step(FRI_CLASS, TZ);
    let block = world.block(FRI_CLASS, TZ);
    assert.equal(block.arcs.length, 2, '恒真 random：两条弧都开线');
    assert.ok(
      block.today.some((e) => e.includes('阶段零：事情开始')),
      '开线事件进当日清单',
    );

    // 次日（周六）：弧A 推进到阶段一（days>=1）
    world.step(SAT, TZ);
    block = world.block(SAT, TZ);
    const arcA = block.arcs.find((a) => a.title === '测试弧A')!;
    assert.equal(arcA.stage, '阶段一：事情推进');

    // 下周五：弧A 到收尾（阶段二）
    world.step(NEXT_FRI, TZ);
    block = world.block(NEXT_FRI, TZ);
    assert.equal(block.arcs.find((a) => a.title === '测试弧A')!.stage, '阶段二：收尾');
    // 再下周五：收尾满 2 天 → 退场（0.5 概率，恒真 random 必退）
    world.step(NEXT_NEXT_FRI, TZ);
    block = world.block(NEXT_NEXT_FRI, TZ);
    assert.ok(!block.arcs.some((a) => a.title === '测试弧A'), '收尾满两天退场');
    // 冷却期内不重开（恒真 random 也不开）：冷却 7 天，同日即 step，active 里不该有
    assert.ok(!block.arcs.some((a) => a.title === '测试弧A'), '退场后冷却期内不重开');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('跨日重置：当日事件与琐事清零，弧层延续', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, () => 0.01);
    world.step(FRI_CLASS, TZ);
    const friday = world.block(FRI_CLASS, TZ);
    assert.ok(friday.today.length >= 1);
    world.step(SAT, TZ);
    const saturday = world.block(SAT, TZ);
    assert.ok(!saturday.today.some((e) => friday.today.includes(e)), '昨天的琐事不带入今天');
    assert.equal(saturday.arcs.length, friday.arcs.length, '弧层跨日延续');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('课表此刻：上课中/课间/今天课上完/周末四种说法', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, () => 0.99);
    assert.ok(world.block(FRI_CLASS, TZ).schedule.includes('此刻在高数'), '上课中');
    assert.ok(world.block(FRI_NOON, TZ).schedule.includes('下一节是英语'), '课间看下一节');
    assert.equal(world.block(FRI_LATER, TZ).schedule, '今天的课都上完了');
    assert.equal(world.block(SAT, TZ).schedule, '周末没课');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('凌晨日记：昨日事件经 previous 层可见，多日未动时旧事不冒充昨天', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, () => 0.01);
    world.step(FRI_CLASS, TZ);
    const friday = world.diaryEvents(FRI_CLASS, TZ);
    assert.ok(friday.length >= 1);
    // 周六凌晨 00:30：日记点在「今天」刚开始——昨日事件必须还在素材里，
    // 否则她昨天的日子永远写不进日记。
    const satEarly = Date.parse('2026-12-05T00:30:00+08:00');
    assert.deepEqual(world.diaryEvents(satEarly, TZ), friday, '日切后 previous 层兜住昨日');
    // 心跳关掉一整周：上上周五的事不再冒充「昨天」（36h 窗过滤）。
    assert.deepEqual(world.diaryEvents(NEXT_FRI, TZ), [], '超窗旧事不进日记素材');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('坏数据报错带来源，数据缺失 fail fast', () => {
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-world-bad-'));
  try {
    const bad = join(root, 'bad.json');
    writeFileSync(bad, JSON.stringify({ ...DATA, cast: [] }), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /cast 不能为空/);
    writeFileSync(
      bad,
      JSON.stringify({ ...DATA, arcs: [{ id: 'x', title: 't', weight: 1.5, stages: ['a', 'b'] }] }),
      'utf8',
    );
    assert.throws(() => new WorldSim(bad, journal), /weight/);
    writeFileSync(
      bad,
      JSON.stringify({ ...DATA, schedule: { term: 't', days: [[], [], [], [], [], []] } }),
      'utf8',
    );
    assert.throws(() => new WorldSim(bad, journal), /7 个数组/);
    assert.throws(() => new WorldSim(join(root, 'missing.json'), journal), /读不到/);
    writeFileSync(bad, '{语法坏', 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /JSON 语法错误/);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('材料集成：chat/beat 注入 world 块，diary 带当日素材，无 world 时不注入', async () => {
  const { journal, root, path } = fixture();
  try {
    journal.receive('peer', 'one', '在吗');
    const stickers = { list: () => [] } as unknown as Stickers;
    const make = () =>
      new LifeMaterial({
        journal,
        stickers,
        timeZone: () => TZ,
        sandboxEnabled: () => false,
        webConfigured: () => false,
        vision: () => false,
        world: new WorldSim(path, journal, () => 0.01),
        now: () => FRI_CLASS,
      });
    const life = make();
    const beat = await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' });
    const world = (beat.material as { world?: { today: string[]; cast: unknown[] } }).world!;
    assert.ok(world.today.length >= 1, 'beat 拍世界块有事件');
    assert.equal(world.cast.length, 1, 'cast 在块里');
    // chat 拍读现成状态（不再推进）
    const chat = await make().build('peer', { id: 't2', peer: 'peer', version: 0, kind: 'chat' });
    assert.ok((chat.material as { world?: { today: string[] } }).world, 'chat 拍也注入');
    // diary 带当日素材
    const diary = await make().build('peer', { id: 't3', peer: 'peer', version: 0, kind: 'diary' });
    const worldToday = (diary.material as { worldToday?: string[] }).worldToday!;
    assert.ok(worldToday.length >= 1, 'diary 有当日世界素材');
    // 无 world 依赖：材料不带 world 键
    const journal2 = new Journal(':memory:');
    try {
      const bare = new LifeMaterial({
        journal: journal2,
        stickers,
        timeZone: () => TZ,
        sandboxEnabled: () => false,
        webConfigured: () => false,
        vision: () => false,
        now: Date.now,
      });
      await bare.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'chat' });
      const bareBeat = await bare.build('peer', {
        id: 't4',
        peer: 'peer',
        version: 0,
        kind: 'beat',
      });
      assert.equal((bareBeat.material as { world?: unknown }).world, undefined);
    } finally {
      journal2.close();
    }
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});
