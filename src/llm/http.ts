import { randomUUID } from 'node:crypto';
import { causeCode, ipv4Fetch } from '../net.js';
import {
  LlmError,
  type Completion,
  type Endpoint,
  type Message,
  type RequestOptions,
  type ToolCall,
  type ToolDef,
} from './types.js';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0;

function looseJson(text: string): { value: Obj; incomplete: boolean } {
  const trimmed = text.trim();
  if (!trimmed) return { value: {}, incomplete: false };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return { value: parsed as Obj, incomplete: false };
  } catch {
    /* try salvage below */
  }
  const start = trimmed.indexOf('{');
  if (start >= 0) {
    const stack: string[] = [];
    let inStr = false;
    let esc = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
      else if (ch === '}' || ch === ']') stack.pop();
    }
    if (!stack.length) {
      try {
        const parsed = JSON.parse(trimmed.slice(start));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          return { value: parsed as Obj, incomplete: false };
      } catch {
        /* fallthrough */
      }
    }
    // 被 token 上限截断的参数：截到最后一个完整字段闭合处补齐
    for (let cut = trimmed.length - 1; cut > start; cut--) {
      if (
        trimmed[cut] !== ',' &&
        trimmed[cut] !== '}' &&
        trimmed[cut] !== '"' &&
        trimmed[cut] !== '\n'
      )
        continue;
      const head = trimmed.slice(start, cut).replace(/,\s*$/, '');
      const closes: string[] = [];
      let s2 = false;
      let e2 = false;
      let bad = false;
      for (let i = 0; i < head.length; i++) {
        const c = head[i]!;
        if (s2) {
          if (e2) e2 = false;
          else if (c === '\\') e2 = true;
          else if (c === '"') s2 = false;
          continue;
        }
        if (c === '"') s2 = true;
        else if (c === '{' || c === '[') closes.push(c === '{' ? '}' : ']');
        else if (c === '}' || c === ']') closes.pop();
        if (!closes.length && i < head.length - 1) bad = true;
      }
      if (bad || s2) continue;
      try {
        const parsed = JSON.parse(head + closes.reverse().join(''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          return { value: parsed as Obj, incomplete: true };
      } catch {
        /* continue */
      }
    }
  }
  return { value: {}, incomplete: true };
}

function buildHeaders(endpoint: Endpoint): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    authorization: `Bearer ${endpoint.apiKey}`,
  };
}

