import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { once } from 'node:events';
import { createServer as httpCreateServer } from 'node:http';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { Sandbox, dockerSpec } from '../src/external/sandbox.js';
import { ModelGateway } from '../src/llm/gateway.js';
import { httpTransport } from '../src/llm/http.js';
import { LlmError, type Completion, type Endpoint, type Transport } from '../src/llm/types.js';
import { feel, liveFeelings } from '../src/life/mood.js';
import { Recollection } from '../src/life/memory.js';
import { WorldSim } from '../src/life/world.js';
import { ToolBox, type ToolContext, type ToolsDeps } from '../src/life/tools.js';
import { evolveCloseness } from '../src/life/relation.js';
import { LifeRuntime } from '../src/life/runtime.js';

const TZ = 'Asia/Shanghai';
const NOW = 1_700_000_000_000;

function tempDir(t: { after: (fn: () => unknown) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'atri-interaction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

function tempStore(t: { after: (fn: () => unknown) => void }): Store {
  const dir = mkdtempSync(join(tmpdir(), 'atri-interaction-db-'));
  const store = new Store(join(dir, 'atri.db'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

const ep = (
  over: Partial<Endpoint> & { retries?: number } = {},
): Endpoint & {
  retries?: number;
} => ({
  format: 'openai',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'k',
  model: 'm',
  vision: true,
  timeoutMs: 15_000,
  maxTokens: 1024,
  inputTokens: 100_000,
  temperature: 1,
  retries: 0,
  ...over,
});

const completion = (over: Partial<Completion> = {}): Completion => ({
  text: 'ok',
  calls: [],
  usage: { input: 10, output: 5, cached: 0, reasoning: 0 },
  finishReason: 'stop',
  truncated: false,
  model: 'm',
  channel: 'primary',
  ...over,
});

test('碰撞：SSE 断流半截工具参数不伪装完整回复，网关按 transport 重试且不翻倍预算', async (t) => {
  let requests = 0;
  const maxTokensSeen: number[] = [];
  const server = httpCreateServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests++;
      try {
        maxTokensSeen.push(Number(JSON.parse(raw).max_tokens));
      } catch {
        maxTokensSeen.push(0);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requests === 1) {
        res.write(
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"note","arguments":"{\\"content\\":\\"提醒"}}]}}]}\n\n',
        );
        res.end(); // EOF，但没有 finish_reason 也没有 [DONE]
        return;
      }
      res.write('data: {"choices":[{"delta":{"content":"完整回答"},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const gw = new ModelGateway(
    () => ({ primary: ep({ baseUrl: `http://127.0.0.1:${addr.port}/v1`, retries: 2 }) }),
    httpTransport,
    {},
    { sleep: async () => {}, random: () => 0.5 },
  );
  const r = await gw.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: Date.now() + 20_000,
  });
  assert.equal(requests, 2);
  assert.equal(r.text, '完整回答');
  assert.equal(r.calls.length, 0);
  assert.deepEqual(maxTokensSeen, [1024, 1024]);
});

test('碰撞：Responses 流缺 response.completed 静默 EOF 判不完整，不把半截正文当回复', async (t) => {
  let requests = 0;
  const server = httpCreateServer((_req, res) => {
    requests++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests === 1) {
      res.write(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"说了一半"}\n\n',
      );
      res.end();
      return;
    }
    res.write(
      'event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"说完啦"}]}],"status":"completed"}}\n\n',
    );
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const gw = new ModelGateway(
    () => ({
      primary: ep({ format: 'responses', baseUrl: `http://127.0.0.1:${addr.port}/v1`, retries: 1 }),
    }),
    httpTransport,
    {},
    { sleep: async () => {}, random: () => 0.5 },
  );
  const r = await gw.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: Date.now() + 20_000,
  });
  assert.equal(requests, 2);
  assert.equal(r.text, '说完啦');
});

test('碰撞：备用渠道 retries=2 真正发 3 次、retries=0 只发 1 次；截断扩容退避 sleep 不被跳过', async () => {
  let clock = 100_000;
  const calls: string[] = [];
  const sleepDurations: number[] = [];
  const transport: Transport = async (endpoint) => {
    calls.push(endpoint.model);
    if (endpoint.model === 'fb') {
      if (calls.filter((c) => c === 'fb').length < 3)
        throw new LlmError('429 too many', 'http', 429);
      return completion({ text: '备用重试成功', channel: 'fallback' });
    }
    throw new LlmError('503 down', 'http', 503);
  };
  const gw = new ModelGateway(
    () => ({
      primary: ep({ model: 'p', retries: 0 }),
      fallback: ep({ model: 'fb', retries: 2 }),
    }),
    transport,
    {},
    {
      now: () => clock,
      sleep: async (ms) => {
        sleepDurations.push(ms);
        clock += ms;
      },
      random: () => 0.5,
    },
  );
  const r = await gw.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: clock + 120_000,
  });
  assert.equal(r.text, '备用重试成功');
  assert.deepEqual(calls, ['p', 'fb', 'fb', 'fb']);
  assert.ok(sleepDurations.length >= 2);

  clock = 200_000;
  let n = 0;
  const sleeps: number[] = [];
  const t2: Transport = async () => {
    n++;
    if (n < 3) return completion({ text: '半截', truncated: true, finishReason: 'length' });
    return completion({ text: '够了' });
  };
  const gw2 = new ModelGateway(
    () => ({ primary: ep({ retries: 0 }) }),
    t2,
    {},
    {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      random: () => 0.5,
    },
  );
  const r2 = await gw2.complete([{ role: 'user', content: 'hi' }], [], {
    deadlineAt: clock + 120_000,
  });
  assert.equal(r2.text, '够了');
  assert.equal(sleeps.length, 2);
});

