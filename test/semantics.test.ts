import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, type Bubble } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { WorldSim } from '../src/life/world.js';
import { Recollection } from '../src/life/memory.js';
import { Stickers } from '../src/media/stickers.js';
import { Wall } from '../src/media/wall.js';
import { ToolBox } from '../src/life/tools.js';
import { WorkIndex } from '../src/life/works.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { evolveCloseness } from '../src/life/relation.js';
import { speakIntent } from '../src/life/people.js';
import { heart, outreachFacts, remainingQuota, WECHAT_QUOTA } from '../src/life/heart.js';
import type { People } from '../src/life/people.js';
import type { ImagePainter } from '../src/media/image.js';
import type { Tieba } from '../src/external/tieba.js';
import { localMidnightOf } from '../src/time.js';

const ROOT = resolve(import.meta.dirname, '..');
const TZ = 'Asia/Shanghai';
const PEER = 'wechat:sem:him@im.wechat';

function makeEnv(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-sem-'));
  // 2026-12-29 12:00 Asia/Shanghai
  let clock = Date.UTC(2026, 11, 29, 4, 0, 0);
  const store = new Store(join(dir, 'atri.db'), () => clock);
  store.ensurePeer(PEER);
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const settings = new Settings(store, '你是亚托莉');
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir, () => clock);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.99);
  const memory = new Recollection(store, () => clock);
  const works = new WorkIndex(store);
  const tieba = { enabled: false } as unknown as Tieba;
  const people = { knows: () => false, people: () => [] } as unknown as People;
  const sandbox = {
    enabled: false,
  } as never;
  const painter = { configured: false } as unknown as ImagePainter;
  const tools = new ToolBox({
    store,
    memory,
    world,
    people,
    stickers,
    wall,
    sandbox,
    tieba,
    web: {
      search: async () => [{ title: 't', url: 'https://a.b', snippet: 's' }],
      open: async () => '',
    } as never,
    painter,
    settings,
    works,
    now: () => clock,
  });
  const prompt = new PromptBuilder({
    store,
    settings,
    world,
    people,
    memory,
    stickers,
    wall,
    tieba,
    works,
    doorClosed: () => false,
    now: () => clock,
  });
  const setClock = (v: number) => {
    clock = v;
  };
  const ctx = () => ({
    peer: PEER,
    turnId: 't-sem',
    vision: false,
    canSpeak: true,
    tz: TZ,
    now: () => clock,
  });
  return { store, settings, wall, memory, prompt, tools, clock: () => clock, setClock, ctx };
}

