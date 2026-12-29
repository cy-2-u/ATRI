import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { Stickers, MAX_ENABLED_STICKERS } from '../src/media/stickers.js';
import { WorkIndex } from '../src/life/works.js';
import { Wall } from '../src/media/wall.js';
import { Recollection } from '../src/life/memory.js';
import { WorldSim } from '../src/life/world.js';
import { ToolBox, type ToolContext } from '../src/life/tools.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { LifeRuntime } from '../src/life/runtime.js';
import { ModelGateway } from '../src/llm/gateway.js';
import { buildRequestBody } from '../src/llm/http.js';
import { parseInstant, localTime, fromLocal } from '../src/time.js';
import { WebDavBackup, encodeRemotePath } from '../src/life/backup.js';
import { Sandbox } from '../src/external/sandbox.js';
import { WechatBridge } from '../src/external/wechat/bridge.js';
import { WechatError } from '../src/external/wechat/client.js';
import { createServer } from '../src/server/index.js';
import { restore } from '../scripts/restore.js';
import type { Bubble } from '../src/db/store.js';
import type { Tieba } from '../src/external/tieba.js';
import type { People } from '../src/life/people.js';
import type { ImagePainter } from '../src/media/image.js';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:acc:him@im.wechat';
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeEnv(t: test.TestContext, clockRef?: { now: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-audit-'));
  let clock = clockRef?.now ?? Date.UTC(2026, 11, 28, 4, 0, 0);
  const nowFn = () => clock;
  const store = new Store(join(dir, 'atri.db'), nowFn);
  store.ensurePeer(PEER);
  const settings = new Settings(store, '你是亚托莉');
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir, nowFn);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const memory = new Recollection(store, nowFn);
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(sandboxDir, { recursive: true });
  const sandbox = new Sandbox(sandboxDir, {
    enabled: () => true,
    sizeLimitBytes: () => 50 * 1024 * 1024,
    network: () => false,
  });
  const works = new WorkIndex(store);
  const tieba = { enabled: false } as unknown as Tieba;
  const people = { knows: () => false, people: () => [] } as unknown as People;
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
    works,
    sandboxRoot: sandboxDir,
    doorClosed: () => false,
    readMediaDataUri: () => 'data:image/png;base64,AAAA',
    now: nowFn,
  } as ConstructorParameters<typeof PromptBuilder>[0]);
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
    now: nowFn,
  });
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
    peer: PEER,
    turnId: 't-audit',
    vision: true,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: nowFn,
    ...over,
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    store,
    settings,
    stickers,
    wall,
    world,
    sandbox,
    sandboxDir,
    works,
    prompt,
    tools,
    ctx,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('盲区 B1：alive 只校验搜索子集时，绝不误删名册里未搜到的其他作品', (t) => {
  const w = makeEnv(t);
  writeFileSync(join(w.sandboxDir, 'a.png'), 'a');
  mkdirSync(join(w.sandboxDir, 'art'), { recursive: true });
  writeFileSync(join(w.sandboxDir, 'art', 'b.png'), 'b');
  w.works.upsert('a.png', '猫咪夕阳', ['猫'], 1);
  w.works.upsert('art/b.png', '星空壁纸', ['星空'], 2);
  // 删掉 art/b.png，然后只搜「猫」拿到子集 [a.png]
  rmSync(join(w.sandboxDir, 'art', 'b.png'));
  // 显式传「只命中 a.png」的子集（避开单字停用词后 search 空词走最近排序的不确定性）
  const subset = [w.works.list().find((x) => x.path === 'a.png')!];
  const alive = w.works.alive(w.sandboxDir, subset);
  assert.equal(alive.length, 1);
  assert.equal(w.works.list().length, 2, '子集校验全活时名册总数不变');

  // 如果这次子集里含已死项 art/b.png，存活项 a.png 和「只搜猫没搜到的无关项」都必须保留
  w.works.upsert('art/b.png', '星空壁纸', ['星空'], 3);
  w.works.upsert('c.txt', '无关代码草稿', [], 4);
  const mixed = w.works.alive(w.sandboxDir, [
    w.works.list().find((x) => x.path === 'art/b.png')!,
    w.works.list().find((x) => x.path === 'a.png')!,
  ]);
  assert.deepEqual(
    mixed.map((x) => x.path),
    ['a.png'],
  );
  assert.deepEqual(
    w.works
      .list()
      .map((x) => x.path)
      .sort(),
    ['a.png', 'c.txt'],
    '只有确认死亡的 art/b.png 被剔除，无关作品 c.txt 绝不能被覆盖清空',
  );
});

