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

function argumentsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return object(value);
  try {
    return object(JSON.parse(value));
  } catch {
    throw new RequestError('模型工具参数不是有效 JSON', 'protocol');
  }
}

function imageData(image: string): { mime: string; data: string } {
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(image);
  if (!match) throw new RequestError('图片必须是受控的 data URL', 'capability');
  return { mime: match[1]!, data: match[2]! };
}

function openai(messages: Message[], tools: Tool[], endpoint: Endpoint): ObjectValue {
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
  };
}

/** OpenAI Responses API（/v1/responses）：system 合并进 instructions，对话
 *  回放为 input 数组——assistant 的工具调用是 function_call 项、结果是
 *  function_call_output 项，tools 是平铺格式（与 chat completions 的嵌套
 *  function 不同）。纯文本用 content 字符串简写，中转兼容性最好。 */
function responses(messages: Message[], tools: Tool[], endpoint: Endpoint): ObjectValue {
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
  };
}

function anthropic(messages: Message[], tools: Tool[], endpoint: Endpoint): ObjectValue {
  const output: { role: string; content: ObjectValue[] }[] = [];
  for (const message of messages.filter((message) => message.role !== 'system')) {
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    let blocks: ObjectValue[];
    if (message.role === 'tool')
      blocks = [{ type: 'tool_result', tool_use_id: message.callId, content: message.content }];
    else if (message.provider === 'anthropic' && Array.isArray(message.native))
      blocks = structuredClone(message.native);
    else
      blocks = [
        ...(message.content ? [{ type: 'text', text: message.content }] : []),
        ...(message.images ?? []).map((image) => {
          const data = imageData(image);
          return {
            type: 'image',
            source: { type: 'base64', media_type: data.mime, data: data.data },
          };
        }),
        ...(message.calls ?? []).map((call) => ({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments,
        })),
      ];
    if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
    if (message.cache)
      blocks[blocks.length - 1] = { ...blocks.at(-1), cache_control: { type: 'ephemeral' } };
    if (output.at(-1)?.role === role) output.at(-1)!.content.push(...blocks);
    else output.push({ role, content: blocks });
  }
  return {
    model: endpoint.model,
    max_tokens: endpoint.maxTokens,
    ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
    system: messages
      .filter((message) => message.role === 'system')
      .map((message) => ({
        type: 'text',
        text: message.content,
        cache_control: { type: 'ephemeral' },
      })),
    messages: output,
    ...(tools.length
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
        }
      : {}),
  };
}

function gemini(messages: Message[], tools: Tool[], endpoint: Endpoint): ObjectValue {
  const contents: { role: string; parts: ObjectValue[] }[] = [];
  for (const message of messages.filter((message) => message.role !== 'system')) {
    const role = message.role === 'assistant' ? 'model' : 'user';
    let parts: ObjectValue[];
    if (message.role === 'tool') {
      let response: ObjectValue;
      try {
        response = object(JSON.parse(message.content));
      } catch {
        response = { result: message.content };
      }
      parts = [{ functionResponse: { name: message.name, response } }];
    } else if (message.provider === 'gemini' && Array.isArray(message.native))
      parts = structuredClone(message.native);
    else
      parts = [
        ...(message.content ? [{ text: message.content }] : []),
        ...(message.images ?? []).map((image) => {
          const data = imageData(image);
          return { inlineData: { mimeType: data.mime, data: data.data } };
        }),
        ...(message.calls ?? []).map((call) => ({
          functionCall: { name: call.name, args: call.arguments },
        })),
      ];
    if (!parts.length) parts.push({ text: ' ' });
    if (contents.at(-1)?.role === role) contents.at(-1)!.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return {
    systemInstruction: {
      parts: messages
        .filter((message) => message.role === 'system')
        .map((message) => ({ text: message.content })),
    },
    contents,
    generationConfig: {
      maxOutputTokens: endpoint.maxTokens,
      ...(endpoint.temperature === undefined ? {} : { temperature: endpoint.temperature }),
    },
    ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {}),
  };
}

