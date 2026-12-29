import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, type Bubble } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { ModelGateway } from '../src/llm/gateway.js';
import type { Completion, ToolDef } from '../src/llm/types.js';
import { WorldSim } from '../src/life/world.js';
import { Recollection } from '../src/life/memory.js';
import { Stickers } from '../src/media/stickers.js';
import { Wall } from '../src/media/wall.js';
import { ToolBox } from '../src/life/tools.js';
import { WorkIndex } from '../src/life/works.js';
import { PromptBuilder } from '../src/life/prompt.js';
import { LifeRuntime } from '../src/life/runtime.js';
import { parseSpeech } from '../src/life/speech.js';
import { Sandbox } from '../src/external/sandbox.js';
import { Tieba } from '../src/external/tieba.js';
import { WechatClient, WechatError } from '../src/external/wechat/client.js';
import type { People } from '../src/life/people.js';
import type { ImagePainter } from '../src/media/image.js';
import type { WechatBridge } from '../src/external/wechat/bridge.js';
import { ipv4Fetch } from '../src/net.js';
import { createServer } from 'node:http';
import { once } from 'node:events';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:chaos:him@im.wechat';
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeEnv(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-chaos-'));
  let clock = Date.UTC(2026, 11, 28, 6, 0, 0);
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
  settings.update({
    primary: {
      ...settings.get().primary,
      baseUrl: 'https://example.com/v1',
      apiKey: 'test-key',
      model: 'm',
    },
  });
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const memory = new Recollection(store, () => clock);
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(join(sandboxDir, 'pictures'), { recursive: true });
  writeFileSync(join(sandboxDir, 'pictures', 'a.png'), Buffer.from(PNG_B64, 'base64'));
  const sandbox = new Sandbox(sandboxDir, {
    enabled: () => true,
    sizeLimitBytes: () => 10 * 1024 * 1024,
    network: () => false,
  });
  const works = new WorkIndex(store);
  works.upsert('pictures/a.png', '画了一半的猫', ['猫'], clock - 10_000);

  let doorClosed = false;
  const delivered: Bubble[] = [];
  const bridge = {
    get doorClosed() {
      return doorClosed;
    },
    setDoorClosed(v: boolean) {
      doorClosed = v;
    },
    start() {},
    async stop() {},
    composing: async () => {},
    readMedia: () => undefined,
    send: async (_p: string, b: Bubble) => {
      delivered.push(b);
      return 'sent';
    },
  };

  let paintCount = 0;
  let onPaint: ((n: number) => Promise<void>) | undefined;
  const painter = {
    configured: true,
    paint: async () => {
      paintCount++;
      await onPaint?.(paintCount);
      return { bytes: Buffer.from(PNG_B64, 'base64'), mime: 'image/png', ext: 'png' };
    },
  } as unknown as ImagePainter;

  const tieba = { enabled: false } as unknown as Tieba;
  const people = { knows: () => false, people: () => [] } as unknown as People;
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
    doorClosed: () => doorClosed,
    now: () => clock,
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
    now: () => clock,
  });

  let round = 0;
  let respond: (
    round: number,
    messages: { role: string; content: string }[],
    tools: ToolDef[],
  ) => Promise<Completion> | Completion = () => completion('');
  const gateway = new ModelGateway(
    () => settings.routes(),
    (async (_ep: unknown, messages: { role: string; content: string }[], tools: ToolDef[]) => {
      const r = round++;
      return respond(r, messages, tools);
    }) as never,
    {},
    { now: () => clock, sleep: async () => {} },
  );

  const makeRuntime = () =>
    new LifeRuntime({
      store,
      settings,
      gateway,
      prompt,
      tools,
      memory,
      world,
      people,
      stickers,
      wall,
      bridge: bridge as unknown as WechatBridge,
      tieba,
      dataDir: dir,
      now: () => clock,
      log: () => {},
      sleep: async () => {},
    });

  return {
    dir,
    store,
    settings,
    clock: () => clock,
    tickClock: (ms: number) => {
      clock += ms;
    },
    bridge,
    delivered,
    prompt,
    tools,
    sandboxDir,
    makeRuntime,
    setRespond: (fn: typeof respond) => {
      respond = fn;
      round = 0;
    },
    setOnPaint: (fn: (n: number) => Promise<void>) => {
      onPaint = fn;
    },
    paintCount: () => paintCount,
    resetPaint: () => {
      paintCount = 0;
    },
  };
}

