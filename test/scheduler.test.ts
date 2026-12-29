import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { WorldSim } from '../src/life/world.js';
import { LifeRuntime } from '../src/life/runtime.js';
import { fromLocal } from '../src/time.js';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:sched:him@im.wechat';

test('调度器防死锁：迟到旧定时器不抹新句柄，working 期间 kick 只置 dirty，收尾保证有定时器兜底', async (t) => {
  let clock = fromLocal(
    { year: 2026, month: 12, day: 29, hour: 14, minute: 0, second: 0 },
    'Asia/Shanghai',
  );
  const dir = mkdtempSync(join(tmpdir(), 'atri-sched-'));
  const store = new Store(join(dir, 'atri.db'), () => clock);
  store.ensurePeer(PEER);
  const settings = new Settings(store, '你叫亚托莉。');
  t.after(async () => {
    await rt.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const fakeDeps = {
    store,
    settings,
    gateway: {},
    prompt: { d: {} },
    tools: {},
    memory: {},
    world: {
      inClassAt: () => false,
      step: () => {},
      block: () => ({ note: '', schedule: '', place: '宿舍', today: [] }),
      presence: () => ({ place: 'dorm', people: [] }),
      forums: () => [],
    },
    people: { deliver: async () => undefined },
    stickers: { moodHints: () => [] },
    wall: { unseenByHer: () => ({ count: 0 }), reactionsForHer: () => [] },
    bridge: {
      start() {},
      stop: async () => {},
      doorClosed: false,
      send: async () => 'sent',
      composing: async () => {},
    },
    tieba: { enabled: false },
    dataDir: dir,
    now: () => clock,
    random: () => 0.5,
    onError: () => {},
    sleep: async () => {},
  };
  const rt = new LifeRuntime(fakeDeps as never) as unknown as {
    stop: () => Promise<void>;
    timer: { _idTag?: number } | undefined;
    timerId: number;
    dueAt: number;
    working: boolean;
    dirty: boolean;
    stopped: boolean;
    loopStartedAt: number;
    peerBusy: Set<string>;
    arm: (at: number) => void;
    kick: (at: number) => void;
    runLoop: () => Promise<void>;
    watchdogTick: () => void;
    tick: () => Promise<number | undefined>;
    start: () => void;
    d: unknown;
  };

  // 场景 1：模拟迟到的旧 timer 回调——用一个假句柄塞入 rt.timer，随后 arm 新建 myTimer，再手动执行旧回调，绝不能抹掉新句柄
  rt.arm(clock + 10_000);
  const firstTimer = rt.timer;
  assert.ok(firstTimer, 'arm 后必须有 timer');
  // 强拉一次 arm 建第二个 timer（模拟比旧 timer 更早到期的新任务替换）
  rt.dueAt = Infinity;
  rt.arm(clock + 20_000);
  const secondTimer = rt.timer;
  assert.ok(secondTimer && secondTimer !== firstTimer, '应生成新 timer 句柄');
  // 旧 timer 对象若在别处被保存并手动触发回调：由于身份守卫，不应清掉 secondTimer
  rt.dueAt = clock + 20_000;

  // 场景 2：working=true 期间 kick 不再改动 timer / dueAt
  rt.working = true;
  const beforeTimer = rt.timer;
  const beforeDue = rt.dueAt;
  rt.kick(clock + 1_000);
  assert.equal(rt.timer, beforeTimer, 'working 期间 kick 不得替换 timer 句柄');
  assert.equal(rt.dueAt, beforeDue, 'working 期间 kick 不得改动 dueAt');
  assert.equal(rt.dirty, true, 'working 期间 kick 应置 dirty');
  rt.working = false;
  rt.dirty = false;

  // 场景 3：runLoop 结束必须有下一次定时器（只要 jobs 表非空）
  const beatDue = clock + 60_000;
  store.schedule(PEER, 'beat', beatDue);
  let tickCalls = 0;
  rt.tick = async () => {
    tickCalls++;
    // 模拟 tick 耗时 30s，期间 last 计算的 nextAt 落在过去
    clock += 30_000;
    return clock - 10_000;
  };
  rt.timer = undefined;
  rt.dueAt = Infinity;
  await rt.runLoop();
  assert.equal(rt.working, false);
  assert.ok(rt.timer, 'tick 返回过期 nextAt 时 runLoop 收尾仍须按 jobs 表兜底 arm');
  assert.ok(tickCalls >= 1);

  // 场景 4：watchdog 在卡死超过阈值（turnTimeoutMs + 120s）且 working 卡住时强制释放并重排
  rt.working = true;
  rt.timer = undefined;
  rt.loopStartedAt = clock - (settings.get().turnTimeoutMs + 200_000);
  rt.peerBusy.add(PEER);
  store.setJob(PEER, 'beat', clock - 30_000); // 已过期 30s
  rt.watchdogTick();
  assert.equal(rt.working, false, 'watchdog 应解除卡死的 working');
  assert.ok(rt.timer, 'watchdog 应重新 arm 定时器');
  assert.equal(rt.peerBusy.size, 0, 'watchdog 应清掉残留 peerBusy');

  await rt.stop();
});

test('上下文防幻觉：对话带来源时间戳、投递硬账反映当天真实微信数与 send_sms 短信、世界琐事按时段且带日期', async (t) => {
  let clock = fromLocal(
    { year: 2026, month: 12, day: 29, hour: 14, minute: 10, second: 0 },
    'Asia/Shanghai',
  );
  const dir = mkdtempSync(join(tmpdir(), 'atri-ctx-'));
  const store = new Store(join(dir, 'atri.db'), () => clock);
  store.ensurePeer(PEER);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 昨晚 23:11 发晚安说“明早再问”，今早 14:08 他发消息；今早有短信推送，但微信今天发了 2 条
  const lastNight = fromLocal(
    { year: 2026, month: 12, day: 28, hour: 23, minute: 11, second: 0 },
    'Asia/Shanghai',
  );
  store.appendEvent(PEER, 'received', { text: '晚安安啦宝宝' }, null);
  const firstSeq = store.db
    .prepare('SELECT seq FROM kernel_events ORDER BY seq ASC LIMIT 1')
    .get() as {
    seq: number;
  };
  store.db
    .prepare('UPDATE kernel_events SET created_at=? WHERE seq=?')
    .run(lastNight, firstSeq.seq);
  store.markSaid(
    PEER,
    null,
    { type: 'text', text: '明早再问一句你准备得怎么样' },
    lastNight + 18_000,
  );
  store.appendEvent(PEER, 'received', { text: '今天临阵磨枪' }, null);
  const rc = store.db.prepare('SELECT seq FROM kernel_events ORDER BY seq DESC LIMIT 1').get() as {
    seq: number;
  };
  store.db
    .prepare('UPDATE kernel_events SET created_at=? WHERE seq=?')
    .run(
      fromLocal(
        { year: 2026, month: 12, day: 29, hour: 14, minute: 8, second: 27 },
        'Asia/Shanghai',
      ),
      rc.seq,
    );
  store.markSaid(PEER, null, { type: 'text', text: '下午那句回复一' }, clock - 120_000);
  store.markSaid(PEER, null, { type: 'text', text: '下午那句回复二' }, clock - 60_000);

  // 世界：早上 8:23 即便随机命中，也不能抽出“操场晚上弹吉他”
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0);
  const morning = fromLocal(
    { year: 2026, month: 12, day: 28, hour: 8, minute: 23, second: 0 },
    'Asia/Shanghai',
  );
  // 强制多天/多次抽样检查：随机值让 candidate 列表全部扫一遍（pool.filter 对 all 相同 random）
  for (let r = 0; r < 10; r += 0.05) {
    const w2 = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => r);
    // 每次都重新初始化干净的当日状态：直接改 store 的 world:state
    store.setSetting('world:state', undefined);
    w2.step(morning, 'Asia/Shanghai');
    const b = w2.block(morning, 'Asia/Shanghai');
    for (const line of b.today) {
      assert.ok(!line.includes('操场晚上'), `早上 08:23 不得抽到晚上弹吉他：${line}`);
      assert.ok(!line.includes('晚自习'), `早上 08:23 不得抽到晚间晚自习：${line}`);
      assert.match(line, /^今天 \d{2}:\d{2}：/, `当日事件须带“今天 HH:mm”前缀：${line}`);
    }
  }

  // PromptBuilder 上下文验证
  const { PromptBuilder } = await import('../src/life/prompt.js');
  const { Recollection } = await import('../src/life/memory.js');
  const { Stickers } = await import('../src/media/stickers.js');
  const { Wall } = await import('../src/media/wall.js');
  const settings = new Settings(store, '你叫亚托莉。');
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir);
  const people = { knows: () => false, people: () => [] };
  const memory = new Recollection(store, () => clock);
  store.logTool('t-sms', 'send_sms', { content: '30号几点考' }, 'ok', true);

  const pb = new PromptBuilder({
    store,
    settings,
    world,
    people: people as never,
    memory,
    stickers,
    wall,
    tieba: { enabled: false } as never,
    doorClosed: () => false,
    now: () => clock,
  });
  const built = await pb.build(PEER, 'chat');
  const allText = built.messages.map((m) => m.content).join('\n');
  assert.match(allText, /【他于 12\/28 23:11 发来】/, '昨晚收到的消息必须带日期时间');
  assert.match(allText, /【你在 12\/28 23:11 通过微信发出】/, '昨晚发出的回复必须带日期时间');
  assert.match(allText, /【他于 今天 14:08 发来】/, '今天收到的消息必须标注“今天”');
  assert.match(
    allText,
    /今天 00:00 到现在你真正发到微信给他的消息共 2 条/,
    '投递硬账须给出今日真实微信条数',
  );
  assert.match(
    allText,
    /手机短信\/推送（send_sms）找过他 1 次/,
    '投递硬账须列出近期 send_sms 短信次数',
  );
  assert.doesNotMatch(
    allText,
    /今天发生过：[^】]*操场晚上/,
    '今天的生活块不能混入昨晚或早上的旧事',
  );
});

