import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter, type Transport } from '../src/model/router.js';
import { decode, encode } from '../src/model/http.js';
import { RequestError, type Completion, type Endpoint, type Message } from '../src/model/types.js';

const endpoint = (model: string): Endpoint => ({
  format: 'openai',
  baseUrl: 'https://example.org',
  apiKey: 'test-secret',
  model,
  vision: false,
  timeoutMs: 1000,
  maxTokens: 100,
  inputTokens: 2000,
  retries: 2,
});
const messages: Message[] = [
  { role: 'system', content: 'stable', cache: true },
  { role: 'user', content: 'hello' },
];
const completion = (): Completion => ({
  message: { role: 'assistant', content: 'ok' },
  usage: { input: 10, output: 1, cached: 5 },
});

function setup(transport: Transport) {
  let now = 1000;
  const routes = { primary: endpoint('primary'), fallback: endpoint('fallback') };
  const router = new ModelRouter(() => routes, transport, {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0.5,
  });
  return {
    router,
    routes,
    options: () => ({ deadlineAt: now + 30_000 }),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('主渠道重试耗尽后使用备用，连续三轮失败冷却一小时，恢复成功清零', async () => {
  const calls: string[] = [];
  let healthy = false;
  const env = setup(async (config) => {
    calls.push(config.model);
    if (config.model === 'primary' && !healthy) throw new RequestError('offline', 'transport');
    return completion();
  });
  for (let i = 0; i < 3; i++)
    assert.equal((await env.router.complete(messages, [], env.options())).channel, 'fallback');
  assert.equal(calls.filter((value) => value === 'primary').length, 9);
  assert.equal(env.router.status().failures, 3);
  const cooldown = env.router.status().cooldownUntil;
  await env.router.complete(messages, [], env.options());
  assert.equal(calls.filter((value) => value === 'primary').length, 9);
  env.advance(3_600_001);
  healthy = true;
  assert.equal((await env.router.complete(messages, [], env.options())).channel, 'primary');
  assert.ok(cooldown > 0);
  assert.deepEqual(env.router.status(), { failures: 0, cooldownUntil: 0, probing: false });
});

test('成功切断连续失败，配置更改重置渠道状态', async () => {
  let fail = true;
  const env = setup(async (config) => {
    if (config.model === 'primary' && fail) throw new RequestError('offline', 'transport');
    return completion();
  });
  await env.router.complete(messages, [], env.options());
  fail = false;
  await env.router.complete(messages, [], env.options());
  assert.equal(env.router.status().failures, 0);
  fail = true;
  await env.router.complete(messages, [], env.options());
  env.routes.primary.model = 'replacement';
  assert.equal(env.router.status().failures, 0);
});

test('用户取消不重试、不调用备用、不增加失败计数', async () => {
  const controller = new AbortController();
  let calls = 0;
  const env = setup(async () => {
    calls++;
    controller.abort();
    throw new Error('aborted');
  });
  await assert.rejects(
    env.router.complete(messages, [], { ...env.options(), signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(calls, 1);
  assert.equal(env.router.status().failures, 0);
});

test('流式探测自愈：400+stream 切流式重试并永久记住，非流式 400 不触发', async () => {
  const persisted: string[] = [];
  const modes: string[] = [];
  const env = setup(async (config, _messages, _tools, options) => {
    modes.push(options.onDelta ? 'stream' : 'plain');
    if (config.model === 'primary' && !options.onDelta)
      throw new RequestError(
        '模型渠道返回 HTTP 400',
        'http',
        400,
        undefined,
        'streaming is required for this model',
      );
    return completion();
  });
  // 主渠道非流式 400（错误体点名 stream）→ 本轮切流式重试成功，探测结果持久化。
  assert.equal((await env.router.complete(messages, [], env.options())).channel, 'primary');
  assert.deepEqual(modes, ['plain', 'stream']);
  assert.equal(persisted.length, 0); // setup 未接 streamPersist，只验证内存记忆
  // 下一轮直接流式起步（渠道偏好已被记住）。
  await env.router.complete(messages, [], env.options());
  assert.deepEqual(modes, ['plain', 'stream', 'stream']);
  // 非 stream 的 400 不触发切换：重试耗尽走 fallback。
  const plain: string[] = [];
  const env2 = setup(async (config, _messages, _tools, options) => {
    plain.push(options.onDelta ? 'stream' : 'plain');
    if (config.model === 'primary')
      throw new RequestError('模型渠道返回 HTTP 400', 'http', 400, undefined, 'invalid model');
    return completion();
  });
  assert.equal((await env2.router.complete(messages, [], env2.options())).channel, 'fallback');
  assert.ok(!plain.includes('stream'));
});

test('流式探测自愈：streamPersist 持久化与 streamRestore 重启恢复', async () => {
  const saved = new Map<string, boolean>();
  let now = 1000;
  const routes = { primary: endpoint('primary'), fallback: endpoint('fallback') };
  let firstCall = true;
  const router = new ModelRouter(
    () => routes,
    async (_config, _messages, _tools, options) => {
      if (firstCall && !options.onDelta) {
        firstCall = false;
        throw new RequestError('模型渠道返回 HTTP 400', 'http', 400, undefined, 'stream required');
      }
      return completion();
    },
    {
      now: () => now,
      sleep: async () => {},
      streamRestore: (fingerprint) => saved.get(fingerprint) ?? false,
      streamPersist: (fingerprint) => saved.set(fingerprint, true),
    },
  );
  const options = { deadlineAt: now + 30_000 };
  // 首轮：非流式 400+stream → 切流式重试成功 + 持久化。
  assert.equal((await router.complete(messages, [], options)).channel, 'primary');
  assert.equal(saved.size, 1);
  // 模拟重启：新路由器从持久层恢复，直接流式起步且一次成功。
  let restoredCalls = 0;
  const reborn = new ModelRouter(
    () => routes,
    async (_config, _messages, _tools, options) => {
      restoredCalls++;
      assert.ok(options.onDelta, '恢复后应直接流式');
      return completion();
    },
    {
      now: () => now,
      sleep: async () => {},
      streamRestore: (fingerprint) => saved.get(fingerprint) ?? false,
    },
  );
  assert.equal((await reborn.complete(messages, [], options)).channel, 'primary');
  assert.equal(restoredCalls, 1);
});

test('主渠道能力或预算不匹配可走备用，不污染故障计数', async () => {
  let calls = 0;
  const env = setup(async () => {
    calls++;
    return completion();
  });
  env.routes.fallback.vision = true;
  env.routes.fallback.inputTokens = 8000;
  const result = await env.router.complete(
    [{ role: 'user', content: 'image', images: ['data:image/png;base64,YQ=='] }],
    [],
    env.options(),
  );
  assert.equal(result.channel, 'fallback');
  assert.equal(calls, 1);
  assert.equal(env.router.status().failures, 0);
});

test('HTTP 401 不重试，仍可备用', async () => {
  const calls: string[] = [];
  const env = setup(async (config) => {
    calls.push(config.model);
    if (config.model === 'primary') throw new RequestError('unauthorized', 'http', 401);
    return completion();
  });
  await env.router.complete(messages, [], env.options());
  assert.deepEqual(calls, ['primary', 'fallback']);
});

test('主渠道接近截止仍给备用保留一次请求时间', async () => {
  let now = 1000;
  const deadlines: number[] = [];
  const primary = endpoint('primary');
  const fallback = endpoint('fallback');
  const router = new ModelRouter(
    () => ({ primary, fallback }),
    async (config, _messages, _tools, options) => {
      deadlines.push(options.deadlineAt);
      if (config.model === 'primary') {
        now = options.deadlineAt;
        throw new RequestError('timeout', 'transport');
      }
      return completion();
    },
    { now: () => now },
  );
  const result = await router.complete(messages, [], { deadlineAt: 6000 });
  assert.equal(result.channel, 'fallback');
  assert.deepEqual(deadlines, [5000, 6000]);
});

test('跨协议回放工具调用只携带目标协议需要的字段', () => {
  const history: Message[] = [
    ...messages,
    {
      role: 'assistant',
      content: '',
      calls: [{ id: 'tool-1', name: 'read', arguments: { path: 'a' } }],
      provider: 'gemini',
      native: [
        {
          functionCall: { name: 'read', args: { path: 'a' } },
          thoughtSignature: 'private-signature',
        },
      ],
    },
    { role: 'tool', content: '{"result":"data"}', callId: 'tool-1', name: 'read' },
  ];
  const config = endpoint('test');
  config.format = 'anthropic';
  const anthropic = encode(config, history, []);
  assert.ok(JSON.stringify(anthropic.body).includes('tool_use'));
  assert.ok(!JSON.stringify(anthropic.body).includes('private-signature'));
  config.format = 'gemini';
  const gemini = encode(config, history, []);
  assert.ok(JSON.stringify(gemini.body).includes('private-signature'));
  config.format = 'openai';
  const openai = encode(config, history, []);
  assert.ok(!JSON.stringify(openai.body).includes('private-signature'));
  assert.equal(openai.body.messages[2].tool_calls[0].function.arguments, '{"path":"a"}');
});

test('三种协议统一用量和工具结构，拒绝空内容', () => {
  const config = endpoint('test');
  const openai = decode(config, {
    choices: [{ message: { content: '<think>hidden</think>hello' } }],
    usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
  });
  assert.equal(openai.message.content, 'hello');
  assert.deepEqual(openai.usage, { input: 12, output: 3, cached: 8 });
  config.format = 'anthropic';
  const anthropic = decode(config, {
    content: [{ type: 'tool_use', id: 'a', name: 'read', input: {} }],
    usage: {
      input_tokens: 3,
      cache_read_input_tokens: 8,
      cache_creation_input_tokens: 2,
      output_tokens: 1,
    },
  });
  assert.equal(anthropic.usage.input, 13);
  assert.equal(anthropic.message.calls?.[0]?.name, 'read');
  config.format = 'gemini';
  assert.equal(
    decode(config, {
      candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'hello' }] } }],
    }).message.content,
    'hello',
  );
  assert.throws(() => decode(config, {}), RequestError);
});