export function buildRequestBody(
  endpoint: Endpoint,
  messages: Message[],
  tools: ToolDef[],
  maxTokens: number,
  options: RequestOptions,
  stream: boolean,
): Obj {
  if (endpoint.format === 'openai') {
    // 并行工具回执中若夹带图片，user 图片消息绝不能插在 tool 消息之间（否则 OpenAI 报
    // "messages with role 'tool' must be a response to a preceeding message with 'tool_calls'"）。
    // 先把整组连续 tool 消息输出完，再把它们的图片合并成一条 user 视觉消息附在该组之后。
    const wireMessages: Obj[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === 'tool') {
        const sights: string[] = [];
        for (; i < messages.length && messages[i]!.role === 'tool'; i++) {
          const tm = messages[i]!;
          wireMessages.push({
            role: 'tool',
            content: tm.content,
            tool_call_id: tm.callId ?? '',
            ...(tm.name ? { name: tm.name } : {}),
          });
          sights.push(...(tm.images ?? []));
        }
        i--;
        if (sights.length)
          wireMessages.push({
            role: 'user',
            content: [
              { type: 'text', text: '（这是你刚才打开的图片画面）' },
              ...sights.map((img) => ({ type: 'image_url', image_url: { url: img } })),
            ],
          });
        continue;
      }
      const item: Obj = {
        role: m.role,
        content: m.images?.length
          ? [
              { type: 'text', text: m.content },
              ...m.images.map((img) => ({ type: 'image_url', image_url: { url: img } })),
            ]
          : m.content,
      };
      if (m.calls?.length)
        item.tool_calls = m.calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
        }));
      if (m.name) item.name = m.name;
      wireMessages.push(item);
    }
    const body: Obj = {
      model: endpoint.model,
      max_tokens: maxTokens,
      temperature: options.temperature ?? endpoint.temperature,
      messages: wireMessages,
      ...(tools.length
        ? { tools: tools.map((t) => ({ type: 'function', function: { ...t } })) }
        : {}),
    };
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if (endpoint.reasoningEffort && endpoint.reasoningEffort !== 'none')
      body.reasoning_effort = endpoint.reasoningEffort;
    return body;
  }

  const instructions: string[] = [];
  const input: Obj[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'system') {
      instructions.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      const sights: string[] = [];
      for (; i < messages.length && messages[i]!.role === 'tool'; i++) {
        const tm = messages[i]!;
        input.push({
          type: 'function_call_output',
          call_id: tm.callId ?? '',
          output: tm.content,
        });
        sights.push(...(tm.images ?? []));
      }
      i--;
      if (sights.length)
        input.push({
          role: 'user',
          content: [
            { type: 'input_text', text: '（这是你刚才打开的图片画面）' },
            ...sights.map((img) => ({ type: 'input_image', image_url: img, detail: 'auto' })),
          ],
        });
      continue;
    }
    for (const c of m.calls ?? [])
      input.push({
        type: 'function_call',
        call_id: c.id,
        name: c.name,
        arguments: JSON.stringify(c.arguments ?? {}),
      });
    if (m.content || m.images?.length)
      input.push(
        m.images?.length
          ? {
              role: m.role,
              content: [
                ...(m.content ? [{ type: 'input_text', text: m.content }] : []),
                ...m.images.map((img) => ({
                  type: 'input_image',
                  image_url: img,
                  detail: 'auto',
                })),
              ],
            }
          : { role: m.role, content: m.content },
      );
  }
  const body: Obj = {
    model: endpoint.model,
    max_output_tokens: maxTokens,
    temperature: options.temperature ?? endpoint.temperature,
    ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}),
    input,
    ...(tools.length
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        }
      : {}),
  };
  if (stream) body.stream = true;
  if (endpoint.reasoningEffort && endpoint.reasoningEffort !== 'none')
    body.reasoning = { effort: endpoint.reasoningEffort };
  return body;
}

