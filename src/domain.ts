import { randomUUID } from 'node:crypto';

export type Emotion =
  | 'calm'
  | 'joy'
  | 'curious'
  | 'tender'
  | 'lonely'
  | 'sad'
  | 'angry'
  | 'anxious'
  | 'tired';

export interface Mood {
  emotion: Emotion;
  intensity: number;
  reason: string;
  changedAt: number;
}

export interface Needs {
  connection: number;
  curiosity: number;
  autonomy: number;
  rest: number;
}

export interface FeelingLayer {
  intensity: number;
  reason: string;
  updatedAt: number;
}

export interface SelfState {
  name: string;
  relationshipName: string;
  mood: Mood;
  feelings?: Partial<Record<Emotion, FeelingLayer>>;
  needs: Needs;
  closeness: number;
  relationDay?: string;
  lastContactAt: number;
  lastThoughtAt: number;
  updatedAt: number;
}

export interface Memory {
  id: string;
  body: string;
  kind: string;
  tags: string[];
  importance: number;
  createdAt: number;
  lastRecalledAt: number | null;
  recallCount: number;
  forgottenAt: number | null;
  supersededBy?: string | null;
  consolidation?: number;
}

export interface LifeEvent {
  id: number;
  kind: string;
  content: string;
  createdAt: number;
  /** 非网页回复的 assistant 摘要标记投递来源通道（wechat/sms），供对话页区分账本摘要与网页回复。 */
  channel?: string | null;
}

export interface ScheduledThought {
  id: string;
  thought: string;
  dueAt: number;
  createdAt: number;
  repeat?: 'daily' | 'weekly' | 'monthly';
}

export interface Artwork {
  id: string;
  title: string;
  description?: string;
  fileName: string;
  mime: string;
  createdAt: number;
}

export const EMOTIONS: readonly Emotion[] = [
  'calm',
  'joy',
  'curious',
  'tender',
  'lonely',
  'sad',
  'angry',
  'anxious',
  'tired',
];

export function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

export function createInitialState(
  now: number,
  name = '小栖',
  relationshipName = '你',
): SelfState {
  return {
    name,
    relationshipName,
    mood: { emotion: 'calm', intensity: 0.12, reason: '刚醒来，心情平稳', changedAt: now },
    needs: { connection: 0.18, curiosity: 0.4, autonomy: 0.25, rest: 0.18 },
    closeness: 0.35,
    lastContactAt: now,
    lastThoughtAt: now,
    updatedAt: now,
  };
}

export interface DailyRhythm {
  wakeTime?: string;
  sleepTime?: string;
}

function localDayAndMinute(at: number, timeZone: string): { minute: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at);
    const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
    return { minute: Number(value('hour')) * 60 + Number(value('minute')) };
  } catch {
    const date = new Date(at);
    return { minute: date.getUTCHours() * 60 + date.getUTCMinutes() };
  }
}

function clockMinute(clock: string | undefined, fallback: string): number {
  const value = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock ?? '') ? clock! : fallback;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function sleepingHours(from: number, to: number, timeZone: string, rhythm: DailyRhythm = {}): number {
  const durationHours = Math.max(0, to - from) / 3_600_000;
  if (!durationHours) return 0;
  const wake = clockMinute(rhythm.wakeTime, '08:00');
  const sleep = clockMinute(rhythm.sleepTime, '00:00');
  if (wake === sleep) return 0;
  const stepHours = 0.5;
  let asleep = 0;
  for (let offset = stepHours / 2; offset < durationHours; offset += stepHours) {
    const { minute } = localDayAndMinute(from + offset * 3_600_000, timeZone);
    const isAsleep = sleep > wake ? minute < wake || minute >= sleep : minute < wake && minute >= sleep;
    if (isAsleep) asleep += Math.min(stepHours, durationHours - offset + stepHours / 2);
  }
  return Math.min(durationHours, asleep);
}

/** 每种情绪的半衰期（小时）：怒气散得快，柔软与想念留得久。 */
const HALF_LIFE_HOURS: Record<Emotion, number> = {
  angry: 4,
  anxious: 5,
  joy: 9,
  curious: 6,
  tender: 12,
  lonely: 14,
  sad: 10,
  tired: 3,
  calm: 7,
};

type Valence = 'positive' | 'negative' | 'neutral';
const VALENCE: Record<Emotion, Valence> = {
  joy: 'positive', tender: 'positive', curious: 'positive',
  lonely: 'negative', sad: 'negative', angry: 'negative', anxious: 'negative',
  calm: 'neutral', tired: 'neutral',
};

