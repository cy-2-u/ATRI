import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  abortCheck,
  checkRequest,
  RequestError,
  type Channel,
  type Completion,
  type Endpoint,
  type Message,
  type Model,
  type RequestOptions,
  type Tool,
} from './types.js';

export interface Routes {
  primary: Endpoint;
  fallback?: Endpoint;
}

export interface Circuit {
  failures: number;
  cooldownUntil: number;
}

interface State extends Circuit {
  fingerprint: string;
  probe: boolean;
  generation: number;
}

export interface RouterOptions {
  now?: () => number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  observe?: (event: {
    channel: Channel;
    model: string;
    completion?: Completion;
    error?: unknown;
  }) => void;
}

export type Transport = (
  endpoint: Endpoint,
  messages: Message[],
  tools: Tool[],
  options: RequestOptions,
) => Promise<Completion>;

// 路由器与进程同寿命；熔断只属于渠道，不限制她是否思考或表达。
export class ModelRouter implements Model {
  private state?: State;
  private readonly now: () => number;
  private readonly sleep: NonNullable<RouterOptions['sleep']>;
  /** 已知不认结构化输出的渠道指纹：探测命中一次（400 + 错误体点名
   *  schema/format）本轮就摘掉 schema 重试，此后这个进程不再带。只活在
   *  内存——换渠道即失效，重启重新探测，代价是每条渠道最多一个被拒的请求。 */
  private readonly plain = new Set<string>();

  constructor(
    private readonly routes: () => Routes,
    private readonly transport: Transport,
    private readonly options: RouterOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  private fingerprint(endpoint: Endpoint): string {
    return createHash('sha256')
      .update(JSON.stringify([endpoint.format, endpoint.baseUrl, endpoint.model, endpoint.apiKey]))
      .digest('hex');
  }

  private current(endpoint: Endpoint): State {
    const fingerprint = this.fingerprint(endpoint);
    // 熔断状态只活在进程里：重启（多半是部署或改配置）就该重新试主渠道。
    if (this.state?.fingerprint !== fingerprint)
      this.state = { fingerprint, failures: 0, cooldownUntil: 0, probe: false, generation: 0 };
    return this.state;
  }

  status(): Circuit & { probing: boolean } {
    const state = this.current(this.routes().primary);
    return { failures: state.failures, cooldownUntil: state.cooldownUntil, probing: state.probe };
  }

  private async attempt(
    channel: Channel,
    endpoint: Endpoint,
    messages: Message[],
    tools: Tool[],
    options: RequestOptions,
  ): Promise<Completion> {
    checkRequest(endpoint, messages, tools);
    let failure: unknown;
    const fingerprint = this.fingerprint(endpoint);
    let request =
      options.schema && !this.plain.has(fingerprint) ? options : { ...options, schema: undefined };
    for (let index = 0; index <= endpoint.retries; index++) {
      abortCheck(options, this.now());
      try {
        const completion = await this.transport(endpoint, messages, tools, request);
        abortCheck(options, this.now());
        const result = { ...completion, channel, model: endpoint.model };
        this.options.observe?.({ channel, model: endpoint.model, completion: result });
        return result;
      } catch (error) {
        options.signal?.throwIfAborted();
        // 渠道点名不认结构化输出：摘掉 schema 重试（不计入 retries 的失败链），
        // 这个进程里该渠道不再带。
        if (
          request.schema &&
          error instanceof RequestError &&
          error.status === 400 &&
          /schema|format/i.test(error.body ?? '')
        ) {
          this.plain.add(fingerprint);
          request = { ...options, schema: undefined };
          index--;
          continue;
        }
        if (this.now() >= options.deadlineAt) throw error;
        failure = error;
        if (!(error instanceof RequestError) || !error.retryable || index >= endpoint.retries)
          break;
        const backoff =
          error.retryAfterMs ??
          Math.round(400 * 2 ** index * (0.75 + (this.options.random ?? Math.random)() * 0.5));
        if (this.now() + backoff + 100 >= options.deadlineAt) break;
        await this.sleep(backoff, options.signal);
      }
    }
    this.options.observe?.({ channel, model: endpoint.model, error: failure });
    throw failure;
  }

  async complete(messages: Message[], tools: Tool[], options: RequestOptions): Promise<Completion> {
    abortCheck(options, this.now());
    const routes = this.routes();
    const state = this.current(routes.primary);
    const cooled = state.cooldownUntil > this.now();
    const recovering = state.cooldownUntil !== 0 && !cooled;
    let primaryError: unknown;
    if (!cooled && !(recovering && state.probe)) {
      if (recovering) state.probe = true;
      const generation = state.generation;
      const remaining = options.deadlineAt - this.now();
      const reserve = routes.fallback
        ? Math.min(routes.fallback.timeoutMs, Math.floor(remaining / 2))
        : 0;
      const primaryOptions = { ...options, deadlineAt: options.deadlineAt - reserve };
      try {
        const result = await this.attempt(
          'primary',
          routes.primary,
          messages,
          tools,
          primaryOptions,
        );
        if (generation === state.generation) {
          state.failures = 0;
          state.cooldownUntil = 0;
          state.generation++;
        }
        return result;
      } catch (error) {
        options.signal?.throwIfAborted();
        primaryError = error;
        if (
          error instanceof RequestError &&
          error.channelFailure &&
          generation === state.generation
        ) {
          state.failures++;
          if (state.failures >= 3) {
            state.cooldownUntil = this.now() + 3_600_000;
            state.generation++;
          }
        }
      } finally {
        if (recovering) state.probe = false;
      }
    }
    abortCheck(options, this.now());
    if (!routes.fallback) {
      if (primaryError) throw primaryError;
      throw new RequestError('主渠道冷却中，尚未配置备用渠道', 'capability');
    }
    try {
      return await this.attempt('fallback', routes.fallback, messages, tools, options);
    } catch (error) {
      if (primaryError)
        throw new AggregateError([primaryError, error], '主渠道与备用渠道均未完成请求');
      throw error;
    }
  }
}
