import { readFileSync } from 'node:fs';
import type { Store } from '../db/store.js';
import { dayKeyOf, dayStart, localMidnightOf, minutesOfDay, zoneFormat } from '../time.js';

/** 她的世界（游戏式低成本模拟）：她周围的人与校园生活。三条原则——
 *  玩家视线外的世界不渲染（她的拍就是世界的钟，step 只在 beat 拍推进，
 *  拍间世界不存在）；世界不另立账本（当日事件只在材料与她的日记/记忆里
 *  存续——人本来就是这样记事的：昨天的琐事记得，上月的琐事只记得
 *  写下来的）。剧情与琐事从数据模板生成；只有「朋友发来的消息」走一次
 *  小调用（见 people.ts）——模板说不出一个人的口气。
 *
 *  世界的钟不是轮回：terms 是一根真实日历轴（教学周→考试周→假期→
 *  下学期新课表，Persona/Stardew 的共识——学期与场景查表切换，而不是
 *  每周重复同一张脸）。scene 决定谁在场：campus 见室友与同学，home
 *  见爸妈；campus 的弧与琐事在假期静默（空调之争没人吵），home 的弧
 *  假期照常推进（妈妈学网购）。超出所填范围的日期 clamp 到最后一个
 *  学期继续过——记得按时往 world.json 里补新学期。 */

export type Scene = 'campus' | 'home';
/** 她会在的地方：教室、食堂、宿舍、家。谁在身边取决于此刻她在哪。 */
export type Place = 'class' | 'cafeteria' | 'dorm' | 'home';
export const PLACE_LABEL: Record<Place, string> = {
  class: '教室',
  cafeteria: '食堂',
  dorm: '宿舍',
  home: '家',
};
/** 会给她发消息的人（chat 存在才算）：style 是说话方式，initiate 是一拍里
 *  主动找她的概率，reply 是她发微信后朋友回她的概率（缺省 0.75——已读不回
 *  也是常态）。 */
export interface WorldChat {
  style: string;
  initiate?: number;
  reply?: number;
}
export interface WorldCast {
  name: string;
  role: string;
  trait: string;
  where: Scene;
  /** 这些地方这个人在她身边：室友在宿舍和食堂，同学在教室，爸妈在家。 */
  near: Place[];
  chat?: WorldChat;
}
/** 会给她发消息的人（chat 配置齐全的 cast 成员）。 */
export type WorldFriend = WorldCast & { chat: WorldChat };
export interface WorldSlot {
  start: string;
  end: string;
  what: string;
}
export interface WorldArc {
  id: string;
  title: string;
  /** 每天推进（或开线）的概率：0.2-0.4 的弧是一学期一遇的大事，
   *  0.4-0.6 是月度节奏。别往池里放重弧（生病/事故）除非你想要。 */
  weight: number;
  stages: string[];
  where: Scene;
}
/** 一段日历：教学周/考试周（campus，days 可全空）或假期（home，note 必填）。 */
export interface WorldTerm {
  name: string;
  scene: Scene;
  /** 'YYYY-MM-DD'，她的本地日期，闭区间，相邻段必须首尾相接不重叠。 */
  start: string;
  end: string;
  days?: WorldSlot[][];
  note?: string;
}
export interface WorldData {
  cast: WorldCast[];
  terms: WorldTerm[];
  arcs: WorldArc[];
  drips: { text: string; where: Scene; when?: 'morning' | 'day' | 'evening' }[];
  /** 她常逛的贴吧（吧名）：隔几个小时替她刷一眼，热帖浮进她的世界。 */
  forums: string[];
}

/** 跨日状态：day 变了就重置当日层（事件/当日琐事数），弧层与近期琐事池
 *  跨日延续——人不会昨天说「食堂开了新窗口」今天又说一遍。事件带时间戳：
 *  日记侧按窗口过滤，心跳关掉多日时旧事不再冒充「昨天」。 */
