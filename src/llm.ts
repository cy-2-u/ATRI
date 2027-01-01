import { ipv4Fetch } from './net.js';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required?: string[];
      additionalProperties: false;
    };
  };
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  truncated?: boolean;
  incompleteArgs?: boolean;
  usage?: Usage;
}

export interface Model {
  complete(messages: ChatMessage[], tools: ToolDefinition[], maxTokens: number, signal?: AbortSignal, options?: ModelCallOptions): Promise<Completion>;
}

export type ModelErrorKind = 'transport' | 'http' | 'protocol' | 'truncated' | 'capability' | 'aborted';

export class ModelError extends Error {
  constructor(message: string, readonly kind: ModelErrorKind, readonly status?: number) {
    super(message);
    this.name = 'ModelError';
  }
}

export interface ModelCallRecord {
  channel: 'primary' | 'fallback';
  purpose: string;
  model: string;
  ok: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  finishReason?: string;
  truncated: boolean;
  detail?: string;
  at: number;
}

export interface ModelCallOptions {
  purpose?: string;
  deadlineAt?: number;
  /** 相对本次请求的最大耗时（毫秒），优先于绝对 deadlineAt，避免不同假时钟源混用。 */
  requestTimeoutMs?: number;
  onCall?: (record: ModelCallRecord) => void;
  /** 关闭流式（例如只需完整 JSON 的探测或严格测试）。默认开启 SSE 流式。 */
  stream?: boolean;
  reasoningEffort?: string;
}

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  reasoningEffort?: string;
  temperature?: number;
  streamIdleTimeoutMs?: number;
}

interface ChatChoice {
  finish_reason?: unknown;
  message?: {
    content?: string | Array<{ type?: string; text?: string }> | null;
    tool_calls?: unknown;
  };
  delta?: {
    content?: string | Array<{ type?: string; text?: string }> | null;
    tool_calls?: unknown;
  };
}

interface ChatResponse {
  choices?: ChatChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: unknown };
    completion_tokens_details?: { reasoning_tokens?: unknown };
  } | null;
}

const MODEL_RESPONSE_LIMIT = 4 * 1024 * 1024;
const CAPABILITY_HINT = /stream|stream_options|include_usage|reasoning_effort|reasoning|temperature|parameter|unsupported|not support|unrecognized|unknown field|extra_forbidden/i;

export async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal, idleTimeoutMs = 30_000): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await readWithIdleTimeout(reader, signal, idleTimeoutMs);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ModelError('模型服务返回内容过大', 'protocol');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
  idleTimeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const idle = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void reader.cancel('stream idle timeout').catch(() => {});
      reject(new Error(`模型流式响应空闲超过 ${Math.round(idleTimeoutMs / 1000)} 秒`));
    }, idleTimeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function usageOf(raw: ChatResponse['usage']): Usage | undefined {
  if (!raw) return undefined;
  const inputTokens = tokenCount(raw.prompt_tokens);
  const outputTokens = tokenCount(raw.completion_tokens);
  const totalTokens = tokenCount(raw.total_tokens) || inputTokens + outputTokens;
  const cachedTokens = tokenCount(raw.prompt_tokens_details?.cached_tokens);
  const reasoningTokens = tokenCount(raw.completion_tokens_details?.reasoning_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedTokens ? { cachedTokens } : {}),
    ...(reasoningTokens ? { reasoningTokens } : {}),
  };
}

function endpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
}

function messageText(content: ChatChoice['message'] | ChatChoice['delta'] | undefined): string {
  const value = content?.content;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => part && typeof part === 'object' && typeof part.text === 'string' ? part.text : '').join('');
  }
  return '';
}