function completion(
  text: string,
  calls: { id: string; name: string; arguments: Record<string, unknown> }[] = [],
): Completion {
  return {
    text,
    calls,
    usage: { input: 10, output: 10, cached: 0, reasoning: 0 },
    finishReason: calls.length ? 'tool_calls' : 'stop',
    truncated: false,
    model: 'm',
    channel: 'primary',
  };
}

test('混沌·模型乱输出：JSON 数组、单对象图片、tool_call 伪标签绝不外泄，正文代码围栏不误删', () => {
  const arr = parseSpeech(JSON.stringify([{ type: 'text', text: '你好' }]));
  assert.deepEqual(arr.bubbles, [{ type: 'text', text: '你好' }]);

  const img = parseSpeech('{"type":"image","path":"pictures/a.png"}');
  assert.deepEqual(img.bubbles, [{ type: 'image', path: 'pictures/a.png' }]);

  const tc = parseSpeech(
    '我来看一下 <tool_call>{"name":"send_photo","arguments":{"path":"a.png"}}</tool_call> 好了',
  );
  assert.equal(tc.bubbles.length, 1);
  assert.ok(tc.bubbles[0]?.text && !tc.bubbles[0].text.includes('tool_call'));
  assert.doesNotMatch(tc.bubbles[0]?.text ?? '', /send_photo/);

  const codeBlock = parseSpeech('正常说话\n\n```\n代码块里的普通内容\n```');
  assert.equal(codeBlock.bubbles.length, 2);
  assert.ok(codeBlock.bubbles[1]?.text?.includes('```'), '正文内部代码围栏不应被剥除拼行');

  const fakeToolJson = parseSpeech('{"name":"send_photo","arguments":{"path":"x.png"}}');
  assert.equal(fakeToolJson.bubbles.length, 0, '工具调用伪 JSON 绝不当文本发出');
});

test('混沌·崩溃残留幂等台账：running 残留拦截重放，不盲发副作用；异常后收 failed 可重试', async (t) => {
  const env = makeEnv(t);
  const ctx = {
    peer: PEER,
    turnId: 'turn-crash-1',
    vision: false,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: env.clock,
  };
  const emitted: Bubble[] = [];
  // 预先塞入 running 台账，模拟上次进程在 send_photo 校验/投递途中被杀
  const { createHash } = await import('node:crypto');
  const args = { path: 'pictures/a.png', caption: '看' };
  const canonical = (await import('../src/util.js')).canonicalJson(args);
  const ledgerKey = createHash('sha1').update(`turn-crash-1:send_photo:${canonical}`).digest('hex');
  env.store.toolRunReserve(ledgerKey, PEER, 'turn-crash-1', 'send_photo');

  const blocked = await env.tools.execute('send_photo', args, ctx, (b) => emitted.push(b));
  assert.match(blocked.text, /做到一半进程断过/);
  assert.equal(emitted.length, 0, 'running 残留绝不能再 emit 一次图片');

  // 参数不完整的异常工具：占位后抛错应收成 failed，同 turnId 改参数可正常重试
  const badFirst = await env.tools.execute('remember', {}, ctx, () => {});
  assert.match(badFirst.text, /没做成/);
  const goodRetry = await env.tools.execute(
    'remember',
    { content: '他喜欢吃面', gist: '他爱吃面' },
    ctx,
    () => {},
  );
  assert.match(goodRetry.text, /记住了/);

  // 早退失败（未配置短信通道）不能被缓存成 done，导致配置好后同参数重发仍短路
  const early1 = await env.tools.execute('send_sms', { content: '在吗' }, ctx, () => {});
  assert.match(early1.text, /还没配置/);
  let fetched = 0;
  const smsTools = new ToolBox({
    store: env.store,
    memory: new Recollection(env.store),
    world: new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), env.store, () => 0.5),
    people: { knows: () => false } as unknown as People,
    stickers: new Stickers(ROOT, env.dir, env.store),
    wall: new Wall(env.store.db, env.dir),
    tieba: { enabled: false } as unknown as Tieba,
    web: { search: async () => [] } as never,
    painter: { configured: false } as unknown as ImagePainter,
    settings: {
      get: () => ({
        ...env.settings.get(),
        notify: {
          channel: 'timelynotify' as const,
          deviceKey: 'k',
          url: 'https://sms.test/push',
          title: 't',
        },
      }),
    },
    fetcher: (async () => {
      fetched++;
      return new Response('ok');
    }) as typeof fetch,
  });
  // 注意：同一个 store、同一个 turnId、同样参数：若第一次「还没配置」被标成 done 会短路
  env.settings.update({
    notify: { channel: 'timelynotify', deviceKey: 'k', url: 'https://sms.test/push', title: 't' },
  });
  const smsToolsFixed = new ToolBox({
    store: env.store,
    memory: new Recollection(env.store),
    world: new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), env.store, () => 0.5),
    people: { knows: () => false } as unknown as People,
    stickers: new Stickers(ROOT, env.dir, env.store),
    wall: new Wall(env.store.db, env.dir),
    tieba: { enabled: false } as unknown as Tieba,
    web: { search: async () => [] } as never,
    painter: { configured: false } as unknown as ImagePainter,
    settings: env.settings,
    fetcher: (async () => {
      fetched++;
      return new Response('ok');
    }) as typeof fetch,
  });
  const early2 = await smsToolsFixed.execute('send_sms', { content: '在吗' }, ctx, () => {});
  assert.equal(fetched, 1, '配置好后应真的发出请求');
  assert.match(early2.text, /发出去了/);
  void smsTools;
});