const FAMILY: Partial<Record<Emotion, Emotion[]>> = {
  lonely: ['sad', 'anxious'], sad: ['lonely'], angry: ['anxious'], anxious: ['angry', 'lonely'], tender: ['joy'], joy: ['tender'],
};

function layersOf(state: SelfState): Partial<Record<Emotion, FeelingLayer>> {
  if (state.feelings && typeof state.feelings === 'object') return { ...state.feelings };
  if (state.mood.emotion !== 'calm' && state.mood.intensity > 0.03) {
    return { [state.mood.emotion]: { intensity: state.mood.intensity, reason: state.mood.reason, updatedAt: state.mood.changedAt } };
  }
  return {};
}

export function projectState(state: SelfState, now: number, timeZone = 'Asia/Shanghai', rhythm: DailyRhythm = {}): SelfState {
  const elapsedHours = Math.max(0, now - state.updatedAt) / 3_600_000;
  const closeness = clamp(state.closeness);
  const asleepHours = sleepingHours(state.updatedAt, now, timeZone, rhythm);
  const awakeHours = Math.max(0, elapsedHours - asleepHours);

  const nextLayers: Partial<Record<Emotion, FeelingLayer>> = {};
  const raw = layersOf(state);
  for (const key of Object.keys(raw) as Emotion[]) {
    const layer = raw[key];
    if (!layer || !Number.isFinite(layer.intensity)) continue;
    const hours = Math.max(0, now - layer.updatedAt) / 3_600_000;
    const intensity = layer.intensity * 2 ** (-hours / HALF_LIFE_HOURS[key]);
    if (intensity >= 0.025) nextLayers[key] = { intensity, reason: layer.reason, updatedAt: now };
  }
  if (!Object.keys(nextLayers).length && state.mood.emotion !== 'calm') {
    // 兼容没有 feelings 的历史状态快照。
    const hours = Math.max(0, now - state.mood.changedAt) / 3_600_000;
    const intensity = state.mood.intensity * 2 ** (-hours / HALF_LIFE_HOURS[state.mood.emotion]);
    if (intensity >= 0.025) nextLayers[state.mood.emotion] = { intensity, reason: state.mood.reason, updatedAt: now };
  }

  let dominant: Emotion = 'calm';
  let top: FeelingLayer = { intensity: 0.08, reason: '心里挺平静的', updatedAt: now };
  for (const [key, layer] of Object.entries(nextLayers) as Array<[Emotion, FeelingLayer]>) {
    if (layer.intensity > top.intensity) { dominant = key; top = layer; }
  }
  if (dominant === 'calm' && nextLayers.calm && nextLayers.calm.intensity > 0.12) {
    top = nextLayers.calm;
  }

  return {
    ...state,
    mood: { emotion: dominant, intensity: Math.min(1, top.intensity), reason: top.reason || state.mood.reason, changedAt: now },
    feelings: nextLayers,
    needs: {
      connection: clamp(state.needs.connection + elapsedHours / (96 - closeness * 48)),
      curiosity: clamp(state.needs.curiosity + elapsedHours / 48),
      autonomy: clamp(state.needs.autonomy + elapsedHours / 72),
      rest: clamp(state.needs.rest + awakeHours / 80 - asleepHours / 40),
    },
    closeness,
    updatedAt: now,
  };
}

