/** 她说话的两种协议：OpenAI 兼容的 chat/completions 与 Responses。 */
export type Format = 'openai' | 'responses';
export type Channel = 'primary' | 'fallback';

export interface Endpoint {
  format: Format;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  timeoutMs: number;
  maxTokens: number;
  inputTokens: number;
  retries: number;
  temperature?: number;
}

export interface Call {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  calls?: Call[];
  callId?: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Completion {
  message: Message;
  usage: { input: number; output: number; cached: number };
  channel?: Channel;
  model?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
  deadlineAt: number;
  /** 结构化输出：把模型正文约束成这个 JSON Schema。渠道 400 明确拒绝
   *  json_schema 时由路由器摘掉 schema 重问（见 router.ts），输出解析层
   *  仍负责提取与校验 JSON。 */
  schema?: { name: string; schema: Record<string, unknown> };
}

export interface Model {
  complete(messages: Message[], tools: Tool[], options: RequestOptions): Promise<Completion>;
}

export class RequestError extends Error {
  constructor(
    message: string,
    readonly kind: 'transport' | 'http' | 'protocol' | 'budget' | 'capability',
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'RequestError';
  }

  get retryable(): boolean {
    return (
      this.kind === 'transport' ||
      // 响应缺字段/空正文/坏 JSON 是上游瞬时抽风（与 Responses 缺 output
      // 同属一类），换一发就有；此前 OpenAI 侧按 protocol 判成不可重试，
      // 于是一次脏响应直接跳过主渠道剩余重试。
      this.kind === 'protocol' ||
      this.status === 408 ||
      this.status === 429 ||
      (this.status !== undefined && this.status >= 500)
    );
  }

  get channelFailure(): boolean {
    return this.kind === 'transport' || this.kind === 'http' || this.kind === 'protocol';
  }
}

function tokenEstimate(text: string): number {
  let count = 0;
  for (const char of text) count += char.codePointAt(0)! < 128 ? 1 / 3 : 2;
  return Math.ceil(count);
}

export function requestEstimate(messages: Message[], tools: Tool[]): number {
  return (
    128 +
    tokenEstimate(JSON.stringify(tools)) +
    messages.reduce(
      (sum, message) =>
        sum +
        24 +
        tokenEstimate(message.content + JSON.stringify(message.calls ?? [])) +
        (message.images?.length ?? 0) * 4096,
      0,
    )
  );
}

export function checkRequest(endpoint: Endpoint, messages: Message[], tools: Tool[]): void {
  if (messages.some((message) => message.images?.length) && !endpoint.vision)
    throw new RequestError('当前渠道不支持图片输入', 'capability');
  if (requestEstimate(messages, tools) > endpoint.inputTokens)
    throw new RequestError('请求超过渠道输入预算', 'budget');
}

export function abortCheck(options: RequestOptions, now = Date.now()): void {
  options.signal?.throwIfAborted();
  if (now >= options.deadlineAt) throw new DOMException('整轮思考已超时', 'TimeoutError');
}
