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
// 2026-12-04 是周五，落在大一上学期；上午 09:00 落在 08:00-09:40 的课内，
// 12:30 是空档。01-13 落考试周，01-20 落寒假，2028-03-01 超出所填范围。
const FRI_CLASS = Date.parse('2026-12-04T09:00:00+08:00');
const FRI_NOON = Date.parse('2026-12-04T12:30:00+08:00');
const FRI_LATER = Date.parse('2026-12-04T18:00:00+08:00');
const SAT = Date.parse('2026-12-05T10:00:00+08:00');
const NEXT_FRI = Date.parse('2026-12-11T09:00:00+08:00');
const NEXT_NEXT_FRI = Date.parse('2026-12-18T09:00:00+08:00');
const EXAM = Date.parse('2027-01-13T10:00:00+08:00');
const HOLIDAY = Date.parse('2027-01-20T10:00:00+08:00');
const CLAMPED = Date.parse('2028-03-01T10:30:00+08:00'); // Intl 实证周三，超范围 → clamp 大二上

const DATA = {
  cast: [
    {
      name: '林小雨',
      role: '室友',
      trait: '爱凑热闹',
      where: 'campus',
      near: ['dorm', 'cafeteria'],
    },
    { name: '妈妈', role: '家人', trait: '爱唠叨', where: 'home', near: ['home'] },
  ],
  terms: [
    {
      name: '大一上学期',
      scene: 'campus',
      start: '2026-09-07',
      end: '2027-01-10',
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
    {
      name: '期末考试周',
      scene: 'campus',
      start: '2027-01-11',
      end: '2027-01-17',
      days: [[], [], [], [], [], [], []],
      note: '期末考试周——复习、赶论文、考试',
    },
    {
      name: '寒假',
      scene: 'home',
      start: '2027-01-18',
      end: '2027-02-28',
      note: '放假在家——睡到自然醒、帮妈妈置办年货',
    },
    {
      name: '大二上学期',
      scene: 'campus',
      start: '2027-08-30',
      end: '2028-01-16',
      days: [
        [],
        [],
        [],
        [{ start: '10:00', end: '11:40', what: '数据结构' }], // 周三
        [],
        [],
        [],
      ],
    },
  ],
  arcs: [
    {
      id: 'arc-a',
      title: '测试弧A',
      weight: 0.9,
      where: 'campus',
      stages: ['阶段零：事情开始', '阶段一：事情推进', '阶段二：收尾'],
    },
    {
      id: 'arc-b',
      title: '测试弧B',
      weight: 0.9,
      where: 'campus',
      stages: ['B阶段零', 'B阶段一'],
    },
  ],
  drips: [
    { text: '琐事甲', where: 'campus' },
    { text: '琐事乙', where: 'campus' },
    { text: '妈妈腌了腊肉', where: 'home' },
  ],
  tieba: ['画画', '英语四级'],
};

// 假期测试用：一条 campus 弧 + 一条 home 弧。
const DATA_HOME_ARC = {
  ...DATA,
  arcs: [
    {
      id: 'arc-a',
      title: '测试弧A',
      weight: 0.9,
      where: 'campus',
      stages: ['阶段零：事情开始', '阶段一：事情推进', '阶段二：收尾'],
    },
    {
      id: 'arc-h',
      title: '家的弧',
      weight: 0.9,
      where: 'home',
      stages: ['家里的事开始', '家里的事推进'],
    },
  ],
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
/** 确定性伪随机（mulberry32）：统计类断言要可复现。 */
const mulberry = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test('世界的钟：剧情每天只走一步，琐事在她在场的时候陆续冒出来，一天最多两条', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, seq(0.01, 0.5));
    world.step(FRI_CLASS, TZ);
    const first = world.block(FRI_CLASS, TZ);
    assert.ok(first.today.length >= 1, '第一次 step 应有事件');
    world.step(FRI_LATER, TZ);
    world.step(FRI_LATER, TZ);
    const second = world.block(FRI_LATER, TZ);
    const campusDrips = DATA.drips.filter((d) => d.where === 'campus').map((d) => d.text);
    const stages = (block: { today: string[] }) =>
      block.today.filter((event) => !campusDrips.includes(event));
    // 剧情每天最多走一步：同日再 step，弧的事件一条不多一条不少。
    assert.deepEqual(stages(second), stages(first), '同日重复 step 剧情不再推进');
    for (const event of first.today) assert.ok(second.today.includes(event), '出过的事不消失');
    // 琐事不是每天清早一次性抽完：她在场的时候还会冒出来，但一天封顶两条。
    const dripCount = second.today.filter((e) => campusDrips.includes(e)).length;
    assert.ok(dripCount >= 1, '第一天至少一件');
    assert.ok(dripCount <= 2, '琐事一天最多两条');
    // 一整天里每一拍都在场：封顶之后一件都不再多。
    for (let i = 0; i < 20; i++) world.step(FRI_LATER, TZ);
    const full = world.block(FRI_LATER, TZ);
    assert.equal(full.today.filter((e) => campusDrips.includes(e)).length, 2);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('世界的钟：一半的日子不再空白——琐事按拍冒，而不是每天抽一次签', () => {
  // 一天十六拍、每拍 8%：一件琐事都没有的日子约四分之一（此前是二分之一）。
  // 六百天各自一本新账、各自一颗种子：统计断言也要可复现。
  // 十六拍从早八点走到夜里十一点——都落在同一天，不跨午夜。
  const { root, path } = fixture();
  try {
    const campusDrips = DATA.drips.filter((d) => d.where === 'campus').map((d) => d.text);
    const days = 600;
    let quiet = 0;
    for (let seed = 0; seed < days; seed++) {
      const journal = new Journal(':memory:');
      const world = new WorldSim(path, journal, mulberry(seed));
      const morning = Date.parse(
        `2026-11-${String(10 + (seed % 20)).padStart(2, '0')}T08:00:00+08:00`,
      );
      for (let beat = 0; beat < 16; beat++) world.step(morning + beat * 3_600_000, TZ);
      if (!world.block(morning, TZ).today.some((event) => campusDrips.includes(event))) quiet++;
      journal.close();
    }
    assert.ok(quiet / days < 0.36, `空白的日子太多：${(quiet / days).toFixed(3)}`);
    assert.ok(quiet / days > 0.14, `琐事太密了：${(quiet / days).toFixed(3)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('叙事弧：开线→推进→收尾退场→冷却不重开', () => {
  const { journal, root, path } = fixture();
  try {
    // 恒真 random：random < p 判定，0.01 恒小于任何概率 → 全推进。琐事也必出。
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

test('日历轴在走：考试周说考试周、寒假换场景、clamp 沿用最后的学期', () => {
  const { journal, root, path } = fixture();
  try {
    // 恒真 random：弧必开线——考试周的「宿舍弧在场」断言靠它。
    const world = new WorldSim(path, journal, () => 0.01);
    // 考试周（2027-01-13 周三）：全天空课表 → 直接说 note，不冒充教学周
    world.step(EXAM, TZ);
    const exam = world.block(EXAM, TZ);
    assert.equal(exam.schedule, '期末考试周——复习、赶论文、考试', '考试周全天空表给 note');
    assert.ok(exam.note.includes('期末考试周'), '考试周进入材料');
    assert.ok(!/第\d+周/.test(exam.note), '空课表不报教学周数');
    assert.equal(exam.arcs.length, 2, '考试周还是 campus：宿舍弧照常在场');
    // 寒假（01-20）：场景切到 home——室友退场，妈妈在，放假第 N 天
    const holiday = world.block(HOLIDAY, TZ);
    assert.ok(holiday.note.includes('放假在家——睡到自然醒'), '假期生活进材料');
    assert.ok(holiday.note.includes('放假第3天'), 'start 当天算第 1 天，01-20 是第 3 天');
    assert.deepEqual(
      holiday.cast.map((c) => c.name),
      ['妈妈'],
      '假期只见家里人',
    );
    assert.equal(holiday.schedule.includes('放假在家'), true, '假期课表位说假期');
    // 超出所填范围（2028-03-01 > 大二上 end）clamp 到最后一个学期：她不失踪
    const clamped = world.block(CLAMPED, TZ);
    assert.ok(clamped.schedule.includes('数据结构'), 'clamp 沿用最后一个学期课表');
    assert.ok(/第\d+周/.test(clamped.note), '教学周数恢复');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('日历轴时区与边界：负偏移时区不少算一天，早于首段落到首段', () => {
  const { journal, root, path } = fixture();
  try {
    const world = new WorldSim(path, journal, () => 0.01);
    // 纽约（UTC-4）本地 2026-09-10 10:00，距首段 start 09-07 是第 4 天。
    // 旧实现按 UTC 解析 start 零点，在负偏移时区落到前一天 → 算成第 5 天。
    const ny = Date.parse('2026-09-10T10:00:00-04:00');
    const nyBlock = world.block(ny, 'America/New_York');
    assert.match(nyBlock.note, /大一上学期第1周/);
    // 教学周按 elapsed 算周数：第 4 天仍是第 1 周（错一天会在边界跳周）。
    const nyFirst = world.block(Date.parse('2026-09-14T10:00:00-04:00'), 'America/New_York');
    assert.match(nyFirst.note, /大一上学期第2周/, '纽约 09-14 是开学第 8 天 = 第 2 周');
    // 早于首段的日期落到首段，而不是最后一个学期（此前 find 落空直接取末段）。
    // 开学前是假期，课表为空、不冒充周三的数据结构。
    const before = world.block(Date.parse('2026-09-02T10:30:00+08:00'), TZ);
    assert.match(before.note, /大一上学期/);
    assert.doesNotMatch(before.schedule, /数据结构/, '不能沿用末段的周三课表');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('假期场景：campus 弧冻结不显示，home 弧照常推进', () => {
  const { journal, root, path } = fixture();
  try {
    writeFileSync(path, JSON.stringify(DATA_HOME_ARC), 'utf8');
    const world = new WorldSim(path, journal, () => 0.01);
    world.step(FRI_CLASS, TZ);
    const friday = world.block(FRI_CLASS, TZ);
    assert.ok(
      friday.arcs.some((a) => a.title === '测试弧A'),
      '学期里 campus 弧在场',
    );
    // 寒假：campus 弧静默（不推进不退场不显示），home 弧开线，家里琐事冒头
    world.step(HOLIDAY, TZ);
    const block = world.block(HOLIDAY, TZ);
    assert.deepEqual(
      block.arcs.map((a) => a.title),
      ['家的弧'],
      '只有 home 弧在场',
    );
    assert.equal(block.arcs[0]!.stage, '家里的事开始', 'home 弧假期开线');
    assert.ok(block.today.includes('妈妈腌了腊肉'), '琐事按场景采样');
    // 开学回到 campus：被冻结的弧恢复在场并继续走——假期冻结的实证：
    // 若假期里没冻结，01-20 那拍就会推进，03-01 这拍会推到阶段二。
    const back = Date.parse('2027-03-01T09:00:00+08:00');
    world.step(back, TZ);
    const campus = world.block(back, TZ);
    assert.ok(
      campus.arcs.some((a) => a.title === '测试弧A'),
      '开学后 campus 弧恢复在场',
    );
    assert.equal(
      campus.arcs.find((a) => a.title === '测试弧A')!.stage,
      '阶段一：事情推进',
      '开学后才恢复推进：假期冻结 + 开学只走一步',
    );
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
    writeFileSync(bad, JSON.stringify({ ...DATA, terms: [] }), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /terms 不能为空/);
    writeFileSync(
      bad,
      JSON.stringify({ ...DATA, cast: [{ name: 'X', role: 'r', trait: 't', where: 'school' }] }),
      'utf8',
    );
    assert.throws(() => new WorldSim(bad, journal), /campus 或 home/);
    const overlapped = structuredClone(DATA);
    (overlapped.terms[1] as { start: string }).start = '2026-12-01';
    writeFileSync(bad, JSON.stringify(overlapped), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /区间重叠/);
    const shortDays = structuredClone(DATA);
    (shortDays.terms[1] as { days: unknown[] }).days = [[], [], [], [], [], []];
    writeFileSync(bad, JSON.stringify(shortDays), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /7 个数组/);
    const bareHome = structuredClone(DATA) as { terms: Record<string, unknown>[] };
    delete bareHome.terms[2]!.note;
    writeFileSync(bad, JSON.stringify(bareHome), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /必须有 note/);
    writeFileSync(
      bad,
      JSON.stringify({
        ...DATA,
        arcs: [{ id: 'x', title: 't', weight: 1.5, where: 'campus', stages: ['a', 'b'] }],
      }),
      'utf8',
    );
    assert.throws(() => new WorldSim(bad, journal), /weight/);
    writeFileSync(bad, JSON.stringify({ ...DATA, tieba: ['画画', ''] }), 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /tieba\[1\]/);
    assert.throws(() => new WorldSim(join(root, 'missing.json'), journal), /读不到/);
    writeFileSync(bad, '{语法坏', 'utf8');
    assert.throws(() => new WorldSim(bad, journal), /JSON 语法错误/);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('材料集成：chat/beat 注入 world 块，贴吧热帖只在独处的拍，diary 带当日素材，无 world 时不注入', async () => {
  const { journal, root, path } = fixture();
  try {
    journal.receive('peer', 'one', '在吗');
    const stickers = { list: () => [] } as unknown as Stickers;
    const base = {
      journal,
      stickers,
      timeZone: () => TZ,
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      world: new WorldSim(path, journal, () => 0.01),
      now: () => FRI_CLASS,
    };
    const make = () => new LifeMaterial(base);
    assert.deepEqual(base.world.forums(), ['画画', '英语四级'], '她常逛的贴吧读自世界数据');
    const turn = (id: string, kind: 'beat' | 'chat' | 'diary') => ({
      id,
      peer: 'peer',
      version: 0,
      kind,
    });
    const life = make();
    const beat = await life.build('peer', turn('t', 'beat'));
    const world = (beat.material as { world?: { note: string; today: string[]; cast: unknown[] } })
      .world!;
    assert.ok(world.today.length >= 1, 'beat 拍世界块有事件');
    assert.equal(world.cast.length, 1, 'campus 场景只有林小雨在场');
    assert.ok(world.note.includes('大一上学期第'), '学期与周数进材料');
    assert.equal((beat.material as { tieba?: unknown }).tieba, undefined, '没给热帖就没有这个块');
    // chat 拍读现成状态（不再推进）
    const chat = await make().build('peer', turn('t2', 'chat'));
    assert.ok((chat.material as { world?: { today: string[] } }).world, 'chat 拍也注入');
    // diary 带当日素材
    const diary = await make().build('peer', turn('t3', 'diary'));
    const worldToday = (diary.material as { worldToday?: string[] }).worldToday!;
    assert.ok(worldToday.length >= 1, 'diary 有当日世界素材');
    // 贴吧热帖只在独处的拍浮上来：刷手机是她自己的事，不在回话的当口。
    let asked = 0;
    const fed = new LifeMaterial({
      ...base,
      tiebaFeed: async () => {
        asked++;
        return [{ forum: '画画', tid: '9', title: '这张构图怎么改' }];
      },
    });
    const fedBeat = (await fed.build('peer', turn('t4', 'beat'))).material as {
      tieba?: { items: { from: string; tid: string; title: string }[] };
    };
    assert.deepEqual(fedBeat.tieba?.items, [{ from: '画画吧', tid: '9', title: '这张构图怎么改' }]);
    await fed.build('peer', turn('t5', 'chat'));
    assert.equal(asked, 1, 'chat 拍不刷手机');
    const empty = (
      await new LifeMaterial({ ...base, tiebaFeed: async () => [] }).build(
        'peer',
        turn('t6', 'beat'),
      )
    ).material as { tieba?: unknown };
    assert.equal(empty.tieba, undefined, '没刷到东西就没有这个块');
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
