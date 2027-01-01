import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { OpenAIModel, ModelError, type Completion, type ChatMessage } from '../src/llm.js';
import { RoutedModel } from '../src/model-router.js';
import { EmbeddingClient, MemoryIndex } from '../src/memory-vectors.js';
import { feel, computeHeart, projectState } from '../src/domain.js';
import { TiebaSense } from '../src/environment/tieba.js';
import { ToolHost, parseInlineStickers } from '../src/tools.js';
import { LifeEngine } from '../src/life.js';
// @ts-expect-error 纯 ESM 运维脚本无单独 .d.ts
import { runBackup } from '../scripts/backup.mjs';
// @ts-expect-error 纯 ESM 运维脚本无单独 .d.ts
import { runRestore } from '../scripts/restore.mjs';

const tempDir = (t: { after(fn: () => void | Promise<void>): void }, prefix: string, close?: () => void | Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    try { await close?.(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return dir;
};

test('模型网关：SSE 多字节分片、工具参数增量聚合与 usage 解析', async () => {
  const frames = [
    'data: {"choices":[{"delta":{"role":"assistant","content":"晚上"}}]}\n',
    'data: {"choices":[{"delta":{"content":"好呀"}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"send_","arguments":"{\\"text\\":"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"在呢\\"}"}}]}}]}\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20,"prompt_tokens_details":{"cached_tokens":6}}}\n',
    'data: [DONE]\n',
  ];
  // 把一个 UTF-8 中文字节序列拦腰切断，验证跨 chunk 解码不碎。
  const raw = new TextEncoder().encode(frames.join(''));
  const mid = raw.indexOf(new TextEncoder().encode('晚')[0]!) + 1;
  const chunked = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(raw.slice(0, mid)); controller.enqueue(raw.slice(mid)); controller.close(); },
  });
  const model = new OpenAIModel({ baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm', timeoutMs: 5_000 }, async () => new Response(chunked, { headers: { 'content-type': 'text/event-stream' } }));
  const { TOOL_DEFINITIONS } = await import('../src/tools.js');
  const result = await model.complete([], TOOL_DEFINITIONS, 100, undefined, { stream: true });
  assert.equal(result.text, '晚上好呀');
  assert.equal(result.toolCalls[0]?.name, 'send_');
  assert.equal(result.toolCalls[0]?.arguments, '{"text":"在呢"}');
  assert.equal(result.incompleteArgs, false);
  assert.equal(result.usage?.cachedTokens, 6);
});

test('模型网关：忽略 stream 返回 JSON 的桩正常解析；400 不支持推理强度自动摘除并学习', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const model = new OpenAIModel({ baseUrl: 'https://mock.local/v1', apiKey: 'k', model: 'm', timeoutMs: 5_000, reasoningEffort: 'high' }, async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if ('reasoning_effort' in body) return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '降级成功' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  });
  assert.equal((await model.complete([], [], 100)).text, '降级成功');
  assert.equal((await model.complete([], [], 100)).text, '降级成功');
  assert.equal(bodies.length, 3);
  assert.equal('stream' in bodies[2]!, true, '仅推理强度不支持，不影响流式');
  assert.equal('reasoning_effort' in bodies[1]!, false);
});

test('RoutedModel：400 参数不支持不误切备用也不冷却；429/网络故障才切', async () => {
  let calls = 0;
  const model = new RoutedModel(() => ({
    primary: { baseUrl: 'https://p.example/v1', apiKey: 'k', model: 'p', timeoutMs: 5_000 },
    fallback: { baseUrl: 'https://f.example/v1', apiKey: 'k', model: 'f', timeoutMs: 5_000 },
  }), (async () => { calls++; return new Response('bad model parameter', { status: 400 }); }) as typeof fetch);
  await assert.rejects(model.complete([], [], 100), (error: unknown) => error instanceof ModelError && error.kind === 'capability');
  assert.equal(calls, 1);
  assert.equal(model.status().cooling, false);
});