test('碰撞：体检通过立即解除主渠道熔断冷却', async () => {
  const clock = 1_000_000;
  let broken = true;
  const mixed: Transport = async (_e, m) => {
    if (broken) throw new LlmError('401', 'http', 401);
    return m.some((x) => x.role === 'system') ? completion({ text: 'SYSTEMOK' }) : completion();
  };
  const gw = new ModelGateway(() => ({ primary: ep() }), mixed, {}, { now: () => clock });
  await assert.rejects(() => gw.complete([{ role: 'user', content: 'x' }]));
  assert.equal(gw.status().cooling, true);
  broken = false;
  const probed = await gw.probe('primary');
  assert.equal(probed.ok, true);
  assert.equal(gw.status().cooling, false);
});

function makeTools(t: { after: (fn: () => unknown) => void }, extra: Partial<ToolsDeps> = {}) {
  const store = tempStore(t);
  const settings = new Settings(store, 'persona');
  const memory = new Recollection(store, () => NOW);
  const world = new WorldSim(join(process.cwd(), 'shared', 'world', 'world.json'), store);
  const base: ToolsDeps = {
    store,
    memory,
    world,
    people: { knows: () => false } as never,
    stickers: {} as never,
    wall: {} as never,
    tieba: {} as never,
    web: {} as never,
    painter: {} as never,
    settings,
    now: () => NOW,
  };
  return { store, settings, tools: new ToolBox({ ...base, ...extra }) };
}

test('碰撞：inner 情绪工具立即落库且只结算一次；弱开心冲淡 down 不续命旧 until', async (t) => {
  const { store, tools } = makeTools(t);
  const ctx: ToolContext = {
    peer: 'wechat:a:b',
    turnId: 'turn-inner-1',
    vision: false,
    canSpeak: true,
    tz: TZ,
    now: () => NOW,
  };
  const out = await tools.execute(
    'inner',
    { kind: 'pout', intensity: 0.8, because: '他忘了约' },
    ctx,
    () => {},
  );
  assert.match(out.text, /记在心里/);
  const moods = store.moods(ctx.peer);
  assert.equal(moods.length, 1);
  assert.equal(moods[0]!.kind, 'pout');
  assert.equal(liveFeelings(moods, NOW + 60_000).length, 1);

  const down = feel([], 'down', 0.8, '考试砸了', NOW);
  const nearEnd = NOW + 65 * 60_000;
  const after = feel(down, 'happy', 0.12, undefined, nearEnd);
  assert.equal(after[0]!.kind, 'down');
  assert.equal(after[0]!.until, down[0]!.until);
  assert.equal(liveFeelings(after, down[0]!.until! + 1000).length, 0);
});

