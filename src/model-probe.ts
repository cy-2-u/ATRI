import { ipv4Fetch } from './net.js';
import { OpenAIModel, readBoundedText, type ChatMessage, type Completion, type ModelConfig, type ToolDefinition } from './llm.js';

export async function listModels(config: ModelConfig, fetcher: typeof fetch = ipv4Fetch): Promise<string[]> {
  const base = config.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  let response: Response;
  try {
    response = await fetcher(`${base}/models`, {
      headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 30_000)),
      redirect: 'error',
    });
  } catch { throw new Error('模型列表连接失败或超时'); }
  if (!response.ok) throw new Error(`模型列表返回 HTTP ${response.status}`);
  let value: unknown;
  try { value = JSON.parse(await readBoundedText(response, 1024 * 1024)); } catch { throw new Error('模型列表返回了无法解析的内容'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray((value as { data?: unknown }).data))
    throw new Error('模型列表格式不符合 OpenAI-compatible 约定');
  return [...new Set((value as { data: unknown[] }).data.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const id = (item as { id?: unknown }).id;
    return typeof id === 'string' && id.trim() ? [id.trim().slice(0, 200)] : [];
  }))];
}

const PROBE_TOOLS: ToolDefinition[] = [{
  type: 'function',
  function: {
    name: 'connection_check',
    description: 'Only used to verify that the configured model understands tool calls.',
    parameters: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    },
  },
}];

const PROBE_MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'This is a connection test. Call connection_check with ok=true. Do not add other text.' },
  { role: 'user', content: 'Run the connection check now.' },
];

export async function probeModel(config: ModelConfig, fetcher: typeof fetch = ipv4Fetch): Promise<{
  model: string;
  latencyMs: number;
  toolCalls: number;
  text: boolean;
}> {
  const model = new OpenAIModel(config, fetcher);
  const startedAt = Date.now();
  let result: Completion;
  // 预算给足 512：推理模型在 128 下思考就可能耗尽额度把参数截成半截，导致好模型被误判。
  try { result = await model.complete(PROBE_MESSAGES, PROBE_TOOLS, 512); }
  catch (error) {
    if (error instanceof Error && !/密钥|token/i.test(error.message)) throw error;
    throw new Error('模型连接测试没有完成');
  }
  if (result.truncated || result.incompleteArgs || result.finishReason === 'length' || result.finishReason === 'max_tokens')
    throw new Error(`模型回应被输出上限截断（finishReason=${result.finishReason ?? 'unknown'}），工具参数不完整`);
  const call = result.toolCalls.find((item) => item.name === 'connection_check');
  if (!call) throw new Error('模型已回应，但没有按要求调用工具；请更换支持工具调用的模型');
  let args: unknown;
  try { args = JSON.parse(call.arguments); } catch { throw new Error('模型工具参数不是有效 JSON'); }
  if (!args || typeof args !== 'object' || (args as { ok?: unknown }).ok !== true)
    throw new Error('模型工具参数不符合连接测试要求');
  return { model: config.model, latencyMs: Date.now() - startedAt, toolCalls: result.toolCalls.length, text: Boolean(result.text) };
}