test('心理动力学：calm 哄好怒气但保留开心，相冲压制负面；想念与赌气随未接主动回合累积', () => {
  const baseStore = new Store(':memory:');
  const baseState = baseStore.readState();
  baseStore.close();
  let state = feel({ ...projectState({ ...baseState, updatedAt: 0 }, 0, 'UTC'), updatedAt: 0 }, 'joy', 0.8, '考试过了', 0);
  state = feel(state, 'angry', 0.85, '被误会了', 1_000);
  const joyAfterConflict = state.feelings?.joy?.intensity ?? 0;
  assert.ok(joyAfterConflict < 0.6 && joyAfterConflict > 0.2, '强烈的对立情绪应当互相冲淡但留有余温');
  const calm = feel(state, 'calm', 0.9, '被认真哄好了', 2_000);
  assert.ok((calm.feelings?.angry?.intensity ?? 0) < 0.35, 'calm 应当明显散掉怒气');
  assert.ok((calm.feelings?.joy?.intensity ?? 0) >= joyAfterConflict - 0.01, 'calm 不能把原本的开心抹掉');

  const hour = 3_600_000;
  const heart = computeHeart({
    events: [{ kind: 'user', createdAt: 0 }],
    deliveries: [1, 2, 3].map((i) => ({ channel: 'wechat', status: 'sent', createdAt: i * 30 * 60_000 })),
    lastContactAt: 0, closeness: 0.7, connectionNeed: 0.8, now: 4 * hour,
  });
  assert.equal(heart.unreciprocatedTurns, 3);
  assert.ok(heart.pout >= 0.6, `赌气应累积，实际 ${heart.pout}`);
});

test('记忆向量：本地哈希向量召回相近表达、supersede 后不召回旧事实；远端滴灌失败不阻断本地检索', async (t) => {
  const dir = tempDir(t, 'vec-test-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'));
  const host = new ToolHost(store, { workDir: join(dir, 'art') });
  await host.execute('remember', JSON.stringify({ fact: '夏生对芒果过敏，吃了一点都会起疹子', kind: 'preference', importance: 0.9, tags: ['过敏', '饮食'] }));
  assert.ok(store.memories().length === 1);
  const oldId = store.memories()[0]!.id;
  const second = await host.execute('remember', JSON.stringify({ fact: '夏生后来做了脱敏治疗，已经能吃少量芒果了', kind: 'event', importance: 0.9, supersedes: oldId }));
  assert.ok(second && store.memories().length === 1);
  assert.equal(store.memories({ includeForgotten: true }).length, 2);

  let remoteCalls = 0;
  const client = new EmbeddingClient(() => ({ baseUrl: 'https://embed.local/v1', model: 'emb-1', apiKey: 'k' }), (async () => {
    remoteCalls++;
    return new Response('upstream down', { status: 503 });
  }) as typeof fetch);
  const index = new MemoryIndex(store, client);
  await assert.doesNotReject(index.tickBackfill());
  assert.equal(remoteCalls, 1);
  assert.ok(index.status().lastError?.includes('503'));
  index.indexLocal(store.memories()[0]!);
  const found = index.search('芒果过敏怎么办', 3);
  assert.equal(found.length, 1);
  assert.match(found[0]!.body, /脱敏治疗/);
});

