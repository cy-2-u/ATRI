import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HISTORY_LIMIT, Journal } from '../src/storage/journal.js';
import { Mind, parseThought, type ToolHandler } from '../src/domain/mind.js';
import { LifeMaterial, silenceBasis } from '../src/domain/material.js';
import {
  inSleepMinutes,
  jitteredSleepWindow,
  localMidnightOf,
  minutesOfDay,
  nextWakeAfter,
  sleepDayKeyOf,
  sleepWindow,
  wokeAtToday,
} from '../src/domain/rhythm.js';
import { Runtime } from '../src/runtime/runtime.js';
import { lifeTools } from '../src/domain/tools.js';
import { Wall } from '../src/wall.js';
import type { Model } from '../src/model/types.js';
import type { Stickers } from '../src/stickers.js';

test('材料：记忆的情绪残留随召回显形成 feeling', async () => {
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-tint-'));
  try {
    journal.receive('peer', 'one', '年糕今天出院回家啦');
    const source = journal.events('peer')[0]!.id;
    const turn = journal.begin('peer', 'chat');
    await new Map(lifeTools(journal, {}).map((t) => [t.definition.name, t]))
      .get('remember')!
      .execute(
        {
          content: '他家的猫年糕出院回家了',
          gist: '年糕出院',
          kind: 'stated',
          sources: [source],
          emotion: 0.9,
        },
        { deadlineAt: Date.now() + 1000 },
        turn,
      );
    journal.fail(turn, '收口');
    const life = new LifeMaterial({
      journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => 'Asia/Shanghai',
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      now: Date.now,
    });
    const built = await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'chat' });
    const memories = (built.material as { memories: { text: string; feeling?: string }[] })
      .memories;
    assert.ok(memories.length >= 1, '应召回那条记忆');
    assert.equal(memories[0]!.feeling, '想起来还是会笑');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('思考输出解析：情绪/在做/在追/心事与了结的处置，坏情绪丢字段不打回', () => {
  const thought = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"hi"},{"type":"sticker","slug":"a_1"},{"type":"image","path":"out/a.png"}],"feel":{"kind":"pout","intensity":1.7,"because":"他放我鸽子"},"activity":"画画","pursuit":"","settled":["w1","w1",7],"calm":true,"dueAt":"2026-12-05T21:00:00+08:00","recurring":"week","thought":"周五提醒他交作业"}',
  );
  assert.equal(thought.parts.length, 3);
  assert.deepEqual(thought.feel, { kind: 'pout', intensity: 1, because: '他放我鸽子' });
  assert.equal(thought.activity, '画画');
  assert.equal(thought.pursuit, '');
  assert.deepEqual(thought.settled, ['w1']);
  assert.equal(thought.calm, true);
  assert.equal(thought.dueAt, '2026-12-05T21:00:00+08:00');
  assert.equal(thought.recurring, 'week');
  assert.equal(thought.thought, '周五提醒他交作业');
  // 沙箱图片当表情：sticker 带合法相对 path 走同一通道；越界路径照拒。
  assert.deepEqual(
    parseThought('{"action":"speak","parts":[{"type":"sticker","path":"pictures/meme.png"}]}')
      .parts,
    [{ type: 'sticker', path: 'pictures/meme.png' }],
  );
  assert.throws(() =>
    parseThought('{"action":"speak","parts":[{"type":"sticker","path":"../secret.png"}]}'),
  );
  // 周期只跟日子走：没有日子的周期、认不出的周期都不是周期。
  assert.equal(
    parseThought('{"action":"muse","parts":[],"thought":"x","recurring":"day"}').recurring,
    undefined,
  );
  assert.equal(
    parseThought(
      '{"action":"muse","parts":[],"thought":"x","dueAt":"2026-12-05T21:00:00+08:00","recurring":"fortnight"}',
    ).recurring,
    undefined,
  );
  // 目录外的情绪不是情绪：丢掉这个字段，话照说。
  const bad = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"hi"}],"feel":{"kind":"rage","intensity":0.5},"calm":"yes"}',
  );
  assert.equal(bad.feel, undefined);
  assert.equal(bad.calm, undefined);
  assert.throws(() =>
    parseThought('{"action":"speak","parts":[{"type":"sticker","slug":"bad slug!"}]}'),
  );
  assert.throws(() =>
    parseThought('{"action":"speak","parts":[{"type":"image","path":"../escape.png"}]}'),
  );
});

test('气泡容错：模型把沙箱路径塞进 sticker.slug / 写成 /work 或 ./ 前缀、空 text 占位都能收敛', () => {
  // 线上实录：draw_image 回执是 pictures/xxx.png，模型发图时把路径写进
  // slug（或给 image 漏了 path 字段）——此前整轮报「气泡类型或内容无效」失败。
  assert.deepEqual(
    parseThought('{"action":"speak","parts":[{"type":"sticker","slug":"pictures/meme.png"}]}')
      .parts,
    [{ type: 'sticker', path: 'pictures/meme.png' }],
  );
  assert.deepEqual(
    parseThought('{"action":"speak","parts":[{"type":"image","path":"/work/pictures/a.png"}]}')
      .parts,
    [{ type: 'image', path: 'pictures/a.png' }],
  );
  assert.deepEqual(
    parseThought('{"action":"speak","parts":[{"type":"image","path":"./pictures/a.png"}]}').parts,
    [{ type: 'image', path: 'pictures/a.png' }],
  );
  assert.deepEqual(
    parseThought('{"action":"speak","parts":[{"type":"image","slug":"pictures/a.png"}]}').parts,
    [{ type: 'image', path: 'pictures/a.png' }],
  );
  // 空 text 占位直接略过，旁边的图照发。
  assert.deepEqual(
    parseThought(
      '{"action":"speak","parts":[{"type":"text","text":"  "},{"type":"image","path":"pictures/a.png"}]}',
    ).parts,
    [{ type: 'image', path: 'pictures/a.png' }],
  );
  // 越界路径仍拒，且报错带出具体第几条气泡与原文，修复轮看得见错在哪。
  assert.throws(
    () =>
      parseThought(
        '{"action":"speak","parts":[{"type":"text","text":"看"},{"type":"image","path":"/work/../secret.png"}]}',
      ),
    /第 2 条气泡（image）.*secret\.png/s,
  );
  assert.throws(
    () => parseThought('{"action":"speak","parts":[{"type":"sticker","slug":"C:\\\\secret.png"}]}'),
    /第 1 条气泡（sticker）/,
  );
  assert.throws(
    () => parseThought('{"action":"speak","parts":[{"type":"video","path":"a.mp4"}]}'),
    /第 1 条气泡 type 无效/,
  );
});

