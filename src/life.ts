import { randomUUID } from 'node:crypto';
import { clamp, compact, projectState, type SelfState } from './domain.js';
import type { Model, ChatMessage, ToolCall, Completion } from './llm.js';
import { ModelError } from './llm.js';
import { PromptBuilder, type ThinkingMode } from './prompt.js';
import { ChannelHub } from './body/channels.js';
import { DeliveryLedger } from './body/delivery.js';
import type { ChannelName, DeliveryRecord } from './core/ports.js';
import { clipReceipt, visibleSpeech } from './speech.js';
import type { WorldSim } from './environment/world.js';
import { Store } from './store.js';
import { nextRepeatedTime } from './time.js';
import { TOOL_DEFINITIONS, ToolHost } from './tools.js';

export interface LifeConfig {
  timeZone: string;
  maxTokens: number;
  maxToolRounds: number;
  autonomousIntervalMs: number;
  autonomousEnabled?: boolean;
  wakeTime?: string;
  sleepTime?: string;
  diaryTime?: string;
}

export type InputSource = 'web' | ChannelName;

export interface ChatAttachment {
  mime: string;
  dataUri: string;
}

export interface ChatResult {
  text: string;
  state: SelfState;
  usedTools: string[];
  deliveries: DeliveryRecord[];
  processing?: boolean;
  duplicate?: boolean;
}

export class InboundUncertain extends Error {
  constructor() { super('消息处理结果未确认，暂不自动重试；请先检查生活与投递记录'); }
}

export class TurnBudget {
  private readonly controller = new AbortController();
  private readonly timer?: NodeJS.Timeout;

  constructor(readonly timeoutMs = 10 * 60_000, parent?: AbortSignal) {
    if (timeoutMs > 0) {
      this.timer = setTimeout(() => this.controller.abort(new Error('本轮思考超过总时限')), timeoutMs);
      this.timer.unref?.();
    }
    if (parent) {
      if (parent.aborted) this.controller.abort(parent.reason);
      else parent.addEventListener('abort', () => this.controller.abort(parent.reason), { once: true });
    }
  }

  get signal(): AbortSignal { return this.controller.signal; }
  get remainingMs(): number { return this.timeoutMs; }
  done(): void { if (this.timer) clearTimeout(this.timer); }
}

export class LifeEngine {
  private tail: Promise<void> = Promise.resolve();
  private readonly prompts: PromptBuilder;
  private readonly deliveries?: DeliveryLedger;
  private readonly shutdown = new AbortController();
  private readonly turns = new Set<Promise<void>>();
  private projectedState(at: number): SelfState {
    const { timeZone, wakeTime, sleepTime } = this.config;
    return projectState(this.store.readState(), at, timeZone, { wakeTime, sleepTime });
  }

  private readonly world?: Pick<WorldSim, 'observe'>;

  constructor(
    private readonly store: Store,
    private readonly model: Model,
    private readonly tools: ToolHost,
    private readonly configSource: LifeConfig | (() => LifeConfig),
    private readonly now: () => number = Date.now,
    channels?: ChannelHub,
    world?: Pick<WorldSim, 'observe'>,
  ) {
    this.prompts = new PromptBuilder(store, () => this.config.timeZone);
    this.deliveries = channels ? new DeliveryLedger(store, channels, now) : undefined;
    this.world = world;
  }

  private get config(): LifeConfig {
    return typeof this.configSource === 'function' ? this.configSource() : this.configSource;
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    const tracked = result.then(() => undefined, () => undefined);
    this.turns.add(tracked);
    void tracked.finally(() => this.turns.delete(tracked));
    return result;
  }

  async stop(): Promise<void> {
    this.shutdown.abort(new Error('服务正在关闭'));
    await Promise.race([
      (async () => { await this.tail; await Promise.allSettled([...this.turns]); })(),
      new Promise<void>((resolve) => setTimeout(resolve, 12_000).unref()),
    ]);
  }