interface WorldEvent {
  text: string;
  at: number;
}
interface WorldState {
  day: string;
  stepped: boolean;
  events: WorldEvent[];
  /** 昨日事件（日切换时从 events 接过来）：凌晨的日记点在「今天」刚
   *  开始时写昨天的日记，没有这层，昨天的事就写不进日记、永远丢失。 */
  previous: WorldEvent[];
  /** 近期用过的琐事（跨日防重复，封顶 Pool 6 条 FIFO）。 */
  drips: string[];
  dripsToday: number;
  active: Record<string, { stage: number; since: number }>;
  archived: Record<string, number>;
}

const ARC_COOLDOWN_MS = 7 * 86_400_000;
const DRIPS_PER_DAY = 2;
/** 醒着的每一拍冒出一件琐事的概率：一天十六拍上下，期望一天多一点点。 */
const DRIP_PER_BEAT = 0.08;
/** 近期琐事池的容量：池内不出重复，容量小到「上周的事可以说」。 */
const DRIPS_POOL = 6;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 周日=0，与课表数组的下标对齐。 */
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekdayIndex = (at: number, timeZone: string): number =>
  WEEKDAYS.indexOf(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(at));
/** 三顿饭的钟点（分钟）：食堂里室友凑在一桌。 */
const MEALS: [number, number][] = [
  [7 * 60, 8 * 60 + 30],
  [11 * 60 + 30, 13 * 60],
  [17 * 60, 18 * 60 + 30],
];

const minute = (wall: string): number => {
  const [h, m] = wall.split(':').map(Number) as [number, number];
  return h * 60 + m;
};
const placeOf = (value: unknown, source: string, label: string): Place => {
  if (value !== 'class' && value !== 'cafeteria' && value !== 'dorm' && value !== 'home')
    throw new TypeError(`${source}: ${label} 必须是 class、cafeteria、dorm 或 home`);
  return value;
};

const sceneOf = (value: unknown, source: string, label: string): Scene => {
  if (value !== 'campus' && value !== 'home')
    throw new TypeError(`${source}: ${label} 必须是 campus 或 home`);
  return value;
};

const parseSlots = (day: unknown, source: string, label: string): WorldSlot[] => {
  if (!Array.isArray(day)) throw new TypeError(`${source}: ${label} 必须是数组`);
  return day.map((slot, index) => {
    const s = slot as Record<string, unknown>;
    for (const key of ['start', 'end', 'what'])
      if (typeof s[key] !== 'string' || !(s[key] as string).trim())
        throw new TypeError(`${source}: ${label}[${index}].${key} 必须是非空字符串`);
    return { start: s.start as string, end: s.end as string, what: s.what as string };
  });
};

