import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { Stickers, MAX_CUSTOM_ENABLED } from '../src/media/stickers.js';
import { WorkIndex, expandTerms } from '../src/life/works.js';
import { Wall } from '../src/media/wall.js';
import { Recollection } from '../src/life/memory.js';
import { WorldSim } from '../src/life/world.js';
import { ToolBox, type ToolContext } from '../src/life/tools.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { Sandbox as RealSandbox } from '../src/external/sandbox.js';
import type { Bubble } from '../src/db/store.js';
import type { Tieba } from '../src/external/tieba.js';
import type { People } from '../src/life/people.js';
import type { ImagePainter } from '../src/media/image.js';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:test:works@im.wechat';
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeWorld(overrides: { timeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-works-test-'));
  const store = new Store(join(dir, 'atri.db'));
  store.ensurePeer(PEER);
  const settings = new Settings(store, '你是亚托莉');
  if (overrides.timeoutMs) {
    const cfg = settings.get();
    settings.update({ sandbox: { ...cfg.sandbox, timeoutMs: overrides.timeoutMs } });
  }
  const stickers = new Stickers(ROOT, dir, store);
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(join(sandboxDir, 'pictures'), { recursive: true });
  const sandbox = new RealSandbox(sandboxDir, {
    enabled: () => true,
    sizeLimitBytes: () => 50 * 1024 * 1024,
    timeoutMs: () => settings.get().sandbox.timeoutMs,
    network: () => false,
  });
  const works = new WorkIndex(store);
  const wall = new Wall(store.db, dir);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const memory = new Recollection(store);
  let painterOk = true;
  const painter = {
    get configured() {
      return painterOk;
    },
    paint: async (prompt: string) => {
      void prompt;
      return {
        bytes: Buffer.from(PNG_B64, 'base64'),
        mime: 'image/png',
        ext: 'png',
      };
    },
  } as unknown as ImagePainter;
  const tieba = { enabled: false, notices: async () => [] } as unknown as Tieba;
  const people = { knows: () => false, people: () => [] } as unknown as People;
  const doorClosed = { value: false };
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
    sandboxRoot: sandboxDir,
    doorClosed: () => doorClosed.value,
    now: () => Date.now(),
  });
  const tools = new ToolBox({
    store,
    memory,
    world,
    people,
    stickers,
    wall,
    sandbox,
    tieba,
    web: { search: async () => [], open: async () => '' } as never,
    painter,
    settings,
    works,
  });
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
    peer: PEER,
    turnId: `t-${Math.random().toString(36).slice(2)}`,
    vision: false,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: () => Date.now(),
    ...over,
  });
  return {
    dir,
    store,
    settings,
    stickers,
    sandbox,
    sandboxDir,
    works,
    prompt,
    tools,
    ctx,
    setPainter: (v: boolean) => {
      painterOk = v;
    },
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('贴纸配额不再死锁：内置 32 满编也能直接加自定义表情；超 16 自动顶掉最旧的自定义；同图去重', (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  assert.equal(w.stickers.list().length, 32, '出厂自带 32 个内置表情');

  // 旧实现这里必抛「最多启用 32 个表情」：现在直接成功。
  const first = w.stickers.add({
    slug: 'my_meme_0',
    description: '得意地摇尾巴',
    tags: ['得意'],
    base64: PNG_B64,
  });
  assert.equal(first.slug, 'my_meme_0');
  assert.ok(first.code && first.code !== 'cat010', '自定义表情自动派生独立中文代号');
  assert.equal(w.stickers.resolve(first.code), 'my_meme_0', '按回执/目录给的中文代号精确命中');
  assert.equal(w.stickers.resolve('得意'), 'cat010', '未指定全名时「得意」命中内置得意代号');

  // 同一张图再次收藏：去重复用原 slug，不新增条目。
  const dup = w.stickers.add({
    slug: 'another_name',
    description: '得意洋洋',
    tags: [],
    base64: PNG_B64,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.slug, 'my_meme_0');

  // 再塞 20 个不同内容的自定义表情（用 1x1 PNG + 不同尾字节无法过 PNG 解码但 sniff 只看头，构造合法头不同像素块即可）：
  // 用截断/改 IEND 前字节即可改变 hash 且保持 PNG 文件头识别。
  const pngBase = Buffer.from(PNG_B64, 'base64');
  for (let i = 1; i <= 20; i++) {
    const b = Buffer.from(pngBase);
    b[b.length - 13] = (b[b.length - 13]! + i) % 255;
    w.stickers.add({
      slug: `my_meme_${i}`,
      description: `第${i}号梗图`,
      tags: [`tag${i}`],
      base64: b.toString('base64'),
    });
  }
  const enabledCustom = w.stickers.list().filter((s) => s.file.startsWith('custom/'));
  assert.equal(enabledCustom.length, MAX_CUSTOM_ENABLED, '自定义最多同时启用 16 个');
  // 最早的 my_meme_0 被自动顶成停用（文件未删，settings 记录仍在），最新的 16 个在启用目录。
  assert.equal(w.stickers.list(true).find((s) => s.slug === 'my_meme_0')?.disabled, true);
  assert.ok(
    w.stickers.list(true).some((s) => s.slug === 'my_meme_0'),
    '顶掉只是停用不是删除',
  );
  const newest = w.stickers.list(true).find((s) => s.slug === 'my_meme_20')!;
  assert.ok(w.stickers.catalogPrompt().includes(`${newest.code}（`), '新表情的代号立即进稳定目录');
});

test('作品闭环：draw_image 自动入册 → find_works 按中文主题找回 → send_photo 复用（附 caption）→ delete_file 同步清册', async (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());

  const drawOut = await w.tools.execute(
    'draw_image',
    { prompt: 'sunset cat girl', title: '夕阳下的猫耳少女', send: false },
    w.ctx(),
    () => {},
  );
  assert.match(drawOut.text, /已记入作品名册/);
  const saved = w.works.list();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.desc, '夕阳下的猫耳少女');
  assert.ok(saved[0]!.path.startsWith('pictures/'));

  // 直接调 find_works 用口语关键词搜到它
  const found = await w.tools.execute(
    'find_works',
    { query: '以前画的那张猫耳少女', kind: 'image' },
    w.ctx(),
    () => {},
  );
  assert.match(found.text, /夕阳下的猫耳少女/);
  assert.ok(found.text.includes(saved[0]!.path));

  // prompt 动态区自动联想出这张作品，但 stableSystem 不因联想改变字节
  const sysBefore = w.prompt.stableSystem();
  const built = await w.prompt.build(PEER, 'chat', { query: '给我看看夕阳猫耳' });
  assert.equal(w.prompt.stableSystem(), sysBefore, '作品推荐绝不污染稳定前缀');
  const text = built.messages.map((m) => m.content).join('\n');
  assert.ok(text.includes('【你可能用得上以前做过的作品】'));
  assert.ok(text.includes(saved[0]!.path));

  // send_photo 发送，caption 与图片一起 emit
  const emitted: Bubble[] = [];
  const sent = await w.tools.execute(
    'send_photo',
    { path: saved[0]!.path, caption: '看，之前给你画过的夕阳！' },
    w.ctx(),
    (b) => emitted.push(b),
  );
  assert.doesNotMatch(sent.text, /没找到/);
  assert.deepEqual(
    emitted.map((b) => b.type),
    ['image', 'text'],
  );
  assert.equal(emitted[1]!.text, '看，之前给你画过的夕阳！');

  // 删掉图片后：find_works 与 prompt 都不再推荐这张幽灵作品
  await w.tools.execute('delete_file', { path: saved[0]!.path }, w.ctx(), () => {});
  assert.equal(w.works.list().length, 0, 'delete_file 同步清理作品名册');
  assert.equal(w.works.search('夕阳').length, 0);
});