test('贴吧每日回帖上限：0 拒发、跨日重置、结果未知保守占额，状态实时返回今日已回', async (t) => {
  const dir = tempDir(t, 'tieba-quota-', () => store.close());
  let now = Date.UTC(2026, 4, 1, 4); // 12:00 上海
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const calls: string[] = [];
  let unknownNext = false;
  const tieba = new TiebaSense({
    enabled: () => true,
    dailyReplyLimit: () => 2,
    timeZone: () => 'Asia/Shanghai',
    now: () => now,
    store,
    credentialKey: () => 'quota-test-key-123456',
    transport: async (args) => {
      const joined = args.join(' ');
      calls.push(joined);
      if (joined.includes('dc/common/tbs')) return Buffer.concat([Buffer.from(JSON.stringify({ tbs: 'abc123', is_login: 1 })), Buffer.from('\n--HTTP:200', 'utf8')]);
      if (joined.includes('/c/f/frs/page')) return Buffer.concat([Buffer.from(JSON.stringify({ error_code: 0, forum: { id: '9' }, thread_list: [] })), Buffer.from('\n--HTTP:200', 'utf8')]);
      if (unknownNext) return Buffer.from('<html>502</html>\n--HTTP:502', 'utf8');
      return Buffer.concat([Buffer.from([0x0a, 0x02, 0x08, 0x00]), Buffer.from('\n--HTTP:200', 'utf8')]);
    },
  });
  tieba.setReplyEnabled(true);
  tieba.setCredential('BDUSS=local-test-bduss-only');
  assert.equal(tieba.status().dailyReplyLimit, 2);
  assert.equal(tieba.status().todayReplies, 0);

  // 先把限额调到 0，一发也不许出门。
  (tieba as unknown as { options: { dailyReplyLimit?: () => number } }).options.dailyReplyLimit = () => 0;
  await assert.rejects(tieba.reply('测试吧', '10001', '你好'), /每日上限/);
  assert.equal(tieba.status().todayReplies, 0);
  (tieba as unknown as { options: { dailyReplyLimit?: () => number } }).options.dailyReplyLimit = () => 2;

  // 结果未知保守计 1 次；再成功 1 次达到上限 2，第三次在发请求前被拦下。
  unknownNext = true;
  await assert.rejects(tieba.reply('测试吧', '10001', '第一条'), /未知/);
  assert.equal(tieba.status().todayReplies, 1);
  unknownNext = false;
  await tieba.reply('测试吧', '10001', '第二条');
  assert.equal(tieba.status().todayReplies, 2);
  const beforeBlocked = calls.length;
  await assert.rejects(tieba.reply('测试吧', '10001', '第四条'), /已达每日上限/);
  assert.equal(calls.length, beforeBlocked, '达到上限后不能再发出网络请求');

  // 跨日自动重置
  now += 24 * 3_600_000;
  assert.equal(tieba.status().todayReplies, 0);
});

