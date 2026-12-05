import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { WorldSim } from '../src/domain/world.js';
import { Companions, chatLine, cleanMessage, inboxIntent } from '../src/domain/companions.js';
import { LifeMaterial } from '../src/domain/material.js';
import { lifeTools, TOOL_SETS } from '../src/domain/tools.js';
import type { Message, Model, RequestOptions } from '../src/model/types.js';
import type { Stickers } from '../src/stickers.js';

const TZ = 'Asia/Shanghai';
// 2026-12-05 是周六，大一上学期；15:00 是聊天的时候，03:00 没人找人。
const AFTERNOON = Date.parse('2026-12-05T15:00:00+08:00');
const NIGHT = Date.parse('2026-12-05T03:00:00+08:00');
const MINUTE = 60_000;

const DATA = {
  cast: [
    {
      name: '林小雨',
      role: '室友',
      trait: '爱凑热闹',
      where: 'campus',
      chat: { style: '语速快', initiate: 0.1 },
    },
    {
      name: '陈默',
      role: '室友',
      trait: '话少',
      where: 'campus',
      chat: { style: '几个字', initiate: 0.04, reply: 0.6 },
    },
    { name: '路人', role: '同学', trait: '没交集', where: 'campus' },
  ],
  terms: [{ name: '大一上学期', scene: 'campus', start: '2026-09-07', end: '2027-01-10' }],
  arcs: [],
  drips: [],
};

const seq = (...values: number[]) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
};