/** 非流式 JSON 响应解析（OpenAI chat/completions 或 Responses）。 */
export function decodeJsonCompletion(
  endpoint: Endpoint,
  channel: 'primary' | 'fallback',
  raw: unknown,
): Completion {
  const data = obj(raw);
  if (data.error && typeof data.error !== 'boolean') {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : String(obj(data.error).message ?? JSON.stringify(data.error));
    throw new LlmError(`上游返回错误：${msg.slice(0, 200)}`, 'http', 502);
  }
  if (endpoint.format === 'responses') {
    const output = arr(data.output);
    if (!Array.isArray(data.output))
      throw new LlmError('Responses 响应缺少 output 字段', 'protocol');
    let text = '';
    const calls: ToolCall[] = [];
    for (const itemRaw of output) {
      const item = obj(itemRaw);
      if (item.type === 'message')
        for (const part of arr(item.content)) {
          const p = obj(part);
          if (p.type === 'output_text') text += String(p.text ?? '');
        }
      if (item.type === 'function_call') {
        const parsed = looseJson(String(item.arguments ?? ''));
        calls.push({
          id: String(item.call_id || randomUUID()),
          name: String(item.name ?? ''),
          arguments: parsed.value,
          ...(parsed.incomplete ? { incompleteArgs: true } : {}),
        });
      }
    }
    const status = String(data.status ?? 'completed');
    const reason = String(obj(data.incomplete_details).reason ?? '');
    const finish = status === 'incomplete' ? reason || 'length' : status;
    const truncated =
      reason === 'max_output_tokens' ||
      status === 'incomplete' ||
      calls.some((c) => c.incompleteArgs);
    const usage = obj(data.usage);
    const completion: Completion = {
      text: stripThink(text).trim(),
      calls,
      usage: {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cached: num(obj(usage.input_tokens_details).cached_tokens),
        reasoning: num(obj(usage.output_tokens_details).reasoning_tokens),
      },
      finishReason: finish,
      truncated,
      model: endpoint.model,
      channel,
    };
    return finalize(completion);
  }

  const choice = obj(arr(data.choices)[0]);
  const message = choice.message;
  if (!message || typeof message !== 'object')
    throw new LlmError('OpenAI 响应缺少 choices[0].message', 'protocol');
  const msg = obj(message);
  let text = typeof msg.content === 'string' ? msg.content : '';
  if (!text && Array.isArray(msg.content))
    text = arr(msg.content)
      .map((p) => String(obj(p).text ?? ''))
      .join('');
  const calls: ToolCall[] = arr(msg.tool_calls).map((rawCall) => {
    const c = obj(rawCall);
    const fn = obj(c.function);
    const parsed = looseJson(String(fn.arguments ?? ''));
    return {
      id: String(c.id || randomUUID()),
      name: String(fn.name ?? ''),
      arguments: parsed.value,
      ...(parsed.incomplete ? { incompleteArgs: true } : {}),
    };
  });
  const finish = String(choice.finish_reason ?? 'stop');
  const usage = obj(data.usage);
  return finalize({
    text: stripThink(text).trim(),
    calls,
    usage: {
      input: num(usage.prompt_tokens),
      output: num(usage.completion_tokens),
      cached: num(obj(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens),
      reasoning: num(obj(usage.completion_tokens_details).reasoning_tokens),
    },
    finishReason: finish,
    truncated: finish === 'length' || calls.some((c) => c.incompleteArgs),
    model: endpoint.model,
    channel,
  });
}

function stripThink(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '');
}

function finalize(c: Completion): Completion {
  if (!c.truncated && !c.text && !c.calls.length)
    throw new LlmError(`模型返回了空回复（finish=${c.finishReason}）`, 'protocol');
  if (c.truncated && !c.text && !c.calls.length) return c; // 截断但一个字没吐：交给网关走扩容重试
  return c;
}

