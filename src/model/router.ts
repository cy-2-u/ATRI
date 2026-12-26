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
  lastError?: string;
}

type State = Required<Omit<Circuit, 'lastError'>> & {
  lastError?: string;
  fingerprint: string;
  probe: boolean;
  generation: number;
};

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

/** 渠道 400 拒绝 json_schema（中转或上游不支持结构化输出）时，本渠道在该指纹
 *  下摘掉 schema 继续问（system 协议仍然要求 JSON 正文，Mind 侧另有 JSON 提取
 *  与一次结构修复兜底）。按模型缓存结果，同渠道后续请求直接不带 schema，省掉
 *  每次都先撞一次 400 的延迟。 */
const SCHEMA_REJECTED = '渠道不认结构化输出';
function schemaRejected(error: unknown): boolean {
  return (
    error instanceof RequestError && error.status === 400 && error.message.includes(SCHEMA_REJECTED)
  );
}

// 路由器与进程同寿命；熔断只属于渠道，不限制她是否思考或表达。
export class ModelRouter implements Model {
  private state?: State;
  private readonly schemaUnsupported = new Set<string>();
  private readonly now: () => number;
  private readonly sleep: NonNullable<RouterOptions['sleep']>;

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
    return {
      failures: state.failures,
      cooldownUntil: state.cooldownUntil,
      probing: state.probe,
      ...(state.lastError ? { lastError: state.lastError } : {}),
    };
  }

  private async attempt(
    channel: Channel,
    endpoint: Endpoint,
    messages: Message[],
    tools: Tool[],
    options: RequestOptions,
    retries = endpoint.retries,
    onSend?: () => void,
  ): Promise<Completion> {
    checkRequest(endpoint, messages, tools);
    const fingerprint = this.fingerprint(endpoint);
    let requestOptions =
      options.schema && this.schemaUnsupported.has(fingerprint)
        ? { ...options, schema: undefined }
        : options;
    let failure: unknown;
    for (let index = 0; index <= retries; index++) {
      abortCheck(requestOptions, this.now());
      try {
        onSend?.();
        const completion = await this.transport(endpoint, messages, tools, requestOptions);
        abortCheck(requestOptions, this.now());
        const result = { ...completion, channel, model: endpoint.model };
        this.options.observe?.({ channel, model: endpoint.model, completion: result });
        return result;
      } catch (error) {
        options.signal?.throwIfAborted();
        if (this.now() >= options.deadlineAt) throw error;
        failure = error;
        if (schemaRejected(error) && requestOptions.schema) {
          this.schemaUnsupported.add(fingerprint);
          requestOptions = { ...requestOptions, schema: undefined };
          index--;
          continue;
        }
        if (!(error instanceof RequestError) || !error.retryable || index >= retries) break;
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
    // 有备用渠道时总尝试次数 = retries + 1，最后一次留给备用：例如重试 2 次
    // 配成三次尝试，前两次打主渠道，第三次正好切备用——备用不是主渠道
    // 重试三轮之后的第四发。主渠道不可重试的错误直接进备用，不空耗重试。
    const primaryRetries = routes.fallback
      ? Math.max(0, routes.primary.retries - 1)
      : routes.primary.retries;
    let primaryUsed = 0;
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
          primaryRetries,
          () => {
            primaryUsed++;
          },
        );
        if (generation === state.generation) {
          state.failures = 0;
          state.cooldownUntil = 0;
          state.lastError = undefined;
          state.generation++;
        }
        return result;
      } catch (error) {
        options.signal?.throwIfAborted();
        primaryError = error;
        if (generation === state.generation) {
          const msg = (error instanceof Error ? error.message : String(error))
            .replace(/\s+/g, ' ')
            .slice(0, 160);
          state.lastError = msg;
        }
        if (error instanceof RequestError && generation === state.generation) {
          // 401/403 是凭证失效：重试永远不会变好，一发即熔断主渠道 1 小时，
          // 不再让每一拍都先白挨两次 401。换 Key 后配置指纹变化会自动重置。
          if (error.status === 401 || error.status === 403) {
            state.failures = Math.max(state.failures, 3);
            state.cooldownUntil = this.now() + 3_600_000;
            state.generation++;
          } else if (error.channelFailure) {
            state.failures++;
            if (state.failures >= 3) {
              state.cooldownUntil = this.now() + 3_600_000;
              state.generation++;
            }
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
      // 总预算制：正常主、主、备共三发；若主渠道第一发就 401 出局（只用了 1 发），
      // 省下的第 2 发留给备用重试，备用不再被写死「只准打一发」。主渠道冷却/
      // 跳过时备用是唯一渠道，按自己的重试次数来。
      const fallbackRetries = primaryError
        ? Math.max(0, primaryRetries + 1 - primaryUsed)
        : routes.fallback.retries;
      return await this.attempt(
        'fallback',
        routes.fallback,
        messages,
        tools,
        options,
        fallbackRetries,
      );
    } catch (error) {
      if (primaryError) {
        const detail = (cause: unknown): string =>
          cause instanceof Error ? cause.message : String(cause);
        throw new AggregateError(
          [primaryError, error],
          `主渠道与备用渠道均未完成请求（主渠道：${detail(primaryError)}；备用渠道：${detail(error)}）`,
        );
      }
      throw error;
    }
  }
}