export function encode(
  endpoint: Endpoint,
  messages: Message[],
  tools: Tool[],
): { url: string; headers: Record<string, string>; body: ObjectValue } {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  if (endpoint.format === 'anthropic')
    return {
      url: `${base.endsWith('/v1') ? base : `${base}/v1`}/messages`,
      headers: { 'x-api-key': endpoint.apiKey, 'anthropic-version': '2023-06-01' },
      body: anthropic(messages, tools, endpoint),
    };
  if (endpoint.format === 'responses')
    return {
      url: `${base.endsWith('/v1') ? base : `${base}/v1`}/responses`,
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: responses(messages, tools, endpoint),
    };
  if (endpoint.format === 'gemini')
    return {
      url: `${/\/v1(?:beta)?$/.test(base) ? base : `${base}/v1beta`}/models/${encodeURIComponent(endpoint.model)}:generateContent`,
      headers: { 'x-goog-api-key': endpoint.apiKey },
      body: gemini(messages, tools, endpoint),
    };
  return {
    url: `${base.endsWith('/v1') ? base : `${base}/v1`}/chat/completions`,
    headers: { authorization: `Bearer ${endpoint.apiKey}` },
    body: openai(messages, tools, endpoint),
  };
}

export function decode(endpoint: Endpoint, data: ObjectValue): Completion {
  let text = '',
    calls: Call[] = [],
    native: unknown;
  let input = 0,
    output = 0,
    cached = 0;
  if (endpoint.format === 'anthropic') {
    if (!Array.isArray(data.content))
      throw new RequestError('Anthropic 响应缺少 content', 'protocol');
    native = data.content;
    for (const block of array(data.content)) {
      if (block.type === 'text') text += String(block.text ?? '');
      if (block.type === 'tool_use')
        calls.push({
          id: String(block.id),
          name: String(block.name),
          arguments: argumentsOf(block.input),
        });
    }
    const usage = object(data.usage);
    cached = count(usage.cache_read_input_tokens);
    input = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached;
    output = count(usage.output_tokens);
  } else if (endpoint.format === 'gemini') {
    const candidate = array(data.candidates)[0];
    if (!candidate || !Array.isArray(candidate.content?.parts))
      throw new RequestError('Gemini 响应缺少候选内容', 'protocol');
    native = candidate.content.parts;
    for (const part of array(native)) {
      if (typeof part.text === 'string' && !part.thought) text += part.text;
      if (part.functionCall)
        calls.push({
          id: randomUUID(),
          name: String(part.functionCall.name),
          arguments: argumentsOf(part.functionCall.args),
        });
    }
    const usage = object(data.usageMetadata);
    input = count(usage.promptTokenCount);
    output = count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount);
    cached = count(usage.cachedContentTokenCount);
  } else if (endpoint.format === 'responses') {
    // 完整响应与流式 completed 帧共用此路径：后者的外层是
    // {type:'response.completed', response:{...}} 包裹。
    const payload = Array.isArray(data.output) ? data : object(data.response);
    if (!Array.isArray(payload.output))
      throw new RequestError('Responses 响应缺少 output', 'protocol');
    native = payload.output;
    for (const item of array(payload.output)) {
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
    const usage = object(payload.usage);
    input = count(usage.input_tokens);
    output = count(usage.output_tokens);
    cached = count(usage.input_tokens_details?.cached_tokens);
  } else {
    const message = array(data.choices)[0]?.message;
    if (!message || typeof message !== 'object')
      throw new RequestError('OpenAI 响应缺少 message', 'protocol');
    text = typeof message.content === 'string' ? message.content : '';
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
  if (!text && !calls.length) throw new RequestError('模型没有返回正文或工具调用', 'protocol');
  if (calls.some((call) => !call.name || !call.id))
    throw new RequestError('模型工具调用缺少标识', 'protocol');
  return {
    message: {
      role: 'assistant',
      content: text,
      ...(calls.length ? { calls } : {}),
      ...(native ? { provider: endpoint.format, native } : {}),
    },
    usage: { input, output, cached },
  };
}

/** 有界读取响应体（错误体诊断用）：超限即取消，绝不吞下未知大小的响应。 */
async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > limit) {
        await reader.cancel();
        throw new RequestError('响应体超过读取上限', 'protocol');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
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

/** SSE 逐帧读取（流式）：data: 行载荷逐段回调（onDelta 即时透传给渐进投递），
 *  返回全部原始帧供 decodeStream 聚合用量与工具调用。 */
async function readSseFrames(
  response: Response,
  onFrame: (payload: string) => void,
): Promise<ObjectValue[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new RequestError('模型响应为空', 'protocol');
  const frames: ObjectValue[] = [];
  let length = 0;
  let buffer = '';
  const flush = (payload: string): void => {
    if (!payload || payload === '[DONE]') return;
    let frame: ObjectValue;
    try {
      frame = object(JSON.parse(payload));
    } catch {
      return; // 分片注释帧等非 JSON 载荷：跳过
    }
    frames.push(frame);
    let delta = '';
    const choice = array(frame.choices)[0];
    if (typeof choice?.delta?.content === 'string') delta = choice.delta.content;
    if (frame.type === 'content_block_delta' && typeof frame.delta?.text === 'string')
      delta = frame.delta.text;
    for (const candidate of array(frame.candidates)) {
      for (const part of array(candidate.content?.parts))
        if (typeof part.text === 'string' && !part.thought) delta += part.text;
    }
    if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string')
      delta = frame.delta;
    if (delta) onFrame(delta);
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new RequestError('模型响应超过 8 MiB', 'protocol');
      }
      buffer += new TextDecoder().decode(next.value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.startsWith('data:')) flush(line.slice(5).trim());
      }
    }
    for (const line of buffer.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) flush(trimmed.slice(5).trim());
    }
  } finally {
    reader.releaseLock();
  }
  return frames;
}