/** 流式解析：逐行消费 SSE，边收边拼装正文与工具调用。 */
async function readSse(
  response: Response,
  endpoint: Endpoint,
  channel: 'primary' | 'fallback',
  signal: AbortSignal,
  idleMs = 50_000,
): Promise<Completion> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let input = 0;
  let output = 0;
  let cached = 0;
  let reasoning = 0;
  let finishReason = '';
  let truncated = false;
  let sawDone = false;
  let responseCompleted = false;
  const openaiTools = new Map<number, { id: string; name: string; args: string }>();
  type RespTool = { id: string; name: string; args: string; done: boolean };
  const respTools = new Map<number, RespTool>();
  // 上游 delta 常只给 item_id（甚至只给 output_index），done 给全量 item；
  // 统一以 output_index 为主键，item_id 别名指回同一槽位，避免拆成两条工具调用。
  const respAliases = new Map<string, number>();
  const respSlot = (data: Obj, item?: Obj): number => {
    const idx = typeof data.output_index === 'number' ? data.output_index : undefined;
    const itemId = String(data.item_id ?? item?.id ?? '');
    if (itemId && respAliases.has(itemId)) return respAliases.get(itemId)!;
    let slot = idx;
    if (slot === undefined) {
      slot = respTools.size ? Math.max(...respTools.keys()) + 1 : 0;
    }
    if (itemId) respAliases.set(itemId, slot);
    return slot;
  };

  const handleEvent = (dataStr: string) => {
    const trimmed = dataStr.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      sawDone = true;
      return;
    }
    let data: Obj;
    try {
      data = obj(JSON.parse(trimmed));
    } catch {
      return;
    }
    if (data.error) {
      const msg = String(obj(data.error).message ?? JSON.stringify(data.error));
      throw new LlmError(`流式响应返回错误：${msg.slice(0, 200)}`, 'http', 502);
    }
    if (endpoint.format === 'openai') {
      if (data.usage) {
        const u = obj(data.usage);
        input = num(u.prompt_tokens) || input;
        output = num(u.completion_tokens) || output;
        cached =
          num(obj(u.prompt_tokens_details).cached_tokens ?? u.prompt_cache_hit_tokens) || cached;
        reasoning = num(obj(u.completion_tokens_details).reasoning_tokens) || reasoning;
      }
      const choice = obj(arr(data.choices)[0]);
      if (choice.finish_reason) finishReason = String(choice.finish_reason);
      const delta = obj(choice.delta);
      if (typeof delta.content === 'string') text += delta.content;
      for (const rawTc of arr(delta.tool_calls)) {
        const tc = obj(rawTc);
        const idx = num(tc.index);
        const entry = openaiTools.get(idx) ?? { id: '', name: '', args: '' };
        if (tc.id) entry.id = String(tc.id);
        const fn = obj(tc.function);
        if (fn.name) entry.name = String(fn.name);
        if (typeof fn.arguments === 'string') entry.args += fn.arguments;
        openaiTools.set(idx, entry);
      }
      return;
    }

    const type = String(data.type ?? '');
    if (type === 'response.output_text.delta') {
      text += String(data.delta ?? '');
    } else if (type === 'response.function_call_arguments.delta') {
      const slot = respSlot(data);
      const entry = respTools.get(slot) ?? { id: '', name: '', args: '', done: false };
      if (!entry.done) entry.args += String(data.delta ?? '');
      respTools.set(slot, entry);
    } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = obj(data.item);
      if (item.type === 'function_call') {
        const slot = respSlot(data, item);
        const prev = respTools.get(slot);
        const done = type === 'response.output_item.done';
        const incomingArgs = String(item.arguments ?? '');
        respTools.set(slot, {
          id: String(item.call_id || prev?.id || randomUUID()),
          name: String(item.name || prev?.name || ''),
          args: done
            ? incomingArgs || prev?.args || '{}'
            : prev && incomingArgs.startsWith(prev.args)
              ? incomingArgs
              : prev?.args || incomingArgs,
          done: done || prev?.done || false,
        });
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      responseCompleted = true;
      const resp = obj(data.response);
      const status = String(
        resp.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
      );
      const reason = String(obj(resp.incomplete_details).reason ?? '');
      finishReason = status === 'incomplete' ? reason || 'length' : 'stop';
      if (status === 'incomplete') truncated = true;
      const usage = obj(resp.usage);
      if (Object.keys(usage).length) {
        input = num(usage.input_tokens);
        output = num(usage.output_tokens);
        cached = num(obj(usage.input_tokens_details).cached_tokens);
        reasoning = num(obj(usage.output_tokens_details).reasoning_tokens);
      }
      if (!text && arr(resp.output).length) {
        for (const item of arr(resp.output)) {
          const it = obj(item);
          if (it.type === 'message')
            for (const p of arr(it.content))
              if (obj(p).type === 'output_text') text += String(obj(p).text ?? '');
          if (it.type === 'function_call') {
            const callId = String(it.call_id || '');
            const exists = [...respTools.values()].some((e) => e.id === callId && callId !== '');
            if (!exists) {
              const slot = respTools.size ? Math.max(...respTools.keys()) + 1 : 0;
              respTools.set(slot, {
                id: callId || randomUUID(),
                name: String(it.name ?? ''),
                args: String(it.arguments ?? '{}'),
                done: true,
              });
            }
          }
        }
      }
    } else if (type === 'response.failed') {
      const err = obj(obj(data.response).error);
      throw new LlmError(
        `上游响应失败：${String(err.message ?? 'unknown').slice(0, 200)}`,
        'http',
        502,
      );
    }
  };

  const processLines = (flush = false) => {
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.startsWith('data:')) handleEvent(line.slice(5));
    }
    if (flush && buffer.trim()) {
      let line = buffer;
      buffer = '';
      if (line.startsWith('data:')) handleEvent(line.slice(5));
    }
  };

  for (;;) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new LlmError('请求已取消', 'aborted');
    }
    let idleTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        idleTimer = setTimeout(() => {
          reader.cancel().catch(() => undefined);
          reject(
            new LlmError(`模型 ${Math.round(idleMs / 1000)} 秒没有任何新字节输出`, 'transport'),
          );
        }, idleMs);
        idleTimer.unref?.();
        onAbort = () => {
          reader.cancel().catch(() => undefined);
          reject(new LlmError('请求被取消', 'aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]).finally(() => {
      if (idleTimer) clearTimeout(idleTimer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    });
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    processLines();
    if (sawDone && !buffer.trim()) break;
  }
  buffer += decoder.decode();
  processLines(true);
  // 上游连接中断且未见正常完成标记时，半截内容/半截工具参数不能伪装成完整回复：
  // 标 truncated=true 交给网关扩容重抽或换备用渠道，而不是直接发给用户。
  const sawCompletion =
    endpoint.format === 'openai' ? sawDone || Boolean(finishReason) : responseCompleted;
  if (!sawCompletion) {
    if (text || openaiTools.size || respTools.size)
      return finalize({
        text: stripThink(text).trim(),
        calls: [...(endpoint.format === 'openai' ? openaiTools.values() : respTools.values())]
          .filter((entry) => entry.name || entry.args)
          .map((entry) => {
            const parsed = looseJson(entry.args);
            return {
              id: entry.id || randomUUID(),
              name: entry.name,
              arguments: parsed.value,
              incompleteArgs: true,
            };
          }),
        usage: { input, output, cached, reasoning },
        finishReason: 'incomplete',
        truncated: true,
        model: endpoint.model,
        channel,
      });
    throw new LlmError('流式响应未收到结束标记就中断了', 'transport');
  }

  if (!finishReason) finishReason = 'stop';
  if (finishReason === 'length' || finishReason === 'max_output_tokens') truncated = true;

  const entries =
    endpoint.format === 'openai' ? [...openaiTools.values()] : [...respTools.values()];
  const calls: ToolCall[] = entries
    .filter((entry) => entry.name || entry.args)
    .map((entry) => {
      const parsed = looseJson(entry.args);
      return {
        id: entry.id || randomUUID(),
        name: entry.name,
        arguments: parsed.value,
        ...(parsed.incomplete ? { incompleteArgs: true } : {}),
      };
    });
  return finalize({
    text: stripThink(text).trim(),
    calls,
    usage: { input, output, cached, reasoning },
    finishReason,
    truncated: truncated || calls.some((c) => c.incompleteArgs),
    model: endpoint.model,
    channel,
  });
}