function harness(options: { random?: () => number; replies?: (string | Error)[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'atri-friends-'));
  const path = join(root, 'world.json');
  writeFileSync(path, JSON.stringify(DATA), 'utf8');
  let now = AFTERNOON;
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
  const companions = new Companions(journal, world, model, {
    now: () => now,
    timeZone: () => TZ,
    random: options.random ?? (() => 0),
  });
  const inbox = () =>
    journal.eventsBetween('peer', ['dm'], 0, now + 1, 50).map((event) => chatLine(event)!);
  return {
    journal,
    world,
    companions,
    calls,
    inbox,
    at: (moment: number) => {
      now = moment;
    },
    cleanup: () => {
      journal.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('来信判定：半夜没人找她；她刚回完要隔一会儿才可能回、拖过六小时就翻篇；聊过的要静够五小时才另起话头', () => {
  const chat = { style: 'x', initiate: 0.1, reply: 0.8 };
  const never = () => 0.99;
  const always = () => 0;
  assert.equal(inboxIntent({ now: NIGHT, chat, hour: 3, random: always }), undefined);
  assert.equal(inboxIntent({ now: AFTERNOON, chat, hour: 15, random: always }), 'start');
  assert.equal(inboxIntent({ now: AFTERNOON, chat, hour: 15, random: never }), undefined);
  // 上午减半：几率 0.05，0.049 中、0.051 不中。
  assert.equal(inboxIntent({ now: AFTERNOON, chat, hour: 9, random: () => 0.049 }), 'start');
  assert.equal(inboxIntent({ now: AFTERNOON, chat, hour: 9, random: () => 0.051 }), undefined);
  const mine = { dir: 'out' as const, who: '林小雨', text: '走不走', at: AFTERNOON };
  assert.equal(
    inboxIntent({ last: mine, now: AFTERNOON + 3 * MINUTE, chat, hour: 15, random: always }),
    undefined,
  );
  assert.equal(
    inboxIntent({ last: mine, now: AFTERNOON + 10 * MINUTE, chat, hour: 15, random: always }),
    'reply',
  );
  assert.equal(
    inboxIntent({ last: mine, now: AFTERNOON + 7 * 3_600_000, chat, hour: 15, random: always }),
    undefined,
  );
  const theirs = { dir: 'in' as const, who: '林小雨', text: '在吗', at: AFTERNOON };
  assert.equal(
    inboxIntent({ last: theirs, now: AFTERNOON + 4 * 3_600_000, chat, hour: 15, random: always }),
    undefined,
  );
  assert.equal(
    inboxIntent({ last: theirs, now: AFTERNOON + 6 * 3_600_000, chat, hour: 15, random: always }),
    'start',
  );
});

test('朋友的话收拾成一条消息：剥引号、限长；整段旁白或没说话就不发', () => {
  assert.equal(cleanMessage('  「今晚吃锅贴！」  '), '今晚吃锅贴！');
  assert.equal(cleanMessage('"啊啊啊\n\n你看这个"\n'), '啊啊啊\n你看这个');
  assert.equal(cleanMessage('（笑了笑，没说话）'), undefined);
  assert.equal(cleanMessage('   '), undefined);
  assert.equal(cleanMessage('长'.repeat(500))!.length, 300);
  assert.deepEqual(chatLine({ content: '{"who":"妈妈","text":"吃饭没"}', created_at: 1 }), {
    dir: 'in',
    who: '妈妈',
    text: '吃饭没',
    at: 1,
  });
  assert.equal(
    chatLine({ content: '{"dir":"out","who":"妈妈","text":"吃了"}', created_at: 1 })?.dir,
    'out',
  );
  assert.equal(chatLine({ content: '不是消息', created_at: 1 }), undefined);
  assert.equal(chatLine({ content: '{"who":"妈妈"}', created_at: 1 }), undefined);
});

test('独处的拍：有人找她才走一次小调用，消息落成一条 dm；没人生成失败都不惊动谁', async () => {
  const quiet = harness({ random: () => 0.99 });
  try {
    await quiet.companions.deliver('peer', AFTERNOON);
    assert.equal(quiet.calls.length, 0, '没人的时候零调用');
    assert.deepEqual(quiet.inbox(), []);
  } finally {
    quiet.cleanup();
  }
  const busy = harness({ random: () => 0 });
  try {
    assert.deepEqual(
      busy.companions.people(),
      [
        { name: '林小雨', role: '室友' },
        { name: '陈默', role: '室友' },
      ],
      '会发消息的人才有，没配 chat 的不算',
    );
    await busy.companions.deliver('peer', AFTERNOON);
    assert.equal(busy.calls.length, 1, '一拍最多一条');
    assert.deepEqual(busy.inbox(), [
      { dir: 'in', who: '陈默', text: '今晚食堂二楼有锅贴！', at: AFTERNOON },
    ]);
    const [system, user] = busy.calls[0]!.messages;
    assert.ok(system!.content.includes('你是陈默，亚托莉的室友'), '按这个人的口气写');
    assert.ok(String(user!.content).includes('主动找她说点什么'));
    assert.ok(busy.calls[0]!.options.deadlineAt > AFTERNOON, '小调用自带死线');
  } finally {
    busy.cleanup();
  }
  // 整段旁白 / 渠道挂了：这个人算了，换下一个人试；都不行就当没人找她。
  for (const replies of [
    ['（没什么事）', '（不知道发什么）'],
    [new Error('渠道挂了'), new Error('渠道挂了')],
  ]) {
    const h = harness({ random: () => 0, replies });
    try {
      await h.companions.deliver('peer', AFTERNOON);
      assert.equal(h.calls.length, 2);
      assert.deepEqual(h.inbox(), []);
    } finally {
      h.cleanup();
    }
  }
});

test('她回过话的人才轮得到「回她」：带着你们的聊天去写；半夜与一天上限都拦住', async () => {
  const h = harness({ random: seq(0.99, 0) });
  try {
    h.at(AFTERNOON - 10 * MINUTE);
    h.journal.appendEvent('peer', null, 'dm', { dir: 'out', who: '林小雨', text: '走不走' });
    h.at(AFTERNOON);
    await h.companions.deliver('peer', AFTERNOON);
    assert.equal(h.calls.length, 1);
    const payload = JSON.parse(String(h.calls[0]!.messages[1]!.content));
    assert.equal(payload['要做的'], '回她最后一条');
    assert.deepEqual(payload['你们的聊天'], [{ who: '亚托莉', text: '走不走', at: '14:50' }]);
    assert.deepEqual(h.inbox().slice(1), [
      { dir: 'in', who: '林小雨', text: '今晚食堂二楼有锅贴！', at: AFTERNOON },
    ]);
  } finally {
    h.cleanup();
  }
  const night = harness({ random: () => 0 });
  try {
    night.at(NIGHT);
    await night.companions.deliver('peer', NIGHT);
    assert.equal(night.calls.length, 0, '半夜没人找她');
  } finally {
    night.cleanup();
  }
  const full = harness({ random: () => 0 });
  try {
    full.at(AFTERNOON - 3_600_000);
    for (let i = 0; i < 7; i++)
      full.journal.appendEvent('peer', null, 'dm', { dir: 'in', who: '陈默', text: `第${i}条` });
    full.at(AFTERNOON);
    await full.companions.deliver('peer', AFTERNOON);
    assert.equal(full.calls.length, 0, '一天七条封顶');
    assert.equal(full.inbox().length, 7);
  } finally {
    full.cleanup();
  }
});

test('材料：来信进 friends（没看过的带 id，按人归最近几句）；聊天拍不为别人多等调用', async () => {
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
      companions: h.companions,
      now: () => AFTERNOON,
    });
    type Friends = {
      unread?: { id: string; who: string; text: string; at: string }[];
      recent: { who: string; lines: string[] }[];
    };
    const friends = (material: unknown) => (material as { friends?: Friends }).friends;
    const beat = await life.build('peer', { id: 't', peer: 'peer', version: 0, kind: 'beat' });
    assert.equal(h.calls.length, 1, 'beat 拍先翻手机');
    const first = friends(beat.material)!;
    assert.equal(first.unread?.length, 1);
    assert.equal(first.unread?.[0]?.who, '陈默');
    assert.ok(first.unread?.[0]?.id, '能当来源引用');
    assert.deepEqual(first.recent, [
      { who: '陈默', lines: ['对方：今晚食堂二楼有锅贴！（15:00）'] },
    ]);
    // 再看一眼：不再是没看过的，最近几句还在；另一个人这拍没写成。
    const again = await life.build('peer', { id: 't2', peer: 'peer', version: 0, kind: 'beat' });
    assert.equal(h.calls.length, 2);
    assert.equal(friends(again.material)?.unread, undefined);
    assert.equal(friends(again.material)?.recent.length, 1);
    // 聊天拍照旧看得见，但不替别人多等一次调用。
    const chat = await life.build('peer', { id: 't3', peer: 'peer', version: 0, kind: 'chat' });
    assert.equal(h.calls.length, 2);
    assert.equal(friends(chat.material)?.recent[0]?.who, '陈默');
  } finally {
    h.cleanup();
  }
});