function parseWorld(raw: unknown, source: string): WorldData {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(data.cast) || !data.cast.length)
    throw new TypeError(`${source}: cast 不能为空`);
  const cast = data.cast.map((item) => {
    const c = item as Record<string, unknown>;
    for (const key of ['name', 'role', 'trait'])
      if (typeof c[key] !== 'string' || !(c[key] as string).trim())
        throw new TypeError(`${source}: cast.${key} 必须是非空字符串`);
    const chat = c.chat as Record<string, unknown> | undefined;
    if (chat !== undefined && (typeof chat?.style !== 'string' || !chat.style.trim()))
      throw new TypeError(`${source}: cast.${c.name}.chat.style 必须是非空字符串`);
    const where = sceneOf(c.where, source, `cast.${c.name}.where`);
    if (!Array.isArray(c.near))
      throw new TypeError(`${source}: cast.${c.name}.near 必须是地点数组（可空）`);
    return {
      name: c.name as string,
      role: c.role as string,
      trait: c.trait as string,
      where,
      near: c.near.map((place, index) => placeOf(place, source, `cast.${c.name}.near[${index}]`)),
      ...(chat
        ? {
            chat: {
              style: chat.style as string,
              ...(typeof chat.initiate === 'number' ? { initiate: chat.initiate } : {}),
              ...(typeof chat.reply === 'number' ? { reply: chat.reply } : {}),
            },
          }
        : {}),
    };
  });
  // terms：一根真实的日历轴。逐段校验形状，再校验区间递增不重叠。
  const rawTerms = Array.isArray(data.terms) ? data.terms : [];
  if (!rawTerms.length) throw new TypeError(`${source}: terms 不能为空`);
  const terms = rawTerms.map((item): WorldTerm => {
    const t = item as Record<string, unknown>;
    if (typeof t.name !== 'string' || !t.name.trim())
      throw new TypeError(`${source}: terms[].name 必须是非空字符串`);
    const scene = sceneOf(t.scene, source, 'terms[].scene');
    const start = t.start as string;
    const end = t.end as string;
    for (const key of ['start', 'end']) {
      if (typeof t[key] !== 'string' || !DATE_RE.test(t[key] as string))
        throw new TypeError(`${source}: terms[].${key} 必须是 YYYY-MM-DD`);
    }
    if (start >= end) throw new TypeError(`${source}: terms[${t.name}] 的 start 必须早于 end`);
    if (scene === 'campus' && t.days !== undefined) {
      const raw = t.days as unknown[];
      if (raw.length !== 7)
        throw new TypeError(`${source}: terms[${t.name}].days 必须是 7 个数组（周日到周六）`);
      return {
        name: t.name as string,
        scene,
        start,
        end,
        days: raw.map((day, i) => parseSlots(day, source, `terms[${t.name}].days[${i}]`)),
        // 考试周=全空课表+note：note 在这里同样要带走，空表的日子全靠它说话。
        note: typeof t.note === 'string' && t.note.trim() ? t.note : undefined,
      };
    }
    if (scene === 'campus') return { name: t.name as string, scene, start, end };
    if (typeof t.note !== 'string' || !t.note.trim())
      throw new TypeError(`${source}: 假期 terms[${t.name}] 必须有 note（她的假期在过什么）`);
    return { name: t.name as string, scene, start, end, note: t.note };
  });
  for (let i = 1; i < terms.length; i++)
    if (terms[i]!.start <= terms[i - 1]!.end)
      throw new TypeError(`${source}: terms[${terms[i]!.name}] 与前一段区间重叠`);
  const arcs = (Array.isArray(data.arcs) ? data.arcs : []).map((item) => {
    const arc = item as Record<string, unknown>;
    if (typeof arc.id !== 'string' || !arc.id.trim())
      throw new TypeError(`${source}: arcs[].id 必须是非空字符串`);
    if (typeof arc.title !== 'string' || !arc.title.trim())
      throw new TypeError(`${source}: arcs[].title 必须是非空字符串`);
    if (typeof arc.weight !== 'number' || arc.weight <= 0 || arc.weight >= 1)
      throw new TypeError(`${source}: arcs[${arc.id}].weight 必须在 0-1 之间（不含端点）`);
    if (!Array.isArray(arc.stages) || arc.stages.length < 2)
      throw new TypeError(`${source}: arcs[${arc.id}].stages 至少两个阶段`);
    for (const stage of arc.stages)
      if (typeof stage !== 'string' || !stage.trim())
        throw new TypeError(`${source}: arcs[${arc.id}] 阶段文本必须非空`);
    return {
      id: arc.id as string,
      title: arc.title as string,
      weight: arc.weight,
      stages: arc.stages as string[],
      where: sceneOf(arc.where, source, `arcs.${arc.id}.where`),
    };
  });
  const drips = (Array.isArray(data.drips) ? data.drips : []).map((item, index) => {
    const drip = item as Record<string, unknown>;
    if (typeof drip.text !== 'string' || !drip.text.trim())
      throw new TypeError(`${source}: drips[${index}].text 必须是非空字符串`);
    const when = drip.when as string | undefined;
    if (when !== undefined && !['morning', 'day', 'evening'].includes(when))
      throw new TypeError(`${source}: drips[${index}].when 只能是 morning/day/evening`);
    return {
      text: drip.text as string,
      where: sceneOf(drip.where, source, `drips[${index}].where`),
      ...(when ? { when: when as 'morning' | 'day' | 'evening' } : {}),
    };
  });
  const forums = (Array.isArray(data.tieba) ? data.tieba : []).map((name, index) => {
    if (typeof name !== 'string' || !name.trim())
      throw new TypeError(`${source}: tieba[${index}] 必须是非空的吧名`);
    return name.trim();
  });
  return { cast, terms, arcs, drips, forums };
}