function normalizeToolCalls(rawCalls: unknown[], ignore = false): { toolCalls: ToolCall[]; incompleteArgs: boolean } {
  if (ignore) return { toolCalls: [], incompleteArgs: false };
  const usedIds = new Set<string>();
  const toolCalls = rawCalls
    .flatMap((value, index): ToolCall[] => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const call = value as { id?: unknown; function?: unknown };
      if (!call.function || typeof call.function !== 'object' || Array.isArray(call.function)) return [];
      const fn = call.function as { name?: unknown; arguments?: unknown };
      if (typeof fn.name !== 'string' || !fn.name.trim()) return [];
      const proposed = typeof call.id === 'string' ? call.id.trim() : '';
      const base = proposed || `tool-${index + 1}`;
      let id = base;
      let suffix = 2;
      while (usedIds.has(id)) id = `${base}-${suffix++}`;
      usedIds.add(id);
      return [{
        id,
        name: fn.name.trim(),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
      }];
    });
  return {
    toolCalls,
    incompleteArgs: toolCalls.some((call) => {
      if (!call.arguments.trim()) return true;
      try {
        const value: unknown = JSON.parse(call.arguments);
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value) ? false : true;
      } catch { return true; }
    }),
  };
}

function completionFromParts(text: string, rawToolCalls: unknown[], finishReason: string | undefined, rawUsage: ChatResponse['usage'], ignoreTools: boolean): Completion {
  const finish = finishReason || undefined;
  const truncated = finish === 'length' || finish === 'max_tokens';
  const normalized = normalizeToolCalls(rawToolCalls, ignoreTools);
  const usage = usageOf(rawUsage);
  return {
    text,
    toolCalls: normalized.toolCalls,
    ...(finish ? { finishReason: finish } : {}),
    truncated: truncated || normalized.incompleteArgs,
    incompleteArgs: normalized.incompleteArgs,
    ...(usage ? { usage } : {}),
  };
}

interface StreamToolDelta {
  index?: unknown;
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

function parseSseBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, idleTimeoutMs: number, ignoreTools: boolean): Promise<Completion> {
  return (async () => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let finishReason: string | undefined;
    let usage: ChatResponse['usage'];
    const toolBuffers = new Map<number, { id: string; name: string; arguments: string }>();
    let received = false;

    const onAbort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
    signal.addEventListener('abort', onAbort, { once: true });
    const handleData = (data: string) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      let parsed: ChatResponse & { error?: { message?: unknown } };
      try { parsed = JSON.parse(trimmed) as typeof parsed; } catch { return; }
      if (parsed.error && typeof parsed.error.message === 'string') throw new ModelError(`模型流式返回错误：${parsed.error.message.slice(0, 200)}`, 'protocol');
      if (parsed.usage) usage = parsed.usage;
      const choice = parsed.choices?.[0];
      if (!choice) return;
      received = true;
      text += messageText(choice.delta);
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const deltas = choice.delta?.tool_calls;
      if (ignoreTools || !Array.isArray(deltas)) return;
      for (let position = 0; position < deltas.length; position++) {
        const delta = deltas[position] as StreamToolDelta;
        if (!delta || typeof delta !== 'object') continue;
        const index = typeof delta.index === 'number' && Number.isFinite(delta.index) ? delta.index : position;
        const current = toolBuffers.get(index) ?? { id: '', name: '', arguments: '' };
        if (typeof delta.id === 'string' && delta.id) current.id = current.id || delta.id;
        if (delta.function && typeof delta.function === 'object') {
          if (typeof delta.function.name === 'string') current.name += delta.function.name;
          if (typeof delta.function.arguments === 'string') current.arguments += delta.function.arguments;
        }
        toolBuffers.set(index, current);
      }
    };
    try {
      for (;;) {
        const { done, value } = await readWithIdleTimeout(reader, signal, idleTimeoutMs);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('data:')) handleData(line.slice(5));
        }
        if (buffer.length > MODEL_RESPONSE_LIMIT) throw new ModelError('模型流式响应缓冲过大', 'protocol');
      }
      buffer += decoder.decode();
      for (const line of buffer.split('\n')) {
        const clean = line.replace(/\r$/, '');
        if (clean.startsWith('data:')) handleData(clean.slice(5));
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    if (!received && !usage) throw new ModelError('模型流式响应没有返回消息', 'protocol');
    const orderedTools = [...toolBuffers.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, item]) => ({ id: item.id || `tool-${index + 1}`, function: { name: item.name, arguments: item.arguments } }));
    return completionFromParts(text, orderedTools, finishReason, usage, ignoreTools);
  })();
}

