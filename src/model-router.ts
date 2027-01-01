import { ModelError, OpenAIModel, type ChatMessage, type Completion, type Model, type ModelCallOptions, type ModelCallRecord, type ModelConfig, type ToolDefinition } from './llm.js';
import { createHash } from 'node:crypto';

interface Health { fingerprint: string; failures: number; cooldownUntil: number; lastError?: string }

export class RoutedModel implements Model {
  private health?: Health;
  /** 渠道实例缓存：保证 reasoning_effort / stream 能力学习在同一次进程生命周期内持续生效。 */
  private readonly clients = new Map<string, OpenAIModel>();
  constructor(
    private readonly routes: () => { primary: ModelConfig; fallback?: ModelConfig },
    private readonly fetcher: typeof fetch,
    private readonly now: () => number = Date.now,
  ) {}

  status(): { configured: boolean; cooling: boolean; cooldownUntil: number; failures: number; lastError?: string } {
    let primary: ModelConfig;
    try { primary = this.routes().primary; }
    catch { return { configured: false, cooling: false, cooldownUntil: 0, failures: 0, lastError: '主模型尚未配置' }; }
    const state = this.healthOf(primary);
    return { configured: true, cooling: state.cooldownUntil > this.now(), cooldownUntil: state.cooldownUntil, failures: state.failures, ...(state.lastError ? { lastError: state.lastError } : {}) };
  }

  async complete(messages: ChatMessage[], tools: ToolDefinition[], maxTokens: number, signal?: AbortSignal, options: ModelCallOptions = {}): Promise<Completion> {
    const routes = this.routes();
    const state = this.healthOf(routes.primary);
    const deadlineAt = options.deadlineAt ?? this.now() + routes.primary.timeoutMs;
    const remaining = () => deadlineAt - this.now();
    if (signal?.aborted) throw new ModelError('本轮思考已中断', 'aborted');
    if (remaining() <= 0) throw new ModelError('本轮思考超过总时限', 'aborted');
    let primaryError: unknown;
    if (state.cooldownUntil <= this.now()) {
      try {
        // 给备用模型留下至少一半当前预算；这只是单次模型请求的预算，绝不会重放工具。
        const primaryBudget = routes.fallback ? Math.max(1, Math.floor(remaining() / 2)) : remaining();
        return await this.request('primary', routes.primary, messages, tools, maxTokens, signal, { ...options, requestTimeoutMs: primaryBudget });
      } catch (error) {
        if (signal?.aborted || error instanceof ModelError && (error.kind === 'aborted' || error.kind === 'truncated')) throw error;
        primaryError = error;
        // 参数/模型名配置错误（capability/http 4xx 非鉴权）不切备用、不计入冷却故障。
        if (error instanceof ModelError && (error.kind === 'capability' || error.kind === 'http' && error.status !== 429)) {
          if (error.status === 401 || error.status === 403) {
            state.failures = 3; state.cooldownUntil = this.now() + 3_600_000; state.lastError = error.message;
            if (routes.fallback) return this.failOver(routes.fallback, messages, tools, maxTokens, signal, options, deadlineAt, remaining, state, error);
          }
          throw error;
        }
        state.lastError = error instanceof Error ? error.message.slice(0, 200) : '模型调用失败';
        if (error instanceof ModelError && (error.kind === 'transport' || error.kind === 'protocol')) {
          state.failures++;
          if (state.failures >= 3) state.cooldownUntil = this.now() + 10 * 60_000;
        }
      }
    } else primaryError = new ModelError('主模型正在故障冷却中', 'transport');
    if (!routes.fallback) throw primaryError instanceof Error ? primaryError : new ModelError('主模型调用失败', 'transport');
    return this.failOver(routes.fallback, messages, tools, maxTokens, signal, options, deadlineAt, remaining, state, primaryError);
  }

  private async failOver(
    fallback: ModelConfig,
    messages: ChatMessage[],
    tools: ToolDefinition[],
    maxTokens: number,
    signal: AbortSignal | undefined,
    options: ModelCallOptions,
    _deadlineAt: number,
    remaining: () => number,
    _state: Health,
    primaryError: unknown,
  ): Promise<Completion> {
    if (remaining() <= 0) throw primaryError instanceof Error ? primaryError : new ModelError('本轮思考预算不足', 'aborted');
    try {
      return await this.request('fallback', fallback, messages, tools, maxTokens, signal, { ...options, requestTimeoutMs: Math.max(1, remaining()) });
    } catch (error) {
      if (signal?.aborted || error instanceof ModelError && (error.kind === 'aborted' || error.kind === 'truncated')) throw error;
      if (error instanceof ModelError && (error.kind === 'capability' || error.kind === 'http' && error.status !== 429)) throw error;
      throw new ModelError(`主备模型均未完成（主：${primaryError instanceof Error ? primaryError.message : '故障'}；备：${error instanceof Error ? error.message : '故障'}）`, 'transport');
    }
  }

  private async request(channel: 'primary' | 'fallback', config: ModelConfig, messages: ChatMessage[], tools: ToolDefinition[], maxTokens: number, signal: AbortSignal | undefined, options: ModelCallOptions): Promise<Completion> {
    // timeoutMs 与 streamIdleTimeoutMs 在 OpenAIModel 构造时固化，必须进缓存键，否则只改超时不生效。
    const key = `${config.baseUrl}|${config.model}|${config.apiKey}|${config.timeoutMs}|${config.streamIdleTimeoutMs ?? ''}`;
    let model = this.clients.get(key);
    if (!model) { model = new OpenAIModel(config, this.fetcher); this.clients.set(key, model); if (this.clients.size > 16) this.clients.delete(this.clients.keys().next().value!); }
    const started = this.now();
    try {
      const result = await model.complete(messages, tools, maxTokens, signal, { ...options, reasoningEffort: config.reasoningEffort ?? options.reasoningEffort });
      this.record(channel, config, options, started, true, result);
      if (channel === 'primary' && !(result.truncated || result.incompleteArgs)) this.health = undefined;
      return result;
    } catch (error) {
      this.record(channel, config, options, started, false, undefined, error);
      throw error;
    }
  }

  private record(channel: 'primary' | 'fallback', config: ModelConfig, options: ModelCallOptions, started: number, ok: boolean, completion?: Completion, error?: unknown): void {
    const record: ModelCallRecord = {
      channel, purpose: options.purpose ?? 'conversation', model: config.model, ok,
      latencyMs: Math.max(0, this.now() - started),
      inputTokens: completion?.usage?.inputTokens ?? 0, outputTokens: completion?.usage?.outputTokens ?? 0,
      totalTokens: completion?.usage?.totalTokens ?? 0,
      ...(completion?.usage?.cachedTokens ? { cachedTokens: completion.usage.cachedTokens } : {}),
      ...(completion?.finishReason ? { finishReason: completion.finishReason } : {}),
      truncated: Boolean(completion?.truncated || completion?.incompleteArgs), at: this.now(),
      ...(!ok ? { detail: error instanceof Error ? error.message.slice(0, 240) : '模型调用失败' } : {}),
    };
    options.onCall?.(record);
  }

  private healthOf(config: ModelConfig): Health {
    const fingerprint = createHash('sha256').update([config.baseUrl, config.model, config.apiKey, config.timeoutMs].join('|')).digest('hex');
    if (!this.health || this.health.fingerprint !== fingerprint) this.health = { fingerprint, failures: 0, cooldownUntil: 0 };
    return this.health;
  }
}