export function feel(
  state: SelfState,
  emotion: Emotion,
  intensity: number,
  reason: string,
  now: number,
  timeZone = 'Asia/Shanghai',
  rhythm: DailyRhythm = {},
): SelfState {
  const projected = projectState(state, now, timeZone, rhythm);
  const layers: Partial<Record<Emotion, FeelingLayer>> = { ...projected.feelings };
  const value = clamp(intensity);
  const cleanReason = reason.trim().slice(0, 120);

  if (emotion === 'calm') {
    // “被哄好 / 平复下来”：散掉气、委屈和不安，留住开心与柔软。
    for (const key of ['angry', 'anxious', 'lonely', 'sad'] as Emotion[]) {
      if (layers[key]) {
        const next = layers[key]!.intensity * 0.35;
        if (next < 0.03) delete layers[key]; else layers[key] = { ...layers[key]!, intensity: next };
      }
    }
  } else {
    const incomingValence = VALENCE[emotion];
    for (const key of Object.keys(layers) as Emotion[]) {
      const layer = layers[key]!;
      const other = VALENCE[key];
      if (key === emotion) {
        // 同类叠加：渐进饱和，不会无限逼近 1。
        layers[key] = { intensity: clamp(layer.intensity + value * (1 - layer.intensity) * 0.8), reason: cleanReason || layer.reason, updatedAt: now };
      } else if (incomingValence !== 'neutral' && other !== 'neutral' && incomingValence !== other) {
        // 正反情绪相冲：新的开心/委屈会显著冲淡旧的对立情绪，但双方都有残余。
        layers[key] = { ...layer, intensity: layer.intensity * 0.45 };
      } else {
        const kin = (FAMILY[emotion] ?? []).includes(key);
        if (kin) layers[key] = { ...layer, intensity: layer.intensity * 0.65 };
      }
    }
    const existing = layers[emotion];
    if (!existing) layers[emotion] = { intensity: value, reason: cleanReason, updatedAt: now };
    else layers[emotion] = { intensity: existing.intensity, reason: cleanReason || existing.reason, updatedAt: now };
  }

  const merged = { ...projected, feelings: layers };
  return projectState({ ...merged, updatedAt: now }, now, timeZone, rhythm);
}

export interface HeartState {
  /** 想念/想主动开口的冲动（0..1）。 */
  urge: number;
  /** 被晾着时的轻微赌气（0..1）。 */
  pout: number;
  /** 距离上次与对方真实互动的小时数。 */
  hoursSinceContact: number;
  /** 她上次主动之后、对方尚未回应的连续主动回合数（5 分钟合并为一回合）。 */
  unreciprocatedTurns: number;
  /** 微信剩余被动回复额度（按平台常见窗口估算，仅作内在参考，不作硬拦截）。 */
  wechatQuotaLeft: number;
}

/** 纯函数从事件与投递账本推导“她此刻有多想他、有没有被晾着”，重启不漂移、无需额外状态表。 */
export function computeHeart(
  input: {
    events: Array<{ kind: string; createdAt: number }>;
    deliveries: Array<{ channel: string; status: string; createdAt: number }>;
    lastContactAt: number;
    closeness: number;
    connectionNeed: number;
    now: number;
  },
): HeartState {
  const userTimes = input.events
    .filter((event) => event.kind === 'user' || event.kind === 'user_wechat' || event.kind === 'user_sms')
    .map((event) => event.createdAt);
  const lastInboundAt = userTimes.length ? Math.max(...userTimes) : 0;
  const outboundTimes = input.deliveries
    .filter((item) => item.status === 'sent' || item.status === 'sending')
    .map((item) => item.createdAt)
    .sort((a, b) => a - b);

  // 以最后一次真实用户来信为分界，之后的连续主动回合按 5 分钟间隔折叠。
  const burstStarts: number[] = [];
  for (const at of outboundTimes) {
    if (at <= lastInboundAt) continue;
    const prev = burstStarts.at(-1);
    if (prev === undefined || at - prev > 5 * 60_000) burstStarts.push(at);
  }
  const lastBurst = burstStarts.at(-1) ?? 0;
  const lastBurstAnswered = lastBurst > 0 && lastInboundAt >= lastBurst;
  const unansweredBursts = lastBurst && !lastBurstAnswered
    ? burstStarts.filter((at) => at >= (userTimes.at(-1) ?? 0)).length
    : 0;

  const hoursSinceContact = Math.max(0, (input.now - Math.max(input.lastContactAt, lastInboundAt)) / 3_600_000);
  // 近 24 小时她发出的条数，用于估算微信连续主动额度参考。
  const sentLastDay = outboundTimes.filter((at) => input.now - at < 86_400_000).length;
  const urge = clamp(
    input.connectionNeed * 0.45
      + (1 - Math.exp(-hoursSinceContact / 5)) * 0.38
      + input.closeness * 0.25
      - (unansweredBursts >= 2 ? 0.3 : unansweredBursts * 0.08)
      - (hoursSinceContact < 0.25 ? 0.2 : 0),
  );
  const pout = clamp(unansweredBursts >= 3 ? 0.65 : unansweredBursts === 2 && hoursSinceContact > 2 ? 0.35 : unansweredBursts === 1 && hoursSinceContact > 6 ? 0.2 : 0);
  return {
    urge,
    pout,
    hoursSinceContact,
    unreciprocatedTurns: unansweredBursts,
    wechatQuotaLeft: Math.max(0, 20 - sentLastDay),
  };
}

