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

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  truncated?: boolean;
  incompleteArgs?: boolean;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

export interface Model {
  complete(messages: ChatMessage[], tools: ToolDefinition[], maxTokens: number, signal?: AbortSignal): Promise<Completion>;
}

export class ModelError extends Error {
  constructor(message: string, readonly kind: 'transport' | 'protocol' | 'truncated' | 'aborted') {
    super(message);
    this.name = 'ModelError';
  }
}

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

interface ChatChoice {
  finish_reason?: unknown;
  message?: {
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
  };
}

const MODEL_RESPONSE_LIMIT = 4 * 1024 * 1024;

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('模型服务返回内容过大');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function endpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
}

function messageText(choice: ChatChoice): string {
  const content = choice.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) =>
      part && typeof part === 'object' && typeof part.text === 'string' ? part.text : '',
    ).join('');
  }
  return '';
}

export class OpenAIModel implements Model {
  constructor(
    private readonly configSource: ModelConfig | (() => ModelConfig),
    private readonly fetcher: typeof fetch = ipv4Fetch,
  ) {}

  private get config(): ModelConfig {
    return typeof this.configSource === 'function' ? this.configSource() : this.configSource;
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<Completion> {
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(endpoint(this.config.baseUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.model,
          messages,
          ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
          max_tokens: maxTokens,
          temperature: 0.75,
        }),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new ModelError('本轮思考已中断', 'aborted');
      throw new ModelError('模型服务连接失败或超时', 'transport');
    }
    if (!response.ok) throw new ModelError(`模型服务返回 HTTP ${response.status}`, 'transport');

    let data: ChatResponse;
    try {
      const text = await readBoundedText(response, MODEL_RESPONSE_LIMIT);
      data = JSON.parse(text) as ChatResponse;
    } catch (error) {
      if (signal?.aborted) throw new ModelError('本轮思考已中断', 'aborted');
      if (error instanceof Error && error.message === '模型服务返回内容过大') throw new ModelError(error.message, 'protocol');
      throw new ModelError('模型服务返回了无法解析的内容', 'protocol');
    }

    const choice = data.choices?.[0];
    if (!choice?.message) throw new ModelError('模型服务没有返回消息', 'protocol');
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined;
    const truncated = finishReason === 'length' || finishReason === 'max_tokens';
    const usedIds = new Set<string>();
    const rawToolCalls: unknown[] = tools.length && Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [];
    const toolCalls = rawToolCalls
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
    const usage = data.usage
      ? {
          inputTokens: tokenCount(data.usage.prompt_tokens),
          outputTokens: tokenCount(data.usage.completion_tokens),
          totalTokens: tokenCount(data.usage.total_tokens),
        }
      : undefined;
    return {
      text: messageText(choice),
      toolCalls,
      ...(finishReason ? { finishReason } : {}),
      truncated,
      incompleteArgs: toolCalls.some((call) => {
        if (!call.arguments.trim()) return true;
        try {
          const value: unknown = JSON.parse(call.arguments);
          return Boolean(value) && typeof value === 'object' && !Array.isArray(value) ? false : true;
        } catch { return true; }
      }),
      ...(usage ? { usage } : {}),
    };
  }
}

export class UnavailableModel implements Model {
  async complete(): Promise<Completion> {
    throw new Error('模型尚未配置；请打开系统 → 基础配置，填写模型地址、模型名称和 API 密钥');
  }
}