  chat(rawText: string, source: InputSource = 'web', attachments: ChatAttachment[] = [], eventKey?: string): Promise<ChatResult> {
    const receiptKey = eventKey && source !== 'web' ? `${source}:${eventKey}` : undefined;
    const existing = receiptKey ? this.store.inboundStatus(receiptKey) : undefined;
    if (existing === 'complete') return Promise.resolve({ text: '', state: this.store.readState(), usedTools: [], deliveries: [], duplicate: true });
    if (existing === 'uncertain') return Promise.reject(new InboundUncertain());
    return this.serialized(async () => {
      const receiptOwner = receiptKey ? randomUUID() : undefined;
      if (receiptKey) {
        const claim = this.store.claimInbound(receiptKey, receiptOwner!, this.now());
        if (claim === 'duplicate') return { text: '', state: this.store.readState(), usedTools: [], deliveries: [], duplicate: true };
        if (claim === 'processing') return { text: '', state: this.store.readState(), usedTools: [], deliveries: [], processing: true };
        if (claim === 'uncertain') throw new InboundUncertain();
      }
      let inputEventId: number | undefined;
      let sideEffectStarted = false;
      const original = this.store.readState();
      try {
      const text = compact(rawText, 12_000);
      if (!text) throw new Error('消息不能为空');
      const now = this.now();
      const projected = projectState(original, now, this.config.timeZone, { wakeTime: this.config.wakeTime, sleepTime: this.config.sleepTime });
      this.store.saveState({
        ...projected,
        lastContactAt: now,
        needs: { ...projected.needs, connection: Math.max(0, projected.needs.connection - 0.22) },
      });
      inputEventId = this.store.appendEvent(source === 'web' ? 'user' : `user_${source}`, text, now);
      const result = await this.run('conversation', text, now, source, attachments, () => { sideEffectStarted = true; });
      const deliveries: DeliveryRecord[] = [...result.deliveries];
      if (source !== 'web' && result.text && this.deliveries && !deliveries.some((item) => item.channel === source)) {
        sideEffectStarted = true;
        const record = await this.deliveries.deliver({
          intentId: result.turnId,
          groupId: result.turnId,
          channel: source,
          text: result.text,
          createdAt: this.now(),
        });
        deliveries.push(record);
      }
      const state = this.projectedState(this.now());
      const next: SelfState = {
        ...state,
        lastContactAt: this.now(),
        closeness: clamp(state.closeness + (1 - state.closeness) * 0.008 + ((source === 'wechat' || source === 'sms') && this.store.channelStats(source).unanswered > 0 ? 0.004 : 0)),
        needs: { ...state.needs, connection: Math.max(0, state.needs.connection - 0.12) },
      };
      this.store.saveState(next);
      if (result.text) this.store.appendEvent('assistant', result.text, this.now());
      if (receiptKey && !this.store.completeInbound(receiptKey, receiptOwner!, this.now()))
        throw new InboundUncertain();
      if (receiptKey) this.store.removeInboundWork(receiptKey);
      return { text: result.text, state: next, usedTools: result.usedTools, deliveries };
      } catch (error) {
        if (receiptKey && !sideEffectStarted && !(error instanceof InboundUncertain)) {
          if (inputEventId !== undefined) this.store.deleteEvent(inputEventId);
          this.store.saveState(original);
          this.store.releaseInbound(receiptKey, receiptOwner!);
          this.store.removeInboundWork(receiptKey);
        } else if (receiptKey) {
          if (!(error instanceof InboundUncertain)) this.store.uncertainInbound(receiptKey, receiptOwner!, '处理中断，请核对生活与投递记录', this.now());
          throw new InboundUncertain();
        }
        throw error;
      }
    });
  }

  thinkNow(): Promise<ChatResult> {
    return this.serialized(async () => {
      const now = this.now();
      const result = await this.run('alone', undefined, now);
      const state = this.projectedState(this.now());
      const next: SelfState = {
        ...state,
        lastThoughtAt: this.now(),
        needs: { ...state.needs, autonomy: Math.max(0, state.needs.autonomy - 0.18) },
      };
      this.store.saveState(next);
      if (result.text) this.store.appendEvent('thought', result.text, this.now());
      return { text: result.text, state: next, usedTools: result.usedTools, deliveries: [] };
    });
  }

