export interface SelfState {
  stimulatedAt: number;
  lastReceivedAt: number;
  lastDeliveredAt: number;
  activity: string;
  activitySince: number;
  pursuit: string;
  pursuitSince: number;
  /** 黏人度是她自己的属性：从相处里长出来（relation.ts 每天一小步），
   *  配置里的数值只是第一次的种子。0–1。 */
  closeness: number;
  closenessDay: string;
}

export const clamp = (value: number, min = 0, max = 1): number =>
  Math.min(max, Math.max(min, value));

export function initialSelf(now: number): SelfState {
  return {
    stimulatedAt: now,
    lastReceivedAt: 0,
    lastDeliveredAt: 0,
    activity: '',
    activitySince: now,
    pursuit: '',
    pursuitSince: now,
    closeness: 0.5,
    closenessDay: '',
  };
}

// 逐字段重建而不是展开：库里的旧账还带着早已摘掉的「社交电量」「表达欲」
// 几个死字段，展开会让它们永远跟着走。旧库存档没有 closeness/closenessDay：
// 补默认值，让升级无缝。
export function projectSelf(state: SelfState): SelfState {
  return {
    stimulatedAt: state.stimulatedAt,
    lastReceivedAt: state.lastReceivedAt,
    lastDeliveredAt: state.lastDeliveredAt,
    activity: state.activity,
    activitySince: state.activitySince,
    pursuit: state.pursuit,
    pursuitSince: state.pursuitSince,
    closeness: clamp(state.closeness ?? 0.5),
    closenessDay: state.closenessDay ?? '',
  };
}

export type SelfEvent =
  | { kind: 'received' }
  | { kind: 'delivered' }
  | { kind: 'activity'; value: string }
  | { kind: 'pursuit'; value: string };

export function evolveSelf(previous: SelfState, now: number, event: SelfEvent): SelfState {
  const state = projectSelf(previous);
  switch (event.kind) {
    case 'received':
      return { ...state, stimulatedAt: now, lastReceivedAt: now };
    case 'delivered':
      return { ...state, lastDeliveredAt: now };
    case 'activity':
      return state.activity === event.value
        ? state
        : { ...state, activity: event.value, activitySince: now };
    case 'pursuit':
      return state.pursuit === event.value
        ? state
        : { ...state, pursuit: event.value, pursuitSince: now };
  }
}

/** 无聊与想念。awakeSince 是今天醒来的时刻：睡眠不是「没人刺激的无聊
 *  时间」——睡着时没有「她」在等什么，一觉醒来不该闲得发慌、也不该
 *  必然想他。两项都从醒来那一刻起算。 */
export function motives(
  state: SelfState,
  now: number,
  awakeSince?: number,
): { boredom: number; longing: number } {
  const awake = Math.max(state.stimulatedAt, awakeSince ?? 0);
  return {
    boredom: clamp((now - awake) / (4 * 3_600_000)),
    longing: state.lastReceivedAt
      ? clamp((now - Math.max(state.lastReceivedAt, awakeSince ?? 0)) / (20 * 3_600_000))
      : 0.5,
  };
}

export interface MemoryStrength {
  detail: number;
  importance: number;
  emotion: number;
  consolidation: number;
  createdAt: number;
  evaluatedAt: number;
  lastRehearsedAt: number;
}

/** interference 是「后来的事搅扰多少」（0–1），让细节淡得快些。记忆本身
 *  从不记搅扰——夜里整理、白天复述都不改它；只有翻日记时给一点。 */
export function projectMemory(
  memory: MemoryStrength,
  now: number,
  interference = 0,
): MemoryStrength {
  const days = Math.max(0, now - memory.evaluatedAt) / 86_400_000;
  const rate =
    0.12 *
    (1 - 0.55 * Math.abs(memory.emotion)) *
    (1 - 0.65 * memory.consolidation) *
    (1 + 0.9 * interference);
  return {
    ...memory,
    detail: memory.detail * Math.exp(-Math.max(0.005, rate) * days),
    importance: memory.importance * Math.exp(-0.002 * days),
    emotion: memory.emotion * 2 ** (-days / 10),
    evaluatedAt: Math.max(now, memory.evaluatedAt),
  };
}

export function rehearseMemory(memory: MemoryStrength, now: number): MemoryStrength {
  const current = projectMemory(memory, now);
  if (now - memory.lastRehearsedAt < 180 * 60_000) return current;
  return {
    ...current,
    consolidation: clamp(current.consolidation + 0.15 * (1 - current.consolidation)),
    lastRehearsedAt: now,
  };
}

export function beatDelay(
  state: SelfState,
  now: number,
  closeness: number,
  random = Math.random(),
  awakeSince?: number,
): number {
  const needs = motives(state, now, awakeSince);
  let minutes = 90 - 72 * clamp(closeness);
  // 他刚开口而她还没接住（最近一次收到晚于最近一次送达）：短拍警觉。
  // 接完就回正常节拍——回复完还五分钟一醒，是闹钟不是人。
  if (state.lastReceivedAt > state.lastDeliveredAt && now - state.lastReceivedAt < 15 * 60_000)
    minutes = Math.min(minutes, 5);
  // 刚主动开过口还没等到回应：收敛，别追问——连着发主动消息是轰炸。
  if (state.lastDeliveredAt > state.lastReceivedAt && now - state.lastDeliveredAt < 2 * 3_600_000)
    minutes *= 1.35;
  if (Math.max(needs.boredom, needs.longing) > 0.75) minutes *= 0.55;
  return clamp(minutes * (0.75 + clamp(random) * 0.5), 3, 240) * 60_000;
}