/** 流式帧聚合解码：从 SSE 帧序列提取正文（已在 onFrame 透传）与用量。
 *  OpenAI 的工具调用增量按 index 拼回完整调用；Anthropic 按
 *  content_block_start/input_json_delta 拼参数；Gemini 无流式工具增量
 *  ——走非流式路径。正文为空但有工具调用时不报错。 */
function decodeStream(endpoint: Endpoint, frames: ObjectValue[]): Completion {
  let input = 0,
    output = 0,
    cached = 0;
  let text = '';
  const pendingCalls: { id: string; name: string; raw: string }[] = [];
  if (endpoint.format === 'openai') {
    for (const frame of frames) {
      const choice = array(frame.choices)[0];
      text += typeof choice?.delta?.content === 'string' ? choice.delta.content : '';
      const usage = object(frame.usage);
      input += count(usage.prompt_tokens);
      output += count(usage.completion_tokens);
      cached += count(usage.prompt_tokens_details?.cached_tokens);
    }
    // 工具调用流式增量：按 index 拼回完整调用。
    const partial = new Map<number, { id: string; name: string; args: string }>();
    for (const frame of frames) {
      for (const call of array(array(frame.choices)[0]?.delta?.tool_calls)) {
        const slot = partial.get(Number(call.index)) ?? { id: '', name: '', args: '' };
        if (typeof call.id === 'string') slot.id = call.id;
        if (typeof call.function?.name === 'string') slot.name = call.function.name;
        if (typeof call.function?.arguments === 'string') slot.args += call.function.arguments;
        partial.set(Number(call.index), slot);
      }
    }
    const calls = [...partial.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, slot]) => ({
        id: slot.id || randomUUID(),
        name: slot.name,
        arguments: argumentsOf(slot.args),
      }));
    text = text
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<\/?think>/gi, '')
      .trim();
    if (!text && !calls.length) throw new RequestError('模型没有返回正文或工具调用', 'protocol');
    if (calls.some((call) => !call.name))
      throw new RequestError('模型工具调用缺少标识', 'protocol');
    return {
      message: { role: 'assistant', content: text, ...(calls.length ? { calls } : {}) },
      usage: { input, output, cached },
    };
  }
  // Responses SSE：锚 response.completed 帧复用非流式解析（output 与用量
  // 一次拿全）；中转不发 completed 时退回增量拼接，用量缺省为 0。
  if (endpoint.format === 'responses') {
    const completed = frames.find((frame) => frame.type === 'response.completed');
    if (completed) return decode(endpoint, completed);
    for (const frame of frames) {
      if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string')
        text += frame.delta;
      if (
        frame.type === 'response.output_item.added' &&
        object(frame.item).type === 'function_call'
      )
        pendingCalls.push({
          id: String(object(frame.item).call_id ?? ''),
          name: String(object(frame.item).name ?? ''),
          raw: String(object(frame.item).arguments ?? ''),
        });
      if (frame.type === 'response.function_call_arguments.delta' && pendingCalls.length)
        pendingCalls.at(-1)!.raw += String(frame.delta ?? '');
    }
    text = text
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<\/?think>/gi, '')
      .trim();
    // 故意不 return：responses 的帧型与下面的 Anthropic 帧互斥，循环空转，
    // 穿透进共享收尾（calls 组装、空内容校验与返回只写一次）。在这里补
    // return 会绕过那段校验——空正文+空工具调用的应答会被静默放行。
  }
  // Anthropic 流式帧：message_start 带输入用量，message_delta 带输出用量。
  for (const frame of frames) {
    if (frame.type === 'message_start') {
      const usage = object(object(frame.message)?.usage);
      cached = count(usage.cache_read_input_tokens);
      input = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached;
    }
    if (frame.type === 'message_delta') output = count(object(frame.usage).output_tokens);
    if (frame.type === 'content_block_start' && object(frame.content_block).type === 'tool_use') {
      const block = object(frame.content_block);
      pendingCalls.push({ id: String(block.id), name: String(block.name), raw: '' });
    }
    if (frame.type === 'input_json_delta' && pendingCalls.length)
      pendingCalls.at(-1)!.raw += String(frame.partial_json ?? '');
  }
  const calls = pendingCalls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: argumentsOf(call.raw || '{}'),
  }));
  if (!text && !calls.length) throw new RequestError('模型没有返回正文或工具调用', 'protocol');
  if (calls.some((call) => !call.name)) throw new RequestError('模型工具调用缺少标识', 'protocol');
  return {
    message: { role: 'assistant', content: text, ...(calls.length ? { calls } : {}) },
    usage: { input, output, cached },
  };
}