test('内联表情幻觉捞回：标记壳、整段 JSON、描述匹配与未知剥壳', () => {
  // 解析器：slug 或描述都能命中目录（与 index.ts 接线同逻辑）。
  const catalog: Record<string, string> = { cat009: '猫猫举牌', dog001: '狗狗握爪' };
  const resolve = (query: string): string | undefined => {
    const q = query.trim().toLowerCase();
    if (!q) return undefined;
    if (catalog[q]) return q;
    return Object.entries(catalog).find(([, name]) => name.includes(q))?.[0];
  };
  // 她自创的 [sticker:cat009] 壳：捞回真表情。
  const a = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"再撑最后半小时，放学必须狠狠吃顿好的补偿一下[sticker:cat009]"}]}',
    resolve,
  );
  assert.deepEqual(a.parts, [
    { type: 'text', text: '再撑最后半小时，放学必须狠狠吃顿好的补偿一下' },
    { type: 'sticker', slug: 'cat009' },
  ]);
  // 目录描述命中。
  const b = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"哈哈[表情：猫猫举牌]"}]}',
    resolve,
  );
  assert.deepEqual(b.parts, [
    { type: 'text', text: '哈哈' },
    { type: 'sticker', slug: 'cat009' },
  ]);
  // 整段 sticker JSON 抄进 text：直接解析回表情。
  const c = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"{\\"type\\":\\"sticker\\",\\"slug\\":\\"cat009\\"}"}]}',
    resolve,
  );
  assert.deepEqual(c.parts, [{ type: 'sticker', slug: 'cat009' }]);
  // 目录里没有的：剥掉壳留下内容——标记本身绝不发进微信，她原本的
  // 文字也不能跟着壳一起消失。
  const d = parseThought(
    '{"action":"speak","parts":[{"type":"text","text":"好耶[sticker:unknown_x]"}]}',
    resolve,
  );
  assert.deepEqual(d.parts, [{ type: 'text', text: '好耶 unknown_x' }]);
  // 无解析器时行为不变。
  const e = parseThought('{"action":"speak","parts":[{"type":"text","text":"[表情：x]"}]}');
  assert.deepEqual(e.parts, [{ type: 'text', text: '[表情：x]' }]);
});