/** 动态独处思考间隔：越亲密、越想你间隔越短；刚主动过拉长；被晾着时进入短拍留意（3–240 分钟）。 */
export function beatDelayMs(input: { heart: HeartState; closeness: number; autonomyNeed: number }, random: () => number = Math.random): number {
  let minutes = 150 - input.closeness * 85 - input.heart.urge * 60 + input.autonomyNeed * 20;
  if (input.heart.unreciprocatedTurns > 0 && input.heart.pout > 0.4) minutes = Math.min(minutes, 25 + (1 - input.heart.pout) * 25);
  else if (input.heart.pout > 0.2) minutes *= 1.25;
  if (input.heart.hoursSinceContact < 0.25) minutes = Math.max(minutes, 90);
  const jittered = minutes * (0.75 + random() * 0.5);
  return Math.round(Math.min(240, Math.max(3, jittered)) * 60_000);
}

/** 根据昨日真实互动日历计算亲密度目标值，再由调用方按 DRIFT=0.06 每日缓慢漂移。 */
export function closenessTarget(input: {
  yesterdayUserTurns: number;
  yesterdayReciprocalTurns: number;
  yesterdayHerInitiatives: number;
  answeredInitiatives: number;
  currentCloseness: number;
}): number {
  if (input.yesterdayUserTurns === 0 && input.yesterdayHerInitiatives === 0) return clamp(input.currentCloseness - 0.08, 0.15, 0.98);
  const reciprocity = input.yesterdayUserTurns > 0 ? input.yesterdayReciprocalTurns / input.yesterdayUserTurns : 0.5;
  const responseRate = input.yesterdayHerInitiatives > 0 ? input.answeredInitiatives / input.yesterdayHerInitiatives : 0.8;
  const density = clamp(input.yesterdayUserTurns / 10);
  const target = 0.2 + reciprocity * 0.28 + responseRate * 0.22 + density * 0.25;
  return clamp(target, 0.15, 0.96);
}

export function evolveCloseness(current: number, target: number, drift = 0.06): number {
  return clamp(current + (target - current) * drift, 0.15, 0.98);
}

export function memoryHalfLife(memory: Memory): number {
  const repetition = Math.min(memory.recallCount, 12) * 12;
  return 12 + memory.importance * 150 + repetition;
}

export function memorySalience(memory: Memory, now: number): number {
  if (memory.forgottenAt !== null) return 0;
  const ageDays = Math.max(0, now - memory.createdAt) / 86_400_000;
  const sinceRecallDays = memory.lastRecalledAt === null
    ? ageDays
    : Math.max(0, now - memory.lastRecalledAt) / 86_400_000;
  const recencyBoost = memory.lastRecalledAt === null
    ? 1
    : 1 + 0.2 * Math.exp(-sinceRecallDays / 30);
  return clamp(memory.importance) * recencyBoost * 2 ** (-ageDays / memoryHalfLife(memory));
}

export function terms(text: string): string[] {
  const normalized = text.toLocaleLowerCase().normalize('NFKC');
  const result = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) result.add(match[0]);
  const chinese = normalized.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const part of chinese) {
    if (part.length === 1) result.add(part);
    for (let index = 0; index < part.length - 1; index++) result.add(part.slice(index, index + 2));
  }
  return [...result];
}

export function scoreMemory(memory: Memory, query: string, now: number): number {
  const queryTerms = terms(query);
  if (!queryTerms.length) return 0;
  const bodyText = `${memory.body} ${memory.tags.join(' ')}`;
  const salience = 0.35 + memorySalience(memory, now) * 0.65;
  // 单字查询（如“猫”）无法与长句双字词元对齐，用直接包含匹配；多字查询保持双字词重叠，
  // 避免“火星天气”因单个“天”字误命中“下雨天”。
  if (queryTerms.length === 1 && /^[\u3400-\u9fff]$/.test(queryTerms[0]!)) {
    return bodyText.toLocaleLowerCase().includes(queryTerms[0]!) ? 0.3 * salience : 0;
  }
  const bodyTerms = new Set(terms(bodyText));
  let overlap = 0;
  for (const term of queryTerms) if (bodyTerms.has(term)) overlap++;
  if (!overlap) return 0;
  const relevance = overlap / Math.sqrt(queryTerms.length * Math.max(bodyTerms.size, 1));
  return relevance * salience;
}

export function memoryId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 24);
}

export function compact(text: string, max = 240): string {
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  const points = Array.from(clean);
  return points.length > max ? `${points.slice(0, max).join('')}…` : clean;
}
