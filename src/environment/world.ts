import type { Store } from '../store.js';

export type WorldScene = 'campus' | 'home';
export type WorldPlace = 'class' | 'cafeteria' | 'dorm' | 'home';

export interface WorldNpc {
  id: string;
  name: string;
  role: string;
  place: WorldPlace;
  mood: string;
  detail: string;
  style: string;
}

export interface WorldSnapshot {
  date: string;
  timeLabel: string;
  weather: string;
  place: string;
  term: string;
  schedule: string;
  ambience: string;
  events: string[];
  npcs: WorldNpc[];
}

interface WorldEvent { text: string; at: number }
interface WorldArc { id: string; title: string; where: WorldScene; stages: string[]; weight: number }
interface WorldTerm {
  name: string;
  scene: WorldScene;
  start: string;
  end: string;
  note?: string;
  classes?: Array<{ day: number; start: number; end: number; what: string }>;
}
interface WorldState {
  day: string;
  events: WorldEvent[];
  previous: WorldEvent[];
  recentDrips: string[];
  active: Record<string, { stage: number; since: number }>;
  archived: Record<string, number>;
}

const DAY = 86_400_000;
const ARC_COOLDOWN = 7 * DAY;
const DRIPS = [
  { where: 'campus' as const, text: '食堂新开了一个窗口，排队的人比想象中多。' },
  { where: 'campus' as const, text: '有人把一把透明伞落在教室后排，暂时没人认领。' },
  { where: 'campus' as const, text: '宿舍楼下的自动贩卖机卡住了一罐饮料，最后被路过的人救出来。' },
  { where: 'home' as const, text: '家附近的花店把快谢掉的花放到了门口，路过的人都慢了几步。' },
  { where: 'home' as const, text: '家里的窗帘被风吹得鼓起来，像有人在房间里轻轻呼吸。' },
];
const WEATHER = ['薄晴', '小雨', '多云', '风很轻', '暮色很早'];
const PLACES: Record<WorldPlace, string> = {
  class: '教室', cafeteria: '食堂', dorm: '宿舍', home: '家',
};
const TERMS: WorldTerm[] = [
  {
    name: '春季学期', scene: 'campus', start: '2026-02-23', end: '2026-06-28',
    classes: [
      { day: 1, start: 8 * 60, end: 9 * 60 + 40, what: '早课' },
      { day: 2, start: 14 * 60, end: 15 * 60 + 40, what: '专业课' },
      { day: 3, start: 10 * 60, end: 11 * 60 + 40, what: '实验课' },
      { day: 4, start: 8 * 60, end: 9 * 60 + 40, what: '选修课' },
      { day: 5, start: 14 * 60, end: 16 * 60, what: '讨论课' },
    ],
  },
  { name: '暑假', scene: 'home', start: '2026-06-29', end: '2026-08-31', note: '放假在家，日子慢一些。' },
  {
    name: '秋季学期', scene: 'campus', start: '2026-09-01', end: '2027-01-17',
    classes: [
      { day: 1, start: 10 * 60, end: 11 * 60 + 40, what: '文学课' },
      { day: 2, start: 8 * 60, end: 9 * 60 + 40, what: '专业课' },
      { day: 3, start: 14 * 60, end: 15 * 60 + 40, what: '实验课' },
      { day: 4, start: 10 * 60, end: 11 * 60 + 40, what: '选修课' },
      { day: 5, start: 8 * 60, end: 9 * 60 + 40, what: '讨论课' },
    ],
  },
  { name: '寒假', scene: 'home', start: '2027-01-18', end: '2027-02-28', note: '放假在家，偶尔想起学校的风。' },
];
const NPCS = [
  { id: 'mika', name: '米卡', role: '室友', scene: 'campus' as const, near: ['dorm', 'cafeteria'] as WorldPlace[], style: '说话快，想到什么就说什么。', details: ['在窗边给绿萝浇水，忘了给自己的咖啡加糖。', '抱着一摞衣服从阳台回来，抱怨今天风太大。'] },
  { id: 'yan', name: '周言', role: '同学', scene: 'campus' as const, near: ['class', 'cafeteria'] as WorldPlace[], style: '习惯先讲事实，再补一句不太明显的玩笑。', details: ['在教室最后一排改作业，桌角压着一张便利贴。', '在食堂研究新窗口的菜单，认真得像在做实验。'] },
  { id: 'mom', name: '妈妈', role: '家人', scene: 'home' as const, near: ['home'] as WorldPlace[], style: '关心藏在很普通的问句里。', details: ['把洗好的水果放在桌上，顺手把窗户关小了一点。', '在客厅学着用一个新软件，偶尔问一句要不要吃东西。'] },
  { id: 'qiu', name: '秋', role: '常去书店认识的人', scene: 'home' as const, near: ['home'] as WorldPlace[], style: '话少，但会记得别人随口说过的小事。', details: ['抱着一本夹着干叶子的书，猜那片叶子来自哪里。', '在书店靠窗的位置整理新到的诗集。'] },
];
const ARCS: WorldArc[] = [
  { id: 'window', title: '宿舍窗边的植物', where: 'campus', weight: 0.38, stages: ['米卡说窗边那盆植物好像长出了新叶子。', '新叶子被风折了一角，她们一起找了个更稳的花盆。', '植物重新立起来了，窗边看起来比以前更像有人生活。'] },
  { id: 'book', title: '那本夹着叶子的书', where: 'home', weight: 0.32, stages: ['秋把一本夹着干叶子的旧书留在了靠窗的位置。', '她们开始猜那片叶子来自哪一棵树。', '答案没有找到，但书被翻过了很多次。'] },
];