test('save_sticker + send_sticker 闭环：工作目录梗图收进专属表情库后按含义直接召回发送', async (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  writeFileSync(join(w.sandboxDir, 'pictures', 'proud.png'), Buffer.from(PNG_B64, 'base64'));

  const out = await w.tools.execute(
    'save_sticker',
    { path: 'pictures/proud.png', desc: '叉腰得意求夸', tags: ['得意', '求夸'] },
    w.ctx(),
    () => {},
  );
  assert.match(out.text, /收进你的专属表情包啦/);
  assert.match(out.text, /代号是「/, '回执把中文代号直接告诉她');
  const custom = w.stickers.list().find((s) => s.file.startsWith('custom/'))!;
  const slug = w.stickers.resolve(custom.code!)!;
  assert.equal(slug, custom.slug, '按目录里的中文代号精确命中自制表情');
  assert.equal(w.stickers.resolve('叉腰得意'), custom.slug, '按含义关键词也能解析到自制表情');

  // 用回执给的中文代号直接 send_sticker（模拟她从目录抄代号）
  const bubbles: Bubble[] = [];
  const s = await w.tools.execute('send_sticker', { slug: custom.code }, w.ctx(), (b) =>
    bubbles.push(b),
  );
  assert.match(s.text, /会跟着你的话一起发出去/);
  assert.deepEqual(bubbles, [{ type: 'sticker', slug }]);
  // 表情文件真实可读（bridge 发送时走 stickers.bytes）
  assert.ok(w.stickers.bytes(slug).length > 0);
});

