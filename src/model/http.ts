import { randomUUID } from 'node:crypto';
import { causeCode } from '../net.js';
import {
  abortCheck,
  RequestError,
  type Call,
  type Completion,
  type Endpoint,
  type Message,
  type RequestOptions,
  type Tool,
} from './types.js';

type ObjectValue = Record<string, any>;
const object = (value: unknown): ObjectValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectValue) : {};
const array = (value: unknown): ObjectValue[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // 模型偶发在参数前后裹代码块或一句解释：截取首个平衡大括号段再试一次。
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        /* 交给上层报可重试协议错误 */
      }
    }
    throw new RequestError('模型工具参数不是有效 JSON', 'protocol');
  }
}

function argumentsOf(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {};
  const parsed = typeof value === 'string' ? parseJsonLoose(value) : value;
  return object(parsed);
}

/** 结构化输出的请求体片段：两种协议各写各的，语义相同（schema 约束正文）。 */
function structured(format: Endpoint['format'], schema: RequestOptions['schema']): ObjectValue {
  if (!schema) return {};
  return format === 'responses'
    ? {
        text: {
          format: { type: 'json_schema', name: schema.name, strict: false, schema: schema.schema },
        },
      }
    : {
        response_format: {
          type: 'json_schema',
          json_schema: { name: schema.name, strict: false, schema: schema.schema },
        },
      };
}

function openai(
  messages: Message[],
  tools: Tool[],
  endpoint: Endpoint,
  schema?: RequestOptions['schema'],
): ObjectValue {
  return {
    model: endpoint.model,
    max_tokens: endpoint.maxTokens,
    ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
    messages: messages.map((message) => ({
      role: message.role,
      content: message.images?.length
        ? [
            { type: 'text', text: message.content },
            ...message.images.map((image) => ({ type: 'image_url', image_url: { url: image } })),
          ]
        : message.content,
      ...(message.calls?.length
        ? {
            tool_calls: message.calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          }
        : {}),
      ...(message.role === 'tool' ? { tool_call_id: message.callId } : {}),
    })),
    ...(tools.length ? { tools: tools.map((tool) => ({ type: 'function', function: tool })) } : {}),
    ...structured('openai', schema),
  };
}

/** OpenAI Responses API（/v1/responses）：system 合并进 instructions，对话
 *  回放为 input 数组——assistant 的工具调用是 function_call 项、结果是
 *  function_call_output 项，tools 是平铺格式（与 chat completions 的嵌套
 *  function 不同）。纯文本用 content 字符串简写，中转兼容性最好。 */
function responses(
  messages: Message[],
  tools: Tool[],
  endpoint: Endpoint,
  schema?: RequestOptions['schema'],
): ObjectValue {
  const instructions: string[] = [];
  const input: ObjectValue[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      instructions.push(message.content);
      continue;
    }
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.callId,
        output: message.content,
      });
      continue;
    }
    for (const call of message.calls ?? []) {
      input.push({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      });
    }
    if (message.content || message.images?.length) {
      input.push(
        message.images?.length
          ? {
              role: message.role,
              content: [
                ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
                ...message.images.map((image) => ({
                  type: 'input_image',
                  image_url: image,
                  detail: 'auto',
                })),
              ],
            }
          : { role: message.role, content: message.content },
      );
    }
  }
  return {
    model: endpoint.model,
    max_output_tokens: endpoint.maxTokens,
    ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
    ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}),
    input,
    ...(tools.length
      ? {
          tools: tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        }
      : {}),
    ...structured('responses', schema),
  };
}

export function encode(
  endpoint: Endpoint,
  messages: Message[],
  tools: Tool[],
  schema?: RequestOptions['schema'],
): { url: string; headers: Record<string, string>; body: ObjectValue } {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  if (endpoint.format === 'responses')
    return {
      url: `${base.endsWith('/v1') ? base : `${base}/v1`}/responses`,
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: responses(messages, tools, endpoint, schema),
    };
  return {
    url: `${base.endsWith('/v1') ? base : `${base}/v1`}/chat/completions`,
    headers: { authorization: `Bearer ${endpoint.apiKey}` },
    body: openai(messages, tools, endpoint, schema),
  };
}

