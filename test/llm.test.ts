import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/llm.js';

const config = {
  baseUrl: 'https://model.example/v1',
  apiKey: 'test-key-not-secret',
  model: 'test-model',
  timeoutMs: 5_000,
};

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

test('模型网关：工具调用结构不完整时拒绝执行参数，重复 id 仍保持唯一，用量异常归零', async () => {
  const model = new OpenAIModel(config, async () => response({
    choices: [{
      message: {
        content: [{ text: '先做这两件事' }],
        tool_calls: [
          { id: 'same', function: { name: 'remember', arguments: '{"fact":"x"}' } },
          { id: 'same', function: { name: 'feel', arguments: { emotion: 'joy' } as never } },
          { function: { name: '   ', arguments: '{}' } },
        ],
      },
    }],
    usage: { prompt_tokens: -1, completion_tokens: Number.NaN, total_tokens: 3.9 },
  }));
  const result = await model.complete([], [{ type: 'function', function: { name: 'remember', description: '', parameters: { type: 'object', properties: {}, additionalProperties: false } } }], 100);
  assert.equal(result.text, '先做这两件事');
  assert.deepEqual(result.toolCalls.map((call) => call.id), ['same', 'same-2']);
  assert.equal(result.toolCalls[1]?.arguments, '');
  assert.equal(result.incompleteArgs, true);
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 3 });
});

test('模型网关：无工具收尾忽略响应中越权携带的工具调用', async () => {
  const model = new OpenAIModel(config, async () => response({
    choices: [{ message: { content: '只做文字收尾', tool_calls: [{ id: 'ignored', function: { name: 'send_wechat', arguments: '{"text":"不能发送"}' } }] } }],
  }));
  const result = await model.complete([], [], 100);
  assert.equal(result.text, '只做文字收尾');
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.incompleteArgs, false);
});
test('模型网关：空 choices、非 JSON、超大响应和 HTTP 错误都不给上层伪造结果，也不泄漏 key', async () => {
  const empty = new OpenAIModel(config, async () => response({ choices: [] }));
  await assert.rejects(empty.complete([], [], 100), /没有返回消息/);

  const nonJson = new OpenAIModel(config, async () => new Response('<html>bad</html>', { status: 200 }));
  await assert.rejects(nonJson.complete([], [], 100), /无法解析/);

  const huge = new OpenAIModel(config, async () => new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200 }));
  await assert.rejects(huge.complete([], [], 100), /内容过大/);

  const failed = new OpenAIModel(config, async () => new Response('upstream failure', { status: 502 }));
  await assert.rejects(failed.complete([], [], 100), (error: unknown) => {
    assert.match(String(error), /HTTP 502/);
    assert.doesNotMatch(String(error), /fake-model-secret/);
    return true;
  });
});
