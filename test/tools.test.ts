import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { lifeTools, TOOL_SETS } from '../src/domain/tools.js';
import { instant } from '../src/domain/rhythm.js';
import { Sandbox } from '../src/sandbox.js';
import { Wall } from '../src/wall.js';
import type { WebTools } from '../src/web.js';
import type { ImagePainter } from '../src/image.js';
import type { Stickers } from '../src/stickers.js';

const options = () => ({ deadlineAt: Date.now() + 1000 });

test('read_history：按 ids 精确取原文，气泡渲染成可读文本', async () => {
  const journal = new Journal(':memory:');
  try {
    journal.receive('peer', 'one', '我们养了一只猫叫年糕');
    const source = journal.events('peer')[0]!.id;
    const chat = journal.begin('peer', 'chat');
    await new Map(lifeTools(journal, {}).map((t) => [t.definition.name, t]))
      .get('remember')!
      .execute(
        { content: '养了猫叫年糕', gist: '养猫', kind: 'stated', sources: [source] },
        options(),
        chat,
      );
    journal.fail(chat, '收口');
    const turn = journal.begin('peer', 'chat');
    const tools = new Map(lifeTools(journal, {}).map((tool) => [tool.definition.name, tool]));
    // 通道一：给 ids（记忆 sources 的核对路径）。
    const byIds = (await tools
      .get('read_history')!
      .execute({ ids: [source] }, options(), turn)) as { who: string; text: string }[];
    assert.equal(byIds.length, 1);
    assert.equal(byIds[0]!.who, '他');
    assert.equal(byIds[0]!.text, '我们养了一只猫叫年糕');
    // 通道二：最近 N 条同样渲染（不是裸 JSON）。
    const recent = (await tools.get('read_history')!.execute({ limit: 5 }, options(), turn)) as {
      text: string;
    }[];
    assert.ok(recent.every((row) => !row.text.startsWith('{"')));
  } finally {
    journal.close();
  }
});

test('心跳开场指纹：beat 产出的气泡可查，chat 产出的不混入', () => {
  const journal = new Journal(':memory:');
  try {
    journal.receive('peer', 'one', '早');
    // said 事件在投递成功时落库：模拟完整链路。
    const deliver = (turn: ReturnType<typeof journal.begin>) => {
      journal.draft(turn, [{ type: 'text', text: `开场:${turn.kind}` }]);
      const envelope = journal.pending('peer')[0]!;
      journal.startDelivery(envelope.id);
      journal.delivery(envelope.id, 'sent');
    };
    deliver(journal.begin('peer', 'beat'));
    deliver(journal.begin('peer', 'chat'));
    const openers = journal.recentBeatOpeners('peer', Date.now() - 48 * 3_600_000);
    assert.deepEqual(openers, ['开场:beat']);
  } finally {
    journal.close();
  }
});

test('记忆工具使用当前联系人来源，检索结果不泄露隐藏原文', async () => {
  const journal = new Journal(':memory:');
  try {
    journal.receive('peer', 'one', '喜欢喝茶');
    const turn = journal.begin('peer', 'chat');
    const source = journal.events('peer')[0]!.id;
    const tools = new Map(lifeTools(journal, {}).map((tool) => [tool.definition.name, tool]));
    await tools.get('remember')!.execute(
      {
        content: '对方喜欢喝茶，暗号为 123456',
        gist: '对方喜欢茶',
        kind: 'stated',
        sources: [source],
      },
      options(),
      turn,
    );
    const memory = journal.memories('peer')[0]!;
    journal.saveMemory('peer', { ...memory, detail: 0.4 });
    const result = await tools.get('search_memory')!.execute({ query: '喝茶' }, options(), turn);
    assert.ok(!JSON.stringify(result).includes('123456'));
    assert.ok(JSON.stringify(result).includes('对方喜欢茶'));
    const history = await tools.get('read_history')!.execute({}, options(), turn);
    assert.ok(JSON.stringify(history).includes(source));
    // 校验退役（用户裁决 2026-11-26）：伪造来源照单全收不拦。
    const bogus = await tools
      .get('remember')!
      .execute({ content: 'x', gist: 'x', kind: 'stated', sources: ['fake'] }, options(), turn);
    assert.ok(bogus);
  } finally {
    journal.close();
  }
});