test('情绪与在做/在追经 runtime 落库，影响下一拍材料', async () => {
  const journal = new Journal(':memory:');
  const response =
    '{"action":"speak","parts":[{"type":"text","text":"hola"}],"feel":{"kind":"happy","intensity":0.8,"because":"他夸我了"},"activity":"reading","pursuit":"jellyfish"}';
  const model: Model = {
    async complete() {
      return {
        message: { role: 'assistant', content: response },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const sent: string[] = [];
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'p',
    material: () => ({}),
    send: (_p, part) => {
      sent.push(part.text ?? '');
      return Promise.resolve('sent');
    },
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: false,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  try {
    runtime.start();
    runtime.receive('peer', 'one', 'hi');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !journal.events('peer').some((e) => e.kind === 'said'))
      await delay(5);
    assert.equal(sent[0], 'hola');
    assert.deepEqual(
      journal.feelings('peer').map((item) => [item.kind, item.intensity, item.because]),
      [['happy', 0.8, '他夸我了']],
    );
    assert.equal(journal.self().activity, 'reading');
    assert.equal(journal.self().pursuit, 'jellyfish');
  } finally {
    await runtime.stop();
    journal.close();
  }
});

test('目录外的表情整条丢弃，只剩无效表情的 speak 判失败不发送', async () => {
  const journal = new Journal(':memory:');
  let call = 0;
  const responses = [
    '{"action":"speak","parts":[{"type":"text","text":"有字"},{"type":"sticker","slug":"not_in_catalog"}]}',
    '{"action":"speak","parts":[{"type":"sticker","slug":"not_in_catalog"}]}',
  ];
  const model: Model = {
    async complete() {
      return {
        message: { role: 'assistant', content: responses[Math.min(call++, responses.length - 1)]! },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const sent: string[] = [];
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'p',
    material: () => ({}),
    send: (_p, part) => {
      sent.push(part.text ?? '');
      return Promise.resolve('sent');
    },
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: false,
    stickerSlugs: () => new Set(['real_one']),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  try {
    runtime.start();
    runtime.receive('peer', 'one', 'a');
    let deadline = Date.now() + 6000;
    while (Date.now() < deadline && !sent.length) await delay(5);
    assert.deepEqual(sent, ['有字']);
    runtime.receive('peer', 'two', 'b');
    deadline = Date.now() + 6000;
    while (
      Date.now() < deadline &&
      !journal.events('peer').some((e) => e.kind === 'failure' && e.content.includes('表情'))
    )
      await delay(5);
    assert.ok(
      journal.events('peer').some((e) => e.kind === 'failure' && e.content.includes('表情')),
    );
    assert.equal(sent.length, 1);
  } finally {
    await runtime.stop();
    journal.close();
  }
});

test('沙箱图片当表情：带 path 的 sticker 不受目录过滤，照常投递', async () => {
  const journal = new Journal(':memory:');
  const model: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content: '{"action":"speak","parts":[{"type":"sticker","path":"pictures/meme.png"}]}',
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const sent: string[] = [];
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'p',
    material: () => ({}),
    send: (_p, part) => {
      sent.push(part.path ?? '');
      return Promise.resolve('sent');
    },
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: false,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  try {
    runtime.start();
    runtime.receive('peer', 'one', 'a');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !sent.length) await delay(5);
    assert.deepEqual(sent, ['pictures/meme.png']);
    assert.ok(!journal.events('peer').some((e) => e.kind === 'failure'));
  } finally {
    await runtime.stop();
    journal.close();
  }
});

test('多气泡按长度节奏投递，被打断时保持待发', async () => {
  const journal = new Journal(':memory:');
  const model: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content:
            '{"action":"speak","parts":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}',
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const sent: string[] = [];
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'p',
    material: () => ({}),
    send: (_p, part) => {
      sent.push(part.text ?? '');
      return Promise.resolve('sent');
    },
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: true,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  try {
    runtime.start();
    runtime.receive('peer', 'one', 'hi');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && sent.length < 2) await delay(5);
    assert.deepEqual(sent, ['a', 'b']);
    // 第二条有停顿：第一条送达后才轮到它，但两气泡同轮。
    assert.equal(journal.unresolved('peer').length, 0);
  } finally {
    await runtime.stop();
    journal.close();
  }
});

test('材料：日记与整理的梦框架按睡眠窗切换（审查 G4 回归）', async () => {
  const journal = new Journal(':memory:');
  const stickers = {
    list: () => [{ slug: 's1', description: '笑', tags: [], file: 'x', disabled: false }],
  } as unknown as Stickers;
  const base = {
    journal,
    stickers,
    timeZone: () => 'Asia/Shanghai',
    sandboxEnabled: () => true,
    webConfigured: () => false,
    vision: () => false,
  };
  const diaryTurn = { id: 'd', peer: 'peer', version: 0, kind: 'diary' as const };
  const tidyTurn = { id: 'x', peer: 'peer', version: 0, kind: 'tidy' as const };

  // 北京 2026-12-02 01:30（窗 01:00–07:00 内）：走梦框架。
  const night = new LifeMaterial({
    ...base,
    now: () => Date.UTC(2026, 11, 1, 17, 30),
    sleepStart: () => 60,
    sleepEnd: () => 420,
  });
  const nightDiary = (await night.build('peer', diaryTurn)).material as { time: string };
  assert.ok(nightDiary.time.includes('睡着了'), '窗内的日记宣称她在做梦');
  const nightTidy = (await night.build('peer', tidyTurn)).material as { time: string };
  assert.ok(nightTidy.time.includes('梦的另一份工作'), '整理同享梦框架');

  // 同一时刻（01:30）叠加当晚唤醒度推迟：抖动窗 01:30–07:30 再推 60 分钟到
  // 02:30 才入睡——此刻还没睡着，梦框架不能与身体状态矛盾。
  const postponed = new LifeMaterial({
    ...base,
    now: () => Date.UTC(2026, 11, 1, 17, 30),
    sleepStart: () => 60,
    sleepEnd: () => 420,
    sleepDelay: () => 60,
  });
  const postponedDiary = (await postponed.build('peer', diaryTurn)).material as { time: string };
  assert.ok(postponedDiary.time.includes('整理自己的一天'), '推迟入睡的夜里 01:30 还没睡着');
  assert.ok(!postponedDiary.time.includes('睡着了'));

  // 北京 15:00（窗外）：白天框架，不宣称睡着。
  const day = new LifeMaterial({
    ...base,
    now: () => Date.UTC(2026, 11, 2, 7, 0),
    sleepStart: () => 60,
    sleepEnd: () => 420,
  });
  const dayDiary = (await day.build('peer', diaryTurn)).material as { time: string };
  assert.ok(dayDiary.time.includes('整理自己的一天'), '窗外走白天框架');
  assert.ok(!dayDiary.time.includes('睡着了'));
  const dayTidy = (await day.build('peer', tidyTurn)).material as { time: string };
  assert.ok(dayTidy.time.includes('整理自己的记忆'));
  assert.ok(!dayTidy.time.includes('梦的另一份工作'));

  // 不眠日（start === end）：时刻数值落在窗范围内也无梦。
  const sleepless = new LifeMaterial({
    ...base,
    now: () => Date.UTC(2026, 11, 1, 17, 30),
    sleepStart: () => 60,
    sleepEnd: () => 60,
  });
  const sleeplessDiary = (await sleepless.build('peer', diaryTurn)).material as { time: string };
  assert.ok(sleeplessDiary.time.includes('整理自己的一天'), '整日不眠是配置意图，不宣称睡着');
  journal.close();
});

test('材料：beat 白日梦查询用她的心事，diary/tidy 各自成形', async () => {
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-life-'));
  const stickers = {
    list: () => [{ slug: 's1', description: '笑', tags: [], file: 'x', disabled: false }],
  } as unknown as Stickers;
  const life = new LifeMaterial({
    journal,
    stickers,
    timeZone: () => 'Asia/Shanghai',
    sandboxEnabled: () => true,
    webConfigured: () => false,
    vision: () => false,
    now: Date.now,
  });
  try {
    journal.receive('peer', 'one', '在忙什么');
    const realTurn = journal.begin('peer', 'beat');
    journal.appendEvent('peer', null, 'muse', { content: '想把进度告诉他' });
    journal.setSetting('self', {
      social: 0.8,
      expression: 0,
      integratedAt: Date.now(),
      stimulatedAt: Date.now(),
      lastReceivedAt: Date.now(),
      lastDeliveredAt: 0,
      activity: '写代码',
      activitySince: Date.now(),
      pursuit: '',
      pursuitSince: Date.now(),
    });
    const beatTurn = { id: 't', peer: 'peer', version: 0, kind: 'beat' as const };
    const beat = await life.build('peer', beatTurn);
    const material = beat.material as {
      mode: string;
      body: string;
      selfNow: string;
      abilities: string;
      worries: { text: string }[];
    };
    assert.equal(material.mode, 'beat');
    assert.ok(material.selfNow.includes('写代码'));
    // 心事浮在材料里：它也是这一拍白日梦的召回线索。
    assert.deepEqual(
      material.worries.map((item) => item.text),
      ['想把进度告诉他'],
    );
    // 有什么工具清单自己会说，材料只说她缺的：沙箱开着不提，搜索没配要点名。
    assert.doesNotMatch(material.abilities, /手/);
    assert.ok(material.abilities.includes('你没有眼'));

    const diaryTurn = { id: 'd', peer: 'peer', version: 0, kind: 'diary' as const };
    const diary = (await life.build('peer', diaryTurn)).material as {
      mode: string;
      instructions: string;
    };
    assert.equal(diary.mode, 'diary');
    assert.ok(diary.instructions.includes('write_journal'));

    const tidyTurn = { id: 'x', peer: 'peer', version: 0, kind: 'tidy' as const };
    const tidy = (await life.build('peer', tidyTurn)).material as {
      mode: string;
      pairs: unknown[];
    };
    assert.equal(tidy.mode, 'tidy');
    assert.ok(Array.isArray(tidy.pairs));

    // 没送到的气泡带失败原因进材料：她据此自己决定重发还是改口。
    // 上面 begin 的轮还挂着 running，草一稿把它推进 ready 并入队。
    journal.draft(realTurn, [{ type: 'image', path: 'pictures/small.png' }]);
    const envelope = journal.pending('peer')[0]!;
    journal.startDelivery(envelope.id);
    journal.delivery(envelope.id, 'failed', 'CDN 上传失败：HTTP 500');
    const afterFail = (await life.build('peer', beatTurn)).material as {
      undelivered?: { bubble: string; status: string; reason?: string }[];
    };
    assert.deepEqual(afterFail.undelivered, [
      {
        bubble: '图片 pictures/small.png',
        status: '确认失败',
        reason: 'CDN 上传失败：HTTP 500',
      },
    ]);
    // 送达改判后从材料里消失。
    journal.delivery(envelope.id, 'sent');
    const afterSent = (await life.build('peer', beatTurn)).material as {
      undelivered?: unknown[];
    };
    assert.equal(afterSent.undelivered, undefined);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('材料：墙提示牌对 chat/beat 都挂出，翻过即清零', async () => {
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-life-'));
  const wallDir = mkdtempSync(join(tmpdir(), 'atri-sign-'));
  const life = new LifeMaterial({
    journal,
    stickers: { list: () => [] } as unknown as Stickers,
    timeZone: () => 'Asia/Shanghai',
    sandboxEnabled: () => false,
    webConfigured: () => false,
    vision: () => false,
    now: Date.now,
    wall: new Wall(journal.db, wallDir),
  });
  try {
    journal.receive('peer', 'one', '在吗');
    await new Wall(journal.db, wallDir).post('him', '墙上有话');
    const turns = [
      { id: 'c', peer: 'peer', version: 0, kind: 'chat' as const },
      { id: 'b', peer: 'peer', version: 0, kind: 'beat' as const },
    ];
    for (const turn of turns) {
      const built = (await life.build('peer', turn)).material as {
        wallSign?: { unseen: number };
      };
      assert.equal(built.wallSign?.unseen, 1, `${turn.kind} 拍应看到墙提示牌`);
    }
    // 她凑近翻过（任意拍 read_wall 都推进 seen）→ 提示牌清零。
    new Wall(journal.db, wallDir).markSeen();
    for (const turn of turns) {
      const built = (await life.build('peer', turn)).material as { wallSign?: unknown };
      assert.equal(built.wallSign, undefined, `${turn.kind} 拍提示牌应清零`);
    }

    // 她贴的作品与"他翻朋友圈"对表：没看过（48h 内）挂 seen:false，
    // 他看过后挂 seen:true 带时刻——回执是给她的，不是给她表演的。
    const wall = new Wall(journal.db, wallDir);
    const mine = await wall.post('her', '我贴的画');
    // 他赞了、还评论了一句：挂上她的提示牌（自她上次翻过之后）。
    await new Promise((resolve) => setTimeout(resolve, 5));
    wall.like(mine.id, 'him');
    wall.comment(mine.id, 'him', '真好看');
    const mineTurn = { id: 'm', peer: 'peer', version: 0, kind: 'chat' as const };
    const unseen = (await life.build('peer', mineTurn)).material as {
      wallSeen?: { seen: boolean; at?: string };
      wallSign?: { unseen?: number; hisReactions?: string[] };
    };
    assert.equal(unseen.wallSeen?.seen, false, '他还没来看过她的画');
    assert.equal(unseen.wallSign?.unseen, undefined, '他没有发新动态');
    assert.equal(unseen.wallSign?.hisReactions?.length, 2);
    assert.match(unseen.wallSign?.hisReactions?.[0] ?? '', /^他赞了你发的「我贴的画」（.+）$/);
    assert.match(
      unseen.wallSign?.hisReactions?.[1] ?? '',
      /^他评论了你发的「我贴的画」：「真好看」（.+）$/,
    );
    // 她翻过之后，这两个反应就不再挂。
    wall.markSeen();
    const looked = (await life.build('peer', mineTurn)).material as { wallSign?: unknown };
    assert.equal(looked.wallSign, undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    wall.markHisView();
    const seenBack = (await life.build('peer', mineTurn)).material as {
      wallSeen?: { seen: boolean; at?: string };
    };
    assert.equal(seenBack.wallSeen?.seen, true, '他看过了，回执成立');
    assert.ok(seenBack.wallSeen?.at, '回执带看墙时刻');
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(wallDir, { recursive: true, force: true });
  }
});

test('睡眠窗：按日期抖动稳定、分钟判定与醒来时刻', () => {
  const a = jitteredSleepWindow('2026-11-14', 60, 420);
  const b = jitteredSleepWindow('2026-11-14', 60, 420);
  assert.deepEqual(a, b);
  const c = jitteredSleepWindow('2026-11-15', 60, 420);
  assert.notDeepEqual(a, c);
  assert.ok(Math.abs(a.startMin - 60) <= 45 && Math.abs(a.endMin - 420) <= 45);
  // 跨午夜窗：23 点入睡、6 点醒，凌晨 3 点在睡，8 点不在。
  assert.equal(inSleepMinutes(180, 1380, 360), true);
  assert.equal(inSleepMinutes(480, 1380, 360), false);
  const tz = 'Asia/Shanghai';
  const now = Date.parse('2026-11-14T15:00:00+08:00'); // 当地 15:00，分钟 900
  assert.equal(minutesOfDay(now, tz), 900);
  // 唤醒度的事件日归属：凌晨 03:00 的入睡发生在当天 1:00±45，那份热闹
  // 属于前一晚（11-13）——sleepDayKeyOf 只管 arousal 取哪天的事件。
  assert.equal(sleepDayKeyOf(Date.parse('2026-11-14T03:00:00+08:00'), tz, 60, 420), '2026-11-13');
  // 深夜 03:00 必落在抖动窗（最晚 01:45 入睡、最早 06:15 醒）内 → 推到窗
  // 结束。判定窗是 due 所在日历日的窗（睡眠段全在同一天）。
  const night = Date.parse('2026-11-14T03:00:00+08:00');
  const wake = nextWakeAfter(night, tz, 60, 420);
  const window = jitteredSleepWindow('2026-11-14', 60, 420);
  assert.equal(wake > night, true);
  assert.ok(Math.abs(minutesOfDay(wake, tz) - window.endMin) < 2);
  // 抖动出口两端都归一到 0–1439：午夜附近的配置（00:30 醒）抖出负值时，
  // 未归一的 endMin 会让跨午夜判定的凌晨分支恒假——凌晨被误判为醒。
  for (let d = 1; d <= 31; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`;
    const win = jitteredSleepWindow(day, 1140, 30);
    assert.ok(win.startMin >= 0 && win.startMin < 1440, `${day} startMin 归一`);
    assert.ok(win.endMin >= 0 && win.endMin < 1440, `${day} endMin 归一`);
  }
});

test('本地零点换算在负偏移时区也落在目标日', () => {
  const ny = 'America/New_York';
  // 纽约 2026-11-16 当地 15:00（UTC 20:00）：本地零点应是当地 00:00。
  const at = Date.parse('2026-11-16T20:00:00Z');
  const midnight = localMidnightOf(at, ny);
  assert.equal(new Date(midnight).toISOString(), '2026-11-16T05:00:00.000Z');
  // "UTC 零点猜再回退偏移"的旧式在负偏移会落到前一日，这里锁死正确行为。
  const shanghai = 'Asia/Shanghai';
  const atCn = Date.parse('2026-11-16T01:00:00Z'); // 当地 09:00
  assert.equal(new Date(localMidnightOf(atCn, shanghai)).toISOString(), '2026-11-15T16:00:00.000Z');
});

test('静默锚点：整段连发也有锚，空历史才没有', () => {
  // 新关系的第一场聊天（全部落在连发窗内）：锚点退到首条消息时刻，
  // 绝不能渲染成"你们还没有聊过天"。
  const burst = [
    { kind: 'received', created_at: 1000 },
    { kind: 'said', created_at: 61_000 },
    { kind: 'received', created_at: 121_000 },
  ];
  assert.equal(silenceBasis(burst), 1000);
  // 常规：她的主动开口回溯到他说上一句话的时刻。
  const spread = [
    { kind: 'received', created_at: 1000 },
    { kind: 'said', created_at: 10 * 60_000 },
    { kind: 'received', created_at: 20 * 60_000 },
  ];
  assert.equal(silenceBasis(spread), 1000);
  assert.equal(silenceBasis([]), undefined);
});

test('材料：睡着时收到的消息被如实标注，白天消息不标', async () => {
  // 可变假时钟：凌晨 3 点收一条（在 60–420 抖动窗内），上午 10 点取材料。
  let at = Date.parse('2026-11-16T03:00:00+08:00');
  const journal = new Journal(':memory:', () => at);
  try {
    journal.receive('peer', 'night', '凌晨睡不着给你发的');
    at = Date.parse('2026-11-16T10:00:00+08:00');
    journal.receive('peer', 'morning', '早上好');
    const life = new LifeMaterial({
      journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => 'Asia/Shanghai',
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      sleepStart: () => 60,
      sleepEnd: () => 420,
      now: () => at,
    });
    const built = await life.build('peer', {
      id: 't',
      peer: 'peer',
      version: 0,
      kind: 'chat',
    });
    const material = built.material as { sleepMissed?: string };
    assert.ok(material.sleepMissed?.includes('03:00'), '凌晨消息应标注睡着时收到');
    assert.ok(!material.sleepMissed!.includes('10:00'), '白天消息不标');
    assert.match(material.sleepMissed!, /睡着时收到/);
  } finally {
    journal.close();
  }
});

test('材料：刚睡醒注入睡眠事实，睡前经历标为睡前——不再把睡觉说成通宵', async () => {
  // 2026-11-30 夜实录回归：账本 00:58 睡前最后一拍→06:50 醒来首拍，
  // 她却自述「一夜没睡」——记忆断在睡前、醒来无人告诉她睡过。
  // 假时钟：23:30 说话（睡前），醒来点后 10 分钟醒来首拍。醒来点按
  // 抖动算（每天在 06:15–07:45 之间漂），不假设 7 点整。
  let at = Date.parse('2026-11-16T23:30:00+08:00');
  const journal = new Journal(':memory:', () => at);
  try {
    // 走真实入站：身体的 lastReceivedAt 要落在睡前（appendEvent 不更新身体）。
    journal.receive('peer', 'k1', '晚安，明天见');
    const wakeAt =
      Date.parse('2026-11-17T00:00:00+08:00') + sleepWindow('2026-11-17', 60, 420).endMin * 60_000;
    const build = () =>
      new LifeMaterial({
        journal,
        stickers: { list: () => [] } as unknown as Stickers,
        timeZone: () => 'Asia/Shanghai',
        sandboxEnabled: () => false,
        webConfigured: () => false,
        vision: () => false,
        sleepStart: () => 60,
        sleepEnd: () => 420,
        now: () => at,
      }).build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' });
    at = wakeAt + 10 * 60_000;
    const material = (await build()).material as { wokeFromSleep?: string; body: string };
    assert.match(material.wokeFromSleep ?? '', /刚睡了一觉/, '醒来必须知道睡过');
    assert.match(material.wokeFromSleep!, /睡前/, '睡前经历要标成睡前');
    assert.match(material.wokeFromSleep!, /晚安/, '睡前那句浮出来当锚点');
    // 时长是小时，不是分钟：此前分钟数被直接拼进句子——她每天早上读到的
    // 第一句身体事实是「睡了约 360 小时」。
    const hours = Number(/睡了约 ([\d.]+) 小时/.exec(material.wokeFromSleep!)![1]);
    assert.ok(hours >= 5.5 && hours <= 6.5, `睡眠时长应是 6 小时，实际 ${hours}`);
    // 一觉睡醒不是「六个小时没人刺激」：醒来首拍不该闲得发慌、想他。
    assert.doesNotMatch(material.body, /闲得发慌|有点闲/);
    assert.doesNotMatch(material.body, /想他/);
    // 醒来 40 分钟后：「刚睡醒」已不是此刻的事实，不再注入——两小时的
    // 窗口会让她在醒来 52 分钟后还说「我醒了」。
    at = wakeAt + 40 * 60_000;
    const later = (await build()).material as { wokeFromSleep?: string };
    assert.equal(later.wokeFromSleep, undefined, '醒来超过半小时不再注入');
    // 睡到中午（醒来超过两小时）：事实已成过去，不注入。
    at = Date.parse('2026-11-17T12:30:00+08:00');
    const stale = (await build()).material as { wokeFromSleep?: string };
    assert.equal(stale.wokeFromSleep, undefined, '醒来太久不注入');
  } finally {
    journal.close();
  }
});

test('材料：深夜的「回复可以收尾」只给对话，独处的 beat 拍拿到的是身体本身', async () => {
  // 23 点后的提示原本是给「回复」的（"我先睡了"是合法回复）——beat 拍
  // 同样拿到它，就对着已经睡熟的他主动道晚安。
  let at = Date.parse('2026-11-18T23:40:00+08:00');
  const journal = new Journal(':memory:', () => at);
  try {
    journal.receive('peer', 'k1', '我先睡了');
    const make = (kind: 'chat' | 'beat') =>
      new LifeMaterial({
        journal,
        stickers: { list: () => [] } as unknown as Stickers,
        timeZone: () => 'Asia/Shanghai',
        sandboxEnabled: () => false,
        webConfigured: () => false,
        vision: () => false,
        sleepStart: () => 60,
        sleepEnd: () => 420,
        now: () => at,
      }).build('peer', { id: 't', peer: 'peer', version: 0, kind });
    const chat = (await make('chat').then((b) => b.material as { body: string })).body;
    const beat = (await make('beat').then((b) => b.material as { body: string })).body;
    assert.match(chat, /合法回复/, '对话中：困了可以收尾');
    assert.doesNotMatch(beat, /合法回复|回复/, '独处时没有回复可收尾');
    assert.match(beat, /困/, '身体本身的困意仍在');
  } finally {
    journal.close();
  }
});

test('材料：跨午夜睡眠窗的睡醒注入不失效（审查 F2 回归）', async () => {
  // 晚睡型配置（23:30 睡–07:00 起，抖动后 startMin > endMin）：入睡点
  // 属于昨天——不回退一天，睡前经历的查询区间会全落在未来，注入静默
  // 消失（功能死亡但测试全绿的最坏形态）。
  let at = Date.parse('2026-11-16T22:30:00+08:00');
  const journal = new Journal(':memory:', () => at);
  try {
    journal.appendEvent(
      'peer',
      't-said',
      'said',
      JSON.stringify({ type: 'text', text: '晚安，梦里见' }),
    );
    // 醒来点按抖动算，醒来后 10 分钟的首拍。
    at =
      Date.parse('2026-11-17T00:00:00+08:00') +
      (sleepWindow('2026-11-17', 23 * 60 + 30, 7 * 60).endMin + 10) * 60_000;
    const life = new LifeMaterial({
      journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => 'Asia/Shanghai',
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      sleepStart: () => 23 * 60 + 30,
      sleepEnd: () => 7 * 60,
      now: () => at,
    });
    const material = (
      await life.build('peer', {
        id: 't',
        peer: 'peer',
        version: 0,
        kind: 'beat',
      })
    ).material as { wokeFromSleep?: string };
    assert.match(material.wokeFromSleep ?? '', /刚睡了一觉/, '跨午夜窗仍要注入');
    assert.match(material.wokeFromSleep!, /晚安，梦里见/, '睡前那句照常浮出');
    assert.match(
      material.wokeFromSleep!,
      /睡了约 7\.5 小时/,
      '跨午夜窗的时长照常换算（23:30–07:00）',
    );
  } finally {
    journal.close();
  }
});

test('材料：认识满 100 天浮出里程碑，非整数日不浮', async () => {
  let at = Date.parse('2026-08-08T10:00:00+08:00');
  const journal = new Journal(':memory:', () => at);
  try {
    journal.receive('peer', 'first', '你好呀');
    at = Date.parse('2026-11-16T10:00:00+08:00'); // 恰好第 100 个日历日
    const life = new LifeMaterial({
      journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => 'Asia/Shanghai',
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      sleepStart: () => 60,
      sleepEnd: () => 420,
      now: () => at,
    });
    const turn = { id: 't', peer: 'peer', version: 0, kind: 'chat' as const };
    const hit = (await life.build('peer', turn)).material as { milestone?: string };
    assert.equal(hit.milestone, '今天你们认识满 100 天。');
    at = Date.parse('2026-11-17T10:00:00+08:00'); // 第 101 天：不浮
    const miss = (await life.build('peer', turn)).material as { milestone?: string };
    assert.equal(miss.milestone, undefined);
  } finally {
    journal.close();
  }
});

test('思考循环：超限的工具回执削成「头 + 尾」，短字段原样留着，上下文与落账是同一条线', async () => {
  const journal = new Journal(':memory:');
  try {
    journal.receive('peer', 'seed', 'hello');
    const tool = (name: string, result: () => unknown): ToolHandler => ({
      definition: {
        name,
        description: name,
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      async execute() {
        return result();
      },
    });
    const tools = [
      tool('run', () => ({
        command: 'cat notes.txt',
        exitCode: 1,
        stdout: 'x'.repeat(60_000),
        stderr: `${'e'.repeat(30_000)}Traceback: boom`,
      })),
      tool('thread', () => ({ floors: [{ text: `${'z'.repeat(20_000)}最后一层` }] })),
      tool('flood', () => ({
        pages: Array.from({ length: 40 }, (_, i) => `第${i}页 ${'y'.repeat(1_000)}`),
      })),
    ];
    const model: Model = {
      async complete(messages) {
        const last = messages.at(-1)!;
        if (last.role === 'user')
          return {
            message: {
              role: 'assistant',
              content: '',
              calls: ['run', 'thread', 'flood'].map((name, i) => ({
                id: `c${i}`,
                name,
                arguments: {},
              })),
            },
            usage: { input: 1, output: 1, cached: 0 },
          };
        assert.equal(last.role, 'tool');
        const receipts = messages
          .filter((item) => item.role === 'tool')
          .map((item) => JSON.parse(String(item.content)) as { result: unknown });
        assert.equal(receipts.length, 3);
        const [run, thread, flood] = receipts.map((item) => item.result) as [
          { command: string; exitCode: number; stdout: string; stderr: string },
          { floors: { text: string }[] },
          unknown,
        ];
        // 命令与退出码原样：她知道自己刚跑了什么、没成。
        assert.deepEqual([run.command, run.exitCode], ['cat notes.txt', 1]);
        assert.ok(run.stdout.length < 7_000 && run.stdout.includes('省略'), '长输出留头尾');
        assert.ok(run.stderr.endsWith('Traceback: boom'), '报错在输出的最后，尾要留着');
        assert.ok(thread.floors[0]!.text.length < 7_000, '嵌套楼层里的长正文也削');
        // 削不动（四十页都不到削的门槛）才整条硬切。
        assert.equal(typeof flood, 'string');
        assert.ok(String(flood).endsWith('（输出过长，已截断）'));
        return {
          message: { role: 'assistant', content: '{"action":"nothing"}' },
          usage: { input: 1, output: 1, cached: 0 },
        };
      },
    };
    const mind = new Mind(model, journal, tools);
    const turn = journal.begin('peer', 'chat');
    const thought = await mind.think(turn, '', [], {}, { deadlineAt: Date.now() + 5000 });
    assert.equal(thought.action, 'nothing');
    // 落进「她经历过」的那份是同一个上限：她真在电脑上 cat 了一个大文件，
    // 也不会有一条几百 KB 的账跟着每次材料构建被读出来、还原样进备份。
    const stored = journal.recentEvents('peer', ['experienced'], 5);
    assert.equal(stored.length, 3);
    for (const row of stored)
      assert.ok(row.content.length < 15_100, `落账 ${row.content.length} 字符`);
    assert.ok(
      stored.some((row) => row.content.includes('cat notes.txt')),
      '账上记着她跑的命令',
    );
  } finally {
    journal.close();
  }
});

test('今天的醒来点：醒着期才返回，跨午夜窗与熬夜推迟都对，短窗不被推迟翻转', () => {
  const TZ = 'Asia/Shanghai';
  const midnight = Date.parse('2026-12-05T00:00:00+08:00');
  const noon = midnight + 12 * 3_600_000;
  const wake = midnight + sleepWindow('2026-12-05', 60, 420).endMin * 60_000;
  // 睡着时（凌晨 3 点）没有「今天的醒来点」。
  assert.equal(wokeAtToday(midnight + 3 * 3_600_000, TZ, 60, 420), undefined);
  // 醒着期返回醒来点。
  assert.equal(wokeAtToday(wake + 5 * 60_000, TZ, 60, 420), wake);
  assert.equal(wokeAtToday(noon, TZ, 60, 420), wake);
  // 跨午夜窗（约 23:42 睡–07:12 醒）：入睡点在今晚，23:45 已不在醒着期。
  const cross = sleepWindow('2026-12-05', 1410, 420);
  assert.ok(cross.startMin > cross.endMin, '该日抖动后仍是跨午夜窗');
  assert.equal(wokeAtToday(noon, TZ, 1410, 420), midnight + cross.endMin * 60_000);
  assert.equal(wokeAtToday(midnight + 23.75 * 3_600_000, TZ, 1410, 420), undefined);
  // 熬夜推迟 60 分钟只推迟入睡，醒来点不变。
  assert.equal(wokeAtToday(wake + 60_000, TZ, 60, 420, 60), wake);
  // 半小时的短窗 + 推迟 60 分钟：推迟被封顶为窗长的一半，入睡点不会
  // 追上醒来点把窗翻成 23 小时的「睡不醒」。
  const tiny = sleepWindow('2026-12-05', 60, 90, 60);
  assert.ok(tiny.startMin < tiny.endMin, `入睡点 ${tiny.startMin} 应早于醒来点 ${tiny.endMin}`);
});

const bare = (journal: Journal, now: () => number, extra: object = {}) => ({
  journal,
  stickers: { list: () => [] } as unknown as Stickers,
  timeZone: () => 'Asia/Shanghai',
  sandboxEnabled: () => false,
  webConfigured: () => false,
  vision: () => false,
  now,
  ...extra,
});

test('材料：beat 拍带着门与心思的事实，运行时的墙与材料读同一份账', async () => {
  let at = Date.parse('2026-11-18T14:00:00+08:00');
  const journal = new Journal(':memory:', () => at);
  const turn = { id: 't', peer: 'peer', version: 0, kind: 'beat' as const };
  const deliver = (kind: 'chat' | 'beat', count: number) => {
    const said = journal.begin('peer', kind);
    journal.draft(
      said,
      Array.from({ length: count }, (_, i) => ({ type: 'text' as const, text: `话${i}` })),
    );
    for (const item of journal.pending('peer')) {
      journal.startDelivery(item.id);
      journal.delivery(item.id, 'sent');
    }
  };
  const bodyOf = async (life: LifeMaterial, kind: 'chat' | 'beat' = 'beat') =>
    (await life.build('peer', { ...turn, kind })).material as { body: string };
  try {
    journal.receive('peer', 'k1', '早');
    const life = new LifeMaterial(bare(journal, () => at, { wechatRejected: () => false }));
    // 他刚说的话回话已排上（chat 任务在队里）：下一轮就是它，这一拍不另起
    // 话头——睡前留言被折到醒来后时醒来首拍的 beat 先跑，否则同一条消息回两遍。
    assert.equal((await bodyOf(life)).body, '');
    assert.deepEqual(life.wallFor('peer', turn), { left: 10, hold: true });
    // 她回过了（两条）：门开着，额度够说一轮。
    at += 60_000; // 她回话总在他之后：账面时间要往前走
    deliver('chat', 2);
    assert.deepEqual(life.wallFor('peer', turn), { left: 8, hold: false });
    // 额度剩五条：门还开着，想说话照样能说——说几句是她的心思，不是规矩。
    at += 60_000;
    deliver('chat', 3);
    assert.deepEqual(life.wallFor('peer', turn), { left: 5, hold: false });
    assert.equal((await bodyOf(life)).body, '', '刚说过话是满足的：没有心事要报');
    // 连着两拍主动说话他没接：那点没劲写进材料，说不说仍由她。
    at += 60_000;
    deliver('beat', 1);
    at += 60_000;
    deliver('beat', 1);
    assert.match((await bodyOf(life)).body, /连着 2 轮他没回，有点没劲了，不太想再先开口/);
    assert.deepEqual(life.wallFor('peer', turn), { left: 3, hold: false }, '没劲不等于不许说');
    // 平台把门关了：发什么他都收不到。
    const shut = new LifeMaterial(bare(journal, () => at, { wechatRejected: () => true }));
    assert.deepEqual(shut.wallFor('peer', turn), { left: 0, hold: true });
    assert.match((await bodyOf(shut)).body, /他没开口，你这边发什么他都收不到/);
    // chat 拍没有墙：门是他刚打开的。
    assert.equal(shut.wallFor('peer', { ...turn, kind: 'chat' }), undefined);
  } finally {
    journal.close();
  }
});

test('墙撞着时想说的话不丢：存成心事，他来了浮回材料', async () => {
  const journal = new Journal(':memory:');
  let runtime: Runtime | undefined;
  try {
    journal.receive('peer', 'k1', '晚安');
    const model: Model = {
      async complete() {
        return {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              action: 'speak',
              parts: [{ type: 'text', text: '早，我做了个梦' }],
            }),
          },
          usage: { input: 1, output: 1, cached: 0 },
        };
      },
    };
    const life = new LifeMaterial(bare(journal, Date.now, { wechatRejected: () => true }));
    const sent: string[] = [];
    const chatMaterials: unknown[] = [];
    runtime = new Runtime(journal, new Mind(model, journal), {
      persona: () => 'p',
      material: async (turn) => {
        const built = await life.build(turn.peer, turn);
        if (turn.kind === 'chat') chatMaterials.push(built.material);
        return built.material;
      },
      send: (_peer, part) => {
        sent.push(part.text ?? '');
        return Promise.resolve('sent');
      },
      limit: (turn) => life.wallFor(turn.peer, turn),
      nextBeat: () => undefined,
      onError: () => {},
      timeoutMs: 5000,
      debounceMs: 0,
      concurrency: 1,
      pacing: false,
      stickerSlugs: () => new Set(),
      vision: () => false,
      readFile: () => Promise.resolve(undefined),
    });
    const wait = async (done: () => boolean) => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && !done()) await delay(5);
      assert.ok(done(), '运行时未在预期内推进');
    };
    runtime.start();
    await wait(() => journal.events('peer').some((event) => event.kind === 'said'));
    // 独处的 beat 拍：墙撞着，她想说的话进不了微信。
    runtime.schedule('peer', Date.now());
    await wait(() => journal.events('peer').some((event) => event.kind === 'muse'));
    await wait(() => !journal.turnRunning('peer', 'beat'));
    assert.equal(sent.length, 1, '撞墙的拍一个字都没发');
    // 他来了：这一轮对话的材料里浮出那句没说出口的话。
    runtime.receive('peer', 'k2', '早');
    await wait(() => chatMaterials.length >= 2);
    const worries = (chatMaterials.at(-1) as { worries: { text: string; unsaid?: boolean }[] })
      .worries;
    assert.deepEqual(
      worries.filter((item) => item.unsaid).map((item) => item.text),
      ['早，我做了个梦'],
    );
  } finally {
    await runtime?.stop();
    journal.close();
  }
});

test('材料：被他的消息叫醒是事实——离醒来不到半小时的那一声就是闹钟', async () => {
  const midnight = Date.parse('2026-11-18T00:00:00+08:00');
  const wake = midnight + sleepWindow('2026-11-18', 60, 420).endMin * 60_000;
  // 每个场景一本新账：不把假钟往回拨（倒拨后"最后插入"与"时刻最晚"分叉）。
  const wokeByAfter = async (receivedAt: number, text: string) => {
    let at = receivedAt;
    const journal = new Journal(':memory:', () => at);
    try {
      journal.receive('peer', 'k1', text);
      at += 2 * 60_000;
      const life = new LifeMaterial(
        bare(journal, () => at, { sleepStart: () => 60, sleepEnd: () => 420 }),
      );
      const { material } = (await life.build('peer', {
        id: 't',
        peer: 'peer',
        version: 0,
        kind: 'chat',
      })) as { material: { wokeBy?: string } };
      return material.wokeBy;
    } finally {
      journal.close();
    }
  };
  const wokeBy = await wokeByAfter(wake - 20 * 60_000, '醒了没');
  assert.match(wokeBy ?? '', /被他的消息弄醒/);
  assert.match(wokeBy!, /再睡约 20 分钟/);
  // 凌晨三点来的不是闹钟：她睡着，醒来才看到——那条走 sleepMissed。
  assert.equal(await wokeByAfter(wake - 3 * 60 * 60_000, '睡不着'), undefined);
});

test('心事在材料里带着到点的事实：没到写还剩多久，到了写「已到」；周期的说出口即续期', async () => {
  let at = Date.parse('2026-12-05T14:00:00+08:00');
  const start = at;
  const journal = new Journal(':memory:', () => at);
  try {
    journal.receive('peer', 'k1', '九点提醒我交作业');
    const soon = journal.worry('peer', null, { content: '交作业', dueAt: at + 20 * 60_000 });
    const weekly = journal.worry('peer', null, {
      content: '周会前提醒他带本子',
      dueAt: at + 3 * 86_400_000,
      recurring: 'week',
    });
    const plain = journal.worry('peer', null, { content: '惦记他的胃' });
    const life = new LifeMaterial(bare(journal, () => at));
    const build = async () =>
      (await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' })).material as {
        worries: { id: string; text: string; due?: string }[];
      };
    const dueOf = (list: { id: string; due?: string }[], id: string) =>
      list.find((item) => item.id === id)?.due;
    // 有日子的排在前面（按日子先后），没日子的跟在后面。
    const before = await build();
    assert.deepEqual(
      before.worries.map((item) => item.text),
      ['交作业', '周会前提醒他带本子', '惦记他的胃'],
    );
    assert.match(dueOf(before.worries, soon)!, /（就快到点了）$/);
    assert.match(dueOf(before.worries, weekly)!, /^每周，.*（还有 3 天）$/);
    assert.equal(dueOf(before.worries, plain), undefined, '没日子的心事不编一个日子');
    assert.equal(journal.nextDue('peer'), start + 20 * 60_000, '最近的日子把拍拉过去');
    // 到点：这一拍被拉到这里，材料里写着「已到」。
    at += 20 * 60_000;
    const due = await build();
    assert.match(dueOf(due.worries, soon)!, /（已到）$/);
    assert.equal(journal.nextDue('peer'), at, '刚过点的约定立刻拉拍叫醒她');
    journal.markWorryWakeChecked('peer', at);
    assert.equal(
      journal.nextDue('peer'),
      start + 3 * 86_400_000,
      '叫过她一次后推进水位，下一个未来的约定才排拍',
    );
    // 说出口了就了结；周期的滚到下一期接着挂（三天后 + 一周）。
    journal.settle('peer', [soon, weekly, '不存在']);
    const after = await build();
    assert.deepEqual(
      after.worries.map((item) => item.text),
      ['周会前提醒他带本子', '惦记他的胃'],
    );
    assert.match(dueOf(after.worries, weekly)!, /^每周，.*（还有 10 天）$/);
    assert.equal(journal.nextDue('peer'), start + 10 * 86_400_000);
  } finally {
    journal.close();
  }
});

test('材料：经历只留做过的事；窗口里只剩她的话时，他多久没回仍是事实', async () => {
  let at = Date.parse('2026-12-05T14:00:00+08:00');
  const journal = new Journal(':memory:', () => at);
  const life = new LifeMaterial(bare(journal, () => at));
  const build = async () =>
    (await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' })).material as {
      time: string;
      lifeLog: string[];
      sources: { id: string; kind: string; content: string; at?: number }[];
      waitingDrafts?: unknown;
    };
  try {
    journal.receive('peer', 'k1', '我去上课了');
    at += 60_000;
    // 翻目录、翻墙是当拍用过就完的事：不占「最近做过的事」的位。
    const turn = journal.begin('peer', 'beat');
    journal.receipt(turn, 'list_files', ['a.txt'], true);
    journal.receipt(turn, 'read_wall', [{ id: 'n1' }], true);
    journal.receipt(turn, 'draw_image', { path: 'pictures/cat.png' }, true);
    journal.fail(turn, '收口');
    const first = await build();
    // 她回看的是自己的日子，不是日志：经历是「做了什么」，不带工具名。
    assert.deepEqual(first.lifeLog, [`画了 pictures/cat.png（${clockOf(at)}）`]);
    // 构建材料时待发队列必空（上一轮的残件先发完才会开始想）：字段不该存在。
    assert.equal(first.waitingDrafts, undefined);
    assert.deepEqual(
      first.sources.map((item) => [item.kind, item.content]),
      [['received', '我去上课了']],
    );
    assert.ok(!('at' in first.sources[0]!), '出处索引不带毫秒时间戳：她读不懂也用不上');
    // 她单方面说满一个窗口：他那一声早被挤出逐字历史，但「他多久没回」是事实。
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) {
      const said = journal.begin('peer', 'beat');
      journal.draft(said, [{ type: 'text', text: `第${i}句` }]);
      for (const item of journal.pending('peer')) {
        journal.startDelivery(item.id);
        journal.delivery(item.id, 'sent');
      }
      at += 60_000;
    }
    assert.equal(journal.conversation('peer').length, HISTORY_LIMIT);
    const later = await build();
    assert.match(later.time, /距上一条消息约 \d+ 小时/);
    assert.ok(!later.time.includes('你们还没有聊过天'), later.time);
  } finally {
    journal.close();
  }
});

/** 材料里经历的时刻写法（月-日 时:分，上海时间）。 */
const clockOf = (at: number): string =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);

test('材料反刍提示：45 分钟内反复读同一文件会点破她别再原地打转，超窗则消退', async () => {
  const journal = new Journal(':memory:');
  let now = Date.now();
  try {
    const life = new LifeMaterial({
      journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => 'Asia/Shanghai',
      sandboxEnabled: () => true,
      webConfigured: () => false,
      vision: () => false,
      now: () => now,
    });
    const t1 = journal.begin('peer', 'beat');
    for (let i = 0; i < 3; i++) {
      journal.receipt(t1, 'read_file', { path: 'diary/a.txt', content: '...' }, true);
      now += 10_000;
    }
    journal.fail(t1, '测试结束');
    const buildAttention = async () => {
      const built = await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' });
      return (built.material as { attention?: string }).attention;
    };
    const hint = await buildAttention();
    assert.match(hint ?? '', /read_file/);
    assert.match(hint ?? '', /3 次/);
    now += 46 * 60_000;
    assert.equal(await buildAttention(), undefined);
  } finally {
    journal.close();
  }
});
