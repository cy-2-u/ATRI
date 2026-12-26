import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter, type Transport } from '../src/model/router.js';
import { decode, encode, httpTransport } from '../src/model/http.js';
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
  { role: 'system', content: 'stable' },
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

test('三次尝试：主渠道两次失败后第三次正好走备用，连续三轮失败冷却一小时，恢复成功清零', async () => {
  const calls: string[] = [];
  let healthy = false;
  const env = setup(async (config) => {
    calls.push(config.model);
    if (config.model === 'primary' && !healthy) throw new RequestError('offline', 'transport');
    return completion();
  });
  assert.equal((await env.router.complete(messages, [], env.options())).channel, 'fallback');
  assert.deepEqual(calls, ['primary', 'primary', 'fallback'], '总三次尝试：主、主、备');
  for (let i = 0; i < 2; i++)
    assert.equal((await env.router.complete(messages, [], env.options())).channel, 'fallback');
  assert.equal(calls.filter((value) => value === 'primary').length, 6);
  assert.equal(calls.filter((value) => value === 'fallback').length, 3);
  assert.equal(env.router.status().failures, 3);
  const cooldown = env.router.status().cooldownUntil;
  await env.router.complete(messages, [], env.options());
  assert.equal(calls.filter((value) => value === 'primary').length, 6);
  env.advance(3_600_001);
  healthy = true;
  assert.equal((await env.router.complete(messages, [], env.options())).channel, 'primary');
  assert.ok(cooldown > 0);
  assert.deepEqual(env.router.status(), { failures: 0, cooldownUntil: 0, probing: false });
});

test('主渠道耗满两发后：备用接第三发，报错同时带两边原因', async () => {
  const calls: string[] = [];
  const env = setup(async (config) => {
    calls.push(config.model);
    throw new RequestError(
      config.model === 'primary' ? '主渠道连接失败（ECONNRESET）' : '备用渠道请求超时',
      'transport',
    );
  });
  await assert.rejects(
    () => env.router.complete(messages, [], env.options()),
    (error: unknown) =>
      error instanceof AggregateError &&
      /主渠道连接失败/.test(error.message) &&
      /备用渠道请求超时/.test(error.message),
  );
  assert.deepEqual(calls, ['primary', 'primary', 'fallback']);
});

test('主渠道冷却时备用作为唯一渠道按自己的重试次数尝试', async () => {
  const calls: string[] = [];
  let primaryUp = false;
  const env = setup(async (config) => {
    calls.push(config.model);
    if (config.model === 'primary' && !primaryUp) throw new RequestError('offline', 'transport');
    if (config.model === 'fallback') throw new RequestError('fallback down', 'transport');
    return completion();
  });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => env.router.complete(messages, [], env.options()));
  }
  // 三轮主渠道各两次 + 备用各一次。
  assert.equal(calls.length, 9);
  calls.length = 0;
  await assert.rejects(() => env.router.complete(messages, [], env.options()));
  assert.deepEqual(
    calls,
    ['fallback', 'fallback', 'fallback'],
    '冷却期间备用按自己的 retries=2 打三发',
  );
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

test('渠道 400 不认结构化输出：本渠道摘 schema 重问成功并缓存，不再整轮暴毙或无谓切备用', async () => {
  const schema = { name: 'thought', schema: { type: 'object' } };
  const seen: (string | undefined)[] = [];
  const env = setup(async (_config, _messages, _tools, options) => {
    seen.push(options.schema?.name);
    if (options.schema)
      throw new RequestError('模型渠道返回 HTTP 400（渠道不认结构化输出）', 'http', 400);
    return completion();
  });
  assert.equal(
    (await env.router.complete(messages, [], { ...env.options(), schema })).channel,
    'primary',
  );
  assert.deepEqual(seen, ['thought', undefined]);
  // 第二次调用同渠道直接不带 schema（已记住它不认），不重复撞 400。
  assert.equal(
    (await env.router.complete(messages, [], { ...env.options(), schema })).channel,
    'primary',
  );
  assert.deepEqual(seen, ['thought', undefined, undefined]);
  // 非 schema 原因的 400（如参数错误）仍如实走备用并失败，不静默吞掉。
  const env2 = setup(async () => {
    throw new RequestError('模型渠道返回 HTTP 400：bad temperature', 'http', 400);
  });
  await assert.rejects(
    env2.router.complete(messages, [], { ...env2.options(), schema }),
    (error: unknown) => error instanceof AggregateError && /bad temperature/.test(error.message),
  );
});