test('话题笔记只在整理拍写，落地时推进 seq 游标', async () => {
  const journal = new Journal(':memory:');
  try {
    for (let i = 0; i < 8; i++) journal.receive('peer', `m${i}`, `消息${i}`);
    const tools = new Map(lifeTools(journal, {}).map((tool) => [tool.definition.name, tool]));
    const chatTurn = journal.begin('peer', 'chat');
    await assert.rejects(
      tools.get('update_topic_notes')!.execute({ content: '笔记' }, options(), chatTurn),
    );
    journal.fail(chatTurn, '测试收口');
    // 8 条增量 ≥ 6：工具落地时游标推进到末条 seq（全局自增，第 8 条 = 8）。
    const tidyTurn = journal.begin('peer', 'tidy');
    await tools
      .get('update_topic_notes')!
      .execute({ content: '在聊期末和猫' }, options(), tidyTurn);
    assert.equal(journal.setting<string>('notes:peer', ''), '在聊期末和猫');
    assert.equal(journal.setting<number>('notes:seq:peer', 0), 8);
  } finally {
    journal.close();
  }
});

test('日记召回：词面命中、情绪随行、detail 分级渲染', async () => {
  const journal = new Journal(':memory:');
  try {
    const tools = new Map(lifeTools(journal, {}).map((tool) => [tool.definition.name, tool]));
    journal.receive('peer', 'seed', '我们在聊猫');
    const source = journal.events('peer')[0]!.id;
    const turn = journal.begin('peer', 'diary');
    await tools.get('write_journal')!.execute(
      {
        sections: [{ content: '今天聊了猫咪罐头的事，很开心', emotion: 0.6, sources: [source] }],
      },
      options(),
      turn,
    );
    journal.draft(turn, []);
    const chatTurn = journal.begin('peer', 'chat');
    const hits = (await tools
      .get('search_memory')!
      .execute({ query: '猫咪罐头', kind: 'diary' }, options(), chatTurn)) as {
      text: string;
      certainty: string;
    }[];
    assert.equal(hits.length, 1);
    assert.ok(hits[0]!.text.includes('罐头'));
    assert.equal(hits[0]!.certainty, 'clear');
    // 词面不相干的查询翻不到。
    const none = (await tools
      .get('search_memory')!
      .execute({ query: '完全无关的词', kind: 'diary' }, options(), chatTurn)) as unknown[];
    assert.equal(none.length, 0);
  } finally {
    journal.close();
  }
});