test('工具：message_friend 给手机里的人写一行 dm，不认识的名字打回；日记与 read_history 都读得回来', async () => {
  const h = harness();
  try {
    h.journal.receive('peer', 'one', '在吗');
    const turn = h.journal.begin('peer', 'beat');
    const tool = new Map(
      lifeTools(h.journal, { companions: h.companions }).map((t) => [t.definition.name, t]),
    ).get('message_friend')!;
    assert.deepEqual(
      (tool.definition.parameters.properties as { to: { enum: string[] } }).to.enum,
      ['林小雨', '陈默'],
    );
    await tool.execute(
      { to: '林小雨', text: '今晚一起吃饭？' },
      { deadlineAt: Date.now() + 1000 },
      turn,
    );
    await assert.rejects(
      tool.execute({ to: '路人', text: '嗨' }, { deadlineAt: Date.now() + 1000 }, turn),
      /不在你的手机里/,
    );
    assert.deepEqual(h.inbox(), [
      { dir: 'out', who: '林小雨', text: '今晚一起吃饭？', at: AFTERNOON },
    ]);
    // 没接朋友（或世界数据里没人会发消息）就没有这把工具，工具集点名也不怕。
    assert.equal(
      new Map(lifeTools(h.journal, {}).map((t) => [t.definition.name, t])).get('message_friend'),
      undefined,
    );
    for (const kind of ['chat', 'beat', 'reminder'] as const)
      assert.ok(TOOL_SETS[kind].includes('message_friend'), `${kind} 拍能回朋友`);
    h.journal.fail(turn, '收口');
    // read_history 按 id 取回：带名字，不归入「他/你」。
    const id = h.journal.eventsBetween('peer', ['dm'], 0, AFTERNOON + 1, 10)[0]!.id;
    const history = await new Map(
      lifeTools(h.journal, { companions: h.companions }).map((t) => [t.definition.name, t]),
    )
      .get('read_history')!
      .execute({ ids: [id] }, { deadlineAt: Date.now() + 1000 }, h.journal.begin('peer', 'chat'));
    assert.deepEqual(history, [{ id, who: '你→林小雨', text: '今晚一起吃饭？', at: AFTERNOON }]);
    // 日记素材：今天跟谁聊了什么。
    const diary = await new LifeMaterial({
      journal: h.journal,
      stickers: { list: () => [] } as unknown as Stickers,
      timeZone: () => TZ,
      sandboxEnabled: () => false,
      webConfigured: () => false,
      vision: () => false,
      world: h.world,
      now: () => AFTERNOON + 3_600_000,
    }).build('peer', { id: 'd', peer: 'peer', version: 0, kind: 'diary' });
    assert.deepEqual((diary.material as { friendChats?: string[] }).friendChats, [
      '我→林小雨：今晚一起吃饭？（12/05 15:00）',
    ]);
  } finally {
    h.cleanup();
  }
});