export class WorldSim {
  private readonly data: WorldData;
  constructor(
    dataPath: string,
    private readonly journal: Store,
    private readonly random: () => number = Math.random,
  ) {
    let raw: string;
    try {
      raw = readFileSync(dataPath, 'utf8');
    } catch {
      throw new TypeError(`她的世界数据读不到：${dataPath}`);
    }
    try {
      this.data = parseWorld(JSON.parse(raw), dataPath);
    } catch (error) {
      if (error instanceof SyntaxError) throw new TypeError(`${dataPath}: JSON 语法错误`);
      throw error;
    }
  }

  /** 她常逛的贴吧：热帖隔几个小时替她刷一眼，浮进独处那拍的材料。 */
  forums(): string[] {
    return this.data.forums;
  }

  private load(now: number, timeZone: string): WorldState {
    const day = dayKeyOf(now, timeZone);
    const state = this.journal.setting<WorldState | undefined>('world:state', undefined);
    if (state?.day === day) return state;
    return {
      day,
      stepped: false,
      events: [],
      previous: state?.events ?? [],
      drips: state?.drips ?? [],
      dripsToday: 0,
      // 弧层跨日延续：active 与 archived 原样带过来
      active: state?.active ?? {},
      archived: state?.archived ?? {},
    };
  }

  /** 日历轴此刻落在哪一段：闭区间字符串比较（YYYY-MM-DD 字典序=时间序）。
   *  早于首段 clamp 到首段；超出所填范围（含落空档）clamp 到最后一段——
   *  世界继续走，别让她失踪。 */
  private termOf(now: number, timeZone: string): WorldTerm {
    const day = dayKeyOf(now, timeZone);
    const terms = this.data.terms;
    const hit = terms.find((term) => day >= term.start && day <= term.end);
    if (hit) return hit;
    return day < terms[0]!.start ? terms[0]! : terms[terms.length - 1]!;
  }

  /** 进入这段日历的第几天（她的本地日期，start 当天 = 第 1 天）。 */
  private elapsedDays(term: WorldTerm, now: number, timeZone: string): number {
    const start = dayStart(term.start, timeZone);
    if (start === undefined) return 1;
    return Math.max(0, Math.round((localMidnightOf(now, timeZone) - start) / DAY_MS)) + 1;
  }