test('混沌·单轮画图上限：第 4 张被拒并劝她停笔挑一张发', async (t) => {
  const env = makeEnv(t);
  env.resetPaint();
  const ctx = {
    peer: PEER,
    turnId: 'turn-draw-cap',
    vision: false,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: env.clock,
  };
  for (let i = 0; i < 3; i++) {
    const r = await env.tools.execute('draw_image', { prompt: `猫 ${i}` }, ctx, () => {});
    assert.match(r.text, /画好了/);
  }
  const fourth = await env.tools.execute('draw_image', { prompt: '猫 3' }, ctx, () => {});
  assert.match(fourth.text, /已经画了 3 张/);
  assert.equal(env.paintCount(), 3);
});

test('混沌·进程重启丢 chat 拍：reapRunningTurns 回收中断轮次并补回 chat 排期', async (t) => {
  const env = makeEnv(t);
  // 模拟上一进程：他的来信已落库并排了 chat，tick 把 chat 删掉后进程在 runTurn 中途被杀
  env.store.receive(PEER, 'msg-crash-1', '你还在吗', env.clock());
  const killedTurn = env.store.beginTurn(PEER, 'chat');
  env.store.db.prepare("DELETE FROM kernel_jobs WHERE peer=? AND kind='chat'").run(PEER);
  void killedTurn;

  const rt = env.makeRuntime();
  rt.start();
  try {
    const jobs = env.store.jobs();
    assert.ok(
      jobs.some((j) => j.peer === PEER && j.kind === 'chat'),
      '启动收割后必须补回未完成的 chat job',
    );
    assert.equal(
      env.store.recentTurns(5).find((x) => x.id === killedTurn.id)?.state,
      'interrupted',
    );
  } finally {
    await rt.stop();
  }
});

