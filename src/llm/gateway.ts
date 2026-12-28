import { createHash } from 'node:crypto';
import {
  LlmError,
  type ChannelName,
  type Completion,
  type Endpoint,
  type Message,
  type RequestOptions,
  type ToolDef,
  type Transport,
} from './types.js';
import { estimateTokens } from './types.js';
import { delay, errorMessage } from '../util.js';

export interface GatewayHooks {
  onUsage?: (purpose: string, model: string, input: number, output: number, cached: number) => void;
  onCall?: (info: {
    turnId?: string | null;
    purpose: string;
    channel: string;
    model: string;
    ok: boolean;
    latencyMs: number;
    input: number;
    output: number;
    cached: number;
    finish?: string;
    detail?: string;
  }) => void;
}

interface ChannelHealth {
  fingerprint: string;
  failures: number;
  cooldownUntil: number;
  lastError?: string;
  probing: boolean;
}

interface Learned {
  noReasoning: boolean;
  noStream: boolean;
}

const isHttpStatus = (e: unknown, codes: number[]) =>
  e instanceof LlmError && e.status !== undefined && codes.includes(e.status);

function matches(e: unknown, re: RegExp): boolean {
  return e instanceof Error && re.test(e.message);
}

export class ModelGateway {
  private health: ChannelHealth | undefined;
  private readonly learned = new Map<string, Learned>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(
    private readonly routes: () => { primary: Endpoint; fallback?: Endpoint },
    private readonly transport: Transport,
    private readonly hooks: GatewayHooks = {},
    deps: {
      now?: () => number;
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
      random?: () => number;
    } = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? delay;
    this.random = deps.random ?? Math.random;
  }

  private fp(ep: Endpoint): string {
    return createHash('sha256')
      .update([ep.format, ep.baseUrl, ep.model, ep.apiKey].join('|'))
      .digest('hex')
      .slice(0, 16);
  }

  private stateOf(ep: Endpoint): ChannelHealth {
    const fp = this.fp(ep);
    if (!this.health || this.health.fingerprint !== fp) {
      this.health = { fingerprint: fp, failures: 0, cooldownUntil: 0, probing: false };
    }
    return this.health;
  }

  private learnOf(ep: Endpoint): Learned {
    const key = `${this.fp(ep)}:${ep.model}`;
    let l = this.learned.get(key);
    if (!l) {
      l = { noReasoning: false, noStream: false };
      this.learned.set(key, l);
    }
    return l;
  }

  status() {
    const p = this.routes().primary;
    const s = this.stateOf(p);
    return {
      failures: s.failures,
      cooldownUntil: s.cooldownUntil,
      cooling: s.cooldownUntil > this.now(),
      lastError: s.lastError,
    };
  }

  /** 重置主渠道熔断（管理页手动恢复 / 渠道体检通过时）。 */
  resetCircuit(): void {
    const p = this.routes().primary;
    this.health = { fingerprint: this.fp(p), failures: 0, cooldownUntil: 0, probing: false };
  }

  private precheck(
    ep: Endpoint,
    messages: Message[],
    tools: ToolDef[],
    opts: RequestOptions & { deadlineAt: number },
  ): void {
    if (opts.signal?.aborted) throw new LlmError('请求被取消', 'aborted');
    if (this.now() >= opts.deadlineAt) throw new LlmError('整轮思考已超时', 'budget');
    if (messages.some((m) => m.images?.length) && !ep.vision)
      throw new LlmError(`模型 ${ep.model} 未开启识图，不能给它发图片`, 'capability');
    const est = estimateTokens(messages, tools);
    if (est > ep.inputTokens)
      throw new LlmError(`输入估算 ${est} token 超过渠道上限 ${ep.inputTokens}`, 'budget');
  }