test('盲区 B2：Stickers.add 对非字符串 slug/tags/code 一律拒绝；毒化 settings 不拖垮整个表情目录', (t) => {
  const w = makeEnv(t);
  assert.throws(
    () =>
      w.stickers.add({
        slug: undefined as unknown as string,
        description: '无slug',
        tags: [],
        base64: PNG_B64,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      w.stickers.add({
        slug: 'ok_slug',
        description: '无tags',
        tags: undefined as unknown as string[],
        base64: PNG_B64,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      w.stickers.add({
        slug: 'bad_code',
        description: '错code',
        tags: [],
        code: 123 as unknown as string,
        base64: PNG_B64,
      }),
    TypeError,
  );
  // 模拟数据库已被历史脏数据写入缺 slug / tags 非数组的条目：list 与 stableSystem 不崩
  w.store.setSetting('stickers:custom', [
    { description: '缺slug的脏记录', tags: [], file: 'custom/x.png' },
    { slug: 42, description: '数字slug', tags: null, file: 'custom/y.png' },
    { slug: 'good_1', description: '正常自定义', tags: ['好'], file: 'custom/good.png' },
  ]);
  const all = w.stickers.list(true);
  assert.deepEqual(
    all.filter((s) => s.file.startsWith('custom/')).map((s) => s.slug),
    ['good_1'],
  );
  assert.ok(w.stickers.catalogPrompt().length > 0);
  assert.doesNotThrow(() => w.prompt.stableSystem());

  assert.ok(all.length >= 32);
  void MAX_ENABLED_STICKERS;
});

test('盲区 B3：Settings.public 不含 webSearchKey 明文，构造器使用传入 env 而非全局 process.env', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atri-settings-'));
  const s = new Store(join(dir, 'atri.db'));
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.setSetting('config', { webSearchKey: 'tvly-super-secret-search-key' });
  const settings = new Settings(s, '人设', {
    ATRI_PRIMARY_URL: 'https://env-primary.example/v1',
    ATRI_PRIMARY_KEY: 'env-key',
  });
  assert.equal(settings.get().primary.baseUrl, 'https://env-primary.example/v1');
  assert.equal(settings.get().primary.apiKey, 'env-key');
  const pub = settings.public();
  assert.equal('webSearchKey' in pub, false, 'public() 绝不能回传明文 webSearchKey');
  assert.equal(pub.hasWebSearchKey, true);
  assert.ok(!JSON.stringify(pub).includes('tvly-super-secret-search-key'));
  assert.throws(() => settings.update({ webdav: { url: 'ftp://bad.example' } }), TypeError);
  assert.throws(
    () => settings.update({ webdav: { url: 'http://user:{{SECRET_w5drivw5}}@bad.example' } }),
    TypeError,
  );
  settings.update({ webdav: { url: 'https://dav.example.com/remote.php/dav/files/me/' } });
  assert.equal(settings.get().webdav?.url, 'https://dav.example.com/remote.php/dav/files/me');
});

test('盲区 B9：parseInstant 拒绝 25:30、18:75、2026-02-30、尾随杂质与滚动时区串', () => {
  const tz = 'Asia/Shanghai';
  const now = fromLocal({ year: 2026, month: 12, day: 28, hour: 10, minute: 0, second: 0 }, tz);
  for (const bad of [
    '25:30',
    '18:75',
    '24:00',
    '21:30 后',
    '明天 25:00',
    '2026-02-30 10:00',
    '2026-13-01 10:00',
    '2026-12-28T25:00:00+08:00',
    '2026-02-30T10:00:00Z',
    'abcd',
    '12345',
  ])
    assert.equal(parseInstant(bad, tz, now), undefined, `「${bad}」应判非法而非静默滚动`);

  const tomorrow8 = parseInstant('明天 08:00', tz, now)!;
  const lt = localTime(tomorrow8, tz);
  assert.deepEqual([lt.year, lt.month, lt.day, lt.hour, lt.minute], [2026, 12, 29, 8, 0]);
  // 纯 YYYY-MM-DD 按本地零点解释
  const pureDate = parseInstant('2026-12-30', tz, now)!;
  assert.equal(localTime(pureDate, tz).hour, 0);
  assert.equal(localTime(pureDate, tz).day, 30);
});

test('盲区 B4：并行工具回执含图片时，OpenAI/Responses 请求体先排完所有 tool/function_call_output 再附图片', () => {
  const messages = [
    { role: 'user' as const, content: '看这两张图' },
    {
      role: 'assistant' as const,
      content: '',
      calls: [
        { id: 'call_1', name: 'open_a', arguments: {} },
        { id: 'call_2', name: 'open_b', arguments: {} },
      ],
    },
    {
      role: 'tool' as const,
      callId: 'call_1',
      name: 'open_a',
      content: '文1',
      images: ['data:image/png;base64,AAA'],
    },
    {
      role: 'tool' as const,
      callId: 'call_2',
      name: 'open_b',
      content: '文2',
      images: ['data:image/png;base64,BBB'],
    },
  ];
  const ep = {
    format: 'openai' as const,
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    vision: true,
    timeoutMs: 30000,
    maxTokens: 1024,
    inputTokens: 128000,
    temperature: 1,
  };
  const oa = buildRequestBody(ep, messages, [], 1024, {}, false).messages as Record<
    string,
    unknown
  >[];
  assert.deepEqual(
    oa.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user'],
    'OpenAI 消息序列中两个 tool 必须紧相邻，不能被 user 图片消息隔开',
  );
  assert.equal(oa[2]?.tool_call_id, 'call_1');
  assert.equal(oa[3]?.tool_call_id, 'call_2');

  const resp = buildRequestBody(
    { ...ep, format: 'responses' as const },
    messages,
    [],
    1024,
    {},
    false,
  ).input as Record<string, unknown>[];
  assert.deepEqual(
    resp.map((m) => m.type ?? m.role),
    [
      'user',
      'function_call',
      'function_call',
      'function_call_output',
      'function_call_output',
      'user',
    ],
  );
});

test('盲区 B5+B7：beat 拍真正推进 world.step；beat 与已回复的 chat 不再反复塞同一张旧图', async (t) => {
  const w = makeEnv(t);
  // 写入一张带图 received（LifeRuntime 正常会把 bridge.readMedia 挂到 prompt.readMediaDataUri）
  w.prompt.readMediaDataUri = () => 'data:image/png;base64,AAAA';
  w.store.receive(
    PEER,
    'img-msg-1',
    JSON.stringify({ text: '看这张图', media: [{ path: 'media/x.png', mime: 'image/png' }] }),
    w.store.self().lastReceivedAt + 1,
  );
  const chatBuilt = await w.prompt.build(PEER, 'chat');
  assert.equal(chatBuilt.messages.at(-1)?.images?.length, 1, 'chat 拍未回复的新图要带视觉');

  // 她回复之后（said 成为最后一条对话），再开 chat 也不该重复塞旧图
  w.store.appendEvent(PEER, 'said', { type: 'text', text: '看到啦' });
  const afterSaid = await w.prompt.build(PEER, 'chat');
  assert.equal(afterSaid.messages.at(-1)?.images?.length ?? 0, 0, '已回复的旧图不应反复塞');

  const beatBuilt = await w.prompt.build(PEER, 'beat');
  assert.equal(beatBuilt.messages.at(-1)?.images?.length ?? 0, 0, 'beat 拍绝不塞旧图');

  // beat 调用 runTurn 时真实触发 world.step（今天事件或状态落库）
  let stepCalled = 0;
  const fakeWorld = {
    step: (now: number, tz: string) => {
      stepCalled++;
      w.world.step(now, tz);
    },
    block: () => w.world.block(Date.now(), 'Asia/Shanghai'),
    presence: () => w.world.presence(Date.now(), 'Asia/Shanghai'),
    diaryEvents: () => w.world.diaryEvents(Date.now(), 'Asia/Shanghai'),
    inClassAt: () => false,
    forums: () => [],
  };
  const gw = new ModelGateway(
    () => ({ primary: w.settings.get().primary }),
    async () => ({
      text: '今天天气不错。',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
    {},
    { sleep: async () => {} },
  );
  const rt = new LifeRuntime({
    store: w.store,
    settings: w.settings,
    gateway: gw,
    prompt: new PromptBuilder({
      ...(w.prompt as unknown as { d: Record<string, unknown> }).d,
      world: fakeWorld,
    } as never),
    tools: w.tools,
    memory: new Recollection(w.store),
    world: fakeWorld as never,
    people: { knows: () => false } as unknown as People,
    stickers: w.stickers,
    wall: w.wall,
    bridge: {
      doorClosed: false,
      composing: async () => {},
      send: async () => 'sent',
      stop: async () => {},
    } as never,
    tieba: { enabled: false } as never,
    dataDir: w.dir,
    sleep: async () => {},
  });
  await rt.runTurn(PEER, 'beat');
  assert.equal(stepCalled, 1, 'beat 拍必须调用 world.step 一次');
  assert.ok(w.store.setting('world:state', undefined), 'world:state 应已推进落库');
  await rt.stop();
});

test('盲区 B6：bridge 收到 ret -14 返回 DOOR_CLOSED；pumpOutboxSerial 当前条+剩余条全部转 unsaid 不丢话', async (t) => {
  const w = makeEnv(t);
  const address = 'him@im.wechat';
  w.store.setSetting('wechat:session', {
    account: 'acc',
    token: 'dummy',
    baseUrl: 'https://ilinkai.weixin.qq.com',
  });
  w.store.setSetting('wechat:contacts:acc', [{ address, context: 'ctx-token', approved: true }]);
  const fakeClient = {
    sendText: async () => {
      throw new WechatError('微信接口拒绝请求（ret -14）', false, true, -14);
    },
    sendImage: async () => {},
    typing: async () => {},
  };
  const bridge = new WechatBridge(w.store, () => {}, {
    stickers: w.stickers,
    dataDir: w.dir,
    newClient: () => fakeClient as never,
  });
  assert.equal(bridge.doorClosed, false);
  const r = await bridge.send(PEER, { type: 'text', text: '第一句被 -14 拒了' });
  assert.deepEqual(r, ['failed', 'DOOR_CLOSED']);
  assert.equal(bridge.doorClosed, true, 'ret -14 后 bridge 门应已关闭');

  // 用真实 bridge 跑 pumpOutbox：当前条转 unsaid、后续条转 unsaid、没有任何一条进 said
  const sentAttempted: Bubble[] = [];
  const bridgeWrap = Object.create(bridge) as WechatBridge;
  bridgeWrap.send = async (_p: string, b: Bubble) => {
    sentAttempted.push(b);
    return bridge.send(_p, b);
  };
  w.store.enqueueBubbles(PEER, 't-door', [
    { type: 'text', text: '第一句被 -14 拒了' },
    { type: 'text', text: '第二句也不能丢' },
  ]);
  // 重开一次门模拟「发送前门显示开着，发到第一条才收到 -14」
  (bridge as unknown as { doorClosedAt: number }).doorClosedAt = 0;
  // 上面的 bridge.send 第一次测试已关门，重设实例内部值
  Object.defineProperty(bridgeWrap, 'doorClosed', {
    get: () => (bridge as unknown as { doorClosedAt: number }).doorClosedAt > 0,
  });

  const gw = new ModelGateway(
    () => ({ primary: w.settings.get().primary }),
    async () => {
      throw new Error('no llm');
    },
  );
  const rt = new LifeRuntime({
    store: w.store,
    settings: w.settings,
    gateway: gw,
    prompt: w.prompt,
    tools: w.tools,
    memory: new Recollection(w.store),
    world: w.world,
    people: { knows: () => false } as unknown as People,
    stickers: w.stickers,
    wall: w.wall,
    bridge: bridgeWrap,
    tieba: { enabled: false } as never,
    dataDir: w.dir,
    sleep: async () => {},
  });
  await rt.pumpOutbox();
  assert.deepEqual(
    sentAttempted.map((b) => b.text),
    ['第一句被 -14 拒了'],
    '门关后绝不继续硬撞第二条',
  );
  assert.equal(w.store.pendingOutbox(PEER).length, 0);
  assert.equal(w.store.events(PEER, ['said'], 10).length, 0);
  const unsaid = w.store
    .worries(PEER)
    .filter((x) => x.unsaid)
    .map((x) => x.content);
  assert.ok(unsaid.some((c) => c.includes('第一句被 -14')));
  assert.ok(unsaid.some((c) => c.includes('第二句也不能丢')));
  await rt.stop();
});

test('盲区 B8a：wall.seenValue 遇到坏 JSON 归零不抛；read_wall 支持短 id 且 from:her 不清未看他便签', async (t) => {
  const w = makeEnv(t);
  const hisNote = await w.wall.post('him', '他的新便签 ABC');
  const herNote = await w.wall.post('her', '她的便签 XYZ');
  w.store.setSetting('wall:seen', '!!!not-json');
  assert.doesNotThrow(() => w.wall.unseenByHer());
  assert.equal(w.wall.unseenByHer().count, 1, '坏 seen 记录按 0 处理，他的便签仍是未看');

  // 只翻她的便签：不能把「他新发的便签」标成已看
  await w.tools.execute('read_wall', { from: 'her' }, w.ctx(), () => {});
  assert.equal(w.wall.unseenByHer().count, 1, 'from:her 只看她自己的便签，不应推进他的未看游标');

  // 带 6 位短 id 查看单条细节
  const one = await w.tools.execute('read_wall', { id: hisNote.id.slice(0, 6) }, w.ctx(), () => {});
  assert.match(one.text, /他的新便签 ABC/);
  assert.ok(!one.text.includes('她的便签 XYZ'), '指定 id 时只返回该条');
  const missing = await w.tools.execute('read_wall', { id: 'zzzzzz99' }, w.ctx(), () => {});
  assert.match(missing.text, /没找到/);
  assert.ok(herNote.id !== hisNote.id);
});

test('盲区 B8b：note 拒绝非法时间/超大 inMinutes 不落脏库；周期 note 无时间自动补下一次触发点；心事关闭后不复活', async (t) => {
  const w = makeEnv(t);
  const r1 = await w.tools.execute('note', { content: '坏时刻', at: '25:30' }, w.ctx(), () => {});
  assert.match(r1.text, /没看懂这个时间/);
  const r2 = await w.tools.execute(
    'note',
    { content: '负数分钟', inMinutes: -30 },
    w.ctx(),
    () => {},
  );
  assert.match(r2.text, /inMinutes/);
  const r3 = await w.tools.execute(
    'note',
    { content: '无穷分钟', inMinutes: 1e300 },
    w.ctx(),
    () => {},
  );
  assert.match(r3.text, /inMinutes/);
  assert.equal(w.store.worries(PEER).length, 0, '非法时间不得写进数据库再报失败');

  const r4 = await w.tools.execute(
    'note',
    { content: '每天喝水', recurring: 'day' },
    w.ctx(),
    () => {},
  );
  assert.match(r4.text, /之后按周期重复/);
  const wlist = w.store.worries(PEER);
  assert.equal(wlist.length, 1);
  assert.ok(wlist[0]!.dueAt! > w.ctx().now() && Number.isFinite(wlist[0]!.dueAt));

  // 连续了结超过 1600 条心事 + 推进 3 小时 + 新增 20 条：已了结的绝不因 settled 截断而复活
  for (let i = 0; i < 1600; i++) {
    const id = w.store.addWorry(PEER, { content: `旧事${i}` });
    w.store.settleWorries(PEER, [id]);
  }
  w.advance(3 * 3_600_000);
  assert.equal(
    w.store.worries(PEER).filter((x) => x.content.startsWith('旧事')).length,
    0,
    '超过 1500 条截断阈值后，早期了结的心事绝不能复活',
  );
});

test('盲区 B10+remapPeers：中文/Windows 路径清理作品名册；管理端 API 删除同步清册；remapPeers 不留旧 peer 孤儿', async (t) => {
  const w = makeEnv(t);
  mkdirSync(join(w.sandboxDir, '作品'), { recursive: true });
  writeFileSync(join(w.sandboxDir, '作品', '画.png'), 'x');
  w.works.upsert('作品/画.png', '画', [], 1);
  w.works.upsert('作品/副.png', '副', [], 2);
  // 删除单文件（沙箱返回值用正斜杠匹配）
  await w.tools.execute('delete_file', { path: '作品/画.png' }, w.ctx(), () => {});
  assert.equal(
    w.works.list().some((x) => x.path === '作品/画.png'),
    false,
  );

  // remapPeers 冲突与新 peer 已存在情况：旧 peer 彻底从 peers() 消失
  const oldPeer = PEER;
  const newPeer = 'wechat:newAcc:him@im.wechat';
  w.store.ensurePeer(newPeer);
  w.store.setSetting(`notes:${oldPeer}`, 'old-notes');
  w.store.setSetting(`notes:${newPeer}`, 'new-notes-already');
  w.store.remapPeers('acc', 'newAcc');
  assert.ok(!w.store.peers().includes(oldPeer), 'remapPeers 后旧 peer 不能残留在 kernel_peers');
  assert.equal(
    w.store.setting(`notes:${newPeer}`, ''),
    'new-notes-already',
    '新 peer 已有设置不被覆盖',
  );
  assert.equal(
    w.store.setting<string | undefined>(`notes:${oldPeer}`, undefined),
    undefined,
    '旧 peer 孤儿 settings 被清理',
  );
});

test('盲区 B11：WebDAV 备份用 VACUUM INTO 一致快照（不写主库 wal 拼合）且子目录 URL 编码；restore 跳过 0 字节 wal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atri-wdav-'));
  const s = new Store(join(dir, 'atri.db'));
  s.setSetting('k1', 'value1');
  // 留一个中文目录+空格文件在 custom 外触发编码（custom 也在 runOnce 里逐文件 PUT）
  mkdirSync(join(dir, 'custom'), { recursive: true });
  writeFileSync(join(dir, 'custom', '表情 #1.png'), Buffer.from(PNG_B64, 'base64'));
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(join(sandboxDir, '子目录 a'), { recursive: true });
  writeFileSync(join(sandboxDir, '子目录 a', '笔记 #1.txt'), 'hello');

  const puts: { url: string; bytes: Buffer }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const u = String(url);
    if (method === 'PUT')
      puts.push({
        url: u,
        bytes: Buffer.from((init?.body as Uint8Array) ?? Buffer.alloc(0)),
      });
    if (method === 'PROPFIND') return new Response('<xml></xml>', { status: 207 });
    if (method === 'GET') return new Response('not json', { status: 404 });
    return new Response('', { status: method === 'MKCOL' ? 201 : 200 });
  }) as typeof fetch;
  t.after(async () => {
    globalThis.fetch = origFetch;
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const backup = new WebDavBackup(
    dir,
    () => ({ url: 'https://dav.example.com/base', user: 'u', password: 'p' }),
    () => 'Asia/Shanghai',
    () => {},
    sandboxDir,
  );
  await backup.run(Date.now(), '2026-12-28');
  assert.ok(
    puts.some((p) => p.url.endsWith('/atri.db.gz')),
    '必须上传一致性数据库快照 atri.db.gz',
  );
  assert.ok(!puts.some((p) => p.url.endsWith('/atri.db-wal.gz')), '绝不再上传实时 wal 拼合');
  const customPut = puts.find((p) => p.url.includes('/custom/'));
  assert.ok(
    customPut?.url.endsWith('/custom/%E8%A1%A8%E6%83%85%20%231.png'),
    `中文与#文件名需编码：${customPut?.url}`,
  );
  assert.ok(
    puts.some((p) =>
      p.url.includes('/sandbox/%E5%AD%90%E7%9B%AE%E5%BD%95%20a/%E7%AC%94%E8%AE%B0%20%231.txt'),
    ),
  );
  assert.equal(
    encodeRemotePath('子目录 a/笔记 #1.txt'),
    '%E5%AD%90%E7%9B%AE%E5%BD%95%20a/%E7%AC%94%E8%AE%B0%20%231.txt',
  );

  // 用上传的 atri.db.gz + 一个 0 字节 wal 验证 restore 不写出空 wal 导致 SQLite 恢复异常
  const dbGz = puts.find((p) => p.url.endsWith('/atri.db.gz'))!.bytes;
  const localBak = join(dir, 'restored-src');
  mkdirSync(localBak);
  writeFileSync(join(localBak, 'atri.db.gz'), dbGz);
  writeFileSync(join(localBak, 'atri.db-wal.gz'), Buffer.from('not-gzip-bad-wal'));
  const dst = join(dir, 'restore-dst');
  restore(localBak, dst, join(dst, 'sandbox'));
  assert.ok(!existsSync(join(dst, 'atri.db-wal')), '0 字节 wal 不应写回');
  const check = new DatabaseSync(join(dst, 'atri.db'));
  const row = check.prepare("SELECT value FROM kernel_settings WHERE key='k1'").get() as {
    value: string;
  };
  check.close();
  assert.equal(JSON.parse(row.value), 'value1');

  // 临时快照文件已清理
  const { readdirSync } = await import('node:fs');
  assert.equal(readdirSync(tmpdir()).filter((n) => n.startsWith('atri-webdav-snap-')).length, 0);
  assert.equal(gunzipSync(dbGz).length > 0, true);
});

test('盲区 B12：重复 eventKey 的 receive 返回 false 时不再触发额外唤醒或副作用', (t) => {
  const w = makeEnv(t);
  const first = w.store.receive(PEER, 'dup-key', '你好', 1_800_000_000_000);
  const second = w.store.receive(PEER, 'dup-key', '重复投递', 1_800_000_100_000);
  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(w.store.events(PEER, ['received'], 10).length, 1);
});

test('沙箱路径正斜杠：read/list/delete 在 Windows 也返回正斜杠相对路径', async (t) => {
  const w = makeEnv(t);
  mkdirSync(join(w.sandboxDir, 'dir1'), { recursive: true });
  writeFileSync(join(w.sandboxDir, 'dir1', 'a.txt'), 'hi');
  assert.equal((await w.sandbox.read('dir1\\a.txt')).path, 'dir1/a.txt');
  assert.equal((await w.sandbox.list('dir1')).path, 'dir1');
  assert.equal((await w.sandbox.delete('dir1\\a.txt')).path, 'dir1/a.txt');
});

test('管理端 API：DELETE 沙箱文件同步清理作品名册（递归参数支持目录）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atri-srv-w-'));
  const store = new Store(join(dir, 'atri.db'));
  store.setSetting('config', {
    primary: {
      format: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm1',
      vision: true,
      timeoutMs: 45000,
      maxTokens: 8192,
      inputTokens: 256000,
    },
  });
  const settings = new Settings(store, '人设');
  const gateway = new ModelGateway(
    () => settings.routes(),
    async () => {
      throw new Error('offline');
    },
  );
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(join(sandboxDir, 'pkg'), { recursive: true });
  writeFileSync(join(sandboxDir, 'pkg', 'a.png'), Buffer.from(PNG_B64, 'base64'));
  const sandbox = new Sandbox(sandboxDir, {
    enabled: () => true,
    sizeLimitBytes: () => 1e7,
    network: () => false,
  });
  const works = new WorkIndex(store);
  works.upsert('pkg/a.png', '要删的画', [], 1);
  works.upsert('pkg/b.png', '同目录另一张', [], 2);
  const app = createServer({
    store,
    settings,
    gateway,
    bridge: { status: () => ({}), contacts: () => [], doorClosed: false } as never,
    stickers,
    sandbox,
    wall,
    world,
    runtime: { notifyScheduled() {} } as never,
    works,
    password: 'pw-1234567890',
    root: ROOT,
    dataDir: dir,
    staticRoot: join(ROOT, 'public'),
    onError: () => {},
  });
  t.after(async () => {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'pw-1234567890' },
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const res = await app.inject({
    method: 'POST',
    url: '/api/sandbox/delete',
    headers: { cookie, origin: 'http://localhost:3000', host: 'localhost:3000' },
    payload: { path: 'pkg', recursive: true },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(works.list().length, 0, '通过管理端 API 删除目录时作品名册也同步清理');
});

test('调度：一次性到点事项处理成功后自动了结不再每 2 小时重催；周期事项处理成功后滚动下一期', async (t) => {
  const clockRef = { now: Date.UTC(2026, 11, 28, 4, 0, 0) };
  const w = makeEnv(t, clockRef);
  w.store.addWorry(PEER, { content: '一次性买酱油', dueAt: clockRef.now - 1000 });
  w.store.addWorry(PEER, { content: '周期晨间问候', dueAt: clockRef.now - 500, recurring: 'day' });
  w.store.setJob(PEER, 'worry', clockRef.now - 100);
  const gw = new ModelGateway(
    () => ({ primary: w.settings.get().primary }),
    async () => ({
      text: '好，酱油这事记下了，明早再问候他。',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: 'm',
      channel: 'primary',
    }),
    {},
    { sleep: async () => {}, now: () => clockRef.now },
  );
  const bridge = {
    doorClosed: false,
    composing: async () => {},
    send: async () => 'sent',
    stop: async () => {},
  };
  const rt = new LifeRuntime({
    store: w.store,
    settings: w.settings,
    gateway: gw,
    prompt: w.prompt,
    tools: w.tools,
    memory: new Recollection(w.store),
    world: w.world,
    people: { knows: () => false } as unknown as People,
    stickers: w.stickers,
    wall: w.wall,
    bridge: bridge as never,
    tieba: { enabled: false } as never,
    dataDir: w.dir,
    now: () => clockRef.now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await rt.tick();
    const left = w.store.worries(PEER);
    assert.equal(
      left.some((x) => x.content === '一次性买酱油'),
      false,
      '一次性到点事项处理成功后必须了结',
    );
    const rec = left.find((x) => x.content === '周期晨间问候');
    assert.ok(rec && rec.dueAt! > clockRef.now + 3_600_000, '周期事项滚动到未来下一期');
  } finally {
    await rt.stop();
  }
});