  /** 世界的钟：只在 beat 拍推进（她的拍就是世界的钟）。剧情线开线/推进/
   *  退场每天最多走一步（幂等）；琐事发生在她在场的时候——醒着的每一拍都
   *  可能冒出来，一天最多两条（此前是每天第一拍一次性抽签，一半的日子从早
   *  到晚什么都不发生）。场景外的剧情静默：假期里宿舍的空调之争没人吵，
   *  campus 弧不推进不退场；家里的弧照常走。 */
  step(now: number, timeZone: string): void {
    const state = this.load(now, timeZone);
    const term = this.termOf(now, timeZone);
    let changed = false;
    if (!state.stepped) {
      state.stepped = true;
      changed = true;
      for (const arc of this.data.arcs) {
        if (arc.where !== term.scene) continue;
        const running = state.active[arc.id];
        if (running) {
          const days = Math.floor((now - running.since) / DAY_MS);
          if (running.stage >= arc.stages.length - 1) {
            // 收尾阶段满两天后自然退场：结局已在 events 里出现过，退场即忘。
            if (days >= 2 && this.random() < 0.5) {
              delete state.active[arc.id];
              state.archived[arc.id] = now;
            }
          } else if (days >= 1 && this.random() < arc.weight) {
            running.stage += 1;
            running.since = now;
            state.events.push({ text: arc.stages[running.stage]!, at: now });
          }
        } else if (now - (state.archived[arc.id] ?? -Infinity) > ARC_COOLDOWN_MS) {
          // 开线比推进难：概率减半。剧情线不是每天都能冒出来的。
          if (this.random() < arc.weight * 0.5) {
            state.active[arc.id] = { stage: 0, since: now };
            state.events.push({ text: arc.stages[0]!, at: now });
          }
        }
      }
    }
    const atMin = minutesOfDay(now, timeZone);
    const curSlot = atMin < 11 * 60 ? 'morning' : atMin < 17 * 60 + 30 ? 'day' : 'evening';
    const pool = this.data.drips
      .filter(
        (drip) =>
          drip.where === term.scene &&
          (!drip.when || drip.when === curSlot || (drip.when === 'morning' && atMin < 13 * 60)),
      )
      .map((drip) => drip.text);
    if (state.dripsToday < DRIPS_PER_DAY && this.random() < DRIP_PER_BEAT) {
      const fresh = pool.filter((drip) => !state.drips.includes(drip));
      if (fresh.length) {
        const drip = fresh[Math.floor(this.random() * fresh.length)]!;
        state.drips.push(drip);
        if (state.drips.length > DRIPS_POOL) state.drips.shift();
        state.dripsToday++;
        state.events.push({ text: drip, at: now });
        changed = true;
      }
    }
    if (changed) this.journal.setSetting('world:state', state);
  }

  /** 她此刻在哪：课表上有课就在教室，三顿饭在食堂，其余醒着的时间在
   *  宿舍（假期整天在家）。粗粒度的钟点够用了——她自己和谁在一起才是要紧的。 */
  private placeAt(now: number, timeZone: string, term: WorldTerm): Place {
    if (term.scene === 'home') return 'home';
    const at = minutesOfDay(now, timeZone);
    const slots = term.days?.[weekdayIndex(now, timeZone)] ?? [];
    if (slots.some((slot) => at >= minute(slot.start) && at < minute(slot.end))) return 'class';
    return MEALS.some(([from, to]) => at >= from && at < to) ? 'cafeteria' : 'dorm';
  }

  /** 她此刻在不在上课（他的消息要等一等的那会儿）。 */
  inClassAt(now: number, timeZone: string): boolean {
    return this.placeAt(now, timeZone, this.termOf(now, timeZone)) === 'class';
  }

  /** 谁在她身边：室友在宿舍和食堂，同学在课上，爸妈在家。 */
  presence(now: number, timeZone: string): { place: Place; people: WorldCast[] } {
    const term = this.termOf(now, timeZone);
    const place = this.placeAt(now, timeZone, term);
    return {
      place,
      people: this.data.cast.filter(
        (person) => person.where === term.scene && person.near.includes(place),
      ),
    };
  }

  /** 课表此刻：一句资料。假期说假期，考试周说考试周，教学周四态。 */
  private scheduleNow(now: number, timeZone: string, term: WorldTerm): string {
    if (term.scene === 'home') return term.note ?? '放假在家';
    const weekday = weekdayIndex(now, timeZone);
    const slots = term.days?.[weekday] ?? [];
    if (!slots.length && term.note) return term.note;
    const at = minutesOfDay(now, timeZone);
    const current = slots.find((slot) => at >= minute(slot.start) && at < minute(slot.end));
    if (current) return `此刻在${current.what}（${current.start}-${current.end}）`;
    const next = slots.find((slot) => at < minute(slot.start));
    if (next) return `此刻没课，下一节是${next.what}（${next.start} 开始）`;
    return weekday === 0 || weekday === 6 ? '周末没课' : '今天的课都上完了';
  }