test('decode 容错：error:null 不误判、content parts 数组拼接、工具参数裹代码块可解析', () => {
  const config = endpoint('test');
  const ok = decode(config, {
    error: null,
    choices: [
      {
        message: {
          content: [
            { type: 'text', text: '{"action":"speak"' },
            { type: 'text', text: '}' },
          ],
          tool_calls: [
            {
              id: 't1',
              function: { name: 'read_file', arguments: '```json\n{"path":"a.txt"}\n```' },
            },
            { id: 't2', function: { name: 'list_files', arguments: '' } },
          ],
        },
      },
    ],
  });
  assert.equal(ok.message.content, '{"action":"speak"}');
  assert.deepEqual(ok.message.calls?.[0]?.arguments, { path: 'a.txt' });
  assert.deepEqual(ok.message.calls?.[1]?.arguments, {});
  assert.throws(() => decode(config, { error: { message: 'upstream down' } }), RequestError);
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

test('HTTP 401 不重试立即熔断：一发即冷却 1h、备用接过省下的重试预算，换 Key 后立刻恢复', async () => {
  const calls: string[] = [];
  let primaryGood = false;
  let fallbackFirstFail = true;
  const env = setup(async (config) => {
    calls.push(config.model);
    if (config.model === 'primary') {
      if (!primaryGood) throw new RequestError('Invalid token', 'http', 401);
      return completion();
    }
    if (fallbackFirstFail) {
      fallbackFirstFail = false;
      throw new RequestError('备用瞬时抖动', 'transport');
    }
    return { ...completion(), message: { role: 'assistant', content: 'from fallback' } };
  });
  // 主渠道第 1 发就 401（只耗 1 发）→ 立即熔断 1h，备用承接剩余预算可重试 1 次。
  const first = await env.router.complete(messages, [], env.options());
  assert.equal(first.channel, 'fallback');
  assert.deepEqual(calls, ['primary', 'fallback', 'fallback']);
  assert.ok(env.router.status().cooldownUntil > 0);
  assert.match(env.router.status().lastError ?? '', /Invalid token/);

  // 冷却期内不再白打主渠道，备用按自己的重试次数直接扛。
  calls.length = 0;
  await env.router.complete(messages, [], env.options());
  assert.deepEqual(calls, ['fallback']);

  // 用户在管理页换了 Key：配置指纹变化立即重置熔断，不傻等 1 小时。
  primaryGood = true;
  env.routes.primary.apiKey = 'new-key';
  calls.length = 0;
  const recovered = await env.router.complete(messages, [], env.options());
  assert.equal(recovered.channel, 'primary');
  assert.deepEqual(calls, ['primary']);
  assert.equal(env.router.status().lastError, undefined);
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

test('OpenAI 侧缺 message/空正文等协议脏响应可重试：与 Responses 缺 output 同类', () => {
  const config = endpoint('test');
  const retryable = (error: unknown) =>
    error instanceof RequestError && error.retryable && error.kind === 'protocol';
  assert.throws(() => decode(config, {}), retryable);
  assert.throws(() => decode(config, { choices: [{ message: { content: '' } }] }), retryable);
  assert.throws(
    () =>
      decode(config, {
        choices: [{ message: { tool_calls: [{ id: 'c', function: { name: '' } }] } }],
      }),
    retryable,
  );
});

test('两种协议统一用量和工具结构，拒绝空内容', () => {
  const config = endpoint('test');
  const openai = decode(config, {
    choices: [{ message: { content: '<think>hidden</think>hello' } }],
    usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
  });
  assert.equal(openai.message.content, 'hello');
  assert.deepEqual(openai.usage, { input: 12, output: 3, cached: 8 });
  assert.throws(() => decode(config, {}), RequestError);
  assert.throws(() => decode(config, { choices: [{ message: { content: '' } }] }), RequestError);
});

test('Responses 协议：instructions 承接 system，工具与图片按 input 数组回放', () => {
  const history: Message[] = [
    ...messages,
    {
      role: 'assistant',
      content: '',
      calls: [{ id: 'tool-1', name: 'read', arguments: { path: 'a' } }],
    },
    { role: 'tool', content: '{"result":"data"}', callId: 'tool-1' },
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
  // 结构化输出按协议各走各的字段：Responses 是 text.format，chat 是 response_format。
  assert.ok(!('text' in request.body));
  const schema = { name: 'thought', schema: { type: 'object' } };
  const structured = encode(config, history, [], schema);
  assert.equal(structured.body.text.format.type, 'json_schema');
  assert.equal(structured.body.text.format.name, 'thought');
  assert.equal(structured.body.text.format.schema.type, 'object');
  config.format = 'openai';
  const chat = encode(config, history, [], schema).body;
  assert.equal(chat.response_format.type, 'json_schema');
  assert.equal(chat.response_format.json_schema.name, 'thought');
  assert.equal(chat.response_format.json_schema.strict, false);
  assert.ok(!('response_format' in encode(config, history, []).body));
});

test('Responses 协议：output 数组解析文本、工具调用与用量', () => {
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
  // 上游故障被中转包成 200 + 错误体，或拿回一个没有 output 的对象：都是
  // 可重试的渠道故障，路由器当场重试，不让这一轮直接死掉。
  const retryable = (error: unknown) => error instanceof RequestError && error.retryable;
  assert.throws(() => decode(config, {}), retryable);
  assert.throws(
    () => decode(config, { error: { message: 'upstream timeout' } } as never),
    (error: unknown) => retryable(error) && /upstream timeout/.test((error as Error).message),
  );
});

test('模型错误体限读 64KB：超大 HTML 错误页不会全量读进内存或撑爆报错', async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('<html>Bad Gateway</html>' + 'a'.repeat(60_000)),
          );
          controller.enqueue(new TextEncoder().encode('b'.repeat(60_000)));
          controller.enqueue(new TextEncoder().encode('c'.repeat(60_000)));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 502 },
    )) as typeof fetch;
  try {
    await assert.rejects(
      httpTransport(endpoint('m'), messages, [], { deadlineAt: Date.now() + 5000 }),
      (error: unknown) => {
        assert.ok(error instanceof RequestError);
        assert.ok(error.message.length < 300, `错误消息不应带上整段 HTML：${error.message.length}`);
        return true;
      },
    );
    assert.equal(cancelled, true, '超限后应主动 cancel 流');
  } finally {
    globalThis.fetch = original;
  }
});