/** 单次真实 HTTP 请求。流式优先：防止中转网关 60s 空闲掐断长思考，同时实时暴露 token。 */
export const httpTransport = async (
  endpoint: Endpoint,
  messages: Message[],
  tools: ToolDef[],
  maxTokens: number,
  options: RequestOptions,
): Promise<Completion> => {
  const channel =
    (options as RequestOptions & { _channel?: 'primary' | 'fallback' })._channel ?? 'primary';
  const stream = options.stream !== false;
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  const v1 = base.endsWith('/v1') ? base : `${base}/v1`;
  const url = endpoint.format === 'responses' ? `${v1}/responses` : `${v1}/chat/completions`;

  // 两段时间语义分开：
  //  - 首字节/非流式整段预算：min(endpoint.timeoutMs, deadlineAt - now)，管「迟迟不出第一个字节」；
  //  - 流式输出阶段只受「50s 空闲超时」与外部 signal（整轮 turnTimeout / gateway deadline 定时器）约束，
  //    不被 90s 绝对闹钟把正常吐字的长流掐断。
  const budgetMs = Math.min(
    Math.max(15_000, endpoint.timeoutMs),
    options.deadlineAt
      ? Math.max(5_000, options.deadlineAt - Date.now())
      : Number.POSITIVE_INFINITY,
  );
  const firstByteCtrl = new AbortController();
  const firstByteMs = Math.max(5_000, Math.min(budgetMs, 3_600_000));
  const firstByteTimer = setTimeout(() => firstByteCtrl.abort(), firstByteMs);
  firstByteTimer.unref?.();
  const externalSignals = [options.signal, options.budgetSignal].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  const externalSignal = externalSignals.length ? AbortSignal.any(externalSignals) : undefined;
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, firstByteCtrl.signal])
    : firstByteCtrl.signal;
  const idleMs = Math.min(50_000, Math.max(15_000, endpoint.timeoutMs));

  let response: Response;
  try {
    response = await ipv4Fetch(url, {
      method: 'POST',
      headers: buildHeaders(endpoint),
      body: JSON.stringify(buildRequestBody(endpoint, messages, tools, maxTokens, options, stream)),
      signal,
      redirect: 'error',
    });
  } catch (error) {
    if (options.signal?.aborted) throw new LlmError('请求被取消', 'aborted');
    if (options.budgetSignal?.aborted) throw new LlmError('渠道预算内未完成', 'budget');
    throw new LlmError(
      firstByteCtrl.signal.aborted
        ? `连接模型超时（${Math.round(budgetMs / 1000)} 秒未响应）`
        : `连接模型失败${causeCode(error)}`,
      'transport',
    );
  } finally {
    // 响应头已到达（或失败）：真正撤掉首字节计时器。不能用不可撤销的 AbortSignal.timeout，
    // 否则它到点照样掐断已建立的响应流，长回答会在 90s 处被硬切。
    clearTimeout(firstByteTimer);
  }

  // 后续流式读取交给空闲超时与外部取消/预算 signal
  const bodySignal = externalSignal ?? new AbortController().signal;

  if (!response.ok) {
    const bodyText = (await response.text().catch(() => '')).slice(0, 800);
    let reason = '';
    try {
      const parsed = obj(JSON.parse(bodyText));
      reason = String(obj(parsed.error).message ?? parsed.message ?? parsed.error ?? '');
    } catch {
      reason = bodyText.replace(/\s+/g, ' ');
    }
    const retryAfterSec = Number(response.headers.get('retry-after') ?? '');
    throw new LlmError(
      `HTTP ${response.status}${reason ? `：${reason.slice(0, 200)}` : ''}`,
      'http',
      response.status,
      Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined,
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  const isStream =
    contentType.includes('text/event-stream') || /application\/x-[;]*stream/.test(contentType);

  // 非流式分支：一次性读取（同样给剩余预算与空闲超时保护）
  if (!stream || (!isStream && contentType.includes('application/json'))) {
    try {
      const text = await withWholeTimeout(
        response.text(),
        Math.max(15_000, Math.min(budgetMs, 3_600_000)),
        bodySignal,
      );
      return decodeJsonCompletion(endpoint, channel, JSON.parse(text));
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      if (options.signal?.aborted) throw new LlmError('请求被取消', 'aborted');
      if (options.budgetSignal?.aborted) throw new LlmError('渠道预算内未完成', 'budget');
      if (error instanceof LlmError) throw error;
      throw new LlmError(
        /BODY_TIMEOUT/.test(String(error))
          ? '读取模型响应超时'
          : `读取模型响应失败${causeCode(error)}`,
        'transport',
      );
    }
  }

  try {
    return await readSse(response, endpoint, channel, bodySignal, idleMs);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    if (options.signal?.aborted) throw new LlmError('请求被取消', 'aborted');
    if (options.budgetSignal?.aborted) throw new LlmError('渠道预算内未完成', 'budget');
    if (error instanceof LlmError) throw error;
    throw new LlmError(`流式读取异常${causeCode(error)}`, 'transport');
  }
};

async function withWholeTimeout<T>(work: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LlmError('BODY_TIMEOUT', 'transport')), ms);
    timer.unref?.();
    onAbort = () => reject(new LlmError('请求被取消', 'aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