test('亲密度演化：回主人的话不算主动开口，主人接住她的主动不误判为落空，未接主动才扣分', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atri-rel-'));
  const clock = Date.UTC(2026, 11, 28, 2, 0, 0);
  const clean = new Store(join(dir, 'b.db'), () => clock);
  const c2store = new Store(join(dir, 'c.db'), () => clock);
  t.after(() => {
    clean.close();
    c2store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  clean.ensurePeer(PEER);
  clean.appendRawEvent(PEER, 'received', '{"text":"早"}', null, clock);
  clean.appendRawEvent(PEER, 'said', '{"type":"text","text":"早呀"}', null, clock + 30_000);
  clean.appendRawEvent(PEER, 'said', '{"type":"text","text":"刚醒"}', null, clock + 50_000);
  clean.appendRawEvent(PEER, 'said', '{"type":"text","text":"你呢"}', null, clock + 70_000);
  clean.saveSelf({ ...clean.self(), closeness: 0.5 });
  evolveCloseness(clean, Date.UTC(2026, 11, 29, 4, 0, 0), TZ);
  // 无真正主动（initiatives=0 -> fallingFlat=0）：density=4/16=0.25，回合 reciprocity=1/1=1，target=0.6625
  const c1 = clean.self().closeness;
  assert.ok(Math.abs(c1 - (0.5 + (0.6625 - 0.5) * 0.06)) < 1e-9, `正常回复不应算主动开口：${c1}`);

  c2store.ensurePeer(PEER);
  const t0 = Date.UTC(2026, 11, 28, 3, 0, 0);
  c2store.appendRawEvent(PEER, 'said', '{"type":"text","text":"在干嘛"}', null, t0);
  c2store.appendRawEvent(PEER, 'received', '{"text":"在工作"}', null, t0 + 300_000);
  c2store.appendRawEvent(PEER, 'said', '{"type":"text","text":"哦哦"}', null, t0 + 330_000);
  // 距上句自己说的已隔近 2.5h：重新起头的一轮主动，主人未回
  c2store.appendRawEvent(
    PEER,
    'said',
    '{"type":"text","text":"还在忙吗"}',
    null,
    t0 + 3 * 3_600_000,
  );
  c2store.saveSelf({ ...c2store.self(), closeness: 0.5 });
  evolveCloseness(c2store, Date.UTC(2026, 11, 29, 4, 0, 0), TZ);
  // received=1 条，said=3 条 -> density=4/16=0.25；hisTurns=1, herTurns=3 -> reciprocity=clamp(3)=1
  // initiatives=2（t0 与 t0+3h 两次重新起头），answered=1（t0 那次 5min 内被接住）-> fallingFlat=0.5
  const target = Math.max(0, Math.min(1, 0.25 + 0.45 * ((1 + 3) / 16) + 0.3 * 1 - 0.15 * 0.5));
  const expected = 0.5 + (target - 0.5) * 0.06;
  assert.ok(
    Math.abs(c2store.self().closeness - expected) < 1e-9,
    `实际 ${c2store.self().closeness} 期望 ${expected}`,
  );
});

test('微信额度与主动轮次：单方面连发超过 40 条也不会把锚点挤掉而重置额度；残余未接轮数真实计数', (t) => {
  const env = makeEnv(t);
  const start = Date.UTC(2026, 11, 29, 1, 0, 0); // 09:00 +8
  env.store.appendRawEvent(PEER, 'received', '{"text":"先忙"}', null, start);
  // 她分 3 轮主动，每轮发很多气泡，总计超过 40 条把旧窗口刷爆
  for (let turn = 0; turn < 3; turn++) {
    for (let b = 0; b < 20; b++) {
      const at = start + turn * 10 * 60_000 + b * 3_000 + 60_000;
      env.store.appendRawEvent(
        PEER,
        'said',
        `{"type":"text","text":"bubble ${turn}-${b}"}`,
        null,
        at,
      );
    }
  }
  const convo = env.store.conversation(PEER, 40);
  assert.equal(
    convo.some((e) => e.kind === 'received'),
    false,
    '连发 60 条后旧窗口里的 lastIn 确实被挤掉',
  );
  assert.equal(remainingQuota(convo, env.clock()), WECHAT_QUOTA, '旧窗口无锚点时误判满额度');

  const anchored = env.store.outreachEvents(PEER);
  assert.equal(remainingQuota(anchored, env.clock()), 0, '60 条超发后额度应为 0 而非重置回 10');
  const facts = outreachFacts(anchored);
  assert.equal(facts.turns, 3, '20 条间隔 3 秒的气泡只算 1 轮，3 组间隔 10 分钟算 3 轮');
  assert.equal(facts.bubbles, 60);

  // 正常回主人几句后，隔很久 longing 满格时 urge 不应被 satiety 压成 0
  const h = heart({
    now: start + 30 * 3_600_000,
    closeness: 0.7,
    lastReceivedAt: start,
    awakeAt: start - 2 * 3_600_000,
    outreach: { turns: 0, bubbles: 5 },
    unansweredBefore: 0,
    left: 5,
    sulking: 0,
  });
  assert.ok(h.urge > 0.2, `正常对话后想念冲动不该被 satiety 清零：${h.urge}`);

  // 残余未接：主人上一次开口前，她曾连续 3 轮主动没得到回应 -> unansweredBefore=3 驱动 tail 项
  const env2Clock = env.clock() + 2 * 3_600_000;
  env.store.appendRawEvent(PEER, 'said', '{"type":"text","text":"旧1"}', null, env2Clock);
  env.store.appendRawEvent(
    PEER,
    'said',
    '{"type":"text","text":"旧2"}',
    null,
    env2Clock + 10 * 60_000,
  );
  env.store.appendRawEvent(
    PEER,
    'said',
    '{"type":"text","text":"旧3"}',
    null,
    env2Clock + 20 * 60_000,
  );
  env.store.appendRawEvent(PEER, 'received', '{"text":"刚看到"}', null, env2Clock + 30 * 60_000);
  const f2 = outreachFacts(env.store.outreachEvents(PEER));
  assert.ok(
    f2.unansweredBefore >= 3,
    `unansweredBefore 应统计此前未接轮数，实际 ${f2.unansweredBefore}`,
  );
});

test('社交提示词：按时间正序取最新几条，已回复或超 12h 的旧消息不再冒充「刚收到还没回」', async (t) => {
  const env = makeEnv(t);
  const now = env.clock();
  // 造 35 小时前周言发来的话，之后她回过他，中间又聊了别的
  const old = now - 35 * 3_600_000;
  for (let i = 0; i < 35; i++) {
    env.store.appendRawEvent(
      PEER,
      'social',
      JSON.stringify({ dir: 'in', who: '周言', text: `旧话第${i}句`, via: 'face' }),
      null,
      old + i * 60_000,
    );
    env.store.appendRawEvent(
      PEER,
      'social',
      JSON.stringify({ dir: 'out', who: '周言', text: `我回过第${i}句`, via: 'face' }),
      null,
      old + i * 60_000 + 30_000,
    );
  }
  // 最近的真实互动：20 分钟前林小雨发来的微信（未回），10 分钟前周言发来的微信但她 5 分钟前已回
  env.store.appendRawEvent(
    PEER,
    'social',
    JSON.stringify({ dir: 'in', who: '林小雨', text: '今天高数作业写了吗', via: 'text' }),
    null,
    now - 20 * 60_000,
  );
  env.store.appendRawEvent(
    PEER,
    'social',
    JSON.stringify({ dir: 'in', who: '周言', text: '饭卡借我刷一下', via: 'text' }),
    null,
    now - 10 * 60_000,
  );
  env.store.appendRawEvent(
    PEER,
    'social',
    JSON.stringify({ dir: 'out', who: '周言', text: '在我包里你自己拿', via: 'text' }),
    null,
    now - 5 * 60_000,
  );

  const { innerText } = await env.prompt.build(PEER, 'chat');
  const text = innerText;
  assert.ok(
    !text.includes('旧话第0句') && !text.includes('旧话第10句'),
    '不能拿最旧的社交记录冒充最近聊过',
  );
  assert.ok(text.includes('刚收到还没回：'), '未回的新消息应显示在「刚收到还没回」');
  assert.ok(text.includes('今天高数作业写了吗'), '林小雨刚发的未回消息应在提醒里');
  const block = text.slice(text.indexOf('【身边的人】'), text.indexOf('【身边的人】') + 600);
  const unreadPart = block.slice(0, block.indexOf('最近聊过：'));
  assert.ok(!unreadPart.includes('饭卡借我刷一下'), '已经回复过的周言消息不能再挂进未回提醒');
  assert.ok(!unreadPart.includes('旧话'), '35 小时前的旧消息不能冒充刚才有人跟你说');
  assert.ok(block.includes('在我包里你自己拿'), '最近聊过里应包含她自己最新说出的那句');
});

test('投递硬账与最近做过的事：超 30 条后「最近一次」取真实最晚时间；recentFocus 去重且不泄露内部 tag', async (t) => {
  const env = makeEnv(t);
  const now = env.clock();
  const dayStart = localMidnightOf(now, TZ);
  // 今天凌晨 1 点起每隔 5 分钟发 1 条，共 40 条（跨到 04:15，now=12:00 仍是今天）
  for (let i = 0; i < 40; i++) {
    const at = dayStart + (60 + i * 5) * 60_000;
    env.store.appendRawEvent(PEER, 'said', `{"type":"text","text":"msg-${i}"}`, null, at);
  }
  // 直接把 now 推到 12:00（已是），最后一条应在 04:15
  const self = env.store.self();
  env.store.saveSelf({
    ...self,
    recentFocus: ['draw:在画画', 'draw:在画画', 'draw:在画画', 'tieba:在刷贴吧'],
  });
  const { innerText } = await env.prompt.build(PEER, 'beat');
  const text = innerText;
  const hard = text.slice(text.indexOf('【投递硬账'), text.indexOf('【投递硬账') + 260);
  assert.ok(hard.includes('共 40 条'), `今日 40 条应如实计数：${hard}`);
  assert.ok(hard.includes('04:15'), `最近一次应是真正的 04:15 而非升序前 30 条的 03:25：${hard}`);
  assert.ok(
    text.includes('【你最近做过的事】在画画、在刷贴吧'),
    'recentFocus 展示去重并剥掉 tag 前缀',
  );
  assert.ok(!text.includes('draw:在画画'), '内部编码 tag 不应直接给她看');
});

test('工具与设置边角：noteFocus 连续同类只记一次；日记检索按本地时区标日期；webSearchKey 空值不清库；unknown 超时清理', async (t) => {
  const env = makeEnv(t);
  // 1. 连续两次 web_search，recentFocus 里 web 只出现一次
  await env.tools.execute('web_search', { query: 'a' }, env.ctx(), () => {});
  await env.tools.execute('web_search', { query: 'b' }, env.ctx(), () => {});
  const rf = env.store.self().recentFocus ?? [];
  assert.equal(
    rf.filter((s) => s.startsWith('web:')).length,
    1,
    '连续搜索不该重复塞满 recentFocus',
  );

  // 2. 日记写在本地 2026-12-29 02:00（UTC 2026-12-28 18:00），toISOString 会错成 12-28
  const localDiaryAt = Date.UTC(2026, 11, 28, 18, 0, 0);
  env.store.appendRawEvent(
    PEER,
    'diary',
    JSON.stringify({ content: '梦里全是海边的猫', emotion: 0.5 }),
    null,
    localDiaryAt,
  );
  const res = await env.tools.execute('search_memory', { query: '海边 猫' }, env.ctx(), () => {});
  assert.ok(res.text.includes('2026-12-29：'), `凌晨日记日期应按本地时区 12-29，实际：${res.text}`);

  // 3. webSearchKey 空字符串沿用旧值，不为空才覆盖
  env.settings.update({ webSearchKey: 'tvly-keep-me' });
  env.settings.update({ webSearchKey: '' });
  assert.equal(env.settings.get().webSearchKey, 'tvly-keep-me');
  env.settings.update({ webSearchKey: 'tvly-new' });
  assert.equal(env.settings.get().webSearchKey, 'tvly-new');

  // 4. pruneOperational 清理 8 天前的 unknown outbox，保留 2 天前的
  const now = env.clock();
  env.store.enqueueBubbles(PEER, 'old-t', [{ type: 'text', text: 'x' } as Bubble]);
  const oldRow = env.store.db.prepare('SELECT id FROM kernel_outbox').get() as { id: string };
  env.store.finishOutbox(oldRow.id, 'unknown', '断线');
  env.store.db
    .prepare('UPDATE kernel_outbox SET created_at=? WHERE id=?')
    .run(now - 8 * 86_400_000, oldRow.id);
  env.store.pruneOperational();
  assert.equal(
    (env.store.db.prepare('SELECT COUNT(*) n FROM kernel_outbox').get() as { n: number }).n,
    0,
    '超期 unknown 投递单应一并清理',
  );
});

test('同学社交开口：微信发出去超过 6 小时没回只是翻篇，不会把对方永久判成不再主动开口', () => {
  const base = {
    near: false,
    now: Date.UTC(2026, 11, 29, 10, 0, 0), // 18:00 +8
    hour: 18,
    chat: { reply: 0.9, initiate: 1, style: '正常' },
    random: () => 0.01,
  };
  const mk = (ageMs: number) => ({
    dir: 'out' as const,
    who: '妈妈',
    text: '吃了吗',
    via: 'text' as const,
    at: base.now - ageMs,
  });
  assert.equal(speakIntent({ ...base, last: mk(2 * 60_000) }), undefined, '2 分钟内不秒回');
  assert.equal(speakIntent({ ...base, last: mk(30 * 60_000) }), 'reply', '30 分钟后对方回她这条');
  assert.equal(
    speakIntent({ ...base, last: mk(36 * 3_600_000) }),
    'start',
    '超 6h 应翻篇并允许重新起头，而不是永久禁言',
  );
});