export class OpenAIModel implements Model {
  /** 学习到的渠道能力：key = baseUrl|model，指纹变化自动失效。 */
  private readonly learned = new Map<string, { stream?: boolean; reasoningEffort?: string | null; temperature?: number | null }>();

  constructor(
    private readonly configSource: ModelConfig | (() => ModelConfig),
    private readonly fetcher: typeof fetch = ipv4Fetch,
  ) {}

  private get config(): ModelConfig {
    return typeof this.configSource === 'function' ? this.configSource() : this.configSource;
  }

  private capabilityKey(config: ModelConfig): string {
    return `${config.baseUrl}|${config.model}`;
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    maxTokens: number,
    signal?: AbortSignal,
    options: ModelCallOptions = {},
  ): Promise<Completion> {
    let config = this.config;
    let cap = this.learned.get(this.capabilityKey(config)) ?? {};
    let wantStream = options.stream !== undefined ? options.stream : cap.stream !== false;
    const effort = options.reasoningEffort ?? config.reasoningEffort;
    const idleTimeoutMs = Math.max(5_000, Math.min(config.streamIdleTimeoutMs ?? 35_000, config.timeoutMs));

    const budgetLimit = options.requestTimeoutMs !== undefined
      ? Math.max(1, Math.min(config.timeoutMs, options.requestTimeoutMs))
      : undefined;
    const budgetDeadline = budgetLimit !== undefined ? Date.now() + budgetLimit : undefined;
    // 初始请求 + 最多三次能力摘除（stream / reasoning_effort / temperature），三种同时被拒的渠道第 4 发修正请求才能发出。
    for (let attempt = 0; attempt < 4; attempt++) {
      const activeEffort = effort && cap.reasoningEffort !== null ? effort : undefined;
      const temperature = cap.temperature === null ? undefined : (config.temperature ?? 0.75);
      // 能力降级重试共享同一份请求预算，不每轮重置成满额把单次超时放大 3 倍。
      const remaining = budgetDeadline !== undefined
        ? budgetDeadline - Date.now()
        : Math.min(config.timeoutMs, (options.deadlineAt ?? Date.now() + config.timeoutMs) - Date.now());
      if (remaining <= 0) throw new ModelError('本轮思考超过总时限', 'aborted');
      const timeout = AbortSignal.timeout(Math.max(1, remaining));
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const body: Record<string, unknown> = {
        model: config.model,
        messages,
        ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
        max_tokens: maxTokens,
        ...(temperature !== undefined ? { temperature } : {}),
      };
      if (wantStream) {
        body.stream = true;
        body.stream_options = { include_usage: true };
      }
      if (activeEffort) body.reasoning_effort = activeEffort;

      let response: Response;
      try {
        response = await this.fetcher(endpoint(config.baseUrl), {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: combined,
          redirect: 'error',
        });
      } catch (error) {
        if (signal?.aborted || error instanceof ModelError && error.kind === 'aborted') throw new ModelError('本轮思考已中断', 'aborted');
        if (error instanceof ModelError) throw error;
        throw new ModelError('模型服务连接失败或超时', 'transport');
      }

      if (!response.ok) {
        const detail = await readBoundedText(response, 8_192, combined).catch(() => '');
        if (signal?.aborted) throw new ModelError('本轮思考已中断', 'aborted');
        if (wantStream && response.status === 400 && /stream/i.test(detail) && CAPABILITY_HINT.test(detail)) {
          wantStream = false; // 必须同步更新本轮请求参数；否则摘掉的 stream 只记入下轮缓存，本次重试仍原样发 stream:true 空撞 400。
          cap = { ...cap, stream: false };
          this.learned.set(this.capabilityKey(config), cap);
          continue;
        }
        if (activeEffort && response.status === 400 && CAPABILITY_HINT.test(detail) && /reason/i.test(detail)) {
          cap = { ...cap, reasoningEffort: null };
          this.learned.set(this.capabilityKey(config), cap);
          continue;
        }
        if (response.status === 400 && CAPABILITY_HINT.test(detail) && /temperature/i.test(detail)) {
          cap = { ...cap, temperature: null };
          this.learned.set(this.capabilityKey(config), cap);
          continue;
        }
        throw httpError(response.status, detail);
      }

      const contentType = response.headers.get('content-type') || '';
      try {
        if (wantStream && contentType.includes('text/event-stream') && response.body) {
          return await parseSseBody(response.body, combined, idleTimeoutMs, !tools.length);
        }
        // 部分中转站忽略 stream=true 而直接返回普通 JSON；复用同一响应体解析，绝不重发请求。
        const text = await readBoundedText(response, MODEL_RESPONSE_LIMIT, combined, config.timeoutMs);
        let data: ChatResponse;
        try { data = JSON.parse(text) as ChatResponse; }
        catch { throw new ModelError('模型服务返回了无法解析的内容', 'protocol'); }
        if ((data as { error?: unknown }).error && !data.choices) {
          throw new ModelError('模型服务返回了错误对象', 'protocol');
        }
        const choice = data.choices?.[0];
        if (!choice?.message) throw new ModelError('模型服务没有返回消息', 'protocol');
        const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined;
        const rawToolCalls = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [];
        const completion = completionFromParts(messageText(choice.message), rawToolCalls, finishReason, data.usage, !tools.length);
        if (completion.truncated && completion.incompleteArgs && finishReason === 'length')
          return { ...completion, incompleteArgs: true };
        return { ...completion, ...(completion.incompleteArgs ? {} : { truncated: finishReason === 'length' || finishReason === 'max_tokens' }) };
      } catch (error) {
        if (signal?.aborted) throw new ModelError('本轮思考已中断', 'aborted');
        if (error instanceof ModelError) throw error;
        throw new ModelError(error instanceof Error ? `模型响应读取失败：${error.message}` : '模型响应读取失败', 'transport');
      }
    }
    throw new ModelError('模型渠道参数不兼容，自动适配后仍未成功', 'capability');
  }
}

