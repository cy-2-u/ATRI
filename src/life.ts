import { randomUUID } from 'node:crypto';
import { beatDelayMs, clamp, closenessTarget, compact, computeHeart, evolveCloseness, projectState, type SelfState } from './domain.js';
import type { Model, ChatMessage, ToolCall, Completion, ModelCallOptions, ChatContentPart } from './llm.js';
import { ModelError } from './llm.js';
import { PromptBuilder, type ThinkingMode } from './prompt.js';
import { ChannelHub } from './body/channels.js';
import { DeliveryLedger } from './body/delivery.js';
import type { ChannelName, DeliveryRecord } from './core/ports.js';
import { clipReceipt, splitBubbles, visibleSpeech } from './speech.js';
import type { WorldSim } from './environment/world.js';
import { Store } from './store.js';
import { localDateTime, nextRepeatedTime } from './time.js';
import { TOOL_DEFINITIONS, ToolHost, parseInlineStickers, type ToolResult } from './tools.js';
import type { Stickers } from './stickers.js';
import type { Wall } from './wall.js';
import type { Memory } from './domain.js';

export interface LifeConfig {
  timeZone: string;
  maxTokens: number;
  maxToolRounds: number;
  autonomousIntervalMs: number;
  autonomousEnabled?: boolean;
  wakeTime?: string;
  sleepTime?: string;
  diaryTime?: string;
  /** 未开启或缺凭证的感官工具不下发 schema，省下每轮重复的工具定义输入 Token。 */
  tiebaEnabled?: boolean;
  webSearchEnabled?: boolean;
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
  private readonly cleanupParent?: () => void;

  private readonly startedAt = Date.now();
  readonly deadlineAt: number;

  constructor(readonly timeoutMs = 10 * 60_000, parent?: AbortSignal) {
    this.deadlineAt = timeoutMs > 0 ? this.startedAt + timeoutMs : Number.POSITIVE_INFINITY;
    if (timeoutMs > 0) {
      this.timer = setTimeout(() => this.controller.abort(new Error('本轮思考超过总时限')), timeoutMs);
      this.timer.unref?.();
    }
    if (parent) {
      const onAbort = () => this.controller.abort(parent.reason);
      if (parent.aborted) onAbort();
      else {
        parent.addEventListener('abort', onAbort, { once: true });
        this.cleanupParent = () => parent.removeEventListener('abort', onAbort);
      }
    }
  }

  get signal(): AbortSignal { return this.controller.signal; }
  get remainingMs(): number { return Math.max(0, this.deadlineAt - Date.now()); }
  done(): void {
    if (this.timer) clearTimeout(this.timer);
    this.cleanupParent?.();
  }
}

type RunResult = { text: string; usedTools: string[]; turnId: string; deliveries: DeliveryRecord[]; inlineSticker?: string };
type ToolContext = { drawCount: number; turnId: string; effectScope: string; turnSeen: Map<string, ToolResult>; onEffectStart: () => void; groupId?: string; signal?: AbortSignal; inboundImages?: ChatAttachment[] };