test('混沌·超时/中断轮次不丢已产出的正文与图片，且下一轮提示词告知中断事实', async (t) => {
  const env = makeEnv(t);
  env.store.receive(PEER, 'msg-to', '画好了给我看', env.clock());
  // 模拟 tick 已把到期 chat 删除
  env.store.db.prepare("DELETE FROM kernel_jobs WHERE peer=? AND kind='chat'").run(PEER);

  let calls = 0;
  const rt = env.makeRuntime();
  env.setRespond(async (_r, _messages) => {
    calls++;
    if (calls === 1) {
      return completion('先给你看一张', [
        { id: 'c1', name: 'send_photo', arguments: { path: 'pictures/a.png', caption: '猫来了' } },
      ]);
    }
    // 模拟模型流中途彻底断连抛错（与超时共用 catch 的中断落库路径）
    throw new Error('上游流式连接突然断开 ECONNRESET');
  });

  await assert.rejects(rt.runTurn(PEER, 'chat'), /ECONNRESET/);
  const outbox = env.store.allOutbox(PEER, 10);
  const texts = outbox.filter((o) => o.part.type === 'text').map((o) => o.part.text);
  const imgs = outbox.filter((o) => o.part.type === 'image');
  assert.ok(texts.includes('先给你看一张'), `中断前正文必须入队，实际：${JSON.stringify(texts)}`);
  assert.ok(texts.includes('猫来了'), 'caption 必须入队');
  assert.equal(imgs.length, 1, '中断前 send_photo 的图必须入队');
  assert.ok(outbox.length <= 4, `部分产出不得重复入队，实际 ${outbox.length} 条`);

  await rt.pumpOutbox();
  assert.equal(
    env.store.allOutbox(PEER, 10).filter((o) => o.status === 'sent').length,
    imgs.length + 2,
  );

  const built = await env.prompt.build(PEER, 'chat');
  const sysText = built.messages.map((m) => m.content).join('\n');
  assert.ok(sysText.includes('【上一轮干到一半断了】'), '下一轮提示词必须说明上轮中断与已做工具');
  assert.ok(sysText.includes('【你最近刚做好的图】'), '最近作品必须固定出现在提示词里');
});

test('混沌·maxRounds 顶满 8 轮工具后追加 tools:[] 收尾调用，不干完活没下文', async (t) => {
  const env = makeEnv(t);
  const seenToolLengths: number[] = [];
  let round = 0;
  env.setRespond(async (_r, _messages, tools) => {
    seenToolLengths.push(tools.length);
    if (tools.length === 0) return completion('总算查完了，跟你讲讲');
    round++;
    return completion(`第${round}步`, [
      { id: `c${round}`, name: 'find_works', arguments: { query: `图${round}` } },
    ]);
  });
  const rt = env.makeRuntime();
  try {
    const res = await rt.runTurn(PEER, 'chat');
    assert.equal(round, 8, '最多执行 8 轮工具');
    assert.equal(seenToolLengths.at(-1), 0, '第 9 次收尾调用必须不带工具');
    assert.ok(res.text.includes('总算查完了'), '收尾正文必须落库');
  } finally {
    await rt.stop();
  }
});

test('混沌·投递硬账：文字 failed 与 unknown 都如实进提示词，门关着转 unsaid 不误报为失败', async (t) => {
  const env = makeEnv(t);
  const turn = env.store.beginTurn(PEER, 'chat');
  const [a, b, c] = env.store.enqueueBubbles(PEER, turn.id, [
    { type: 'text', text: '这条文字发失败了' },
    { type: 'text', text: '这条不知道收没收到' },
    { type: 'text', text: '门关着没发的' },
  ]);
  env.store.finishOutbox(a!.id, 'failed', '微信接口 HTTP 500');
  env.store.finishOutbox(b!.id, 'unknown', '微信接口超时');
  env.store.finishOutbox(c!.id, 'failed', '门关着未发出');
  env.store.endTurn(turn.id, 'done');

  const built = await env.prompt.build(PEER, 'chat');
  const text = built.messages.map((m) => m.content).join('\n');
  assert.ok(text.includes('这条文字发失败了'), '失败文字内容要告知模型');
  assert.ok(text.includes('结果未知'), 'unknown 要在硬账中说明');
  assert.ok(!text.includes('门关着没发的'), '门关着存为 unsaid 的重复走心事列表，不重复报错');
});

test('混沌·贴吧凭证与开关：BDUSS 只走 HTTPS POST 表单，绝不进 URL 或明文 HTTP', async () => {
  const calls: string[][] = [];
  const cookie = 'BDUSS=fake-secret-bduss-value-123456789012345678901234567890';
  const tieba = new Tieba({
    cookie: () => cookie,
    enabled: () => true,
    replyEnabled: () => false,
    transport: async (args) => {
      calls.push(args);
      return Buffer.from(
        JSON.stringify({ reply_list: [], agree_list: [] }) + '\n--HTTP:200',
        'utf8',
      );
    },
  });
  await tieba.notices();
  assert.equal(calls.length, 2);
  for (const args of calls) {
    const joined = args.join(' ');
    assert.ok(joined.includes('https://c.tieba.baidu.com'), '必须走 HTTPS');
    assert.ok(!joined.includes('http://c.tieba.baidu.com'), '绝不走明文 HTTP');
    const url = args.at(-1)!;
    assert.ok(!url.includes('BDUSS='), 'BDUSS 绝不能挂在 URL query 上');
    assert.ok(joined.includes('BDUSS=fake-secret-bduss-value'), 'POST 表单内携带 BDUSS');
  }
});