  async complete(
    messages: Message[],
    tools: ToolDef[] = [],
    options: RequestOptions = {},
  ): Promise<Completion & { attempts?: number }> {
    const deadlineAt = options.deadlineAt ?? this.now() + 180_000;
    const callerSignal = options.signal;
    // deadlineAt 真正落到 HTTP 请求上：到点取消正在跑的流，且视为「预算超时」而非「外部取消」以便切换备用渠道
    const budgetSignal = AbortSignal.timeout(
      Math.max(5_000, Math.min(3_600_000, deadlineAt - Date.now())),
    );
    const opts: RequestOptions & { deadlineAt: number; callerSignal?: AbortSignal } = {
      ...options,
      purpose: options.purpose ?? 'chat',
      deadlineAt,
      callerSignal,
      // signal 只放外部取消：预算超时必须走 budgetSignal，否则主渠道超时被当成用户取消，
      // 既不重试也不切备用渠道，还把 turn 判死。
      signal: callerSignal,
      budgetSignal: callerSignal ? AbortSignal.any([callerSignal, budgetSignal]) : budgetSignal,
    };
    const r = this.routes();
    const primary = r.primary;
    const fallback = r.fallback;
    const h = this.stateOf(primary);

    const cooled = h.cooldownUntil > this.now();
    const recovering = !cooled && h.cooldownUntil !== 0;
    const primaryBudgetMs = Math.max(20_000, opts.deadlineAt - this.now());

    let primaryError: unknown;
    let primaryAttempts = 0;
    let totalAttempts = 0;

    if (!cooled && !(recovering && h.probing)) {
      if (recovering) h.probing = true;
      const reserve = fallback
        ? Math.min(fallback.timeoutMs * 2, Math.floor(primaryBudgetMs / 2))
        : 0;
      try {
        const res = await this.runEndpoint(
          'primary',
          primary,
          messages,
          tools,
          opts,
          opts.deadlineAt - reserve,
          () => {
            primaryAttempts++;
            totalAttempts++;
          },
        );
        h.failures = 0;
        h.cooldownUntil = 0;
        h.lastError = undefined;
        h.probing = false;
        return { ...res, attempts: totalAttempts };
      } catch (error) {
        h.probing = false;
        primaryError = error;
        if (error instanceof LlmError && error.kind === 'aborted') throw error;
        const msg = errorMessage(error).replace(/\s+/g, ' ').slice(0, 160);
        h.lastError = msg;
        if (error instanceof LlmError && error.authBroken) {
          // 鉴权失效：立刻熔断 1 小时，别每拍白撞两次 401
          h.failures = 3;
          h.cooldownUntil = this.now() + 3_600_000;
        } else if (error instanceof LlmError && error.channelUnhealthy) {
          h.failures++;
          // 连续三次「渠道真故障」才熔断 10 分钟（截断/空回复/JSON 抖动都不算）
          if (h.failures >= 3) h.cooldownUntil = this.now() + 10 * 60_000;
        }
      }
    }

    opts.signal?.throwIfAborted();
    if (this.now() >= opts.deadlineAt)
      throw primaryError instanceof Error ? primaryError : new LlmError('思考超时', 'budget');

    if (!fallback) {
      if (primaryError) throw primaryError;
      throw new LlmError('主渠道冷却中且未配置备用渠道', 'capability');
    }

    try {
      const res = await this.runEndpoint(
        'fallback',
        fallback,
        messages,
        tools,
        opts,
        opts.deadlineAt,
        () => {
          totalAttempts++;
        },
      );
      return { ...res, attempts: totalAttempts };
    } catch (fallbackError) {
      if (fallbackError instanceof LlmError && fallbackError.kind === 'aborted')
        throw fallbackError;
      if (primaryError) {
        throw new LlmError(
          `主备渠道均未完成（主：${errorMessage(primaryError)}；备：${errorMessage(fallbackError)}）`,
          'transport',
        );
      }
      throw fallbackError;
    }
  }

