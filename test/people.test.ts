import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { WorldSim } from '../src/domain/world.js';
import { People, busyDelay, chatLine, cleanMessage, speakIntent } from '../src/domain/people.js';
import { LifeMaterial } from '../src/domain/material.js';
import { lifeTools, TOOL_SETS } from '../src/domain/tools.js';
import type { Message, Model, RequestOptions } from '../src/model/types.js';
import type { Stickers } from '../src/stickers.js';

const TZ = 'Asia/Shanghai';
// 2026-12-05 是周六，大一上学期：15:00 她在宿舍（室友在身边），12:00 在
// 食堂；12-07 周一 08:30 在上高数课（同学在身边）；12-05 03:00 没人找人。
const DORM = Date.parse('2026-12-05T15:00:00+08:00');
const LUNCH = Date.parse('2026-12-05T12:00:00+08:00');
const EVENING = Date.parse('2026-12-06T20:00:00+08:00');
const NIGHT = Date.parse('2026-12-05T03:00:00+08:00');
const CLASS = Date.parse('2026-12-07T08:30:00+08:00');
const MINUTE = 60_000;

const WEEK = {
  name: '大一上学期',
  scene: 'campus',
  start: '2026-09-07',
  end: '2027-01-10',
  days: [[], [{ start: '08:00', end: '09:40', what: '高等数学' }], [], [], [], [], []],
};
const RAIN = {
  name: '林小雨',
  role: '室友',
  trait: '爱凑热闹',
  where: 'campus',
  near: ['dorm', 'cafeteria'],
  chat: { style: '语速快', initiate: 0.1 },
};
const CHEN = {
  name: '陈默',
  role: '室友',
  trait: '话少',
  where: 'campus',
  near: ['dorm', 'cafeteria'],
  chat: { style: '几个字', initiate: 0.04, reply: 0.6 },
};
const ZHOU = {
  name: '周言',
  role: '同学',
  trait: '靠谱',
  where: 'campus',
  near: ['class'],
  chat: { style: '客气', initiate: 0.05 },
};
const DATA = {
  cast: [
    RAIN,
    CHEN,
    ZHOU,
    { name: '路人', role: '同学', trait: '没交集', where: 'campus', near: [] },
  ],
  terms: [WEEK],
  arcs: [],
  drips: [],
};

const seq = (...values: number[]) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
};