test('Responses 协议：instructions 承接 system，工具与图片按 input 数组回放', () => {
  const history: Message[] = [
    ...messages,
    {
      role: 'assistant',
      content: '',
      calls: [{ id: 'tool-1', name: 'read', arguments: { path: 'a' } }],
    },
    { role: 'tool', content: '{"result":"data"}', callId: 'tool-1', name: 'read' },
    { role: 'user', content: '看图', images: ['data:image/png;base64,aGk='] },
  ];
  const config = endpoint('test');
  config.format = 'responses';
  const request = encode(config, history, [
    { name: 'read', description: '读文件', parameters: { type: 'object' } },
  ]);
  assert.equal(request.url, 'https://example.org/v1/responses');
  assert.equal(request.body.instructions, 'stable');
  assert.equal(request.body.tools[0].type, 'function');
  assert.equal(request.body.tools[0].name, 'read');
  assert.ok(!('function' in request.body.tools[0]));
  // input 顺序：用户文本 → function_call → function_call_output → 带图用户消息
  assert.deepEqual(request.body.input[0], { role: 'user', content: 'hello' });
  assert.equal(request.body.input[1].type, 'function_call');
  assert.equal(request.body.input[1].call_id, 'tool-1');
  assert.equal(request.body.input[1].arguments, '{"path":"a"}');
  assert.equal(request.body.input[2].type, 'function_call_output');
  assert.equal(request.body.input[2].call_id, 'tool-1');
  assert.deepEqual(request.body.input[3].content, [
    { type: 'input_text', text: '看图' },
    { type: 'input_image', image_url: 'data:image/png;base64,aGk=', detail: 'auto' },
  ]);
});

test('Responses 协议：output 数组解析文本与工具调用，兼容 completed 包裹', () => {
  const config = endpoint('test');
  config.format = 'responses';
  const direct = decode(config, {
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"path":"a"}' },
    ],
    usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 8 } },
  });
  assert.equal(direct.message.content, 'hello');
  assert.deepEqual(direct.usage, { input: 12, output: 3, cached: 8 });
  assert.equal(direct.message.calls?.[0]?.name, 'read');
  const wrapped = decode(config, {
    type: 'response.completed',
    response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  assert.equal(wrapped.message.content, 'ok');
  assert.throws(() => decode(config, {}), RequestError);
});