  /** 在单个渠道上的重试循环：处理截断扩容、能力降级、瞬时故障退避。 */
  private async runEndpoint(
    channel: ChannelName,
    endpoint: Endpoint,
    messages: Message[],
    tools: ToolDef[],
    options: RequestOptions & { deadlineAt: number; callerSignal?: AbortSignal },
    deadlineAt: number,
    onSend: () => void,
  ): Promise<Completion> {
    const learn = this.learnOf(endpoint);
    const retries = (endpoint as Endpoint & { retries?: number }).retries ?? 1;
    let baseMaxTokens = Math.max(1024, options.maxTokens ?? endpoint.maxTokens);
    let reasoningEffort = endpoint.reasoningEffort;
    let stream = options.stream;
    let lastError: unknown;

    // retries = 允许失败后重试几次（最多发 retries+1 发）；截断扩容与能力降级即时重发独立计数、不占重试名额。
    // 旧写法 maxAttempts = max(1, retries+1)+3 把 +3 加进了总循环上限，导致 retries=0 也会重试 3 次。
    let failures = 0;
    let quickResends = 0;

    for (;;) {
      if (options.signal?.aborted) throw new LlmError('请求被取消', 'aborted');
      if (this.now() >= deadlineAt) throw lastError ?? new LlmError('该渠道预算内未完成', 'budget');
      this.precheck(endpoint, messages, tools, { ...options, deadlineAt });

      const useStream = learn.noStream ? false : stream;
      const ep: Endpoint = {
        ...endpoint,
        ...(learn.noReasoning || !reasoningEffort
          ? { reasoningEffort: undefined }
          : { reasoningEffort }),
      };
      const attemptCtrl = new AbortController();
      const attemptBudgetMs = Math.max(5_000, Math.min(3_600_000, deadlineAt - Date.now()));
      const attemptTimer = setTimeout(() => attemptCtrl.abort(), attemptBudgetMs);
      attemptTimer.unref?.();
      const reqOptions: RequestOptions & { _channel?: ChannelName } = {
        ...options,
        deadlineAt: Math.min(options.deadlineAt, deadlineAt),
        maxTokens: baseMaxTokens,
        stream: useStream,
        _channel: channel,
        signal: options.callerSignal ?? options.signal,
        budgetSignal: options.budgetSignal
          ? AbortSignal.any([options.budgetSignal, attemptCtrl.signal])
          : attemptCtrl.signal,
      };
      const started = this.now();
      onSend();
      try {
        const completion = await this.transport(ep, messages, tools, baseMaxTokens, reqOptions);
        const latencyMs = this.now() - started;
        const u = completion.usage;
        this.hooks.onUsage?.(
          options.purpose ?? 'chat',
          endpoint.model,
          u.input,
          u.output,
          u.cached,
        );

        // 工具调用已完整给出（参数没截断）就不算失败——哪怕 finish_reason 标了 length 或正文是空的
        const toolsComplete =
          completion.calls.length > 0 && !completion.calls.some((c) => c.incompleteArgs);
        const isTruncated = completion.truncated && !toolsComplete;

        if (isTruncated && completion.finishReason !== 'incomplete') {
          this.hooks.onCall?.({
            turnId: options.turnId,
            purpose: `${options.purpose ?? 'chat'}:truncated`,
            channel,
            model: endpoint.model,
            ok: false,
            latencyMs,
            input: u.input,
            output: u.output,
            cached: u.cached,
            finish: completion.finishReason,
            detail: `输出达到 ${baseMaxTokens} token 被截断`,
          });
          lastError = new LlmError(
            `模型输出被 maxTokens=${baseMaxTokens} 截断（已产出 ${u.output} token）`,
            'truncated',
          );
          // 扩容重试：每次把预算放大到 2 倍，最多追到 4 倍起点
          const cap = Math.min(32_768, (options.maxTokens ?? endpoint.maxTokens) * 4);
          if (baseMaxTokens < cap && this.now() + 5_000 < deadlineAt) {
            baseMaxTokens = Math.min(cap, Math.ceil(baseMaxTokens * 2));
            await this.sleep(
              Math.round(300 * (0.8 + this.random() * 0.4)),
              options.callerSignal ?? options.signal,
            );
            continue;
          }
          // 已到 4 倍上限还截断：把已产出的半截交出去（调用方有净化漏斗，能捞多少捞多少）
          if (completion.text || completion.calls.length)
            return { ...completion, truncated: false };
          throw lastError;
        }

        // 流中途断掉（没收到 [DONE]/finish_reason/response.completed）：半截话不能当完整回复交出，
        // 也不能当 maxTokens 扩容重抽——按 transport 抖动走退避重试或换备用渠道。
        if (isTruncated) {
          this.hooks.onCall?.({
            turnId: options.turnId,
            purpose: `${options.purpose ?? 'chat'}:incomplete`,
            channel,
            model: endpoint.model,
            ok: false,
            latencyMs,
            input: u.input,
            output: u.output,
            cached: u.cached,
            finish: completion.finishReason,
            detail: '流式响应未收到结束标记就中断了',
          });
          throw new LlmError('流式响应未收到结束标记就中断了', 'transport');
        }

        this.hooks.onCall?.({
          turnId: options.turnId,
          purpose: options.purpose ?? 'chat',
          channel,
          model: endpoint.model,
          ok: true,
          latencyMs,
          input: u.input,
          output: u.output,
          cached: u.cached,
          finish: completion.finishReason,
        });
        return completion;
      } catch (raw) {
        const callerAborted = Boolean(options.callerSignal?.aborted ?? options.signal?.aborted);
        const budgetAborted = !callerAborted && reqOptions.budgetSignal?.aborted === true;
        const error =
          raw instanceof LlmError
            ? raw
            : new LlmError(errorMessage(raw), callerAborted ? 'aborted' : 'transport');
        lastError = error;
        if (callerAborted || (error.kind === 'aborted' && !budgetAborted)) {
          throw new LlmError('请求被取消', 'aborted');
        }
        if (budgetAborted || error.kind === 'aborted') {
          // 该渠道预算耗尽：直接换备用渠道（若总预算也尽，由 complete 在备用前拦截）
          throw new LlmError('该渠道预算内未完成', 'budget');
        }

        // 能力降级学习（不占重试次数）：reasoning / stream 被上游 400 明确拒绝
        if (isHttpStatus(error, [400, 404, 422])) {
          const needReasoningDrop =
            Boolean(ep.reasoningEffort) &&
            !learn.noReasoning &&
            matches(error, /reasoning|effort|thinking|unknown.*parameter|unsupported.*param/i);
          if (needReasoningDrop && ep.reasoningEffort) {
            learn.noReasoning = true;
            if (quickResends++ < 4) {
              continue;
            }
          }
          const needStreamDrop =
            stream !== false && !learn.noStream && matches(error, /stream|sse/i);
          if (needStreamDrop) {
            learn.noStream = true;
            if (quickResends++ < 4) {
              continue;
            }
          }
        }

        this.hooks.onCall?.({
          turnId: options.turnId,
          purpose: `${options.purpose ?? 'chat'}:failed`,
          channel,
          model: endpoint.model,
          ok: false,
          latencyMs: this.now() - started,
          input: 0,
          output: 0,
          cached: 0,
          finish: error.kind,
          detail: errorMessage(error).slice(0, 180),
        });

        if (!error.retryable) throw error;
        if (failures >= retries) break;
        const backoff = Math.min(
          12_000,
          error.retryAfterMs ??
            Math.round(500 * 2 ** Math.min(failures, 4) * (0.8 + this.random() * 0.4)),
        );
        failures++;
        if (this.now() + backoff + 4_000 >= deadlineAt) break;
        await this.sleep(backoff, options.signal);
      } finally {
        clearTimeout(attemptTimer);
      }
    }
    throw lastError ?? new LlmError('模型请求未完成', 'transport');
  }