test('工具：内联表情解析、轮内去重、cancel_schedule、read_history 与模型视觉回执回填', async (t) => {
  const dir = tempDir(t, 'tool-upgrade-', () => store.close());
  let now = Date.UTC(2026, 0, 1, 12);
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const host = new ToolHost(store, { workDir: join(dir, 'art') });
  assert.deepEqual(parseInlineStickers('早安呀 [表情：开心] 今天天气好 [表情：抱]'), { cleanText: '早安呀  今天天气好', sticker: '开心' });

  const seen = new Map();
  const context = { turnSeen: seen };
  // 空参数两次调用 read_file 不会去重（只拦现实副作用工具），发送微信未配置时应返回真实未发出且不崩。
  const firstSend = await host.execute('send_wechat', JSON.stringify({ text: '在吗' }), context);
  const secondSend = await host.execute('send_wechat', JSON.stringify({ text: '在吗' }), context);
  assert.match(secondSend.text, /本轮相同动作已执行过/);
  assert.equal(store.deliveries().length, 1, '轮内去重不应产生两条投递账本');
  void firstSend;

  store.scheduleThought({ id: '11111111-1111-4111-8111-111111111111', thought: '喝水', dueAt: now + 120_000, createdAt: now });
  const cancelled = await host.execute('cancel_schedule', JSON.stringify({ id: '11111111-1111-4111-8111-111111111111' }));
  assert.match(cancelled.text, /已经放下这件心事/);
  assert.equal(store.pendingThoughts(10).length, 0);
  store.appendEvent('user', '我以前提过的事', now);
  const history = await host.execute('read_history', JSON.stringify({ query: '以前' }));
  assert.match(history.text, /我以前提过的事/);

  // 模型在 draw 后收到标准 user 视觉块，能真正“看到”图片再回复。
  const calls: ChatMessage[][] = [];
  let round = 0;
  const model = {
    async complete(messages: ChatMessage[]): Promise<Completion> {
      calls.push(messages);
      round++;
      if (round === 1) return { text: '', toolCalls: [{ id: 'd1', name: 'read_file', arguments: JSON.stringify({ path: 'pic.png' }) }] };
      return { text: '我看到了你画的晚霞。', toolCalls: [] };
    },
  };
  const { SandboxHand } = await import('../src/environment/sandbox-hand.js');
  const hand = new SandboxHand(dir, { enabled: () => true, sizeLimitBytes: () => 5 * 1024 * 1024, network: () => false });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await hand.write('pic.png', '');
  await import('node:fs/promises').then((fs) => fs.writeFile(join(dir, 'pic.png'), png));
  const hostWithSandbox = new ToolHost(store, { workDir: join(dir, 'art'), sandbox: hand });
  const life = new LifeEngine(store, model, hostWithSandbox, { timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => now);
  const result = await life.chat('看看工作区里的 pic.png');
  assert.equal(result.text, '我看到了你画的晚霞。');
  const visual = calls[1]!.find((message) => message.role === 'user' && Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url'));
  assert.ok(visual, '工具读到的图片应以标准 user 视觉块回填给模型');
});

test('模型工具轮次耗尽：无工具收尾最多补问一次，模型连续坚持工具也强制结束不死循环', async (t) => {
  const dir = tempDir(t, 'loop-guard-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'));
  let calls = 0;
  const stubborn = {
    async complete(): Promise<Completion> {
      calls++;
      return { text: '', toolCalls: [{ id: `t${calls}`, name: 'remember', arguments: JSON.stringify({ fact: 'x', kind: 'event', importance: 0.5 }) }] };
    },
  };
  const life = new LifeEngine(store, stubborn, new ToolHost(store, { workDir: join(dir, 'art') }), { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 });
  await life.chat('试试防死循环');
  assert.equal(calls, 4, '2 轮正常工具 + 1 次无工具调用 + 1 次补问，之后必须停止');
});

test('CLI 备份与恢复：VACUUM INTO 快照完整、恢复前自动留安全回滚点并可往返', async (t) => {
  const dir = tempDir(t, 'cli-backup-');
  const dbPath = join(dir, 'life.sqlite');
  let store = new Store(dbPath);
  store.appendEvent('thought', '备份前的心事', Date.now());
  store.close();

  const backupResult = runBackup({ dataDir: dir });
  assert.equal(backupResult.ok, true);
  assert.equal(existsSync(backupResult.file), true);

  store = new Store(dbPath);
  store.appendEvent('thought', '备份之后才写进去的事', Date.now());
  store.close();

  // 模拟一个会阻断恢复的 3000 端口占用（用当前不可能监听的 127.0.0.1:1 探测应失败，从而允许在非运行状态恢复）
  const restoreResult = await runRestore({ file: backupResult.file, dataDir: dir, port: 1, yes: true });
  assert.equal(restoreResult.ok, true);
  assert.ok(restoreResult.safetyBackup && existsSync(restoreResult.safetyBackup));

  store = new Store(dbPath);
  try {
    const contents = store.events(50).map((e) => e.content);
    assert.ok(contents.includes('备份前的心事'));
    assert.equal(contents.includes('备份之后才写进去的事'), false);
  } finally { store.close(); }
});

test('二次审核：纯文本 maxTokens 截断保留正文不吞回复；inbound_work 恢复 cutoff 避开在途合并批', async (t) => {
  const dir = tempDir(t, 'audit-fix-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'));
  const model = { async complete(): Promise<Completion> { return { text: '这句话说到一半被截断了但前面的心意是真的', truncated: true, incompleteArgs: false, toolCalls: [] }; } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'art') }), { timeZone: 'Asia/Shanghai', maxTokens: 50, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 });
  const result = await life.chat('说点什么');
  assert.match(result.text, /心意是真的/);

  const base = Date.now() - 120_000;
  store.saveInboundWork({ eventKey: 'wechat:fresh-1', source: 'wechat', text: '刚发还在合并窗口', media: [] }, Date.now() - 5_000);
  store.saveInboundWork({ eventKey: 'wechat:old-1', source: 'wechat', text: '残留第一件', media: [] }, base);
  store.saveInboundWork({ eventKey: 'wechat:old-2', source: 'wechat', text: '残留第二件', media: [] }, base + 1_000);
  assert.deepEqual(store.recoverableInboundWork(20, Date.now() - 30_000).map((i) => i.eventKey), ['wechat:old-1', 'wechat:old-2']);
});

test('前端抽屉开关语义：点击隐藏的抽屉应设为打开（willOpen=target.hidden），防止回归恒关取反 bug', async () => {
  const { readFileSync } = await import('node:fs');
  const mainSource = readFileSync(new URL('../public/js/main.js', import.meta.url), 'utf8');
  assert.match(mainSource, /const willOpen = target\.hidden;[\s\S]*?target\.hidden = !willOpen;/);
  assert.doesNotMatch(mainSource, /const open = !target\.hidden;/);
  const coreSource = readFileSync(new URL('../public/js/core.js', import.meta.url), 'utf8');
  assert.match(coreSource, /let closeActiveModal = null;/, 'openModal 必须声明 closeActiveModal，否则所有确认弹窗 ReferenceError');
});