test('碰撞：run_command 沙箱 cap=0 不变成立即超时，超时预算直接交沙箱', async (t) => {
  const dir = tempDir(t);
  const sb = new Sandbox(join(dir, 'sandbox'), {
    enabled: () => true,
    sizeLimitBytes: () => 0,
    network: () => false,
  });
  let gotTimeout: number | undefined;
  sb.run = async (_cmd, _sig, timeoutMs) => {
    gotTimeout = timeoutMs;
    return {
      ok: true,
      code: 0,
      stdout: 'done',
      stderr: '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
    };
  };
  const { tools } = makeTools(t, {
    sandbox: sb,
    settings: { get: () => ({ sandbox: { timeoutMs: 0 } }) } as never,
  });
  const ctx: ToolContext = {
    peer: 'wechat:a:b',
    turnId: 't-zero',
    vision: false,
    canSpeak: true,
    tz: TZ,
    now: () => NOW,
  };
  await tools.execute('run_command', { command: 'echo hi', timeoutMs: 45_000 }, ctx, () => {});
  assert.equal(gotTimeout, 45_000);
});

test('碰撞：同一 turn 内 say / react 同参重放被幂等拦截，跨 turn 不拦截', async (t) => {
  let talks = 0;
  let likes = 0;
  const { tools } = makeTools(t, {
    people: {
      knows: () => true,
      talk: async () => {
        talks++;
        return { via: 'wechat', reply: '' };
      },
    } as never,
    wall: {
      notes: () => [{ id: 'note-abcdef123456', text: '便签' }],
      comment: () => {},
      like: () => {
        likes++;
      },
    } as never,
  });
  const ctx: ToolContext = {
    peer: 'wechat:a:b',
    turnId: 'turn-dedupe',
    vision: false,
    canSpeak: true,
    tz: TZ,
    now: () => NOW,
  };
  const s1 = await tools.execute('say', { who: '小李', text: '在吗' }, ctx, () => {});
  const s2 = await tools.execute('say', { who: '小李', text: '在吗' }, ctx, () => {});
  assert.equal(talks, 1);
  assert.match(s1.text, /给 小李 发了微信/);
  assert.match(s2.text, /没重复做/);

  await tools.execute('react', { id: 'note-ab', like: true }, ctx, () => {});
  const r2 = await tools.execute('react', { id: 'note-ab', like: true }, ctx, () => {});
  assert.equal(likes, 1);
  assert.match(r2.text, /没重复做/);

  const s3 = await tools.execute(
    'say',
    { who: '小李', text: '在吗' },
    { ...ctx, turnId: 'turn-next' },
    () => {},
  );
  assert.equal(talks, 2);
  assert.doesNotMatch(s3.text, /没重复做/);
});