test('find_works 也搜得到未登记的同名文件（文件名匹配），keep_work 可补说明；外逃路径被拒绝', async (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  mkdirSync(join(w.sandboxDir, 'art'), { recursive: true });
  writeFileSync(join(w.sandboxDir, 'art', 'starry_sky.png'), Buffer.from(PNG_B64, 'base64'));
  writeFileSync(join(w.sandboxDir, 'art', 'note.txt'), 'hello');

  const found = await w.tools.execute('find_works', { query: 'starry_sky' }, w.ctx(), () => {});
  assert.match(found.text, /art\/starry_sky\.png/);

  const keep = await w.tools.execute(
    'keep_work',
    { path: 'art/starry_sky.png', desc: '星空夜景壁纸', tags: ['星空'] },
    w.ctx(),
    () => {},
  );
  assert.match(keep.text, /记进作品名册了/);

  // 路径穿越拒绝：safePath 抛错后不会把沙箱外文件收进表情库
  const escape = await w.tools.execute(
    'save_sticker',
    { path: '../../outside.png', desc: '不该读到' },
    w.ctx(),
    () => {},
  );
  assert.doesNotMatch(escape.text, /收进你的专属表情包/);
  assert.ok(expandTerms('我想看夕阳猫').length > 0);
});

test('run_command 超时预算传入沙箱内部计时器并明确标出「超时已终止」，turn 取消不误标超时', async (t) => {
  const w = makeWorld({ timeoutMs: 5000 });
  t.after(() => w.cleanup());
  const origRun = w.sandbox.run.bind(w.sandbox);
  let seenBudget: number | undefined;
  w.sandbox.run = async (_cmd, signal, timeoutMs) => {
    seenBudget = timeoutMs;
    if (signal?.aborted)
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: '\n命令被中断。',
        truncated: false,
        durationMs: 5,
        timedOut: false,
      };
    return {
      ok: false,
      code: null,
      stdout: 'partial',
      stderr: '\n命令超时，已被终止。',
      truncated: false,
      durationMs: timeoutMs ?? 0,
      timedOut: true,
    };
  };
  try {
    const out = await w.tools.execute(
      'run_command',
      { command: 'sleep 30', timeoutMs: 5000 },
      w.ctx(),
      () => {},
    );
    assert.equal(seenBudget, 5000);
    assert.match(out.text, /超过 5s 超时已终止/);

    // turn 已取消：工具传入外部 signal 的 aborted 不被误报为「超时已终止」
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await w.tools.execute(
      'run_command',
      { command: 'sleep 30', timeoutMs: 5000 },
      w.ctx({ signal: aborted.signal }),
      () => {},
    );
    assert.doesNotMatch(cancelled.text, /超时已终止/);
  } finally {
    w.sandbox.run = origRun;
  }
});

test('read_history 带关键词可搜到 80 条以前的早期对话（不再截断在前 80 条）', async (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  w.store.appendEvent(PEER, 'received', { text: '我们第一次去看的那场流星雨真漂亮' });
  for (let i = 0; i < 120; i++) w.store.appendEvent(PEER, 'received', { text: `日常闲聊第${i}条` });
  const out = await w.tools.execute('read_history', { keyword: '流星雨' }, w.ctx(), () => {});
  assert.match(out.text, /流星雨真漂亮/);
});