  /** 世界材料块：chat/beat 都注入（被问「今天怎么样」时她永远有真事可说），
   *  diary 注入当日事件清单（她夜里写日记的素材）。学期与在场的人随
   *  日历走：note 告诉她现在是第几周/放假第几天、谁在身边。 */
  block(
    now: number,
    timeZone: string,
  ): {
    note: string;
    place: string;
    cast: { name: string; role: string; trait: string }[];
    schedule: string;
    today: string[];
    yesterday: string[];
    arcs: { title: string; stage: string; days: number }[];
  } {
    const state = this.load(now, timeZone);
    const term = this.termOf(now, timeZone);
    const elapsed = this.elapsedDays(term, now, timeZone);
    const { place } = this.presence(now, timeZone);
    const teaching = term.days?.some((day) => day.length);
    const when =
      term.scene === 'home'
        ? `${term.name}（放假第${elapsed}天）`
        : teaching
          ? `${term.name}第${Math.floor((elapsed - 1) / 7) + 1}周`
          : term.name;
    const arcs = Object.entries(state.active)
      .map(([id, running]) => {
        const arc = this.data.arcs.find((item) => item.id === id);
        if (!arc || arc.where !== term.scene) return undefined;
        const days = Math.floor((now - running.since) / DAY_MS) + 1;
        return {
          title: arc.title,
          stage: arc.stages[running.stage]!,
          days,
        };
      })
      .filter((arc): arc is { title: string; stage: string; days: number } => arc !== undefined);
    return {
      // 怎么用这份资料（被问今天过得怎么样时有真事可说、不必每拍汇报）
      // 在系统提示里说一次，这里只给此刻的事实。
      note: `现在是${when}${term.note ? `：${term.note}` : ''}。`,
      place: PLACE_LABEL[place],
      // 人在场就够：chat 里的文风与概率是给 people.ts 用的，不进她的材料。
      cast: this.data.cast
        .filter((person) => person.where === term.scene)
        .map(({ name, role, trait }) => ({ name, role, trait })),
      schedule: this.scheduleNow(now, timeZone, term),
      today: state.events.map((event) => this.stampEvent(event, now, timeZone)),
      yesterday: state.previous.map((event) => this.stampEvent(event, now, timeZone)),
      arcs,
    };
  }

  /** 会给她发消息的人（不在同一个场景也能发：放假了室友照样会找她聊）。 */
  chatty(): WorldFriend[] {
    return this.data.cast.filter((person): person is WorldFriend => Boolean(person.chat));
  }

  /** 夜里日记的素材：昨日+今日的世界事件（日记点在凌晨时「今天」刚开始，
   *  昨天的事从这里进来），按 36h 窗过滤——心跳关掉多日时旧事不冒充昨天。 */
  diaryEvents(now: number, timeZone: string): string[] {
    const state = this.load(now, timeZone);
    return [...state.previous, ...state.events]
      .filter((event) => now - event.at <= 36 * 3_600_000 && event.at <= now)
      .map((event) => this.stampEvent(event, now, timeZone));
  }

  /** 给世界事件标注“今天/昨天 + 几点几分”，防止早上发生的事被说成“昨晚”、几天前的事冒充今天。 */
  private stampEvent(event: WorldEvent, now: number, timeZone: string): string {
    const sameDay = dayKeyOf(event.at, timeZone) === dayKeyOf(now, timeZone);
    const prevDay = dayKeyOf(event.at, timeZone) === dayKeyOf(now - 86_400_000, timeZone);
    const dayLabel = sameDay
      ? '今天'
      : prevDay
        ? '昨天'
        : new Date(event.at).toLocaleDateString('zh-CN', {
            timeZone,
            month: 'numeric',
            day: 'numeric',
          });
    const hhmm = zoneFormat(timeZone, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(event.at);
    return `${dayLabel} ${hhmm}：${event.text}`;
  }
}
