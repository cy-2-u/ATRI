import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, nextOccurrence, type Bubble } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { Recollection } from '../src/life/memory.js';
import { WorldSim } from '../src/life/world.js';
import { Stickers } from '../src/media/stickers.js';
import { Wall } from '../src/media/wall.js';
import { Sandbox } from '../src/external/sandbox.js';
import { ToolBox, TOOL_DEFS, type ToolContext } from '../src/life/tools.js';
import { LlmError, type Endpoint } from '../src/llm/types.js';
import { httpTransport } from '../src/llm/http.js';
import { ModelGateway } from '../src/llm/gateway.js';
import type { Transport } from '../src/llm/types.js';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Tieba } from '../src/external/tieba.js';
import type { People } from '../src/life/people.js';
import type { ImagePainter } from '../src/media/image.js';
import type { EmbeddingClient } from '../src/life/embeddings.js';
import { fromLocal, localTime } from '../src/time.js';

const ROOT = resolve(import.meta.dirname, '..');
const PEER = 'wechat:reg:him@im.wechat';

function tempStore(t: test.TestContext, now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-reg-'));
  const store = new Store(join(dir, 'atri.db'), now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('时间周期：按本地墙钟计算，不受 UTC 8 小时偏差影响；月周期 31 号跨小月回弹', () => {
  const tz = 'Asia/Shanghai';
  const base = fromLocal({ year: 2026, month: 1, day: 31, hour: 8, minute: 30, second: 0 }, tz);
  const feb = nextOccurrence(base, 'month', base + 1, tz);
  assert.deepEqual(localTime(feb, tz), {
    year: 2026,
    month: 2,
    day: 28,
    hour: 8,
    minute: 30,
    second: 0,
  });
  const mar = nextOccurrence(base, 'month', feb + 1, tz);
  assert.equal(localTime(mar, tz).day, 31);
  const nextDay = nextOccurrence(base, 'day', base + 1, tz);
  assert.equal(localTime(nextDay, tz).hour, 8);
  assert.equal(localTime(nextDay, tz).minute, 30);
});

test('outbox：finishOutbox 终结幂等不重复写 said；刚 claim 的老 pending 不被误杀；门关闭 unsaid 不占待办红点', (t) => {
  let clock = 10_000_000;
  const { store } = tempStore(t, () => clock);
  store.ensurePeer(PEER);
  const q = store.enqueueBubbles(PEER, 't1', [
    { type: 'text', text: '第一句' },
    { type: 'text', text: '第二句' },
  ]);
  clock += 200_000; // pending 入队已超 2 分钟，但此刻才被领取
  assert.equal(store.claimOutbox(q[0]!.id), true);
  assert.equal(store.expireStaleOutbox(120_000), 0);
  assert.equal(store.allOutbox(PEER, 10).find((o) => o.id === q[0]!.id)?.status, 'sending');
  assert.equal(store.finishOutbox(q[0]!.id, 'sent', undefined, 'sending'), true);
  assert.equal(store.finishOutbox(q[0]!.id, 'sent'), false);
  assert.equal(store.eventsAscending(PEER, ['said'], 10).length, 1);

  // 门关闭存为没说出口的话：已经转成 unsaid 心事，不该一直挂管理页待处理红点
  store.finishOutbox(q[1]!.id, 'failed', '门关着，存为没说出口的话');
  assert.equal(store.unresolvedDeliveries(PEER).length, 0);
});

test('工具层：send_sms 已注册且受通道/权限约束（深夜也可发）；list_files 识别 directory；read_wall 能读到刚收到的反应；let_go 编号一致', async (t) => {
  assert.ok(TOOL_DEFS.some((d) => d.name === 'send_sms'));
  let clock = fromLocal(
    { year: 2026, month: 12, day: 28, hour: 14, minute: 0, second: 0 },
    'Asia/Shanghai',
  );
  const { dir, store } = tempStore(t, () => clock);
  store.ensurePeer(PEER);
  const settings = new Settings(store, '亚托莉');
  const memory = new Recollection(store, () => clock);
  const world = new WorldSim(join(ROOT, 'shared', 'world', 'world.json'), store, () => 0.5);
  const stickers = new Stickers(ROOT, dir, store);
  const wall = new Wall(store.db, dir, () => clock);
  const sandboxDir = join(dir, 'sandbox');
  mkdirSync(join(sandboxDir, 'sub'), { recursive: true });
  writeFileSync(join(sandboxDir, 'sub', 'a.txt'), 'hello');
  const sandbox = new Sandbox(sandboxDir, {
    enabled: () => true,
    sizeLimitBytes: () => 1024 * 1024,
    network: () => false,
  });
  const tieba = { enabled: false } as unknown as Tieba;
  const people = { knows: () => false } as unknown as People;
  const painter = { configured: false } as unknown as ImagePainter;
  const web = { search: async () => [], open: async () => '' } as never;
  const tools = new ToolBox({
    store,
    memory,
    world,
    people,
    stickers,
    wall,
    sandbox,
    tieba,
    web,
    painter,
    settings,
    now: () => clock,
  });
  const ctx: ToolContext = {
    peer: PEER,
    turnId: 'turn-reg-1',
    vision: false,
    canSpeak: true,
    tz: 'Asia/Shanghai',
    now: () => clock,
  };
  const noop = (_b: Bubble) => {};

  const ls = await tools.execute('list_files', { path: '.' }, ctx, noop);
  assert.match(ls.text, /📁 sub/);

  // 墙上他的新反应：第一次 read_wall 就能看到，不能先 markSeen 导致恒为空
  const note = await wall.post('her', '今天画了朵云');
  wall.like(note.id, 'him', true);
  wall.comment(note.id, 'him', '好看！');
  wall.markSeen(); // 上次她已经看过别的反应，游标在他点赞之前
  wall.comment(note.id, 'him', '再补一句评论');
  // markSeen 推进的是当前时间戳，所以用更早的游标模拟未看：
  store.setSetting('wall:seen', String(clock - 60_000));
  wall.like(note.id, 'him', false);
  wall.like(note.id, 'him', true);
  const rw = await tools.execute('read_wall', {}, ctx, noop);
  assert.ok(
    rw.text.includes('新反应') || rw.text.includes('赞了你的') || rw.text.includes('评论了你的'),
    `应包含他的新反应，实际：${rw.text}`,
  );

  // let_go：用排序后的编号（1..N）和短 ID 都能放下
  store.addWorry(PEER, { content: '第一件小事' });
  store.addWorry(PEER, { content: '第二件小事' });
  const before = store.worries(PEER);
  assert.equal(before.length, 2);
  await tools.execute('let_go', { ref: '1' }, ctx, noop);
  assert.equal(store.worries(PEER).length, 1);

  // 带时间的约定不能被随口提到自动勾掉
  store.addWorry(PEER, { content: '周三下午去车站接他', dueAt: clock + 3_600_000 });
  store.settleMentionedWorries(PEER, ['我们周三下午去车站接他的事记得啦'], 'Asia/Shanghai');
  assert.ok(store.worries(PEER).some((w) => w.content.includes('周三下午去车站接他')));

  // send_sms 未配置推送通道时给出明确原因
  const sms = await tools.execute('send_sms', { content: '在吗' }, ctx, noop);
  assert.match(sms.text, /还没配置/);
  ctx.canSpeak = false;
  const smsDream = await tools.execute('send_sms', { content: '在吗' }, ctx, noop);
  assert.match(smsDream.text, /不发短信/);
  ctx.canSpeak = true;

  // 深夜（02:30）想发也能发，不再按夜间时段硬拦截
  clock = fromLocal(
    { year: 2026, month: 12, day: 29, hour: 2, minute: 30, second: 0 },
    'Asia/Shanghai',
  );
  settings.update({ notify: { channel: 'timelynotify', deviceKey: 'test-device-key' } });
  const origFetch = globalThis.fetch;
  const pushedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    pushedUrls.push(String(input));
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  try {
    const nightSms = await tools.execute(
      'send_sms',
      { content: '半夜想到你了，发条短信' },
      ctx,
      noop,
    );
    assert.match(nightSms.text, /发出去了/);
    assert.match(nightSms.text, /这不是微信消息/);
    assert.equal(pushedUrls.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('记忆向量闭环：dripBackfill 写入记忆向量后，recallSemantic 能命中词面零重合的语义记忆；向量服务挂了降级词面', async (t) => {
  let clock = 1_700_000_000_000;
  const { store } = tempStore(t, () => clock);
  store.ensurePeer(PEER);
  const model = 'test-embed';
  const fakeEmb = {
    configured: true,
    model,
    async embed(texts: string[]) {
      return texts.map((x) =>
        x.includes('海') || x.includes('蓝色')
          ? new Float32Array([1, 0, 0])
          : new Float32Array([0, 1, 0]),
      );
    },
  } as unknown as EmbeddingClient;
  const memory = new Recollection(store, () => clock, fakeEmb);
  const m = memory.remember(PEER, {
    kind: 'interpretation',
    content: '他今天提到想去海边看落日',
    gist: '海边落日',
    importance: 0.5,
    emotion: 0.4,
    sources: [],
  });
  store.setEmbedding(m.id, model, new Float32Array([1, 0, 0]));
  const hits = await memory.recallSemantic(PEER, '大海是什么样', 5);
  assert.ok(hits.some((h) => h.memory.id === m.id));

  const broken = {
    configured: true,
    model,
    async embed() {
      throw new Error('embedding down');
    },
  } as unknown as EmbeddingClient;
  const fallbackMem = new Recollection(store, () => clock, broken);
  const lex = await fallbackMem.recallSemantic(PEER, '海边', 5);
  assert.ok(lex.some((h) => h.memory.id === m.id));
});

test('LLM 协议：Responses SSE 混合 output_index / item_id / call_id 不拆出重复工具调用', async (t) => {
  // 用本地 HTTP SSE 服务测真实 httpTransport 解析
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const evs = [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'remember',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_1',
        output_index: 0,
        delta: '{"content":"猫"}',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'remember',
          arguments: '{"content":"猫"}',
        },
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'note', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_2', delta: '{"text":"喂猫"}' },
      {
        type: 'response.completed',
        response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 8 } },
      },
    ];
    for (const e of evs) res.write(`data: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const endpoint: Endpoint = {
    format: 'responses',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'test-key',
    model: 'm',
    vision: false,
    timeoutMs: 15_000,
    maxTokens: 1024,
    inputTokens: 128_000,
    temperature: 1,
  };
  const res = await httpTransport(endpoint, [{ role: 'user', content: 'hi' }], [], 1024, {
    stream: true,
  });
  assert.equal(res.calls.length, 2);
  assert.equal(res.calls[0]?.name, 'remember');
  assert.deepEqual(res.calls[0]?.arguments, { content: '猫' });
  assert.deepEqual(res.calls[1]?.arguments, { text: '喂猫' });
});

test('非流式 httpTransport 对 307/308 重定向直接拒绝，不把密钥 body 重发到别处', async (t) => {
  let targetHit = false;
  const server = createServer((req, res) => {
    if (req.url === '/trap') {
      targetHit = true;
      res.end('{}');
      return;
    }
    res.writeHead(307, { location: '/trap' });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const endpoint: Endpoint = {
    format: 'openai',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'test-key',
    model: 'm',
    vision: false,
    timeoutMs: 10_000,
    maxTokens: 1024,
    inputTokens: 128_000,
    temperature: 1,
  };
  await assert.rejects(
    httpTransport(endpoint, [{ role: 'user', content: 'hi' }], [], 1024, { stream: false }),
    (e: unknown) => e instanceof LlmError,
  );
  assert.equal(targetHit, false);
});

test('SSE 长流：首字节预算到期后正常吐字不被掐断（首字节闹钟必须真正撤销）', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"早"}}]}\n\n');
    // 5 秒首字节预算：先让响应头到达，再在 6 秒后吐后续正文（跨过首字节预算 1 秒以上）
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"呀"}}]}\n\n');
      res.end('data: [DONE]\n\n');
    }, 6_000).unref?.();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections?.());
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const endpoint: Endpoint = {
    format: 'openai',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'test-key',
    model: 'm',
    vision: false,
    timeoutMs: 10_000,
    maxTokens: 1024,
    inputTokens: 128_000,
    temperature: 1,
  };
  const res = await httpTransport(endpoint, [{ role: 'user', content: 'hi' }], [], 1024, {
    stream: true,
    deadlineAt: Date.now() + 5_000,
  });
  assert.equal(res.text, '早呀');
});

test('记忆巩固：3 小时冷却期内重复 rehearse 不会把 detail 刷满；跨冷却期才真正回暖', (t) => {
  let clock = 1_700_000_000_000;
  const { store } = tempStore(t, () => clock);
  store.ensurePeer(PEER);
  const memory = new Recollection(store, () => clock);
  const m = memory.remember(PEER, {
    kind: 'stated',
    content: '他对芒果过敏',
    gist: '芒果过敏',
    importance: 0.6,
    emotion: 0.2,
    sources: [],
  });
  const baseDetail = store.memories(PEER).find((x) => x.id === m.id)?.detail ?? 0;
  memory.rehearse(PEER, [m.id]);
  const once = store.memories(PEER).find((x) => x.id === m.id)!;
  // 冷却期内连续回忆 5 次（模拟 prompt 召回 + search_memory 同轮叠加）
  for (let i = 0; i < 5; i++) {
    clock += 60_000;
    memory.rehearse(PEER, [m.id]);
  }
  const afterSpam = store.memories(PEER).find((x) => x.id === m.id)!;
  assert.ok(once.lastRehearsedAt > m.lastRehearsedAt);
  assert.equal(afterSpam.lastRehearsedAt, once.lastRehearsedAt);
  assert.ok(afterSpam.detail <= once.detail, '冷却期内 detail 只随自然衰减，不能越点越清晰');

  // 原本就很清晰的记忆（初始 detail=1）第一次巩固不能被 0.95 上限削低
  assert.equal(once.detail, baseDetail);

  // 构造一条略模糊（detail 0.5）的记忆，跨过 3 小时冷却期后巩固：lastRehearsedAt 推进、detail 回升
  const dim = store.memories(PEER).find((x) => x.id === m.id)!;
  dim.detail = 0.5;
  dim.lastRehearsedAt = clock - 181 * 60_000;
  store.saveMemory(PEER, dim);
  clock += 1_000;
  memory.rehearse(PEER, [m.id]);
  const later = store.memories(PEER).find((x) => x.id === m.id)!;
  assert.equal(later.lastRehearsedAt, clock);
  assert.ok(later.detail > 0.5 && later.detail <= 0.95);
});

test('网关：预算超时切备用渠道，外部 signal 取消则直接上抛不换渠道', async () => {
  const calls: string[] = [];
  const transport: Transport = async (endpoint, _m, _t, _max, opts) => {
    calls.push(endpoint.model);
    if (endpoint.model === 'm') {
      return new Promise((_resolve, reject) => {
        const sig = opts.budgetSignal ?? opts.signal;
        sig?.addEventListener('abort', () => reject(new LlmError('aborted by signal', 'aborted')), {
          once: true,
        });
        if (sig?.aborted) reject(new LlmError('aborted by signal', 'aborted'));
      });
    }
    return {
      text: '备用接住',
      calls: [],
      usage: { input: 1, output: 1, cached: 0, reasoning: 0 },
      finishReason: 'stop',
      truncated: false,
      model: endpoint.model,
      channel: 'fallback',
    };
  };
  const gw = new ModelGateway(
    () => ({
      primary: { ...epBase(), model: 'm', retries: 2 },
      fallback: { ...epBase(), model: 'm-fb' },
    }),
    transport,
    {},
    { sleep: async () => {} },
  );
  const r = await gw.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: Date.now() + 5_000,
  });
  assert.equal(r.text, '备用接住');
  assert.ok(calls.includes('m-fb'));

  // 外部主动取消：即便配了备用也不许切，直接报请求被取消
  calls.length = 0;
  const caller = new AbortController();
  const pending = gw.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: Date.now() + 60_000,
    signal: caller.signal,
  });
  setTimeout(() => caller.abort(), 50);
  await assert.rejects(pending, (e: unknown) => e instanceof LlmError && e.kind === 'aborted');
  assert.ok(!calls.includes('m-fb'));
});

test('生产镜像与文档契约：预建 /data 并授权 node、容器监听 0.0.0.0、说明宿主路径变量', () => {
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /ATRI_DATA_DIR=\/data/);
  assert.match(dockerfile, /ATRI_BIND=0\.0\.0\.0/);
  assert.match(dockerfile, /chown -R node:node \/data/);
  assert.match(dockerfile, /VOLUME \["\/data"\]/);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /ATRI_SANDBOX_WORKS/);
  assert.match(readme, /ATRI_SANDBOX_IMAGE/);
  assert.ok(!readme.includes('atri-nest'));
});

function epBase() {
  return {
    format: 'openai' as const,
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    model: 'm',
    vision: false,
    timeoutMs: 30_000,
    maxTokens: 1024,
    inputTokens: 128_000,
    temperature: 1,
  };
}
