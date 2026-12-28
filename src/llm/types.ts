export type WireFormat = 'openai' | 'responses';
export type ChannelName = 'primary' | 'fallback';

export interface Endpoint {
  format: WireFormat;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  timeoutMs: number;
  maxTokens: number;
  inputTokens: number;
  temperature: number;
  /** 可选：推理强度提示（渠道不认时自动学习摘除，不会反复报错）。 */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'none';
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** 参数 JSON 被截断导致不完整（此时 arguments 是尽力提取的残缺对象）。 */
  incompleteArgs?: boolean;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  calls?: ToolCall[];
  callId?: string;
  name?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Completion {
  text: string;
  calls: ToolCall[];
  usage: { input: number; output: number; cached: number; reasoning: number };
  finishReason: string;
  /** 是否因 token 上限被截断（文本或工具参数写了一半）。 */
  truncated: boolean;
  model: string;
  channel: ChannelName;
}

export interface RequestOptions {
  /** 外部主动取消信号：只有它 aborted 才代表调用方撤销整轮思考。 */
  signal?: AbortSignal;
  /** 预算耗尽信号：网关/渠道预算到点触发，用于切断当前请求并允许切换备用渠道。 */
  budgetSignal?: AbortSignal;
  deadlineAt?: number;
  maxTokens?: number;
  temperature?: number;
  purpose?: string;
  turnId?: string;
  /** 是否禁用 SSE 流式（默认开启流式以防代理空闲超时）。 */
  stream?: boolean;
}

export type Transport = (
  endpoint: Endpoint,
  messages: Message[],
  tools: ToolDef[],
  maxTokens: number,
  options: RequestOptions,
) => Promise<Completion>;

export type ErrorKind =
  | 'transport' // 网络断开、超时、流中途断开
  | 'http' // HTTP 4xx / 5xx
  | 'protocol' // 空响应、字段缺失、响应不可读
  | 'truncated' // finish_reason=length / incomplete，预算不够
  | 'capability' // 请求本身配置错误（如非视觉模型带图）
  | 'budget' // 输入超预算或总 deadline 已耗尽
  | 'aborted'; // 外部主动取消（如被更高优先级的事打断，但这里不随便打断她说话）

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: ErrorKind,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }

  /** 换一发请求可能好转（含截断、超时、429、5xx、偶发空响应）。 */
  get retryable(): boolean {
    if (this.kind === 'aborted' || this.kind === 'capability' || this.kind === 'budget')
      return false;
    if (this.kind === 'transport' || this.kind === 'protocol' || this.kind === 'truncated')
      return true;
    return (
      this.status === 408 ||
      this.status === 409 ||
      this.status === 429 ||
      (this.status !== undefined && this.status >= 500)
    );
  }

  /** 是否代表「渠道本身病了」（用于熔断计数）：只有真网络/服务端故障与鉴权失效才算。
   *  截断、单次空响应、协议格式抖动都不算——那种事重抽或换参数就能解决。 */
  get channelUnhealthy(): boolean {
    if (this.kind === 'transport') return true;
    if (this.kind !== 'http') return false;
    return (
      this.status === 401 ||
      this.status === 402 ||
      this.status === 403 ||
      this.status === 429 ||
      (this.status !== undefined && this.status >= 500)
    );
  }

  get authBroken(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export function estimateTokens(messages: Message[], tools: ToolDef[]): number {
  let ascii = 0;
  let nonAscii = 0;
  const countStr = (s: string) => {
    for (const ch of s) {
      if (ch.codePointAt(0)! < 128) ascii++;
      else nonAscii++;
    }
  };
  let imageTokens = 0;
  for (const m of messages) {
    countStr(m.content);
    if (m.images?.length) imageTokens += m.images.length * 1200;
    if (m.calls) countStr(JSON.stringify(m.calls));
    countStr(JSON.stringify(m.name ?? '') + m.callId);
  }
  countStr(JSON.stringify(tools));
  return Math.ceil(
    ascii / 3.5 + nonAscii * 1.2 + messages.length * 12 + (tools.length ? 80 : 0) + imageTokens,
  );
}