function harness(
  options: {
    random?: () => number;
    replies?: (string | Error)[];
    at?: number;
    cast?: unknown[];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'atri-people-'));
  const path = join(root, 'world.json');
  writeFileSync(path, JSON.stringify({ ...DATA, cast: options.cast ?? DATA.cast }), 'utf8');
  let now = options.at ?? DORM;
  const journal = new Journal(':memory:', () => now);
  const world = new WorldSim(path, journal);
  const calls: { messages: Message[]; options: RequestOptions }[] = [];
  const replies = [...(options.replies ?? ['今晚食堂二楼有锅贴！'])];
  const model: Model = {
    async complete(messages, _tools, requestOptions) {
      calls.push({ messages, options: requestOptions });
      const reply = (replies.length > 1 ? replies.shift() : replies[0]) as string | Error;
      if (reply instanceof Error) throw reply;
      return {
        message: { role: 'assistant', content: reply },
        usage: { input: 0, output: 0, cached: 0 },
      };
    },
  };
  const people = new People(journal, world, model, {
    now: () => now,
    timeZone: () => TZ,
    random: options.random ?? (() => 0),
  });
  const lines = () =>
    journal.eventsBetween('peer', ['social'], 0, now + 1, 50).map((event) => chatLine(event)!);
  return {
    journal,
    world,
    people,
    calls,
    lines,
    now: () => now,
    at: (moment: number) => {
      now = moment;
    },
    cleanup: () => {
      journal.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('她此刻在哪、谁在身边：课表 → 教室，三顿饭 → 食堂，其余在宿舍', () => {
  const h = harness();
  try {
    const names = (at: number) => h.world.presence(at, TZ).people.map((person) => person.name);
    assert.equal(h.world.presence(DORM, TZ).place, 'dorm');
    assert.deepEqual(names(DORM), ['林小雨', '陈默'], '下午在宿舍：室友在身边');
    assert.deepEqual(names(LUNCH), ['林小雨', '陈默'], '午饭在食堂：室友凑一桌');
    assert.equal(h.world.presence(CLASS, TZ).place, 'class');
    assert.deepEqual(names(CLASS), ['周言'], '课上：邻座的同学在身边');
    assert.equal(h.world.inClassAt(CLASS, TZ), true);
    assert.equal(h.world.inClassAt(DORM, TZ), false);
    assert.deepEqual(names(CLASS + 2 * 3_600_000), ['林小雨', '陈默'], '下课回宿舍');
    // 世界块带上她在哪。
    assert.equal(h.world.block(DORM, TZ).place, '宿舍');
    assert.equal(h.world.block(CLASS, TZ).place, '教室');
  } finally {
    h.cleanup();
  }
});

test('开口的意愿：半夜没人找她；在身边聊得勤、不当面才隔着久；微信要等回信', () => {
  const chat = { style: 'x', initiate: 0.1, reply: 0.8 };
  const never = () => 0.99;
  const always = () => 0;
  assert.equal(speakIntent({ near: false, now: NIGHT, chat, hour: 3, random: always }), undefined);
  // 当面：话头两小时就凉，开口的劲是微信的三倍（几率 0.3：0.29 中、0.31 不中）。
  assert.equal(speakIntent({ near: true, now: DORM, chat, hour: 15, random: () => 0.29 }), 'start');
  assert.equal(
    speakIntent({ near: true, now: DORM, chat, hour: 15, random: () => 0.31 }),
    undefined,
  );
  // 微信：上午减半（几率 0.05，0.049 中、0.051 不中）。
  assert.equal(
    speakIntent({ near: false, now: DORM, chat, hour: 9, random: () => 0.049 }),
    'start',
  );
  assert.equal(
    speakIntent({ near: false, now: DORM, chat, hour: 9, random: () => 0.051 }),
    undefined,
  );
  assert.equal(speakIntent({ near: false, now: DORM, chat, hour: 15, random: never }), undefined);
  // 她发的微信：四分钟内没人秒回，拖过六小时翻篇。
  const texted = {
    dir: 'out' as const,
    via: 'text' as const,
    who: '周言',
    text: '走不走',
    at: DORM,
  };
  assert.equal(
    speakIntent({
      near: false,
      last: texted,
      now: DORM + 3 * MINUTE,
      chat,
      hour: 15,
      random: always,
    }),
    undefined,
  );
  assert.equal(
    speakIntent({
      near: false,
      last: texted,
      now: DORM + 10 * MINUTE,
      chat,
      hour: 15,
      random: always,
    }),
    'reply',
  );
  assert.equal(
    speakIntent({
      near: false,
      last: texted,
      now: DORM + 7 * 3_600_000,
      chat,
      hour: 22,
      random: always,
    }),
    undefined,
  );
  // 当面说过的话当场就回过了：没有待回的信，只看话头还热不热。
  const spoken = { ...texted, via: 'face' as const, who: '林小雨' };
  assert.equal(
    speakIntent({
      near: true,
      last: spoken,
      now: DORM + 10 * MINUTE,
      chat,
      hour: 15,
      random: always,
    }),
    undefined,
  );
  assert.equal(
    speakIntent({
      near: true,
      last: spoken,
      now: DORM + 3 * 3_600_000,
      chat,
      hour: 18,
      random: always,
    }),
    'start',
  );
  // 微信的话头要静够五小时；对方最后说的不算「欠回」。
  const theirs = { dir: 'in' as const, via: 'text' as const, who: '周言', text: '在吗', at: DORM };
  assert.equal(
    speakIntent({
      near: false,
      last: theirs,
      now: DORM + 4 * 3_600_000,
      chat,
      hour: 19,
      random: always,
    }),
    undefined,
  );
  assert.equal(
    speakIntent({
      near: false,
      last: theirs,
      now: DORM + 6 * 3_600_000,
      chat,
      hour: 21,
      random: always,
    }),
    'start',
  );
});

test('她在忙：上课半分钟到两分半，和身边的人说话二十秒到一分半，已经在聊了就不挡', () => {
  const zero = () => 0;
  const full = () => 0.999;
  assert.equal(busyDelay({ inClass: false, talking: false, engaged: false, random: full }), 0);
  assert.equal(busyDelay({ inClass: true, talking: false, engaged: true, random: full }), 0);
  assert.equal(busyDelay({ inClass: true, talking: false, engaged: false, random: zero }), 30_000);
  assert.equal(busyDelay({ inClass: true, talking: false, engaged: false, random: full }), 149_880);
  assert.equal(busyDelay({ inClass: false, talking: true, engaged: false, random: zero }), 20_000);
  assert.equal(busyDelay({ inClass: false, talking: true, engaged: false, random: full }), 89_930);
  assert.ok(
    busyDelay({ inClass: true, talking: true, engaged: false, random: zero }) >= 30_000,
    '两头都占时按上课算',
  );
});

test('身边的人的话收拾成一句：剥引号、限长；整段旁白或没说话就不算', () => {
  assert.equal(cleanMessage('  「今晚吃锅贴！」  '), '今晚吃锅贴！');
  assert.equal(cleanMessage('"啊啊啊\n\n你看这个"\n'), '啊啊啊\n你看这个');
  assert.equal(cleanMessage('（笑了笑，没说话）'), undefined);
  assert.equal(cleanMessage('   '), undefined);
  assert.equal(cleanMessage('长'.repeat(500))!.length, 300);
  assert.deepEqual(chatLine({ content: '{"who":"妈妈","text":"吃饭没"}', created_at: 1 }), {
    dir: 'in',
    who: '妈妈',
    text: '吃饭没',
    via: 'text',
    at: 1,
  });
  assert.equal(
    chatLine({
      content: '{"dir":"out","via":"face","who":"妈妈","text":"吃了"}',
      created_at: 1,
    })?.via,
    'face',
  );
  assert.equal(chatLine({ content: '不是消息', created_at: 1 }), undefined);
  assert.equal(chatLine({ content: '{"who":"妈妈"}', created_at: 1 }), undefined);
});

test('独处的拍：在身边的当面搭话，不在身边的发微信；没人的时候零调用，写砸了不惊动谁', async () => {
  const quiet = harness({ random: () => 0.99 });
  try {
    await quiet.people.deliver('peer', DORM);
    assert.equal(quiet.calls.length, 0, '没人的时候零调用');
    assert.deepEqual(quiet.lines(), []);
  } finally {
    quiet.cleanup();
  }
  // 随机数全零：洗牌后陈默排头，他在身边——当面搭话。
  const busy = harness({ random: () => 0 });
  try {
    assert.deepEqual(
      busy.people.people().map((person) => person.name),
      ['林小雨', '陈默', '周言'],
      '会说话的人才有，没配 chat 的不算',
    );
    await busy.people.deliver('peer', DORM);
    assert.equal(busy.calls.length, 1, '一拍最多一个人开口');
    assert.deepEqual(busy.lines(), [
      { dir: 'in', who: '陈默', text: '今晚食堂二楼有锅贴！', via: 'face', at: DORM },
    ]);
    const [system, user] = busy.calls[0]!.messages;
    assert.ok(system!.content.includes('当着面说话'), '在身边：当面搭话的口气');
    assert.ok(system!.content.includes('你是陈默，亚托莉的室友'));
    assert.ok(system!.content.includes('都在宿舍'), '在哪儿说话告诉对方');
    assert.ok(String(user!.content).includes('当着面找她说点什么'));
    assert.ok(busy.calls[0]!.options.deadlineAt > DORM, '小调用自带死线');
  } finally {
    busy.cleanup();
  }
  // 课上：不在身边的人不抢着开口，在身边的邻座当面说。
  const inClass = harness({ random: seq(0.99, 0.99, 0.99, 0.99, 0), at: CLASS });
  try {
    await inClass.people.deliver('peer', CLASS);
    assert.equal(inClass.calls.length, 1);
    assert.ok(inClass.calls[0]!.messages[0]!.content.includes('都在教室，当着面说话'));
    assert.deepEqual(
      inClass.lines().map((line) => [line.who, line.via]),
      [['周言', 'face']],
    );
  } finally {
    inClass.cleanup();
  }
  // 不在身边的人发微信。
  const away = harness({ random: seq(0.99, 0), at: CLASS });
  try {
    await away.people.deliver('peer', CLASS);
    assert.equal(away.calls.length, 1);
    assert.ok(away.calls[0]!.messages[0]!.content.includes('给亚托莉发微信'));
    assert.deepEqual(
      away.lines().map((line) => [line.who, line.via]),
      [['陈默', 'text']],
    );
  } finally {
    away.cleanup();
  }
  // 整段旁白 / 渠道挂了：这个人算了，换下一个试；都不行就当没人找她。
  for (const replies of [
    ['（没什么事）', '（不知道说什么）'],
    [new Error('渠道挂了'), new Error('渠道挂了')],
  ]) {
    const h = harness({ random: () => 0, replies, cast: [RAIN, CHEN] });
    try {
      await h.people.deliver('peer', DORM);
      assert.equal(h.calls.length, 2);
      assert.deepEqual(h.lines(), []);
    } finally {
      h.cleanup();
    }
  }
});

test('她发的微信隔几拍才有人回：带着你们的话去写；半夜与一天上限都拦住', async () => {
  const h = harness({ random: () => 0, cast: [ZHOU] });
  try {
    h.at(DORM - 10 * MINUTE);
    // 周言此刻不在身边（她在宿舍，他只在课上才在）：她这是发微信。
    assert.deepEqual(await h.people.talk('peer', 't1', '周言', '笔记借我看看'), { via: 'text' });
    assert.deepEqual(h.lines(), [
      { dir: 'out', who: '周言', text: '笔记借我看看', via: 'text', at: DORM - 10 * MINUTE },
    ]);
    h.at(DORM);
    await h.people.deliver('peer', DORM);
    assert.equal(h.calls.length, 1, '十分钟后他回了');
    const payload = JSON.parse(String(h.calls[0]!.messages[1]!.content));
    assert.equal(payload['要做的'], '回应亚托莉刚才在微信里说的这句：「笔记借我看看」');
    assert.deepEqual(payload['你们的聊天'], [{ who: '亚托莉', text: '笔记借我看看', at: '14:50' }]);
    assert.deepEqual(h.lines().at(-1), {
      dir: 'in',
      who: '周言',
      text: '今晚食堂二楼有锅贴！',
      via: 'text',
      at: DORM,
    });
  } finally {
    h.cleanup();
  }
  const night = harness({ random: () => 0, cast: [ZHOU], at: NIGHT });
  try {
    await night.people.deliver('peer', NIGHT);
    assert.equal(night.calls.length, 0, '半夜没人找她');
  } finally {
    night.cleanup();
  }
  const full = harness({ random: () => 0, cast: [RAIN] });
  try {
    full.at(DORM - 3_600_000);
    for (let i = 0; i < 8; i++)
      full.journal.appendEvent('peer', null, 'social', {
        dir: 'in',
        who: '林小雨',
        text: `第${i}条`,
        via: 'face',
      });
    full.at(DORM);
    await full.people.deliver('peer', DORM);
    assert.equal(full.calls.length, 0, '一天八句封顶');
    assert.equal(full.lines().length, 8);
  } finally {
    full.cleanup();
  }
});

test('say：在身边的当场回她，对方也可以不接话', async () => {
  const h = harness({ replies: ['走啊，下楼！', ' '] });
  try {
    assert.equal(h.people.knows('林小雨'), true);
    assert.equal(h.people.knows('路人'), false);
    const heard = await h.people.talk('peer', 't1', '林小雨', '走不走，去吃饭');
    assert.deepEqual(heard, { via: 'face', reply: '走啊，下楼！' });
    assert.deepEqual(h.lines(), [
      { dir: 'out', who: '林小雨', text: '走不走，去吃饭', via: 'face', at: DORM },
      { dir: 'in', who: '林小雨', text: '走啊，下楼！', via: 'face', at: DORM },
    ]);
    const payload = JSON.parse(String(h.calls[0]!.messages[1]!.content));
    assert.equal(payload['要做的'], '回应亚托莉刚才当面说的这句：「走不走，去吃饭」');
    // 不接话：她说的话照样留着，没有硬凑出来的回音。
    assert.deepEqual(await h.people.talk('peer', 't1', '陈默', '你画什么呢'), { via: 'face' });
    assert.equal(h.lines().length, 3);
  } finally {
    h.cleanup();
  }
});

test('材料：people 块带着她在哪、谁在身边、刚说的话；他的消息发来时她在忙也如实写', async () => {
  const h = harness({ random: () => 0, replies: ['今晚食堂二楼有锅贴！', '（没什么）'] });
  try {
    const life = new LifeMaterial({
      journal: h.journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => TZ,
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      world: h.world,
      people: h.people,
      now: h.now,
    });
    type Block = {
      place?: string;
      near: string[];
      unread?: { id: string; who: string; via: string; text: string; at: string }[];
      recent: { who: string; lines: string[] }[];
    };
    const block = (material: unknown) => (material as { people?: Block }).people;
    const beat = await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' });
    assert.equal(h.calls.length, 1, 'beat 拍先看身边有没有人开口');
    const first = block(beat.material)!;
    assert.equal(first.place, '你此刻在宿舍');
    assert.deepEqual(first.near, ['林小雨', '陈默']);
    assert.equal(first.unread?.length, 1);
    assert.equal(first.unread?.[0]?.who, '陈默');
    assert.equal(first.unread?.[0]?.via, '当面');
    assert.ok(first.unread?.[0]?.id, '能当来源引用');
    assert.deepEqual(first.recent, [
      { who: '陈默', lines: ['陈默：今晚食堂二楼有锅贴！（15:00）'] },
    ]);
    // 再看一眼：不再是没看过的，最近几句还在；陈默的话头还热，另两个人
    // 这拍都没说成话。
    const again = await life.build('peer', { id: 't2', peer: 'peer', version: 0, kind: 'beat' });
    assert.equal(h.calls.length, 3);
    assert.equal(block(again.material)?.unread, undefined);
    assert.equal(block(again.material)?.recent.length, 1);
    assert.equal(h.journal.setting('social:seen:peer', 0), DORM, '看过的游标在推进');
    // 聊天拍照样看得见，但不替别人多等一次调用。
    const chatTurn = { id: 't3', peer: 'peer', version: 0, kind: 'chat' as const };
    const chat = await life.build('peer', chatTurn);
    assert.equal(h.calls.length, 3);
    assert.equal(block(chat.material)?.near[0], '林小雨');
    // 他的消息发来时她在上课：回复晚是晚在这上面，材料如实说。
    const inClass = CLASS + 2 * MINUTE;
    h.at(inClass);
    h.journal.receive('peer', 'k1', '在吗');
    const late = (await life.build('peer', chatTurn)).material as { time: string; people: Block };
    assert.match(late.time, /他这条消息发来时你在上课，手机静音，刚才才看到$/);
    assert.deepEqual(late.people.near, ['周言']);
    assert.equal(late.people.place, '你此刻在教室');
    // 和身边的人说着话时他来消息：也如实写。
    h.at(EVENING);
    h.journal.appendEvent('peer', null, 'social', {
      dir: 'in',
      who: '林小雨',
      text: '你看这个',
      via: 'face',
    });
    h.journal.receive('peer', 'k2', '在干嘛');
    const talking = (await life.build('peer', chatTurn)).material as { time: string };
    assert.match(talking.time, /他发消息时你正和身边的人说话，刚才才看到手机$/);
    // 什么都没占着：不写。
    h.at(EVENING + 3_600_000);
    h.journal.receive('peer', 'k3', '睡了吗');
    const free = (await life.build('peer', chatTurn)).material as { time: string };
    assert.doesNotMatch(free.time, /刚才才看到/);
  } finally {
    h.cleanup();
  }
});

test('工具：say 跟身边的人说话，不认识的名字打回；日记与 read_history 都读得回来', async () => {
  const h = harness({ replies: ['走啊', '收到，晚点回你'] });
  try {
    const turn = h.journal.begin('peer', 'beat');
    const tools = new Map(
      lifeTools(h.journal, { people: h.people }).map((t) => [t.definition.name, t]),
    );
    const say = tools.get('say')!;
    assert.deepEqual(
      (say.definition.parameters.properties as { who: { enum: string[] } }).who.enum,
      ['林小雨', '陈默', '周言'],
    );
    h.at(EVENING);
    assert.deepEqual(
      await say.execute({ who: '林小雨', text: '走不走' }, { deadlineAt: Date.now() + 1000 }, turn),
      { via: 'face', to: '林小雨', text: '走不走', reply: '走啊' },
    );
    await assert.rejects(
      say.execute({ who: '路人', text: '嗨' }, { deadlineAt: Date.now() + 1000 }, turn),
      /不认识/,
    );
    assert.equal(
      tools.get('message_friend'),
      undefined,
      '「给朋友发微信」这把工具没有了：在身边是当面说，不在才是微信',
    );
    assert.equal(
      new Map(lifeTools(h.journal, {}).map((t) => [t.definition.name, t])).get('say'),
      undefined,
      '世界数据里没人会说话就没有这把工具',
    );
    for (const kind of ['chat', 'beat'] as const)
      assert.ok(TOOL_SETS[kind].includes('say'), `${kind} 拍能跟身边的人说话`);
    // 不在身边的人：发微信，不当场回。
    const texting = CLASS + 5 * MINUTE;
    h.at(texting);
    assert.deepEqual(
      await say.execute(
        { who: '林小雨', text: '帮我带杯奶茶' },
        { deadlineAt: Date.now() + 1000 },
        turn,
      ),
      {
        via: 'text',
        to: '林小雨',
        text: '帮我带杯奶茶',
        note: '微信发出去了，对方有自己的事，有空才回',
      },
    );
    assert.deepEqual(
      h.lines().map((line) => [line.dir, line.who, line.via]),
      [
        ['out', '林小雨', 'face'],
        ['in', '林小雨', 'face'],
        ['out', '林小雨', 'text'],
      ],
    );
    h.journal.fail(turn, '收口');
    // read_history 按 id 取回：带名字，不归入「他/你」。
    const id = h.journal.eventsBetween('peer', ['social'], 0, texting + 1, 10)[2]!.id;
    const history = await tools
      .get('read_history')!
      .execute({ ids: [id] }, { deadlineAt: Date.now() + 1000 }, h.journal.begin('peer', 'chat'));
    assert.deepEqual(history, [{ id, who: '你→林小雨', text: '帮我带杯奶茶', at: texting }]);
    // 日记素材：这阵子当面和微信各聊了什么。
    h.at(CLASS + 4 * 3_600_000);
    const diary = await new LifeMaterial({
      journal: h.journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => TZ,
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      world: h.world,
      now: () => CLASS + 4 * 3_600_000,
    }).build('peer', { id: 'd', peer: 'peer', version: 0, kind: 'diary' });
    assert.deepEqual((diary.material as { friendChats?: string[] }).friendChats, [
      '我→林小雨（当面）：走不走（12/06 20:00）',
      '林小雨（当面）：走啊（12/06 20:00）',
      '我→林小雨（微信）：帮我带杯奶茶（12/07 08:35）',
    ]);
  } finally {
    h.cleanup();
  }
});