  heartbeat(): Promise<{ thought: boolean; forgotten: number; reminders: number; diary?: boolean }> {
    return this.serialized(async () => {
      const now = this.now();
      const projected = this.projectedState(now);
      this.store.saveState(projected);
      const forgotten = this.store.forgetFadedMemories(now);
      const diaryDay = this.diaryDay(now);
      const diaryDone = diaryDay && this.store.setting<string>('life:lastDiaryDay', '') === diaryDay;
      if (diaryDay && !diaryDone) {
        try {
          const result = await this.run('diary', undefined, now);
          if (result.text) this.store.appendEvent('diary', result.text, this.now());
          this.store.setSetting('life:lastDiaryDay', diaryDay);
        } catch (error) {
          if (this.shutdown.signal.aborted) throw error;
          this.store.appendEvent('diary_error', error instanceof Error ? compact(error.message, 240) : '日记整理失败', now);
        }
      }
      const due = this.isAwake(now) ? this.store.dueThoughts(now) : [];
      for (const reminder of due) {
        const owner = randomUUID();
        if (!this.store.claimThought(reminder.id, owner, now)) continue;
        let sideEffectStarted = false;
        try {
          const result = await this.run('reminder', reminder.thought, now, undefined, [], () => { sideEffectStarted = true; });
          if (result.text) this.store.appendEvent('reminder', result.text, this.now());
          const next = reminder.repeat ? nextRepeatedTime(reminder.dueAt, reminder.repeat, this.config.timeZone) : undefined;
          if (next !== undefined && next <= this.now()) throw new Error('周期提醒的下次时间无效，未结算');
          const completed = next !== undefined
            ? this.store.completeRecurringThought(reminder, next, owner, this.now())
            : this.store.completeThought(reminder.id, this.now(), owner);
          if (!completed) {
            this.store.releaseThought(reminder.id, owner, '提醒结算时认领已变化', this.now(), true);
            throw new Error('提醒认领已变化，未重复结算');
          }
        } catch (error) {
          // 工具已经执行过的提醒不能因本地结算失败而再次触发；只保留待核对状态。
          this.store.releaseThought(reminder.id, owner, error instanceof Error ? error.message : '提醒处理失败', this.now(), sideEffectStarted);
          throw error;
        }
      }
      if (this.config.autonomousEnabled === false || !this.isAwake(now) || now - projected.lastThoughtAt < this.config.autonomousIntervalMs) {
        return { thought: false, forgotten, reminders: due.length, diary: Boolean(diaryDay && !diaryDone) };
      }
      const result = await this.run('alone', undefined, now);
      const state = this.projectedState(this.now());
      const next = {
        ...state,
        lastThoughtAt: this.now(),
        needs: { ...state.needs, autonomy: Math.max(0, state.needs.autonomy - 0.18) },
      };
      this.store.saveState(next);
      if (result.text) this.store.appendEvent('thought', result.text, this.now());
      return { thought: true, forgotten, reminders: due.length, diary: Boolean(diaryDay && !diaryDone) };
    });
  }

  private isAwake(at: number): boolean {
    const minute = this.localMinute(at);
    const wake = this.minuteOf(this.config.wakeTime ?? '08:00');
    const sleep = this.minuteOf(this.config.sleepTime ?? '00:00');
    return wake === sleep || (sleep > wake ? minute >= wake && minute < sleep : minute >= wake || minute < sleep);
  }

  private minuteOf(clock: string): number {
    const [hour, minute] = clock.split(':').map(Number);
    return (hour ?? 0) * 60 + (minute ?? 0);
  }