export class LifeEngine {
  /** 双泳道：对话走 chatTail，日记/独处/提醒走 lifeTail；互不因为长后台任务堵住对方。状态读改之间无 await，落库即原子提交。 */
  private chatTail: Promise<void> = Promise.resolve();
  private lifeTail: Promise<void> = Promise.resolve();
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
    promptOptions?: { identity?: () => { personaPrompt: string }; stickers?: Pick<Stickers, 'catalogPrompt'>; wall?: Wall; memorySearch?: (query: string, limit: number, now: number) => Array<Memory & { score: number }> },
  ) {
    this.prompts = new PromptBuilder(
      store,
      () => this.config.timeZone,
      promptOptions?.identity,
      promptOptions?.stickers,
      promptOptions?.wall,
      promptOptions?.memorySearch,
    );
    this.deliveries = channels ? new DeliveryLedger(store, channels, now) : undefined;
    this.world = world;
  }

  private get config(): LifeConfig {
    return typeof this.configSource === 'function' ? this.configSource() : this.configSource;
  }

  private lane<T>(lane: 'chat' | 'life', work: () => Promise<T>): Promise<T> {
    const prev = lane === 'chat' ? this.chatTail : this.lifeTail;
    const result = prev.then(work);
    const settled = result.then(() => undefined, () => undefined);
    if (lane === 'chat') this.chatTail = settled;
    else this.lifeTail = settled;
    this.turns.add(settled);
    void settled.finally(() => this.turns.delete(settled));
    return result;
  }

  async stop(): Promise<void> {
    this.shutdown.abort(new Error('服务正在关闭'));
    await Promise.race([
      (async () => { await this.chatTail; await this.lifeTail; await Promise.allSettled([...this.turns]); })(),
      new Promise<void>((resolve) => setTimeout(resolve, 12_000).unref()),
    ]);
  }

  chat(rawText: string, source: InputSource = 'web', attachments: ChatAttachment[] = [], eventKey?: string, extraReceiptKeys: readonly string[] = []): Promise<ChatResult> {
    const receiptKey = eventKey && source !== 'web' ? `${source}:${eventKey}` : undefined;
    const existing = receiptKey ? this.store.inboundStatus(receiptKey) : undefined;
    if (existing === 'complete') {
      if (receiptKey) {
        this.store.removeInboundWork(receiptKey);
        for (const extra of extraReceiptKeys) {
          const key = `${source}:${extra}`;
          if (this.store.inboundStatus(key) === 'complete') this.store.removeInboundWork(key);
        }
      }
      return Promise.resolve({ text: '', state: this.store.readState(), usedTools: [], deliveries: [], duplicate: true });
    }
    if (existing === 'uncertain') return Promise.reject(new InboundUncertain());
    return this.lane('chat', async () => {
      const receiptOwner = receiptKey ? randomUUID() : undefined;
      if (receiptKey) {
        const claim = this.store.claimInbound(receiptKey, receiptOwner!, this.now());
        if (claim === 'duplicate') {
          this.store.removeInboundWork(receiptKey!);
          for (const extra of extraReceiptKeys) {
            const key = `${source}:${extra}`;
            if (this.store.inboundStatus(key) === 'complete') this.store.removeInboundWork(key);
          }
          return { text: '', state: this.store.readState(), usedTools: [], deliveries: [], duplicate: true };
        }
        if (claim === 'processing') return { text: '', state: this.store.readState(), usedTools: [], deliveries: [], processing: true };
        if (claim === 'uncertain') throw new InboundUncertain();
      }
      let inputEventId: number | undefined;
      let sideEffectStarted = false;
      try {
        const text = compact(rawText, 12_000);
        if (!text && !attachments.length) throw new Error('消息不能为空');
        const now = this.now();
        const projected = projectState(this.store.readState(), now, this.config.timeZone, { wakeTime: this.config.wakeTime, sleepTime: this.config.sleepTime });
        this.store.saveState({
          ...projected,
          lastContactAt: now,
          needs: { ...projected.needs, connection: Math.max(0, projected.needs.connection - 0.22) },
        });
        inputEventId = this.store.appendEvent(
          source === 'web' ? 'user' : `user_${source}`,
          text || `[图片]（${attachments.length} 张，无附带文字）`,
          now,
        );
        const result = await this.run('conversation', text, now, source, attachments, () => { sideEffectStarted = true; });
        const deliveries: DeliveryRecord[] = [...result.deliveries];
        const alreadySentToSource = deliveries.some((item) => item.channel === source && (item.status === 'sent' || item.status === 'unknown'));
        if (source !== 'web' && this.deliveries && !alreadySentToSource) {
          sideEffectStarted = true;
          if (result.inlineSticker && source === 'wechat') {
            const stickerResult = await this.tools.sendInlineSticker(result.inlineSticker, this.now(), this.shutdown.signal, result.turnId, result.turnId);
            if (stickerResult.deliveries?.length) deliveries.push(...stickerResult.deliveries);
          }
          if (result.text) {
            const bubbles = splitBubbles(result.text);
            for (const bubble of bubbles) {
              const record = await this.deliveries.deliver({
                intentId: result.turnId,
                groupId: result.turnId,
                channel: source,
                text: bubble,
                createdAt: this.now(),
              });
              deliveries.push(record);
            }
          }
        }
        const state = this.projectedState(this.now());
        const next: SelfState = {
          ...state,
          lastContactAt: this.now(),
          closeness: clamp(state.closeness + (1 - state.closeness) * 0.008 + ((source === 'wechat' || source === 'sms') && this.store.channelStats(source).unanswered > 0 ? 0.004 : 0)),
          needs: { ...state.needs, connection: Math.max(0, state.needs.connection - 0.12) },
        };
        this.store.saveState(next);
        // 对话历史只记“真实送达（或结果未知但已尝试送达）的话”：工具发过图/字时不能用没发出去的自然正文顶替，
        // 门关闭(unsaid)/失败的话也不能伪装成她说过。web 来源的回复直接由 HTTP 返回。
        if (source === 'web') {
          if (result.text) this.store.appendEvent('assistant', result.text, this.now());
        } else {
          // 历史只记真实送出的投递内容（含工具实际发出的文字/表情/图片），不把被工具发送抑制的内心盘算写进历史。
          const spoken: string[] = [];
          for (const item of deliveries) {
            if (item.channel !== source || (item.status !== 'sent' && item.status !== 'unknown')) continue;
            const sticker = item.text.match(/^\[表情\]\s*(.+)$/);
            const entry = sticker ? `[表情：${sticker[1]!.trim()}]` : item.text;
            if (spoken.at(-1) !== entry) spoken.push(entry);
          }
          if (spoken.length) {
            this.store.appendEvent('assistant', spoken.join('\n'), this.now(), source);
          } else if (result.text && deliveries.every((item) => item.status === 'unsaid' || item.status === 'failed')) {
            // 门关闭或发送失败导致一句话都没发出去：如实记录为 unsaid 供上下文识别，绝不伪装成 assistant 已说出口。
            this.store.appendEvent('unsaid', result.text, this.now());
          }
        }
        if (receiptKey && !this.store.completeInbound(receiptKey, receiptOwner!, this.now()))
          throw new InboundUncertain();
        if (receiptKey) {
          this.store.removeInboundWork(receiptKey);
          for (const extra of extraReceiptKeys) {
            const key = `${source}:${extra}`;
            if (this.store.inboundStatus(key) === undefined && this.store.completeUnclaimedInbound(key, this.now())) {
              this.store.removeInboundWork(key);
            }
          }
        }
        return { text: result.text, state: next, usedTools: result.usedTools, deliveries };
      } catch (error) {
        if (receiptKey && !sideEffectStarted && !(error instanceof InboundUncertain)) {
          if (inputEventId !== undefined) this.store.deleteEvent(inputEventId);
          // 只撤回本轮入口扣掉的那一点连接需求，不整行覆盖（避免回滚掉后台泳道刚写入的独处/亲密变化）。
          const fresh = this.store.readState();
          this.store.saveState({ ...fresh, needs: { ...fresh.needs, connection: Math.min(1, fresh.needs.connection + 0.22) } });
          this.store.releaseInbound(receiptKey, receiptOwner!);
          // 保留 inbound_work：微信入站没有外部重发者，瞬时模型故障后必须留给心跳自动恢复。
        } else if (receiptKey) {
          if (!(error instanceof InboundUncertain)) this.store.uncertainInbound(receiptKey, receiptOwner!, '处理中断，请核对生活与投递记录', this.now());
          // 已并入本批的后续消息若尚未独立认领，一并标记待核对，绝不脱离上下文单独重放。
          for (const extra of extraReceiptKeys) {
            const key = `${source}:${extra}`;
            if (!this.store.inboundStatus(key)) this.store.uncertainUnclaimedInbound(key, '随同一批消息处理中断，结果未确认', this.now());
          }
          throw new InboundUncertain();
        }
        throw error;
      }
    });
  }

  heartbeat(): Promise<{ thought: boolean; forgotten: number; reminders: number; diary?: boolean }> {
    // 到期提醒和日记不阻塞聊天泳道，走独立生活泳道。
    return this.lane('life', async () => {
      const now = this.now();
      const projected = this.projectedState(now);
      this.store.saveState(projected);
      this.dailyClosenessEvolution(now);
      const forgotten = this.store.forgetFadedMemories(now);
      const diaryDay = this.diaryDay(now);
      const diaryDone = diaryDay && this.store.setting<string>('life:lastDiaryDay', '') === diaryDay;
      let diaryWritten = false;
      if (diaryDay && !diaryDone) {
        try {
          const result = await this.run('diary', undefined, now);
          if (result.text) this.store.appendEvent('diary', result.text, this.now());
          this.store.setSetting('life:lastDiaryDay', diaryDay);
          diaryWritten = true;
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
          const result = await this.run('reminder', reminder.thought, now, undefined, [], () => { sideEffectStarted = true; }, reminder.id);
          if (result.text) this.store.appendEvent('reminder', result.text, this.now());
          const next = reminder.repeat ? nextRepeatedTime(reminder.dueAt, reminder.repeat, this.config.timeZone) : undefined;
          if (next !== undefined && next <= this.now()) throw new Error('周期提醒的下次时间无效，未结算');
          const completed = next !== undefined
            ? this.store.completeRecurringThought(reminder, next, owner, this.now())
            : this.store.completeThought(reminder.id, this.now(), owner);
          if (!completed) {
            this.store.releaseThought(reminder.id, owner, '提醒认领已变化', this.now(), true);
            throw new Error('提醒认领已变化，未重复结算');
          }
        } catch (error) {
          if (this.shutdown.signal.aborted) {
            this.store.releaseThought(reminder.id, owner, error instanceof Error ? error.message : '提醒处理中断', this.now(), sideEffectStarted);
            throw error;
          }
          // 单条提醒失败只释放并标记它自己：既不能饿死同批后续提醒，也不能打断本轮自主思考。
          this.store.releaseThought(reminder.id, owner, error instanceof Error ? error.message : '提醒处理失败', this.now(), sideEffectStarted);
          this.store.appendEvent('reminder_error', `${reminder.id}：${error instanceof Error ? compact(error.message, 200) : '提醒处理失败'}`, now);
        }
      }

      const lastBeatAt = this.store.setting<number>('life:lastBeatAt', projected.lastThoughtAt);
      const nextBeatKey = 'life:nextBeatAt';
      let nextBeatAt = this.store.setting<number>(nextBeatKey, 0);
      if (nextBeatAt <= 0) {
        nextBeatAt = Math.max(lastBeatAt, projected.lastThoughtAt) + this.computeBeatDelay(now);
        this.store.setSetting(nextBeatKey, nextBeatAt);
      }
      if (this.config.autonomousEnabled === false || !this.isAwake(now) || now < nextBeatAt) {
        return { thought: false, forgotten, reminders: due.length, diary: diaryWritten };
      }
      try {
        const result = await this.run('alone', undefined, now);
        const state = this.projectedState(this.now());
        const next = {
          ...state,
          lastThoughtAt: this.now(),
          needs: { ...state.needs, autonomy: Math.max(0, state.needs.autonomy - 0.18) },
        };
        this.store.saveState(next);
        this.store.setSetting('life:lastBeatAt', this.now());
        this.store.setSetting(nextBeatKey, this.now() + this.computeBeatDelay(this.now()));
        if (result.text) this.store.appendEvent('thought', result.text, this.now());
        return { thought: true, forgotten, reminders: due.length, diary: diaryWritten };
      } catch (error) {
        if (this.shutdown.signal.aborted) throw error;
        // 独处思考失败就地退避 15 分钟并记事件：既不把 nextBeatAt 留在过去导致每拍紧重试烧 token，也不向心跳上层抛出。
        this.store.appendEvent('thought_error', error instanceof Error ? compact(error.message, 240) : '独处思考失败', now);
        this.store.setSetting(nextBeatKey, this.now() + 15 * 60_000);
        return { thought: false, forgotten, reminders: due.length, diary: diaryWritten };
      }
    });
  }

  private computeBeatDelay(at: number): number {
    // 没配置个性化作息/自主学习开关时沿用明确的自主间隔上限；开启后由想念/赌气/自主需求动态缩放。
    const base = this.config.autonomousIntervalMs;
    if (this.config.autonomousEnabled === undefined && base <= 60 * 60_000) return base;
    const state = this.projectedState(at);
    const seed = ((at % 60_000) / 60_000 + 0.37) % 1;
    const delay = beatDelayMs(
      {
        heart: computeHeart({
          events: this.store.events(120),
          deliveries: this.store.deliveries({ limit: 80 }),
          lastContactAt: state.lastContactAt,
          closeness: state.closeness,
          connectionNeed: state.needs.connection,
          now: at,
        }),
        closeness: state.closeness,
        autonomyNeed: state.needs.autonomy,
      },
      () => seed,
    );
    return Math.max(base, delay);
  }

  /** 每天按前一天的互动互答率缓慢校准亲密度（不只看聊天次数单向增长，冷落也会缓慢回落）。 */
  private dailyClosenessEvolution(now: number): void {
    const today = this.localParts(now).day;
    const lastDay = this.store.setting<string>('life:relationDay', '');
    if (lastDay >= today) return;
    // 以本地今日零点为右端点、其前 1ms 所在本地日为昨天：中午后才首次心跳或 DST 日长 23/25h 都不会错算成前天或漏算。
    const yesterdayEnd = this.dayStartOf(now);
    const yesterdayStart = this.dayStartOf(yesterdayEnd - 1);
    const facts = this.store.dailyRelationFacts(yesterdayStart, yesterdayEnd);
    const current = this.store.readState();
    const target = closenessTarget({
      yesterdayUserTurns: facts.userTurns,
      yesterdayReciprocalTurns: facts.reciprocalTurns,
      yesterdayHerInitiatives: facts.herInitiatives,
      answeredInitiatives: facts.answeredInitiatives,
      currentCloseness: current.closeness,
    });
    const closeness = evolveCloseness(current.closeness, target);
    this.store.saveState({ ...current, closeness });
    this.store.setSetting('life:relationDay', today);
  }

  private dayStartOf(at: number): number {
    return localDateTime(`${this.localParts(at).day}T00:00`, this.config.timeZone);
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
    reminderId?: string,
  ): Promise<RunResult> {
    const state = this.projectedState(now);
    const worldSnapshot = this.world?.observe(now);
    let messages = this.prompts.build({
      state,
      mode,
      now,
      ...(reminderId ? { reminderId } : {}),
      ...(source && source !== 'web' ? { channel: source } : {}),
      channels: this.tools.channelAvailability(),
      ...(currentText ? { currentText } : {}),
      ...(attachments.length ? { media: attachments } : {}),
      ...(worldSnapshot ? { worldSnapshot } : {}),
      heart: computeHeart({
        events: this.store.events(120),
        deliveries: this.store.deliveries({ limit: 80 }),
        lastContactAt: state.lastContactAt,
        closeness: state.closeness,
        connectionNeed: state.needs.connection,
        now,
      }),
      wakeTime: this.config.wakeTime,
      sleepTime: this.config.sleepTime,
    });
    let toolRounds = 0;
    let wrapUpNudges = 0;
    let finalSpeech = '';
    const usedTools: string[] = [];
    const deliveries: DeliveryRecord[] = [];
    let inlineSticker: string | undefined;
    let toolSentSticker = false;
    const turnId = randomUUID();
    const toolContext: ToolContext = { drawCount: 0, turnId, effectScope: turnId, turnSeen: new Map(), onEffectStart: onToolStart, ...(attachments.length ? { inboundImages: attachments } : {}) };
    const budget = new TurnBudget(10 * 60_000, this.shutdown.signal);

    try {
      const enabledTools = TOOL_DEFINITIONS.filter((tool) => {
        const name = tool.function.name;
        // 未开贴吧/未配搜索密钥时把对应工具从 schema 中拿掉：既省输入 token，也避免模型调了才收到“没有这只眼睛”再空转一轮。
        if (name.startsWith('tieba_') && this.config.tiebaEnabled !== true) return false;
        if (name === 'search_web' && this.config.webSearchEnabled === false) return false;
        return true;
      });
      for (;;) {
        const tools = toolRounds >= this.config.maxToolRounds
          ? []
          : mode === 'diary'
            ? enabledTools.filter((tool) => ['remember', 'feel', 'search_memory', 'forget_memory', 'observe_world', 'update_notes', 'read_history'].includes(tool.function.name))
            : enabledTools;
        let completion = await this.complete(messages, tools, budget.signal, now, { purpose: mode, deadlineAt: budget.deadlineAt });
        // 内联表情只属于最终说出口的那一轮；中间工具轮随口写过的标签不能覆盖最终回复。
        inlineSticker = mode === 'conversation' ? parseInlineStickers(completion.text).sticker : undefined;
        // 工具轮之前的过渡碎语（如“我看看”）只属于中间过程，不能拼进最终发给用户的正文；每轮覆盖，只留最后一轮的话。
        const speech = visibleSpeech(completion.text);
        finalSpeech = speech;
        if (completion.incompleteArgs || (completion.truncated && completion.toolCalls.length))
          throw new ModelError('模型返回了不完整工具参数，未执行任何本轮参数', 'truncated');
        // 纯文本达到 max_tokens 被截断：不报错吞掉整段话，记入协议事件并保留可见正文（提醒里建议调大输出上限）。
        if (completion.truncated) {
          this.store.appendEvent('model_protocol', '模型纯文本输出达到 maxTokens 被截断（finish_reason=length）', now);
          completion = { ...completion, text: completion.text.trimEnd() };
        }
        if (!tools.length) {
          if (completion.toolCalls.length) {
            this.store.appendEvent('model_protocol', '工具轮数已用尽；模型仍请求工具，未执行', now);
            // 允许一次“无工具收尾补问”（兼容模型还想记一件事），第二次仍带工具直接结束，绝不死循环。
            if (wrapUpNudges < 1) {
              wrapUpNudges++;
              messages = [
                ...messages,
                this.assistantToolMessage(completion.text, completion.toolCalls),
                ...completion.toolCalls.map((call) => ({
                  role: 'tool' as const,
                  tool_call_id: call.id,
                  content: '工具次数已用完，这次调用没有执行。请不要再调用任何工具，直接用自然语言说出最终回复。',
                })),
              ];
              continue;
            }
          }
          break;
        }
        if (!completion.toolCalls.length) break;

        messages = [...messages, this.assistantToolMessage(completion.text, completion.toolCalls)];
        const groupId = `${turnId}:${toolRounds + 1}`;
        const pendingImages: Array<{ label: string; images: Array<{ mime: string; dataUri: string }> }> = [];
        for (const call of completion.toolCalls) {
          if (budget.signal.aborted) throw budget.signal.reason ?? new ModelError('本轮思考超过总时限', 'aborted');
          const result = await this.executeTool(call, this.now(), groupId, budget.signal, toolContext);
          usedTools.push(call.name);
          if (result.deliveries) deliveries.push(...result.deliveries);
          if (result.inlineStickers?.length) toolSentSticker = true;
          messages.push({ role: 'tool', tool_call_id: call.id, content: clipReceipt(result.text) });
          if (result.images?.length) pendingImages.push({ label: `工具 ${call.name} 的画面回执（你刚生成或读取的真实图片，看完再决定怎么回）`, images: result.images });
        }
        for (const pack of pendingImages.slice(0, 2)) {
          const content: ChatContentPart[] = [
            { type: 'text', text: pack.label },
            ...pack.images.slice(0, 2).map((image) => ({ type: 'image_url' as const, image_url: { url: image.dataUri, detail: 'auto' as const } })),
          ];
          messages.push({ role: 'user', content });
        }
        toolRounds++;
      }
    } finally {
      budget.done();
    }

    return { text: finalSpeech, usedTools, turnId, deliveries, ...(!toolSentSticker && inlineSticker ? { inlineSticker } : {}) };
  }

  private assistantToolMessage(text: string, toolCalls: ToolCall[]): ChatMessage {
    return { role: 'assistant', content: text || null, tool_calls: toolCalls };
  }

  private async complete(messages: ChatMessage[], tools: typeof TOOL_DEFINITIONS, signal: AbortSignal, at: number, options: ModelCallOptions = {}): Promise<Completion> {
    const completion = await this.model.complete(messages, tools, this.config.maxTokens, signal, {
      ...options, onCall: (record) => { this.store.recordModelCall(record); options.onCall?.(record); },
    });
    if (completion.usage) this.store.recordUsage(completion.usage, at);
    return completion;
  }

  private async executeTool(call: ToolCall, at: number, groupId: string, signal: AbortSignal, context: ToolContext) {
    try {
      context.groupId = groupId;
      context.signal = signal;
      return await this.tools.execute(call.name, call.arguments, context);
    } catch (error) {
      this.store.appendEvent('tool_error', `${call.name}：${error instanceof Error ? compact(error.message, 300) : '执行失败'}`, at);
      return { text: `工具 ${call.name} 没有完成：${error instanceof Error ? compact(error.message, 800) : '未知执行错误'}。不要假装已经完成。` };
    }
  }
}