test('混沌·微信接口异常响应：非 2xx 带 ret=-14 照样关门，HTTP 200 HTML 错误页与断流语义分清', async () => {
  const session = {
    account: 'a',
    token: 'tok',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    userId: 'u',
  } as never;
  const mk = (res: Response) =>
    new WechatClient(
      session,
      (async () => res) as typeof fetch,
      'https://novac2c.cdn.weixin.qq.com',
      1,
    );

  await assert.rejects(
    mk(new Response(JSON.stringify({ ret: -14 }), { status: 403 })).sendText('u', 'ctx', 'hi'),
    (e: unknown) => {
      assert.ok(e instanceof WechatError);
      assert.equal(e.code, -14);
      assert.equal(e.expired, true);
      return true;
    },
  );

  await assert.rejects(
    mk(new Response('<html>Bad Gateway</html>', { status: 200 })).sendText('u', 'ctx', 'hi'),
    (e: unknown) => {
      assert.ok(e instanceof WechatError);
      assert.equal(e.uncertain, false, 'HTTP 200 HTML 网关页是明确失败，不报 uncertain');
      assert.match(e.message, /非 JSON/);
      return true;
    },
  );
});

test('混沌·ipv4Fetch 在响应头到达后 abort 同步掐断响应流，重定向绝不跟随', async (t) => {
  let trapHits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { location: '/trap' });
      res.end();
      return;
    }
    if (req.url === '/trap') {
      trapHits++;
      res.end('trapped');
      return;
    }
    if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: hi\n\n');
      return; // 故意不 end，模拟悬挂流
    }
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const redir = await ipv4Fetch(`${base}/redir`, { redirect: 'manual' });
  assert.equal(redir.status, 302);
  assert.equal(trapHits, 0);

  const ctrl = new AbortController();
  const sse = await ipv4Fetch(`${base}/sse`, { signal: ctrl.signal });
  const reader = sse.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  setTimeout(() => ctrl.abort(new Error('idle timeout')), 50);
  await assert.rejects(reader.read(), /idle timeout/);
  server.closeAllConnections?.();
});

test('混沌·send_sms 合并 ctx.signal 且走注入 fetcher：外部断流立即取消', async (t) => {
  const env = makeEnv(t);
  env.settings.update({
    notify: { channel: 'timelynotify', deviceKey: 'k', url: 'https://sms.test/push', title: 't' },
  });
  const ctx = {
    peer: PEER,
    turnId: 'turn-sms-abort',
    vision: false,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: env.clock,
  };
  let sawCtxSignal = false;
  const custom = new ToolBox({
    store: env.store,
    memory: new Recollection(env.store),
    world: new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), env.store, () => 0.5),
    people: { knows: () => false } as unknown as People,
    stickers: new Stickers(ROOT, env.dir, env.store),
    wall: new Wall(env.store.db, env.dir),
    tieba: { enabled: false } as unknown as Tieba,
    web: { search: async () => [] } as never,
    painter: { configured: false } as unknown as ImagePainter,
    settings: env.settings,
    fetcher: (async (_url, init) => {
      const sig = init?.signal;
      assert.ok(sig instanceof AbortSignal);
      return await new Promise<Response>((_resolve, reject) => {
        sig.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }) as typeof fetch,
  });
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error('整轮超时取消')), 30);
  const out = await custom.execute(
    'send_sms',
    { content: '测试取消' },
    { ...ctx, signal: ctrl.signal },
    () => {},
  );
  sawCtxSignal = out.text.includes('没连上');
  assert.equal(sawCtxSignal, true, 'send_sms 应响应 ctx.signal 取消并如实回执没发出去');
});