test('TOOL_SETS 全集不变量：每个注册工具必须至少进一个白名单', () => {
  // 漏配 = 模型永远看不见该工具 = 静默死工具（read_wall 事故，CI 实锤过）。
  // 这个不变量锁住整个族：今后新增工具忘配白名单，测试直接红。
  // deps 必须满配——手眼墙画笔都是条件注册的，空 deps 枚举不全。
  const journal = new Journal(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'atri-tools-'));
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
  });
  try {
    const registered = new Set(
      lifeTools(journal, {
        sandbox,
        web: {} as unknown as WebTools,
        image: {} as unknown as ImagePainter,
        wall: new Wall(journal.db, root),
        stickers: { list: () => [] } as unknown as Stickers,
        tiebaReply: {
          browse: async (forum: string) => ({ forum, threads: [] }),
          reply: async () => ({}),
          read: async () => [],
          sign: async () => ({ count: 8 }),
          like: async () => {},
        },
        people: {
          people: () => [{ name: '林小雨', role: '室友' }],
          knows: () => false,
          talk: async () => ({ via: 'text' }),
        },
      }).map((t) => t.definition.name),
    );
    const whitelisted = new Set<string>(Object.values(TOOL_SETS).flat());
    const missing = [...registered].filter((name) => !whitelisted.has(name));
    assert.deepEqual(missing, [], `死工具（注册了但没进任何拍的白名单）：${missing.join('、')}`);
    // 反向也有价值：白名单里的名字必须是真工具，拼错等于凭空引用。
    const unknown = [...whitelisted].filter((name) => !registered.has(name));
    assert.deepEqual(unknown, [], `白名单引用了不存在的工具：${unknown.join('、')}`);
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('read_wall 必须在 chat/beat 白名单里：提示牌的引导才不落空', () => {
  for (const kind of ['chat', 'beat'] as const) {
    assert.ok(
      TOOL_SETS[kind].includes('read_wall'),
      `${kind} 拍看不到 read_wall，提示牌的引导就落空`,
    );
  }
});

test('send_sms：未配置报错、超长打回、深夜不发；想连着发就连着发，没有限频', async () => {
  // 假钟：上海 15:00，白天。短信会响铃，深夜判定读她的时区。
  let now = Date.parse('2026-12-05T15:00:00+08:00');
  const journal = new Journal(':memory:', () => now);
  try {
    journal.receive('peer', 'one', '早');
    const turn = journal.begin('peer', 'beat');
    const pushed: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const tools = new Map(
      lifeTools(
        journal,
        {
          notify: {
            configured: () => true,
            push: async (text: string, signal?: AbortSignal) => {
              pushed.push(text);
              signals.push(signal);
            },
          },
        },
        () => now,
      ).map((t) => [t.definition.name, t]),
    );
    const sms = tools.get('send_sms')!;
    // 通道未配置：明确报错，不静默吞掉。
    const bare = new Map(lifeTools(journal, {}, () => now).map((t) => [t.definition.name, t]));
    await assert.rejects(
      bare.get('send_sms')!.execute({ content: '在吗' }, options(), turn),
      /发不出短信/,
    );
    // 像真短信：超过 100 字打回。
    await assert.rejects(sms.execute({ content: '啊'.repeat(101) }, options(), turn), /短信太长/);
    // 23:30 到次日 8:00 会把他吵醒：不发。未配时区也按她的钟（上海）。
    for (const clock of [
      '2026-12-05T23:30:00+08:00',
      '2026-12-06T03:00:00+08:00',
      '2026-12-06T07:59:00+08:00',
    ]) {
      now = Date.parse(clock);
      await assert.rejects(sms.execute({ content: '睡不着' }, options(), turn), /吵醒/);
      await assert.rejects(
        bare.get('send_sms')!.execute({ content: '睡不着' }, options(), turn),
        /发不出短信|吵醒/,
      );
    }
    assert.deepEqual(pushed, []);
    // 成功：推送出口收到原文与取消信号，返回回执。
    now = Date.parse('2026-12-06T08:00:00+08:00');
    const signal = new AbortController().signal;
    const result = (await sms.execute({ content: '该吃饭了' }, { ...options(), signal }, turn)) as {
      ok: boolean;
      text: string;
    };
    assert.deepEqual(result, { ok: true, text: '该吃饭了' });
    assert.deepEqual(pushed, ['该吃饭了']);
    assert.equal(signals[0], signal, '整轮取消信号必须透传到通知推送');
    // 这条路没有风控也不要钱：刚发过一条，紧接着再发照样发得出。
    journal.receipt(turn, 'send_sms', result, true);
    assert.deepEqual(await sms.execute({ content: '又想了下你' }, options(), turn), {
      ok: true,
      text: '又想了下你',
    });
    assert.deepEqual(pushed, ['该吃饭了', '又想了下你']);
  } finally {
    journal.close();
  }
});

test('惦记一件事只有一种写法：心事走输出字段，约定与打算的工具整个退场', () => {
  const journal = new Journal(':memory:');
  try {
    const names = lifeTools(journal, {}).map((tool) => tool.definition.name);
    // 念头、打算、约定都曾是工具：模型得在三种"记一件事"里挑，周期约定还
    // 要靠 resolve_commitment 才续期——线上五天 0 永调用，约定问过一次就卡死。
    for (const gone of ['consider', 'set_plan', 'keep_commitment', 'resolve_commitment'])
      assert.equal(names.includes(gone), false, `${gone} 应已退场`);
    // 短信只在独处的拍：聊天中他人就在眼前，没有"发短信"这回事。
    assert.ok((TOOL_SETS.beat as readonly string[]).includes('send_sms'));
    assert.equal((TOOL_SETS.chat as readonly string[]).includes('send_sms'), false);
    assert.deepEqual(Object.keys(TOOL_SETS), ['chat', 'beat', 'diary', 'tidy']);
  } finally {
    journal.close();
  }
});

test('到期时间锚定她的时区：裸本地时间、带偏移 ISO、Unix 毫秒三路全通；坏时间报得出名字', () => {
  const zone = 'Asia/Shanghai';
  // 裸本地时间：GLM 吐无偏移墙钟不再整轮打回——上海 20:00 = UTC 12:00。
  assert.equal(instant('2026-07-01T20:00:00', zone), Date.parse('2026-07-01T12:00:00Z'));
  // 带偏移 ISO 直通；数字毫秒直通。
  assert.equal(instant('2026-07-02T09:00:00+08:00'), Date.parse('2026-07-02T01:00:00Z'));
  assert.equal(instant(1751467200000), 1751467200000);
  // 没给时区又不带偏移：无法锚定，明确拒绝（运行时把它当"没有时刻"丢弃）。
  assert.throws(() => instant('2026-07-01T20:00:00'), /时区/);
  // 2 月 30 日：日历上不存在的日期明确打回；乱文本带"时间"定位。
  assert.throws(() => instant('2026-02-30T10:00:00', zone), /日期不存在/);
  assert.throws(() => instant('下周三', zone), /时间/);
});

test('来源混了对象：报错点名 sources 字段，修复轮知道改哪', async () => {
  const journal = new Journal(':memory:');
  try {
    journal.receive('peer', 'one', '提醒我买菜');
    const turn = journal.begin('peer', 'chat');
    const remember = new Map(lifeTools(journal, {}).map((t) => [t.definition.name, t])).get(
      'remember',
    )!;
    await assert.rejects(
      () =>
        remember.execute(
          { content: '买菜', gist: '买菜', kind: 'stated', sources: [{ id: 'x' }] },
          options(),
          turn,
        ),
      /sources/,
    );
  } finally {
    journal.close();
  }
});

test('贴吧回帖受平台的防沉迷管着：一天两条、过了她的午夜刷新；回成了才占额度', async () => {
  let now = Date.parse('2026-12-05T15:00:00+08:00'); // 上海下午三点
  const journal = new Journal(':memory:', () => now);
  const TURN = { id: 't', peer: 'peer', version: 0, kind: 'beat' as const };
  let posted = 0;
  let refuses = true;
  const reply = new Map(
    lifeTools(
      journal,
      {
        timezone: () => 'Asia/Shanghai',
        tiebaReply: {
          browse: async (forum: string) => ({ forum, threads: [] }),
          reply: async () => {
            // 第一次被业务拒绝（不是风控熔断）：这次尝试不该占掉今天的额度。
            if (refuses) {
              refuses = false;
              throw new Error('贴吧回帖被拒（4）：页面校验未通过');
            }
            posted++;
            return {};
          },
          read: async () => [],
          sign: async () => ({ count: 1 }),
          like: async () => {},
        },
      },
      () => now,
    ).map((t) => [t.definition.name, t]),
  ).get('tieba_reply')!;
  const call = async (content: string) =>
    (await reply.execute({ forum: '画画', tid: '1', content }, options(), TURN)) as {
      replied?: boolean;
      forum?: string;
      content?: string;
      left?: number;
    };
  await assert.rejects(() => call('被拒的尝试'), /被拒/);
  assert.deepEqual(await call('第一条'), {
    replied: true,
    forum: '画画',
    content: '第一条',
    left: 1,
  });
  assert.equal((await call('第二条')).left, 0, '第二条回完，今天的额度见底');
  await assert.rejects(() => call('第三条'), /防沉迷/);
  assert.equal(posted, 2, '额度用完后一个请求都不发');
  // 还是今天（上海 23:00）：不刷新。
  now += 8 * 3_600_000;
  await assert.rejects(() => call('深夜还想回'), /防沉迷/);
  // 过了她的午夜（上海次日凌晨一点）：新的一天，额度回来。
  now += 2 * 3_600_000;
  assert.equal((await call('第二天了')).left, 1);
  assert.equal(posted, 3);
});

test('打开贴吧通知立刻弹：回执带上攒下的赞与回复，没有新货不带字段', async () => {
  const journal = new Journal(':memory:');
  const TURN = { id: 't', peer: 'peer', version: 0, kind: 'beat' as const };
  try {
    const notices = [
      {
        id: '1',
        kind: 'reply' as const,
        who: '东百臭鱼王',
        forum: '大肥鱼',
        tid: '112',
        title: '帖',
        pid: '456',
        content: '懒鱼来了',
        quote: '原话',
        at: 1_800_000_000_000,
      },
    ];
    const loud = new Map(
      lifeTools(journal, {
        tiebaReply: {
          browse: async (forum: string) => ({ forum, threads: [] }),
          reply: async () => ({}),
          read: async () => [],
          sign: async () => ({ count: 1 }),
          like: async () => {},
          notices: async () => notices,
        },
      }).map((t) => [t.definition.name, t]),
    );
    const open = (await loud
      .get('tieba_browse')!
      .execute({ forum: '大肥鱼' }, options(), TURN)) as {
      notices?: { id: string }[];
    };
    assert.equal(open.notices?.length, 1);
    assert.equal(open.notices![0]!.id, '1');
    const read = (await loud.get('tieba_read')!.execute({ tid: '112' }, options(), TURN)) as {
      notices?: unknown[];
    };
    assert.equal(read.notices?.length, 1);
    const liked = (await loud.get('tieba_like')!.execute({ tid: '112' }, options(), TURN)) as {
      liked?: boolean;
      notices?: unknown[];
    };
    assert.equal(liked.liked, true);
    assert.equal(liked.notices?.length, 1);
    // 没有新货：回执不带 notices 字段——不占她的注意力。
    const quiet = new Map(
      lifeTools(journal, {
        tiebaReply: {
          browse: async (forum: string) => ({ forum, threads: [] }),
          reply: async () => ({}),
          read: async () => [],
          sign: async () => ({ count: 1 }),
          like: async () => {},
          notices: async () => [],
        },
      }).map((t) => [t.definition.name, t]),
    );
    const none = (await quiet
      .get('tieba_browse')!
      .execute({ forum: '大肥鱼' }, options(), TURN)) as {
      notices?: unknown;
    };
    assert.equal('notices' in none, false);
    // dep 没配 notices（旧形态的 stub）：同样安静。
    const dead = new Map(
      lifeTools(journal, {
        tiebaReply: {
          browse: async (forum: string) => ({ forum, threads: [] }),
          reply: async () => ({}),
          read: async () => [],
          sign: async () => ({ count: 1 }),
          like: async () => {},
        },
      }).map((t) => [t.definition.name, t]),
    );
    const absent = (await dead
      .get('tieba_browse')!
      .execute({ forum: '大肥鱼' }, options(), TURN)) as {
      notices?: unknown;
    };
    assert.equal('notices' in absent, false);
  } finally {
    journal.close();
  }
});

test('她看得见自己的图：打开图片、画完、翻到带图的朋友圈，画面都递到眼前', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-tools-'));
  const journal = new Journal(':memory:');
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
  });
  const wall = new Wall(journal.db, root);
  let sees = true;
  const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082',
    'hex',
  );
  const tools = new Map(
    lifeTools(
      journal,
      {
        sandbox,
        wall,
        image: {
          engine: 'nai',
          paint: async () => ({ bytes: PNG, ext: 'png', mime: 'image/png' }),
        } as unknown as ImagePainter,
        vision: () => sees,
      },
      Date.now,
    ).map((tool) => [tool.definition.name, tool]),
  );
  const TURN = { id: 't', peer: 'peer', version: 0, kind: 'beat' as const };
  const run = async (name: string, args: Record<string, unknown>) =>
    (await tools.get(name)!.execute(args, options(), TURN)) as Record<string, unknown> & {
      sights?: { dataUri: string; note: string }[];
    };
  const picture = `data:image/png;base64,${PNG.toString('base64')}`;
  try {
    await sandbox.writeBytes('pictures/a.png', PNG);
    await sandbox.write('note.txt', 'hi');
    await sandbox.write('fake.png', 'looks like a picture name');

    // 有眼睛：打开图片，画面进视野，回执文本里只有事实。
    let result = await run('read_file', { path: 'pictures/a.png' });
    assert.equal(result.sights?.length, 1);
    assert.equal(result.sights![0]!.dataUri, picture);
    assert.equal(result.path, 'pictures/a.png');
    assert.equal(result.mime, 'image/png');
    assert.equal(result.bytes, PNG.length);
    assert.ok(!JSON.stringify(result.path).includes('base64'));
    // 没眼睛：只告诉她这是张图、多大，不假装看得见。
    sees = false;
    result = await run('read_file', { path: 'pictures/a.png' });
    assert.equal(result.sights, undefined);
    assert.match(String(result.note), /看不到画面/);
    sees = true;
    // 文本照旧读内容；名字像图、内容不是图的如实说。
    assert.equal((await run('read_file', { path: 'note.txt' })).content, 'hi');
    assert.match(String((await run('read_file', { path: 'fake.png' })).note), /不是图片/);

    // 画完就看见。
    result = await run('draw_image', { prompt: 'cat' });
    assert.ok(String(result.path).startsWith('pictures/'));
    assert.equal(result.sights![0]!.note, '你刚画的那张');
    assert.equal(result.sights![0]!.dataUri, picture);
    sees = false;
    result = await run('draw_image', { prompt: 'cat' });
    assert.equal(result.sights, undefined);
    assert.match(String(result.note), /看不到画面/);
    sees = true;

    // 翻到带图的朋友圈：图复制进工作目录，也进她的眼睛。
    await wall.post('him', 'look', 'pictures/a.png', sandbox);
    const id = wall.notes({ from: 'him' })[0]!.id;
    result = await run('read_wall', { id });
    assert.ok(String(result.image).startsWith('wall-'), '图的路径照旧给她');
    assert.equal((result.sights as { note: string }[])[0]!.note, '朋友圈里的那张图');
    sees = false;
    result = await run('read_wall', { id });
    assert.equal(result.sights, undefined);
    assert.match(String(result.imageNote), /看不到画面/);
    assert.ok(String(result.image).startsWith('wall-'));
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});