export async function httpTransport(
  endpoint: Endpoint,
  messages: Message[],
  tools: Tool[],
  options: RequestOptions,
): Promise<Completion> {
  abortCheck(options);
  const request = encode(endpoint, messages, tools);
  // 流式（渐进投递）：请求体加 stream，OpenAI 显式要 usage 帧；聚合解码走
  // decodeStream——SSE 整体不是合法 JSON，不能进 boundedJson。
  if (options.onDelta) {
    request.body = { ...request.body, stream: true };
    if (endpoint.format === 'openai') request.body.stream_options = { include_usage: true };
  }
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(endpoint.timeoutMs, options.deadlineAt - Date.now())),
  );
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(options.onDelta ? { accept: 'text/event-stream' } : {}),
        ...request.headers,
      },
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
      // 400 错误体留给上层判别：渠道"不支持流式"的拒绝会点名 stream——
      // 这是流式探测自愈的确定性证据（400+stream → 本轮切流式重试）。
      let body: string | undefined;
      if (response.status === 400) {
        try {
          body = Buffer.from(await readBounded(response, 64 * 1024)).toString('utf8');
        } catch {
          body = undefined; // 错误体读不到就只报状态码
        }
      } else await response.body?.cancel();
      throw new RequestError(
        `模型渠道返回 HTTP ${response.status}`,
        'http',
        response.status,
        Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
        body,
      );
    }
    if (options.onDelta)
      return decodeStream(
        endpoint,
        await readSseFrames(response, (delta) => options.onDelta?.(delta)),
      );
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
