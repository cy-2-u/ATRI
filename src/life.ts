import { randomUUID } from 'node:crypto';
import { clamp, compact, projectState, type SelfState } from './domain.js';
import type { Model, ChatMessage, ToolCall } from './llm.js';
import { PromptBuilder, type ThinkingMode } from './prompt.js';
import { ChannelHub } from './body/channels.js';
import { DeliveryLedger } from './body/delivery.js';
import type { ChannelName, DeliveryRecord } from './core/ports.js';
import type { WorldSim } from './environment/world.js';
import { Store } from './store.js';
import { TOOL_DEFINITIONS, ToolHost } from './tools.js';

export interface LifeConfig {
  timeZone: string;
  maxTokens: number;
  maxToolRounds: number;
  autonomousIntervalMs: number;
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
}

export class LifeEngine {
  private tail: Promise<void> = Promise.resolve();
  private readonly prompts: PromptBuilder;
  private readonly deliveries?: DeliveryLedger;
  private readonly world?: Pick<WorldSim, 'observe'>;

  constructor(
    private readonly store: Store,
    private readonly model: Model,
    private readonly tools: ToolHost,
    private readonly config: LifeConfig,
    private readonly now: () => number = Date.now,
    channels?: ChannelHub,
    world?: Pick<WorldSim, 'observe'>,
  ) {
    this.prompts = new PromptBuilder(store, config.timeZone);
    this.deliveries = channels ? new DeliveryLedger(store, channels, now) : undefined;
    this.world = world;
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  chat(rawText: string, source: InputSource = 'web', attachments: ChatAttachment[] = []): Promise<ChatResult> {
    return this.serialized(async () => {
      const text = compact(rawText, 2_000);
      if (!text) throw new Error('消息不能为空');
      const now = this.now();
      const projected = projectState(this.store.readState(), now, this.config.timeZone);
      this.store.saveState({
        ...projected,
        lastContactAt: now,
        needs: { ...projected.needs, connection: Math.max(0, projected.needs.connection - 0.22) },
      });
      this.store.appendEvent(source === 'web' ? 'user' : `user_${source}`, text, now);
      const result = await this.run('conversation', text, now, source, attachments);
      const deliveries: DeliveryRecord[] = [];
      if (
        source !== 'web' &&
        result.text &&
        this.deliveries &&
        !result.usedTools.some((name) =>
          name === 'send_wechat' ||
          name === 'send_wechat_image' ||
          name === 'send_sms' ||
          name === 'send_to_channels'
        )
      ) {
        deliveries.push(await this.deliveries.deliver({
          intentId: result.turnId,
          groupId: result.turnId,
          channel: source,
          text: result.text,
          createdAt: this.now(),
        }));
      }
      const state = projectState(this.store.readState(), this.now());
      const next: SelfState = {
        ...state,
        lastContactAt: this.now(),
        closeness: clamp(state.closeness + (1 - state.closeness) * 0.008),
        needs: { ...state.needs, connection: Math.max(0, state.needs.connection - 0.12) },
      };
      this.store.saveState(next);
      this.store.appendEvent('assistant', result.text, this.now());
      return { text: result.text, state: next, usedTools: result.usedTools, deliveries };
    });
  }

  thinkNow(): Promise<ChatResult> {
    return this.serialized(async () => {
      const now = this.now();
      const result = await this.run('alone', undefined, now);
      const state = projectState(this.store.readState(), this.now());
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

  heartbeat(): Promise<{ thought: boolean; forgotten: number; reminders: number }> {
    return this.serialized(async () => {
      const now = this.now();
      const projected = projectState(this.store.readState(), now, this.config.timeZone);
      this.store.saveState(projected);
      const forgotten = this.store.forgetFadedMemories(now);
      const due = this.store.dueThoughts(now);
      for (const reminder of due) {
        this.store.appendEvent('reminder', reminder.thought, now);
        this.store.completeThought(reminder.id, now);
      }
      if (!this.isAwake(now) || now - projected.lastThoughtAt < this.config.autonomousIntervalMs) {
        return { thought: false, forgotten, reminders: due.length };
      }
      const result = await this.run('alone', undefined, now);
      const state = projectState(this.store.readState(), this.now());
      const next = {
        ...state,
        lastThoughtAt: this.now(),
        needs: { ...state.needs, autonomy: Math.max(0, state.needs.autonomy - 0.18) },
      };
      this.store.saveState(next);
      if (result.text) this.store.appendEvent('thought', result.text, this.now());
      return { thought: true, forgotten, reminders: due.length };
    });
  }

  private isAwake(at: number): boolean {
    const hour = Number(new Intl.DateTimeFormat('en-US', {
      timeZone: this.config.timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(at));
    return hour >= 8 && hour < 24;
  }

  private async run(
    mode: ThinkingMode,
    currentText: string | undefined,
    now: number,
    source?: InputSource,
    attachments: ChatAttachment[] = [],
  ): Promise<{ text: string; usedTools: string[]; turnId: string }> {
    const worldSnapshot = this.world?.observe(now);
    let messages = this.prompts.build({
      state: projectState(this.store.readState(), now, this.config.timeZone),
      mode,
      now,
      ...(source && source !== 'web' ? { channel: source } : {}),
      channels: this.tools.channelAvailability(),
      ...(currentText ? { currentText } : {}),
      ...(attachments.length ? { media: attachments } : {}),
      ...(worldSnapshot ? { worldSnapshot } : {}),
    });
    let toolRounds = 0;
    let finalText = '';
    const usedTools: string[] = [];
    const turnId = randomUUID();

    while (true) {
      const completion = await this.model.complete(messages, TOOL_DEFINITIONS, this.config.maxTokens);
      finalText = compact(completion.text, 1_000);
      if (completion.usage) this.store.recordUsage(completion.usage, now);
      if (!completion.toolCalls.length) break;
      if (toolRounds >= this.config.maxToolRounds) break;

      messages = [...messages, this.assistantToolMessage(completion.text, completion.toolCalls)];
      const groupId = `${turnId}:${toolRounds + 1}`;
      for (const call of completion.toolCalls) {
        const result = await this.executeTool(call, now, groupId);
        usedTools.push(call.name);
        messages.push({ role: 'tool', tool_call_id: call.id, content: compact(result, 400) });
      }
      toolRounds++;
    }

    if (mode === 'conversation' && !finalText) finalText = '我刚刚有点走神，没组织好话。你再跟我说一遍？';
    return { text: finalText, usedTools, turnId };
  }

  private assistantToolMessage(text: string, toolCalls: ToolCall[]): ChatMessage {
    return { role: 'assistant', content: text || null, tool_calls: toolCalls };
  }

  private async executeTool(call: ToolCall, at: number, groupId: string): Promise<string> {
    try {
      const result = await this.tools.execute(call.name, call.arguments, { groupId });
      return result.text;
    } catch {
      this.store.appendEvent('tool_error', call.name, at);
      return '这件事没有办成，先别假装已经完成。';
    }
  }
}