export function decode(endpoint: Endpoint, data: ObjectValue): Completion {
  // OpenAI 系协议的惯例：上游故障被中转包成 HTTP 200 + 错误体。注意中转
  // 常在正常响应里带 `"error": null`（甚至空字符串），只有真错误才算失败。
  if (
    data.error !== undefined &&
    data.error !== null &&
    data.error !== '' &&
    data.error !== false
  ) {
    const detail =
      object(data.error).message !== undefined
        ? String(object(data.error).message)
        : typeof data.error === 'string'
          ? data.error
          : JSON.stringify(data.error);
    throw new RequestError(`模型渠道返回错误：${detail.slice(0, 200)}`, 'http', 502);
  }
  let text = '';
  let calls: Call[] = [];
  let input = 0,
    output = 0,
    cached = 0;
  if (endpoint.format === 'responses') {
    if (!Array.isArray(data.output))
      throw new RequestError(
        `Responses 响应缺少 output（${Object.keys(data).slice(0, 8).join(',')}）`,
        'transport',
      );
    for (const item of array(data.output)) {
      if (item.type === 'message')
        for (const part of array(item.content))
          if (part.type === 'output_text') text += String(part.text ?? '');
      if (item.type === 'function_call')
        calls.push({
          id: String(item.call_id || randomUUID()),
          name: String(item.name ?? ''),
          arguments: argumentsOf(item.arguments),
        });
    }
    const usage = object(data.usage);
    input = count(usage.input_tokens);
    output = count(usage.output_tokens);
    cached = count(usage.input_tokens_details?.cached_tokens);
  } else {
    const choice = array(data.choices)[0];
    const message = choice?.message;
    if (!message || typeof message !== 'object')
      throw new RequestError(
        `OpenAI 响应缺少 message（${Object.keys(data).slice(0, 8).join(',') || '空对象'}）`,
        'protocol',
      );
    text = typeof message.content === 'string' ? message.content : '';
    // 部分中转把 content 给成 content-parts 数组而非字符串。
    if (!text && Array.isArray(message.content))
      text = message.content
        .map((part: ObjectValue) => (typeof part?.text === 'string' ? part.text : ''))
        .join('');
    calls = array(message.tool_calls).map((call) => ({
      id: String(call.id ?? randomUUID()),
      name: String(call.function?.name ?? ''),
      arguments: argumentsOf(call.function?.arguments),
    }));
    const usage = object(data.usage);
    input = count(usage.prompt_tokens);
    output = count(usage.completion_tokens);
    cached = count(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens);
  }
  text = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
  if (!text && !calls.length)
    throw new RequestError(
      `模型没有返回正文或工具调用（finish_reason=${String(data.choices?.[0]?.finish_reason ?? data.status ?? 'unknown')}）`,
      'protocol',
    );
  if (calls.some((call) => !call.name || !call.id))
    throw new RequestError('模型工具调用缺少标识', 'protocol');
  return {
    message: { role: 'assistant', content: text, ...(calls.length ? { calls } : {}) },
    usage: { input, output, cached },
  };
}

async function boundedJson(response: Response): Promise<ObjectValue> {
  const reader = response.body?.getReader();
  if (!reader) throw new RequestError('模型响应为空', 'protocol');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new RequestError('模型响应超过 8 MiB', 'protocol');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new RequestError('模型响应不是有效 JSON', 'protocol');
  }
}

export async function httpTransport(
  endpoint: Endpoint,
  messages: Message[],
  tools: Tool[],
  options: RequestOptions,
): Promise<Completion> {
  abortCheck(options);
  const request = encode(endpoint, messages, tools, options.schema);
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(endpoint.timeoutMs, options.deadlineAt - Date.now())),
  );
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...request.headers },
      body: JSON.stringify(request.body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      const retry = response.headers.get('retry-after');
      const retryAfterMs = retry
        ? Math.min(
            60_000,
            Math.max(
              0,
              /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now(),
            ),
          )
        : undefined;
      // 错误体也限量读：异常上游吐超大 HTML/二进制错误页不能全量进内存。
      let bodyText = '';
      const reader = response.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            chunks.push(next.value);
            size += next.value.length;
            if (size >= 64 * 1024) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
          bodyText = Buffer.concat(chunks).toString('utf8');
        } catch {
          /* 读一半断开就按已读部分展示 */
        } finally {
          reader.releaseLock();
        }
      }
      let reason = bodyText.replace(/\s+/g, ' ').trim();
      try {
        const parsed = object(JSON.parse(bodyText));
        if (parsed.error !== undefined) {
          const message = object(parsed.error).message;
          reason = String(message ?? parsed.error.message ?? JSON.stringify(parsed.error));
        }
      } catch {
        /* 非 JSON 错误体原样截断展示 */
      }
      reason = reason.slice(0, 200);
      const schemaRejected =
        response.status === 400 &&
        (request.body.response_format !== undefined || request.body.text !== undefined) &&
        /response_format|json_schema|structured|schema|text\.format|not support|unsupported|invalid.*format/i.test(
          bodyText,
        );
      throw new RequestError(
        `模型渠道返回 HTTP ${response.status}${schemaRejected ? '（渠道不认结构化输出）' : ''}${reason ? `：${reason}` : ''}`,
        'http',
        response.status,
        Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
      );
    }
    return decode(endpoint, await boundedJson(response));
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof RequestError) throw error;
    throw new RequestError(
      timeout.aborted ? '模型渠道请求超时' : `模型渠道连接失败${causeCode(error)}`,
      'transport',
    );
  }
}
