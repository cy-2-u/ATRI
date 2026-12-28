import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { ModelGateway } from '../src/llm/gateway.js';
import { buildRequestBody, decodeJsonCompletion, httpTransport } from '../src/llm/http.js';
import { LlmError, type Completion, type Endpoint, type Transport } from '../src/llm/types.js';

const ep = (
  over: Partial<Endpoint> & { retries?: number } = {},
): Endpoint & { retries?: number } => ({
  format: 'openai',
  baseUrl: 'https://primary.example/v1',
  apiKey: 'test-key',
  model: 'm-primary',
  vision: true,
  timeoutMs: 30_000,
  maxTokens: 2000,
  inputTokens: 256_000,
  temperature: 1,
  ...(over as Partial<Endpoint>),
});

const completion = (text: string, over: Partial<Completion> = {}): Completion => ({
  text,
  calls: [],
  usage: { input: 100, output: text.length, cached: 40, reasoning: 0 },
  finishReason: 'stop',
  truncated: false,
  model: 'm',
  channel: 'primary',
  ...over,
});

const noSleep = async () => {};
const msg = [{ role: 'user' as const, content: '你好' }];

test('网关：SSE 流式增量拼合、usage 捕获、请求体确实带 stream:true', async (t) => {
  let seenBody: Record<string, unknown> | undefined;
  let seenAuth: string | undefined;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seenBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenAuth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    await new Promise((r) => setTimeout(r, 20));
    res.write('data: {"choices":[{"delta":{"content":"呀"}}]}\n\n');
    res.write(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":123,"completion_tokens":9,"prompt_tokens_details":{"cached_tokens":77}}}\n\n',
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const gw = new ModelGateway(
    () => ({ primary: ep({ baseUrl: `http://127.0.0.1:${addr.port}/v1` }) }),
    httpTransport,
  );
  const res = await gw.complete(msg, [], { purpose: 'chat' });
  assert.equal(res.text, '你好呀');
  assert.equal(res.usage.input, 123);
  assert.equal(res.usage.cached, 77);
  assert.equal(seenBody?.stream, true);
  assert.deepEqual(seenBody?.stream_options, { include_usage: true });
  assert.equal(seenAuth, 'Bearer test-key');
});

test('网关：截断触发 maxTokens 倍增重试且不触发熔断；给足预算后完整返回', async () => {
  const caps: number[] = [];
  const transport: Transport = async (_e, _m, _t, maxTokens) => {
    caps.push(maxTokens);
    if (maxTokens < 4000) return completion('半截话', { truncated: true, finishReason: 'length' });
    return completion('完整的话');
  };
  const gw = new ModelGateway(
    () => ({ primary: ep({ maxTokens: 2000 }) }),
    transport,
    {},
    { sleep: noSleep, random: () => 0.5 },
  );
  const res = await gw.complete(msg, [], { purpose: 'chat' });
  assert.equal(res.text, '完整的话');
  assert.deepEqual(caps, [2000, 4000]);
  assert.equal(gw.status().failures, 0);
  assert.equal(gw.status().cooling, false);
});

test('网关：连续 3 次渠道真故障才熔断 10 分钟，冷却期走备用渠道', async () => {
  let clock = 1_000_000;
  const calls: string[] = [];
  const transport: Transport = async (endpoint) => {
    calls.push(endpoint.model);
    if (endpoint.model === 'm-primary') throw new LlmError('上游 503', 'http', 503);
    return completion('备用回答', { channel: 'fallback' });
  };
  const gw = new ModelGateway(
    () => ({
      primary: ep({ retries: 0 }),
      fallback: ep({ model: 'm-fb', baseUrl: 'https://fb.example/v1' }),
    }),
    transport,
    {},
    { now: () => clock, sleep: noSleep, random: () => 0.5 },
  );
  for (let i = 0; i < 3; i++) {
    const r = await gw.complete(msg, [], { purpose: 'chat' });
    assert.equal(r.text, '备用回答');
    assert.equal(gw.status().cooling, i === 2);
  }
  calls.length = 0;
  clock += 60_000;
  const r = await gw.complete(msg, [], { purpose: 'chat' });
  assert.equal(r.text, '备用回答');
  assert.deepEqual(calls, ['m-fb']);
  // 冷却结束后半开探测恢复
  clock += 10 * 60_000;
  calls.length = 0;
});

test('网关：401/403 鉴权失效立即熔断 1 小时，不消耗三次额度', async () => {
  let clock = 5_000_000;
  let primaryCalls = 0;
  const transport: Transport = async (endpoint) => {
    if (endpoint.model === 'm-primary') {
      primaryCalls++;
      throw new LlmError('invalid key', 'http', 401);
    }
    return completion('fb ok');
  };
  const gw = new ModelGateway(
    () => ({ primary: ep(), fallback: ep({ model: 'm-fb' }) }),
    transport,
    {},
    { now: () => clock, sleep: noSleep },
  );
  await gw.complete(msg);
  assert.equal(primaryCalls, 1);
  assert.equal(gw.status().cooling, true);
  assert.equal(gw.status().cooldownUntil, clock + 3_600_000);
  await gw.complete(msg);
  assert.equal(primaryCalls, 1);
});

test('网关：400 拒绝 reasoning/stream 参数时即时摘除重发，不消耗重试名额、不熔断', async () => {
  const bodies: Record<string, unknown>[] = [];
  const transport: Transport = async (endpoint, m, t, maxTokens, opts) => {
    const body = buildRequestBody(endpoint, m, t, maxTokens, opts, opts.stream !== false) as Record<
      string,
      unknown
    >;
    bodies.push(body);
    if (body.reasoning_effort)
      throw new LlmError('unknown parameter reasoning_effort', 'http', 400);
    return completion('降级成功');
  };
  const gw = new ModelGateway(
    () => ({ primary: ep({ retries: 0, reasoningEffort: 'medium' }) }),
    transport,
    {},
    { sleep: noSleep },
  );
  const r1 = await gw.complete(msg, [], { purpose: 'diary' });
  assert.equal(r1.text, '降级成功');
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0]?.reasoning_effort);
  assert.equal(bodies[1]?.reasoning_effort, undefined);
  bodies.length = 0;
  await gw.complete(msg, [], { purpose: 'diary' });
  assert.equal(bodies.length, 1);
  assert.equal(gw.status().failures, 0);
});