  /** 渠道体检（连通 + system 哨兵），与管理页共用真实编码与传输。 */
  async probe(channel: ChannelName = 'primary'): Promise<
    | {
        ok: true;
        latencyMs: number;
        model: string;
        format: string;
        persona: { ok: boolean; reply: string };
      }
    | { ok: false; error: string }
  > {
    const endpoint = channel === 'fallback' ? this.routes().fallback : this.routes().primary;
    if (!endpoint) return { ok: false, error: '未配置该渠道' };
    const started = this.now();
    try {
      const [c1, c2] = await Promise.all([
        this.transport(endpoint, [{ role: 'user', content: '回复 ok 两个字' }], [], 2048, {
          deadlineAt: this.now() + Math.min(endpoint.timeoutMs, 45_000),
          stream: false,
          purpose: 'probe',
        }).then(
          () => null,
          (e: unknown) => e,
        ),
        this.transport(
          endpoint,
          [
            {
              role: 'system',
              content:
                '这是系统提示测试：无论用户说什么，你的回复必须且只能是以 SYSTEMOK 开头的内容。',
            },
            { role: 'user', content: '今天天气怎么样？' },
          ],
          [],
          2048,
          {
            deadlineAt: this.now() + Math.min(endpoint.timeoutMs, 45_000),
            stream: false,
            purpose: 'probe-persona',
          },
        ).then(
          (c) => ({
            ok: c.text.trim().toUpperCase().startsWith('SYSTEMOK'),
            reply: c.text.slice(0, 80) || '（空回复）',
          }),
          (e: unknown) => ({ ok: false, reply: errorMessage(e).slice(0, 80) }),
        ),
      ]);
      if (c1) return { ok: false, error: errorMessage(c1) };
      // 体检真通了说明渠道已恢复（注释承诺「渠道体检通过时」重置熔断），立即解除冷却
      if (channel === 'primary') this.resetCircuit();
      return {
        ok: true,
        latencyMs: this.now() - started,
        model: endpoint.model,
        format: endpoint.format,
        persona: c2 as { ok: boolean; reply: string },
      };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }
}