test('端到端：LifeRuntime 用 send_photo 投递图片+caption 顺序正确；beat 干活自动生成「在追的事」', async (t) => {
  const { LifeRuntime } = await import('../src/life/runtime.js');
  const { ModelGateway } = await import('../src/llm/gateway.js');
  const w = makeWorld();
  t.after(() => w.cleanup());
  writeFileSync(join(w.sandboxDir, 'pictures', 'meme.png'), Buffer.from(PNG_B64, 'base64'));
  w.works.upsert('pictures/meme.png', '柴犬偷笑梗图', ['偷笑'], Date.now());

  let round = 0;
  const transport = async () => {
    round++;
    if (round === 1)
      return {
        text: '给你看个以前存的梗图',
        calls: [
          {
            id: 'c1',
            name: 'send_photo',
            arguments: { path: 'pictures/meme.png', caption: '是不是超好笑' },
          },
          { id: 'c2', name: 'web_search', arguments: { query: '天文望远镜入门' } },
        ],
        usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
        finishReason: 'tool_calls',
        truncated: false,
        model: 'm',
        channel: 'primary',
      };
    return {
      text: '',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    };
  };
  // 注意：w.tools 的 web 为 stub，web_search 用空结果即可；round=2 不再调工具直接收尾
  const settingsRoutes = {
    primary: {
      ...w.settings.get().primary,
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'm',
    },
  };
  const gateway = new ModelGateway(
    () => settingsRoutes,
    transport as never,
    {},
    { now: () => Date.now(), sleep: async () => {} },
  );
  const delivered: Bubble[] = [];
  const bridge = {
    doorClosed: false,
    start() {},
    stop: async () => {},
    composing: async () => {},
    send: async (_p: string, b: Bubble) => {
      delivered.push(b);
      return 'sent';
    },
  };
  const runtime = new LifeRuntime({
    store: w.store,
    settings: w.settings,
    gateway: gateway as never,
    prompt: w.prompt,
    tools: w.tools,
    memory: new Recollection(w.store),
    world: new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), w.store, () => 0.5),
    people: { knows: () => false } as unknown as People,
    stickers: w.stickers,
    wall: new Wall(w.store.db, w.dir),
    bridge: bridge as never,
    tieba: { enabled: false } as never,
    dataDir: w.dir,
    log: () => {},
  });
  try {
    await runtime.runTurn(PEER, 'beat');
    await runtime.pumpOutbox();
    // caption 必须真的被投递，而不是在 orderBubbles 里丢掉
    const types = delivered.map((b) => b.type);
    assert.ok(types.includes('image'), `应投出图片，实际 ${JSON.stringify(types)}`);
    assert.ok(
      delivered.some((b) => b.type === 'text' && b.text === '是不是超好笑'),
      `caption 未投递：${JSON.stringify(delivered)}`,
    );
    assert.ok(types.indexOf('image') < delivered.findIndex((b) => b.text === '是不是超好笑'));

    // 「在追的事」由真实做过的领域行为写入，不再是永远空串
    assert.ok(w.store.self().pursuit.length > 0, 'pursuit 应被 noteFocus 自动写入');
  } finally {
    await runtime.stop();
  }
});

test('表情语义重构：口语含义/组合词多信号匹配、静态目录按场景分组、动态心情贴士不污染稳定前缀', (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  const cases: [string, string][] = [
    ['委屈', 'cat002'],
    ['哄我', 'cat055'],
    ['委屈想哭', 'cat002'],
    ['快点哄我', 'cat055'],
    ['想你了', 'cat081'],
    ['生闷气不理人', 'cat040'],
    ['道歉对不起', 'cat053'],
    ['得意，炫耀一下', 'cat010'],
    ['好累想躺平', 'cat013'],
  ];
  for (const [q, expected] of cases)
    assert.equal(w.stickers.resolve(q), expected, `「${q}」应解析到 ${expected}`);
  // 无关词不乱匹配
  assert.equal(w.stickers.resolve('量子力学考试大纲'), undefined);

  const prompt = w.stickers.catalogPrompt();
  assert.ok(prompt.includes('【撒娇贴贴】') && prompt.includes('【委屈示弱】'));
  assert.ok(prompt.includes('哄我（'), '目录展示中文代号而非 cat055');
  assert.ok(!prompt.includes('cat055'), '稳定目录不拿英文 slug 当主键展示');

  const sysBefore = w.prompt.stableSystem();
  w.store.saveMoods(PEER, [
    { kind: 'pout', intensity: 0.8, since: Date.now(), until: Date.now() + 3_600_000 },
  ]);
  assert.equal(w.prompt.stableSystem(), sysBefore, '主情绪变化不改变稳定前缀字节');
  return w.prompt.build(PEER, 'chat').then((b) => {
    const joined = b.messages.map((m) => m.content).join('\n');
    assert.ok(
      joined.includes('【此刻心情搭得上的表情】'),
      '动态资料区注入当前心情搭得上的表情代号',
    );
  });
});