test('网关：完整工具参数即使 finish=length 也不按截断重试；incompleteArgs 参数交给调用方拒绝', async () => {
  let n = 0;
  const gw = new ModelGateway(
    () => ({ primary: ep() }),
    async () => {
      n++;
      return completion('', {
        finishReason: 'length',
        truncated: true,
        calls: [{ id: 'c1', name: 'note', arguments: { content: '完整' } }],
      });
    },
    {},
    { sleep: noSleep },
  );
  const r = await gw.complete(msg, [], { purpose: 'chat' });
  assert.equal(n, 1);
  assert.equal(r.calls.length, 1);
});

test('http 解码：Responses 的 incomplete 截断标记与 tool_call 参数解析', () => {
  const c = decodeJsonCompletion(ep({ format: 'responses' }), 'primary', {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [
      {
        type: 'function_call',
        name: 'note',
        arguments: '{"content":"写一半',
        call_id: 'fc_1',
      },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  });
  assert.equal(c.truncated, true);
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0]?.incompleteArgs, true);
});

test('http 解码：Responses 普通 function_call 参数完整', () => {
  const c = decodeJsonCompletion(ep({ format: 'responses' }), 'primary', {
    status: 'completed',
    output: [
      { type: 'function_call', name: 'note', arguments: '{"content":"早安"}', call_id: 'fc_2' },
    ],
    usage: { input_tokens: 10, output_tokens: 8 },
  });
  assert.equal(c.truncated, false);
  assert.deepEqual(c.calls[0]?.arguments, { content: '早安' });
});