function httpError(status: number, rawDetail: string): ModelError {
  let detail = '';
  try {
    const parsed = JSON.parse(rawDetail) as { error?: { message?: unknown } | string; message?: unknown };
    const candidate = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
    if (typeof candidate === 'string') detail = candidate.replace(/sk-[A-Za-z0-9_-]+/g, '[已隐藏]').slice(0, 200);
  } catch { detail = rawDetail.replace(/sk-[A-Za-z0-9_-]+/g, '[已隐藏]').slice(0, 200); }
  if (status === 400 || status === 404 || status === 422)
    return new ModelError(`模型请求参数或模型名不被接受（HTTP ${status}）${detail ? `：${detail}` : ''}`, 'capability', status);
  if (status === 401 || status === 403)
    return new ModelError(`模型鉴权失败（HTTP ${status}）`, 'http', status);
  if (status === 429)
    return new ModelError(`模型限流或额度不足（HTTP 429）${detail ? `：${detail}` : ''}`, 'transport', 429);
  return new ModelError(`模型服务返回 HTTP ${status}${detail ? `：${detail}` : ''}`, status >= 500 ? 'transport' : 'http', status);
}

export class UnavailableModel implements Model {
  async complete(): Promise<Completion> {
    throw new Error('模型尚未配置；请打开系统 → 基础配置，填写模型地址、模型名称和 API 密钥');
  }
}