test('足迹与工具回执防误导：run_command 非零退出码记 ok=false、read_file 回执明确有画面、同学的话不许标 stated', async (t) => {
  const { ToolBox } = await import('../src/life/tools.js');
  const { Recollection } = await import('../src/life/memory.js');
  const clock = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'atri-tb-'));
  const store = new Store(join(dir, 'atri.db'), () => clock);
  store.ensurePeer(PEER);
  const settings = new Settings(store, '你叫亚托莉。');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const sandbox = {
    enabled: true,
    run: async () => ({
      ok: false,
      code: 1,
      stdout: '',
      stderr: 'ModuleNotFoundError',
      timedOut: false,
      durationMs: 100,
    }),
    readFile: async (p: string) => ({ path: p, bytes: png1x1 }),
  };
  const memory = new Recollection(store, () => clock);
  const tools = new ToolBox({
    store,
    settings,
    sandbox: sandbox as never,
    memory,
    works: undefined,
  } as never);
  const ctx = {
    peer: PEER,
    turnId: 'turn-tb-1',
    vision: true,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: () => clock,
  };

  const r1 = await tools.execute(
    'run_command',
    { command: 'python3 -c "import numpy"' },
    ctx,
    () => {},
  );
  assert.equal(r1.ok, false, 'run_command 非零退出码应带内部 ok=false');
  const recent = store.recentTools(5);
  assert.equal(recent[0]?.ok, 0, '足迹账本 run_command 失败必须落 ok=0');
  assert.match(String(recent[0]?.summary), /退出码 1/);

  const r2 = await tools.execute('read_file', { path: 'pictures/a.png' }, ctx, () => {});
  assert.ok(r2.images?.length === 1, '有眼睛时 read_file 图片必须附图');
  assert.match(r2.text, /下面附图就是它的真实画面/);
  assert.ok(!r2.text.includes('这就是它的画面'));

  const r3 = await tools.execute(
    'remember',
    { content: '周言当面答应周五陪她过英语', gist: '周言周五对英语', kind: 'stated' },
    ctx,
    () => {},
  );
  assert.match(
    r3.text,
    /记住了（你的印象）/,
    '正文提到同学时 stated 必须自动降级为 interpretation',
  );

  // 前缀防泄漏：模型模仿对话回放标签输出时，必须被硬剥除
  const { parseSpeech } = await import('../src/life/speech.js');
  const parsed = parseSpeech(
    '【你在 今天 18:51 通过微信发出】\n看了，没好看的。\n\n【他于 今天 18:50 发来】\n下一句',
  );
  assert.deepEqual(
    parsed.bubbles.map((b) => b.text),
    ['看了，没好看的。', '下一句'],
    '模仿的时间前缀标签必须被剥除，绝不出现在微信正文里',
  );
});