test('碰撞：worry 拍失败不写 last-wake 冷却，约 5 分钟重排且不错误了结；成功才写冷却并 settle', async (t) => {
  const store = tempStore(t);
  const dir = mkdtempSync(join(tmpdir(), 'atri-rt-extra-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = new Settings(store, 'persona');
  settings.update({ sleepStart: 60, sleepEnd: 60, heartbeat: true });
  let clock = NOW;
  const peer = 'wechat:w:b';
  store.ensurePeer(peer);
  store.addWorry(peer, { content: '问他退烧没', dueAt: clock - 1000 });
  store.setJob(peer, 'worry', clock - 100);

  const rt = new LifeRuntime({
    store,
    settings,
    gateway: {} as never,
    prompt: {} as never,
    tools: {} as never,
    memory: {} as never,
    world: { step: () => {} } as never,
    people: {} as never,
    stickers: {} as never,
    wall: {} as never,
    bridge: {} as never,
    tieba: {} as never,
    dataDir: dir,
    now: () => clock,
    sleep: async () => {},
  });
  const internal = rt as unknown as {
    pumpOutbox: () => Promise<void>;
    maintenance: () => void;
    runBeatSafe: () => Promise<boolean>;
  };
  internal.pumpOutbox = async () => {};
  internal.maintenance = () => {};

  internal.runBeatSafe = async () => false;
  await rt.tick();
  assert.equal(store.setting<number>(`worry:last-wake:${peer}`, 0), 0);
  const job1 = store.jobs().find((j) => j.peer === peer && j.kind === 'worry');
  assert.ok(job1);
  assert.ok(
    job1.due_at <= clock + 6 * 60_000,
    `失败后应在 5 分钟左右重排，实际 ${job1.due_at - clock}ms`,
  );
  assert.equal(store.dueWorries(peer).length, 1, '失败时一次性心事不能被错误了结');

  internal.runBeatSafe = async () => true;
  clock = job1.due_at + 1000;
  store.setJob(peer, 'worry', clock - 10);
  await rt.tick();
  assert.equal(store.setting<number>(`worry:last-wake:${peer}`, 0), clock);
  assert.equal(store.dueWorries(peer).length, 0);
});

test('碰撞：关系演化聚合所有 peer 昨日互动而非只看 peers()[0]', (t) => {
  const store = tempStore(t);
  store.ensurePeer('wechat:aaa:0');
  store.ensurePeer('wechat:zzz:1');
  const base = Date.UTC(2026, 11, 27, 4, 0, 0);
  for (let i = 0; i < 8; i++) {
    store.appendRawEvent(
      'wechat:zzz:1',
      'received',
      JSON.stringify({ text: `hi${i}` }),
      null,
      base + i * 60_000,
    );
    store.appendRawEvent(
      'wechat:zzz:1',
      'said',
      JSON.stringify({ type: 'text', text: `yo${i}` }),
      null,
      base + i * 60_000 + 20_000,
    );
  }
  evolveCloseness(store, Date.UTC(2026, 11, 28, 2, 0, 0), TZ);
  assert.ok(store.self().closeness > 0.25, `实际 ${store.self().closeness}`);
});

test('沙箱：dockerSpec 注入 HOME/PIP_USER 持久化 pip 包；孤儿持有 stdout 不 EOF 时硬收尾按时结算', async (t) => {
  const spec = dockerSpec('atri-sandbox', false, '/host/work', '/host/home', TZ, 1024).join(' ');
  assert.ok(spec.includes('HOME=/home/node'));
  assert.ok(spec.includes('PIP_USER=1'));
  assert.ok(spec.includes('type=bind,src=/host/home,dst=/home/node'));

  const dir = tempDir(t);
  const root = join(dir, 'sandbox');
  mkdirSync(root, { recursive: true });
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  copyFileSync(
    process.execPath,
    join(binDir, process.platform === 'win32' ? 'docker.exe' : 'docker'),
  );
  // Node 启动器会把 argv[1] 解析成绝对路径（...\exec），故按 basename 判定子命令；
  // 所有分支都在 --require 预加载阶段直接处理完并 exit/常驻，不进入 Node 入口脚本加载。
  writeFileSync(join(binDir, 'noop.cjs'), '// noop\n');
  writeFileSync(
    join(binDir, 'pre.cjs'),
    `const path = require('node:path');
const M = require('node:module');
const raw = process.argv.slice(1);
const sub = path.basename(String(raw[0] || ''));
if (sub === 'exec') {
  const args = raw.slice(1);
  // 把 Node 入口脚本（'exec' 被解析成 cwd/exec）重定向到空模块，避免 MODULE_NOT_FOUND 提前退出
  const noopPath = ${JSON.stringify(join(binDir, 'noop.cjs'))};
  const origResolve = M._resolveFilename;
  M._resolveFilename = function (req, ...rest) {
    if (path.basename(String(req)) === 'exec') return noopPath;
    return origResolve.call(this, req, ...rest);
  };
  if (args.join(' ').includes('/proc/')) process.exit(0);
  // 模拟容器内命令：持续运行直到被沙箱超时清理杀掉（绝不走到 process.exit）
  setInterval(() => {}, 1000);
} else {
  process.exit(0);
}
`,
  );

  const sandbox = new Sandbox(root, {
    enabled: () => true,
    sizeLimitBytes: () => 0,
    timeoutMs: () => 250,
    network: () => false,
    killSettleMs: 200,
  });
  (sandbox as unknown as { nestReady: boolean }).nestReady = true;
  const execOnce = (
    sandbox as unknown as {
      execOnce: (
        cmd: string,
        started: number,
        sig?: AbortSignal,
        rem?: () => number,
      ) => Promise<{
        result: { timedOut: boolean; ok: boolean; stderr: string; code: number | null };
      }>;
    }
  ).execOnce.bind(sandbox);

  const oldPath = process.env.PATH;
  const oldOpts = process.env.NODE_OPTIONS;
  const oldUrl = process.env.FAKE_DOCKER_URL;
  process.env.PATH = `${binDir}${delimiter}${oldPath}`;
  process.env.NODE_OPTIONS = `--require ${join(binDir, 'pre.cjs')}`;
  try {
    const t0 = Date.now();
    const out = await execOnce('sleep 999', Date.now(), undefined, () => 250);
    const elapsed = Date.now() - t0;
    assert.equal(out.result.timedOut, true, `code=${out.result.code} stderr=${out.result.stderr}`);
    assert.ok(elapsed < 5000, `超时收尾耗时过长：${elapsed}ms`);
  } finally {
    process.env.PATH = oldPath;
    if (oldOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldOpts;
    if (oldUrl === undefined) delete process.env.FAKE_DOCKER_URL;
    else process.env.FAKE_DOCKER_URL = oldUrl;
  }
});