function hash(text: string): number {
  let value = 2_166_136_261;
  for (const char of text) value = Math.imul(value ^ char.codePointAt(0)!, 16_777_619);
  return value >>> 0;
}

function dayKey(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function timeLabel(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

function minutes(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

function weekday(at: number, timeZone: string): number {
  const value = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(at);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(value);
}

function termOf(day: string): WorldTerm {
  // 学年按月日循环，不能在 2027 年寒假后把她永久留在上一轮寒假。
  const monthDay = day.slice(5);
  if (monthDay >= '02-23' && monthDay <= '06-28') return TERMS[0]!;
  if (monthDay >= '06-29' && monthDay <= '08-31') return TERMS[1]!;
  if (monthDay >= '09-01' || monthDay <= '01-17') return TERMS[2]!;
  return TERMS[3]!;
}

export class WorldSim {
  constructor(
    private readonly store: Store,
    private readonly timeZoneSource: string | (() => string),
    private readonly now: () => number = Date.now,
  ) {}

  private get timeZone(): string {
    return typeof this.timeZoneSource === 'function' ? this.timeZoneSource() : this.timeZoneSource;
  }

  observe(at = this.now()): WorldSnapshot {
    const day = dayKey(at, this.timeZone);
    const previous = this.store.setting<WorldState | undefined>('world:state', undefined);
    const state = this.load(day);
    const term = termOf(day);
    const seed = hash(day);
    const place = this.placeAt(at, term);
    const weather = WEATHER[seed % WEATHER.length]!;
    this.stepDay(state, term, at, seed);
    if (previous?.day !== day) {
      this.store.appendEvent('world_day', `${day}：${weather}，${state.events.at(-1)?.text ?? '今天还没有什么特别的事。'}`, at);
    }
    const active = Object.entries(state.active)
      .map(([id, running]) => {
        const arc = ARCS.find((candidate) => candidate.id === id);
        return arc && arc.where === term.scene ? arc.stages[running.stage] : undefined;
      })
      .filter((item): item is string => Boolean(item));
    this.store.setSetting('world:state', state);
    return {
      date: day,
      timeLabel: timeLabel(at, this.timeZone),
      weather,
      place: PLACES[place],
      term: term.name,
      schedule: this.scheduleAt(at, term),
      ambience: this.ambience(at),
      events: [...state.events.map((item) => this.stamp(item, day)), ...active].slice(-4),
      npcs: NPCS
        .filter((npc) => npc.scene === term.scene && npc.near.includes(place))
        .map((npc, index) => ({
          id: npc.id,
          name: npc.name,
          role: npc.role,
          place,
          mood: ['平静', '有点困', '好奇', '忙着'][((seed >>> (index * 3)) + index) % 4]!,
          detail: npc.details[(seed + index) % npc.details.length]!,
          style: npc.style,
        })),
    };
  }

  inClassAt(at: number, _timeZone = this.timeZone): boolean {
    return this.placeAt(at, termOf(dayKey(at, this.timeZone))) === 'class';
  }

  chatty(): Array<{ id: string; name: string; role: string; style: string }> {
    return NPCS.map(({ id, name, role, style }) => ({ id, name, role, style }));
  }

  diaryEvents(at = this.now()): string[] {
    const day = dayKey(at, this.timeZone);
    const state = this.load(day);
    return [...state.previous, ...state.events]
      .filter((item) => at - item.at <= 36 * 3_600_000)
      .map((item) => this.stamp(item, day));
  }

  private load(day: string): WorldState {
    const previous = this.store.setting<WorldState | undefined>('world:state', undefined);
    if (previous?.day === day) return previous;
    return {
      day,
      events: [],
      previous: previous?.events ?? [],
      recentDrips: previous?.recentDrips ?? [],
      active: previous?.active ?? {},
      archived: previous?.archived ?? {},
    };
  }

  private stepDay(state: WorldState, term: WorldTerm, at: number, seed: number): string {
    if (!state.events.length) {
      const drip = DRIPS[(seed >>> 8) % DRIPS.length]!;
      if (drip.where === term.scene && !state.recentDrips.includes(drip.text)) {
        state.events.push({ text: drip.text, at });
        state.recentDrips = [...state.recentDrips, drip.text].slice(-6);
      }
      for (const arc of ARCS) {
        if (arc.where !== term.scene || (state.archived[arc.id] && at - state.archived[arc.id]! < ARC_COOLDOWN)) continue;
        if ((seed % 1000) / 1000 < arc.weight * 0.5) state.active[arc.id] = { stage: 0, since: at };
      }
    }
    for (const [id, running] of Object.entries(state.active)) {
      const arc = ARCS.find((candidate) => candidate.id === id);
      if (!arc || arc.where !== term.scene) continue;
      const days = Math.floor((at - running.since) / DAY);
      if (days >= 1 && running.stage < arc.stages.length - 1) {
        running.stage += 1;
        running.since = at;
        state.events.push({ text: arc.stages[running.stage]!, at });
      } else if (running.stage >= arc.stages.length - 1 && days >= 2) {
        delete state.active[id];
        state.archived[id] = at;
      }
    }
    return state.events.at(-1)?.text ?? '今天还没有什么特别的事。';
  }

  private placeAt(at: number, term: WorldTerm): WorldPlace {
    if (term.scene === 'home') return 'home';
    const minute = minutes(at, this.timeZone);
    if (term.classes?.some((item) => item.day === weekday(at, this.timeZone) && minute >= item.start && minute < item.end)) return 'class';
    if ((minute >= 7 * 60 && minute < 8 * 60 + 30) || (minute >= 11 * 60 + 30 && minute < 13 * 60) || (minute >= 17 * 60 && minute < 18 * 60 + 30)) return 'cafeteria';
    return 'dorm';
  }

  private scheduleAt(at: number, term: WorldTerm): string {
    if (term.scene === 'home') return term.note ?? '放假在家';
    const minute = minutes(at, this.timeZone);
    const current = term.classes?.find((item) => item.day === weekday(at, this.timeZone) && minute >= item.start && minute < item.end);
    if (current) return `正在${current.what}`;
    const next = term.classes?.find((item) => item.day === weekday(at, this.timeZone) && minute < item.start);
    return next ? `下一节${next.what}` : '今天的课差不多结束了';
  }

  private ambience(at: number): string {
    const minute = minutes(at, this.timeZone);
    if (minute < 7 * 60) return '世界还没有完全醒来，远处偶尔有车经过。';
    if (minute < 12 * 60) return '光线慢慢铺开，街上的声音还不算多。';
    if (minute < 18 * 60) return '白天正把人和小事推着往前走。';
    return '天色收拢了，店铺的灯比天空更先亮起来。';
  }

  private stamp(event: WorldEvent, day: string): string {
    const eventDay = dayKey(event.at, this.timeZone);
    const label = eventDay === day ? '今天' : eventDay === dayKey(Date.parse(`${day}T00:00:00Z`) - DAY, this.timeZone) ? '昨天' : eventDay;
    return `${label} ${timeLabel(event.at, this.timeZone)}：${event.text}`;
  }
}
