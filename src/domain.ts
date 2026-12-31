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

export interface SelfState {
  name: string;
  relationshipName: string;
  mood: Mood;
  needs: Needs;
  closeness: number;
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
}

export interface LifeEvent {
  id: number;
  kind: string;
  content: string;
  createdAt: number;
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

export function projectState(state: SelfState, now: number, timeZone = 'Asia/Shanghai', rhythm: DailyRhythm = {}): SelfState {
  const elapsedHours = Math.max(0, now - state.updatedAt) / 3_600_000;
  const moodHours = Math.max(0, now - state.mood.changedAt) / 3_600_000;
  const moodHalfLife = state.mood.emotion === 'angry' ? 4 : state.mood.emotion === 'joy' ? 9 : 7;
  const intensity = state.mood.intensity * 2 ** (-moodHours / moodHalfLife);
  const closeness = clamp(state.closeness);
  const asleepHours = sleepingHours(state.updatedAt, now, timeZone, rhythm);
  const awakeHours = Math.max(0, elapsedHours - asleepHours);

  return {
    ...state,
    mood: {
      ...state.mood,
      intensity: intensity < 0.025 ? 0 : intensity,
      changedAt: now,
    },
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
  return {
    ...projected,
    mood: {
      emotion,
      intensity: clamp(intensity),
      reason: reason.trim().slice(0, 120),
      changedAt: now,
    },
  };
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
  const bodyTerms = new Set(terms(`${memory.body} ${memory.tags.join(' ')}`));
  let overlap = 0;
  for (const term of queryTerms) if (bodyTerms.has(term)) overlap++;
  if (!overlap) return 0;
  const relevance = overlap / Math.sqrt(queryTerms.length * Math.max(bodyTerms.size, 1));
  return relevance * (0.35 + memorySalience(memory, now) * 0.65);
}

export function memoryId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 24);
}

export function compact(text: string, max = 240): string {
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  const points = Array.from(clean);
  return points.length > max ? `${points.slice(0, max).join('')}…` : clean;
}