  private localParts(at: number): { day: string; minute: number } {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at);
    const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
    return { day: `${value('year')}-${value('month')}-${value('day')}`, minute: Number(value('hour')) * 60 + Number(value('minute')) };
  }

  private localMinute(at: number): number { return this.localParts(at).minute; }

  private diaryDay(at: number): string | undefined {
    const current = this.localParts(at);
    const target = this.minuteOf(this.config.diaryTime ?? '23:30');
    if (current.minute < target) return undefined;
    return current.day;
  }

  private async run(
    mode: ThinkingMode,
    currentText: string | undefined,
    now: number,
    source?: InputSource,
    attachments: ChatAttachment[] = [],
    onToolStart: () => void = () => {},
  ): Promise<{ text: string; usedTools: string[]; turnId: string; deliveries: DeliveryRecord[] }> {
    const worldSnapshot = this.world?.observe(now);
    let messages = this.prompts.build({
      state: this.projectedState(now),
      mode,
      now,
      ...(source && source !== 'web' ? { channel: source } : {}),
      channels: this.tools.channelAvailability(),
      ...(currentText ? { currentText } : {}),
      ...(attachments.length ? { media: attachments } : {}),
      ...(worldSnapshot ? { worldSnapshot } : {}),
    });
    let toolRounds = 0;
    const parts: string[] = [];
    const usedTools: string[] = [];
    const deliveries: DeliveryRecord[] = [];
    const toolContext = { drawCount: 0, onEffectStart: onToolStart };
    const turnId = randomUUID();
    const budget = new TurnBudget(10 * 60_000, this.shutdown.signal);

    try {
      for (;;) {
        const tools = toolRounds >= this.config.maxToolRounds
          ? []
          : mode === 'diary'
            ? TOOL_DEFINITIONS.filter((tool) => ['remember', 'feel', 'search_memory', 'forget_memory', 'observe_world'].includes(tool.function.name))
            : TOOL_DEFINITIONS;
        const completion = await this.complete(messages, tools, budget.signal, now);
        const speech = visibleSpeech(completion.text);
        if (speech) parts.push(speech);
        if (completion.truncated || completion.incompleteArgs)
          throw new ModelError('模型返回了不完整工具参数，未执行任何本轮参数', 'truncated');
        if (!tools.length) {
          if (completion.toolCalls.length) {
            this.store.appendEvent('model_protocol', '工具轮数已用尽；模型仍请求工具，未执行', now);
            continue;
          }
          break;
        }
        if (!completion.toolCalls.length) break;

        messages = [...messages, this.assistantToolMessage(completion.text, completion.toolCalls)];
        const groupId = `${turnId}:${toolRounds + 1}`;
        for (const call of completion.toolCalls) {
          const result = await this.executeTool(call, now, groupId, budget.signal, toolContext);
          usedTools.push(call.name);
          if (result.deliveries) deliveries.push(...result.deliveries);
          messages.push({ role: 'tool', tool_call_id: call.id, content: clipReceipt(result.text) });
        }
        toolRounds++;
      }
    } finally {
      budget.done();
    }

    return { text: parts.join('\n\n'), usedTools, turnId, deliveries };
  }

  private assistantToolMessage(text: string, toolCalls: ToolCall[]): ChatMessage {
    return { role: 'assistant', content: text || null, tool_calls: toolCalls };
  }

  private async complete(messages: ChatMessage[], tools: typeof TOOL_DEFINITIONS, signal: AbortSignal, at: number): Promise<Completion> {
    const completion = await this.model.complete(messages, tools, this.config.maxTokens, signal);
    if (completion.usage) this.store.recordUsage(completion.usage, at);
    return completion;
  }

  private async executeTool(call: ToolCall, at: number, groupId: string, signal: AbortSignal, context: { drawCount: number; onEffectStart: () => void }) {
    try {
      return await this.tools.execute(call.name, call.arguments, Object.assign(context, { groupId, signal }));
    } catch (error) {
      this.store.appendEvent('tool_error', `${call.name}：${error instanceof Error ? compact(error.message, 300) : '执行失败'}`, at);
      return { text: `工具 ${call.name} 没有完成：${error instanceof Error ? compact(error.message, 800) : '未知执行错误'}。不要假装已经完成。` };
    }
  }
}