test('心事编号三处同源：提示词编号 1 与 let_go(1)、note 回执编号指向同一条心事', async (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  w.store.addWorry(PEER, { content: '很普通的旧事还没放下' });
  w.store.addWorry(PEER, { content: '当时没敢说出口的话', unsaid: true });
  w.store.addWorry(PEER, { content: '已经到点的约定', dueAt: Date.now() - 10_000 });

  const built = await w.prompt.build(PEER, 'chat');
  const text = built.messages.map((m) => m.content).join('\n');
  const m1 = text.match(/编号1（ID [^\n]+：([^\n]+)/);
  assert.ok(m1 && m1[1]!.includes('已经到点的约定'), `编号1应是到点的约定，实际 ${m1?.[1]}`);
  const released = w.store.releaseWorries(PEER, ['1']);
  assert.equal(released.length, 1);
  assert.equal(
    w.store.worries(PEER)[0]?.content,
    '当时没敢说出口的话',
    '到点的被放下后 unsaid 顶到第 1',
  );
  assert.ok(!w.store.worries(PEER).some((x) => x.content.includes('已经到点的约定')));

  const out = await w.tools.execute(
    'note',
    { content: '刚写的新心事', unsaid: true },
    w.ctx(),
    () => {},
  );
  const top = w.store.worries(PEER)[0];
  assert.ok(
    out.text.includes(`编号 1`) && top?.content === '刚写的新心事',
    `note 回执编号与 worries 同序：${out.text}`,
  );
});

test('外部与边界：web_search freshness 映射 day/week/month 到 Tavily d/w/m；估算含图片视觉 token', async () => {
  const { TavilyWeb, timeRangeParam } = await import('../src/external/web.js');
  assert.equal(timeRangeParam('day'), 'd');
  assert.equal(timeRangeParam('week'), 'w');
  assert.equal(timeRangeParam('month'), 'm');
  assert.equal(timeRangeParam('unknown'), undefined);

  let body: Record<string, unknown> = {};
  const fakeFetch = (async (_url: unknown, init?: { body?: string }) => {
    body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const web = new TavilyWeb(() => 'fake-test-key', fakeFetch);
  await web.search('今天新闻', 'day');
  assert.equal(body.time_range, 'd', '模型传 day 时 Tavily 请求体带 time_range=d');
  await web.search('今天新闻');
  assert.equal(body.time_range, undefined);

  const { estimateTokens } = await import('../src/llm/types.js');
  const withImg = estimateTokens(
    [
      {
        role: 'user',
        content: '看图',
        images: ['data:image/png;base64,aGVsbG8='],
      },
    ],
    [],
  );
  const noImg = estimateTokens([{ role: 'user', content: '看图' }], []);
  assert.ok(withImg > noImg + 1000, '图片 token 计入预算估算');
});

test('周期心事：到点进入 dueWorries 被唤醒处理，rolloverWorry 推进到下一次且一次性心事不受影响', (t) => {
  const w = makeWorld();
  t.after(() => w.cleanup());
  const now = Date.now();
  w.store.addWorry(PEER, {
    content: '每天早上提醒他吃早饭',
    dueAt: now - 60_000,
    recurring: 'day',
  });
  w.store.addWorry(PEER, { content: '一次性的送伞', dueAt: now - 30_000 });
  const due = w.store.dueWorries(PEER);
  assert.equal(due.length, 2);
  const recurring = due.find((x) => x.recurring === 'day')!;
  assert.equal(w.store.rolloverWorry(PEER, recurring.id, 'Asia/Shanghai'), true);
  assert.equal(
    w.store.rolloverWorry(PEER, due.find((x) => !x.recurring)!.id),
    false,
    '一次性心事不滚动',
  );
  const after = w.store.worries(PEER).find((x) => x.recurring === 'day')!;
  assert.ok(after.dueAt! > now + 3_600_000, '周期下一次已推进到未来');
});
