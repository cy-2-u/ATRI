import type { EventRow, Journal, Recurrence, Turn } from '../storage/journal.js';
import { Recollection, grams } from './memory.js';
import { motives, type SelfState } from './state.js';
import {
  heart as judgeHeart,
  renderFeelings,
  renderHeart,
  renderSelfHour,
  stickerHints,
  sulking,
  WECHAT_QUOTA,
  type Feeling,
  type Heart,
  type HeartFacts,
} from './heart.js';
import {
  dayKeyOf,
  dayStart,
  eveningArousalMinutes,
  hourOf,
  inSleepMinutes,
  localMidnightOf,
  minutesOfDay,
  nextWakeAfter,
  sleepDayKeyOf,
  sleepWindow,
  wokeAtToday,
  zoneFormat,
} from './rhythm.js';
import type { EmbeddingClient } from './embeddings.js';
import type { Stickers } from '../stickers.js';
import type { Wall } from '../wall.js';
import type { WorldSim } from './world.js';
import { PLACE_LABEL } from './world.js';
import { chatLine, type People } from './people.js';
import type { TiebaHeadline } from '../tieba.js';

/** 心思的整套账：情绪（模型宣布、代码计时）、冲动与赌气（纯代码算）。 */
interface Pulse {
  facts: HeartFacts;
  heart: Heart;
  feelings: Feeling[];
}

/** 生活材料：她每一拍/每一轮真实看到的东西。全部由数据渲染——材料是
 *  "资料"而非指令，说不说、说什么，永远由模型在这些资料上自己决定。 */

const BURST_WINDOW_MS = 5 * 60000;
const SILENCE_NOTIFY_MINUTES = 30;
const SILENCE_HOURS_THRESHOLD = 4;

const vagueDays = (days: number): string => {
  if (days < 3) return `${days} 天`;
  if (days === 3) return '约三天';
  if (days <= 5) return '好几天';
  if (days <= 9) return '一周左右';
  if (days <= 13) return '十来天';
  if (days <= 20) return '两周多';
  if (days <= 45) return '一个月';
  if (days <= 75) return '两个月左右';
  const months = Math.round(days / 30);
  if (months < 12) return `约 ${months} 个月`;
  return '一年多了';
};
const daypart = (at: number, timeZone: string): string => {
  const hour = hourOf(at, timeZone);
  if (hour < 5) return '凌晨';
  if (hour < 11) return '早上';
  if (hour < 13) return '中午';
  if (hour < 18) return '下午';
  return '晚上';
};
const clock = (at: number, timeZone: string): string =>
  zoneFormat('zh-CN', timeZone, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
/** 当天分钟数 → 墙钟 "HH:MM"（睡眠窗两端都是分钟数，直接渲染）。 */
const hm = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const fullMoment = (at: number, timeZone: string): string =>
  zoneFormat('zh-CN', timeZone, { dateStyle: 'full', timeStyle: 'short' }).format(at);
const weekdayOf = (at: number, timeZone: string): string =>
  zoneFormat('zh-CN', timeZone, { weekday: 'long' }).format(at);
const monthOf = (at: number, timeZone: string): number =>
  Number(zoneFormat('en-GB', timeZone, { month: '2-digit' }).format(at));
/** 季节是她身体的日历：不用任何库，月份段直接给。 */
const SEASONS = [
  '隆冬',
  '暮冬',
  '初春',
  '仲春',
  '暮春',
  '初夏',
  '盛夏',
  '暮夏',
  '初秋',
  '深秋',
  '暮秋',
  '初冬',
];
const seasonOf = (at: number, timeZone: string): string => SEASONS[monthOf(at, timeZone) - 1] ?? '';

/** 事件内容还原成可读文本（received/said/diary 各自的 JSON 形状）。
 *  表情与图片渲染成展示标记——裸 JSON 会成为模型的模仿源，它会把
 *  {"type":"sticker",…} 整段抄进一条 text 气泡发到微信里。表情用描述
 *  而非 slug：slug 是内部标识，漏出去她就学着自创 [sticker:cat009] 壳。 */
function plainText(
  row: { kind: string; content: string },
  stickerName: (slug: string) => string,
): string {
  try {
    const parsed = JSON.parse(row.content) as {
      text?: string;
      content?: string;
      type?: string;
      slug?: string;
      path?: string;
      media?: { mime?: string }[];
    };
    if (row.kind === 'diary') return parsed?.content ?? row.content;
    if (parsed?.type === 'sticker')
      return `[表情：${stickerName(parsed.slug ?? '') || '一张表情'}]`;
    if (parsed?.type === 'image') return '[图片]';
    const text = parsed?.text ?? row.content;
    const media = (parsed?.media ?? [])
      .map((m) => (m.mime?.startsWith('image/') ? '[图片]' : '[附件]'))
      .join('');
    return media ? `${text} ${media}` : text;
  } catch {
    return row.content;
  }
}

/** 语言顺应的素材：他最近（7 天）反复用的词。这是资料不是指令——
 *  亲密关系里口音会互相传染，捡不捡、怎么捡由她。 */
const STOP_GRAMS = new Set([
  '什么',
  '怎么',
  '这个',
  '那个',
  '就是',
  '但是',
  '所以',
  '然后',
  '可以',
  '没有',
  '我们',
  '你们',
  '他们',
  '自己',
  '现在',
  '时候',
  '知道',
  '觉得',
  '已经',
  '还是',
  '不是',
  '一个',
  '一下',
  '哈哈',
  '嘻嘻',
  '不过',
  '如果',
  '因为',
  '真的',
  '这么',
  '那么',
  '这样',
  '那样',
  '一样',
  '东西',
  '回来',
  '出去',
  '起来',
  '过来',
  '出来',
  '开始',
  '最后',
  '直接',
  '反正',
  '可能',
  '应该',
  '感觉',
  '问题',
  '其实',
  '确实',
  '突然',
  '今天',
  '明天',
  '昨天',
  '上午',
  '下午',
  '晚上',
  '中午',
  '为什么',
  '怎么样',
]);
const LATIN_STOP = /^(the|and|you|for|with|that|this|have|was|but|not|are|was|just|like)$/;

function petWords(rows: { content: string }[]): string[] {
  const freq = new Map<string, number>();
  for (const row of rows) {
    let body = row.content;
    try {
      const parsed = JSON.parse(row.content) as { text?: string };
      if (parsed?.text) body = parsed.text;
    } catch {
      /* 纯文本 */
    }
    for (const gram of grams(body)) {
      if (gram.length < 2 || STOP_GRAMS.has(gram) || LATIN_STOP.test(gram)) continue;
      freq.set(gram, (freq.get(gram) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([word]) => word);
}

/** 周期心事的说法：材料与提示词里都这么叫。 */
export const RECURRING: Record<Recurrence, string> = {
  day: '每天',
  week: '每周',
  month: '每月',
  year: '每年',
};

const dueLabel = (due: number, now: number, timeZone: string): string => {
  const delta = due - now;
  const when = clock(due, timeZone);
  if (delta <= 0) return `${when}（已到）`;
  if (delta < 3600000) return `${when}（就快到点了）`;
  if (delta < 86400000) return `${when}（还有 ${Math.ceil(delta / 3600000)} 小时）`;
  return `${when}（还有 ${Math.ceil(delta / 86400000)} 天）`;
};

/** 离醒来不到这么久的消息是闹钟（比装配层的半小时多留五分钟余量）。 */
const WOKEN_EARLY_MS = 35 * 60_000;

/** 认识的整数里程碑（天）：她与人一样记得"我们认识多久了"。 */
const MILESTONE_DAYS = [30, 100, 200, 365, 500, 730, 1000];

/** 本轮打断的静默真正开始的时刻：回溯过整段连发与未获回应的主动消息，
 *  锚点挂在对方最后说话的时刻。整段对话都在连发窗内（新关系的第一场
 *  聊天、热聊中的连续问答）时退到首条消息时刻——静默锚点可以近似，
 *  "还没聊过天"的渲染不行。 */
export function silenceBasis(events: { kind: string; created_at: number }[]): number | undefined {
  let i = events.length - 1;
  while (i > 0 && events[i]!.kind === 'said') i--;
  while (i > 0 && events[i]!.created_at - events[i - 1]!.created_at < BURST_WINDOW_MS) i--;
  let j = i;
  while (j > 0 && events[j - 1]!.kind === 'said') j--;
  if (j > 0 && events[j - 1]!.kind === 'received') return events[j - 1]!.created_at;
  if (i > 0) return events[i - 1]!.created_at;
  return events[0]?.created_at;
}

function renderTimeGap(now: number, lastAt: number | undefined, timeZone: string): string {
  const season = seasonOf(now, timeZone);
  const moment = `现在是${fullMoment(now, timeZone)}${season ? `，${season}` : ''}`;
  if (!lastAt) return `${moment}（你们还没有聊过天）`;
  const gapMs = Math.max(0, now - lastAt);
  if (gapMs < SILENCE_NOTIFY_MINUTES * 60000)
    return `${moment}（距上一条消息不到 ${Math.max(1, Math.ceil(gapMs / 60000))} 分钟，是连续聊天）`;
  if (gapMs < 24 * 3600000) {
    const hours = Math.floor(gapMs / 3600000);
    const text = hours >= 1 ? `${hours} 小时` : `${Math.floor(gapMs / 60000)} 分钟`;
    const note = gapMs >= SILENCE_HOURS_THRESHOLD * 3600000 ? '，中间有一段明显的空白' : '';
    return `${moment}（距上一条消息约 ${text}${note}）`;
  }
  const days = Math.max(1, Math.round(gapMs / 86400000));
  const anchor = `${weekdayOf(lastAt, timeZone)}${daypart(lastAt, timeZone)}`;
  return `${moment}（距上一条消息已有${vagueDays(days)}，上次聊天是${anchor}，中间没有聊过天）`;
}

const level = (v: number, low: number, high: number) => (v < low ? 0 : v < high ? 1 : 2);

/** 闲不闲是她自己的事：想找他的冲动不在这里，在 heart（按账面算）。 */
function renderBoredom(state: SelfState, now: number, awakeSince?: number): string {
  const bored = level(motives(state, now, awakeSince).boredom, 0.35, 0.7);
  return bored === 2 ? '闲得发慌，手机拿起来又放下' : bored === 1 ? '有点闲，做事提不起劲' : '';
}

/** 查询类工具不进经历：结果当拍就用过了，她不需要记得自己几点列过目录、
 *  翻过墙。留下的是做过的事——画了什么、发了什么、跟谁说了什么。 */
const LOOKUPS = new Set([
  'search_memory',
  'read_history',
  'list_files',
  'read_file',
  'read_wall',
  'tieba_browse',
  'tieba_read',
]);

const cut = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

/** 每件事的两种说法：做成了说做成了什么，没做成说想做什么。 */
const DEEDS: Record<string, [(r: Record<string, unknown>) => string, string]> = {
  run_command: [
    (r) =>
      `在电脑上跑了 \`${cut(r.command, 80)}\`${r.timedOut ? '（超时了）' : ''}${
        typeof r.stdout === 'string' && r.stdout.trim() ? ` → ${r.stdout.trim().slice(-120)}` : ''
      }`,
    '想跑条命令',
  ],
  web_search: [
    (r) =>
      `搜了一下：${
        (Array.isArray(r.results) ? r.results : [])
          .slice(0, 3)
          .map((item) => cut((item as { title?: unknown })?.title, 40))
          .filter(Boolean)
          .join('、') || '没搜到什么'
      }`,
    '想上网搜东西',
  ],
  open_page: [(r) => `读了 ${cut(r.url, 80)}：${cut(r.content, 160)}…`, '想读个网页'],
  write_file: [(r) => `写了 ${cut(r.path, 80)}`, '想写文件'],
  delete_file: [(r) => `删了 ${cut(r.path, 80)}`, '想删文件'],
  draw_image: [(r) => `画了 ${cut(r.path, 80)}`, '想画图'],
  publish: [() => '发了一条朋友圈', '想发朋友圈'],
  remember: [() => '记下了一条记忆', '想记一条记忆'],
  update_peer_model: [() => '更新了对他的认识', '想更新对他的认识'],
  update_topic_notes: [() => '记下了话题笔记', '想记话题笔记'],
  write_journal: [() => '写了日记', '想写日记'],
  say: [
    (r) =>
      `跟${cut(r.to, 20) || '身边的人'}${r.via === 'face' ? '当面' : '发微信'}说——「${cut(r.text, 60)}」`,
    '想跟身边的人说话',
  ],
  react: [
    (r) =>
      [
        r.liked === true ? '点了赞' : r.liked === false ? '取消了赞' : '',
        typeof r.commented === 'string' ? `评论「${cut(r.commented, 40)}」` : '',
      ]
        .filter(Boolean)
        .join('，'),
    '想回应他的朋友圈',
  ],
  send_sms: [
    (r) => `给他发了条短信${cut(r.text, 60) ? `——「${cut(r.text, 60)}」` : ''}`,
    '想给他发短信',
  ],
  tieba_reply: [(r) => `在${cut(r.forum, 20)}吧回帖「${cut(r.content, 60)}」`, '想在贴吧回帖'],
  tieba_sign: [(r) => `在${cut(r.forum, 20)}吧签了到`, '想在贴吧签到'],
  tieba_like: [() => '给一个帖子点了赞', '想在贴吧点赞'],
};

/** 一条经历说成人话（给后续拍的她看：自己刚做过什么）。查询类返回空。
 *  不带工具名——她回看的是自己的日子，不是一份日志。 */
function renderExperience(event: EventRow, timeZone: string): string | undefined {
  let brief = '';
  try {
    const parsed = JSON.parse(event.content) as { tool?: string; result?: unknown };
    const tool = parsed.tool ?? '';
    if (LOOKUPS.has(tool)) return undefined;
    const record = (
      parsed.result && typeof parsed.result === 'object' ? parsed.result : {}
    ) as Record<string, unknown>;
    const deed = DEEDS[tool];
    brief = !deed
      ? (JSON.stringify(parsed.result)?.slice(0, 160) ?? '')
      : event.kind === 'attempted'
        ? `${deed[1]}，没成${cut(record.error, 80) ? `（${cut(record.error, 80)}）` : ''}`
        : deed[0](record);
  } catch {
    brief = event.content.slice(0, 200);
  }
  return `${brief}（${clock(event.created_at, timeZone)}）`;
}

export interface MaterialDeps {
  journal: Journal;
  stickers: Stickers;
  timeZone(): string;
  sandboxEnabled(): boolean;
  /** 她的工作目录清单（沙箱开着才给）：写过的东西浮回来，才连成生活。 */
  sandboxFiles?(): Promise<{ name: string; kind: string; size: number }[] | undefined>;
  /** 她画过的图（pictures/ 清单，沙箱开着才给）：想再发同一张时直接发
   *  path 不重画——她得先知道自己有什么，才会复用（beta 实测省 token）。 */
  sandboxPictures?(): Promise<{ name: string }[] | undefined>;
  webConfigured(): boolean;
  vision(): boolean;
  /** 画笔可用（画图渠道配置了且沙箱开着——图要落进沙箱才能发）。 */
  imageConfigured?(): boolean;
  embeddings?: EmbeddingClient;
  /** 身体今晚的入睡推迟分钟数（熬夜的夜 > 0）：深夜材料据此不再硬说"很困"。 */
  sleepDelay?(): number;
  /** 睡眠窗配置：给了才做"睡着时收到的消息"标注（与身体同一套抖动与
   *  唤醒度数学，标注的是真实发生的时间差，不是配置值的复读）。 */
  sleepStart?(): number;
  sleepEnd?(): number;
  /** 留言墙（开着才有这项）：他直接写在墙上的话浮进她的材料。 */
  wall?: Wall;
  /** 她的世界（数据文件存在才有）：宿舍、课表、身边的人——她想起来了
   *  就自己说，被问「今天过得怎么样」时有真事可说。世界的钟在 beat 拍
   *  推进（装配层判定），这里只读现成状态。 */
  world?: WorldSim;
  /** 微信的门：他上次说话以来她的消息被拒过（额度用尽）。装配层给，
   *  没给就当门没拒过。 */
  wechatRejected?(): boolean;
  /** 她身边的人：独处的拍里先看有没有人跟她说话，再把身边与对话浮进材料。 */
  people?: People;
  /** 她刷到的贴吧热帖（装配层管节奏与缓存，这里只拿现成的）：独处的拍
   *  给——她不调工具也看得见自己的世界在聊什么。 */
  tiebaFeed?(now: number): Promise<TiebaHeadline[] | undefined>;
  now(): number;
}

export interface BuiltMaterial {
  material: unknown;
}

export class LifeMaterial {
  private readonly recollection: Recollection;
  constructor(private readonly deps: MaterialDeps) {
    this.recollection = new Recollection(deps.journal, deps.now);
  }

  /** slug → 描述的构建级缓存：一次材料构建要渲染几百条事件，逐条回调
   *  查目录等于几百次同一份 SQL（日记拍实测 500 事件 = 1000 查询）。 */
  private stickerNames(): (slug: string) => string {
    const map = new Map(this.deps.stickers.list().map((s) => [s.slug, s.description]));
    return (slug) => map.get(slug) ?? '';
  }

  /** 今天醒来的时刻（身体给了睡眠窗才有）：动机与醒来事实共用同一真相。 */
  private awakeSince(now: number, timeZone: string): number | undefined {
    const start = this.deps.sleepStart?.();
    const end = this.deps.sleepEnd?.();
    if (start === undefined || end === undefined) return undefined;
    return wokeAtToday(now, timeZone, start, end, this.deps.sleepDelay?.() ?? 0);
  }

  /** talking = 这一轮她在回应他（chat）：深夜/午休的提示是给「回复」的
   *  ——独处的 beat 拍拿到「收尾自然一点、我先睡了是合法回复」，会顺势
   *  对着已经睡熟的他主动道晚安。 */
  private body(now: number, talking: boolean, pulse: Pulse): string {
    const timeZone = this.deps.timeZone();
    const parts: string[] = [...renderHeart(pulse.heart, pulse.facts)];
    // 心里的情绪留到该散的时候；贴切的表情顺手点一下，用不用她定。
    const feelings = pulse.feelings;
    const lines = renderFeelings(feelings, now);
    const hints = stickerHints(feelings, this.deps.stickers.list());
    if (lines.length)
      parts.push(
        `${lines.join('；')}${hints.length ? `（表情里 ${hints.join('、')} 挺贴此刻，想用就用）` : ''}`,
      );
    const bored = renderBoredom(this.deps.journal.self(), now, this.awakeSince(now, timeZone));
    if (bored) parts.push(bored);
    const hourLine = renderSelfHour(hourOf(now, timeZone), this.deps.sleepDelay?.() ?? 0, talking);
    if (hourLine) parts.push(hourLine);
    return parts.join('\n');
  }

  /** 她此刻对他的心思与心里的情绪（按账面算）。chat 拍他刚说过，单方面
   *  的账自然是零；beat 拍才是"连着几轮没人接"的时候。 */
  private heartNow(peer: string, now: number): Pulse {
    const journal = this.deps.journal;
    const received = journal.recentEvents(peer, ['received'], 2);
    const lastReceivedAt = received.at(-1)?.created_at;
    const outreach =
      lastReceivedAt === undefined
        ? { bubbles: 0, turns: 0 }
        : journal.outreachSince(peer, lastReceivedAt);
    const awakeAt = this.awakeSince(now, this.deps.timeZone());
    const feelings = journal.feelings(peer);
    const facts: HeartFacts = {
      now,
      closeness: journal.self().closeness,
      ...(lastReceivedAt ? { lastReceivedAt } : {}),
      ...(awakeAt !== undefined ? { awakeAt } : {}),
      outreach,
      unansweredBefore:
        received.length > 1
          ? journal.outreachSince(peer, received[0]!.created_at, lastReceivedAt).turns
          : 0,
      left: this.left(outreach.bubbles),
      sulking: sulking(feelings, now),
    };
    return { facts, heart: judgeHeart(facts), feelings };
  }

  /** 平台还放行几条：他每说一句给十条，被拒过就是零。 */
  private left(bubbles: number): number {
    return this.deps.wechatRejected?.() ? 0 : Math.max(0, WECHAT_QUOTA - bubbles);
  }

  /** 物理墙（运行时读这里，材料里的 heart 也读这里——她看到的和她做得
   *  到的必须是同一件事）：只问发不发得出，不问想不想。 */
  wallFor(peer: string, turn: Turn): { left: number; hold: boolean } | undefined {
    if (turn.kind !== 'beat') return undefined;
    const journal = this.deps.journal;
    const lastReceivedAt = journal.recentEvents(peer, ['received'], 1).at(-1)?.created_at;
    const left = this.left(
      lastReceivedAt === undefined ? 0 : journal.outreachSince(peer, lastReceivedAt).bubbles,
    );
    // 他的话还挂着、回话已经排上：下一轮就是它，这一拍不另起话头。
    const replying =
      journal.conversation(peer, 1)[0]?.kind === 'received' &&
      journal.jobs().some((job) => job.peer === peer && job.kind === 'chat');
    return { left, hold: replying || left <= 0 };
  }

  /** 作者层：她写下的"我是谁"。identity 记忆不衰减，永远在场，只被
   *  夜里带证据的修订改写——这是叙事身份的锚。 */
  private selfStory(peer: string): string {
    const stories = this.deps.journal
      .memories(peer)
      .filter((memory) => memory.status === 'active' && memory.kind === 'identity');
    if (!stories.length) return '';
    return `你对自己的认识（这是你从自己的经历里写下的自己，新经历会修订它）：\n${stories
      .map((story) => `- ${story.content}`)
      .join('\n')}`;
  }

  /** 心智化：她此刻对"他"的信念集。夜里整理时亲手修订，材料按最后核实
   *  时间标注陈旧度——认识会过时，人不会停在她说他是什么样子的时候。 */
  private himModel(peer: string, now: number, timeZone: string): string {
    const model = this.deps.journal.peerModel(peer);
    if (!model?.beliefs.length) return '';
    const days = (now - model.updatedAt) / 86400000;
    const staleness =
      days >= 2
        ? `（最后核实于${vagueDays(Math.round(days))}前——人会变，这些可能已经过时）`
        : `（最后核实于 ${clock(model.updatedAt, timeZone)}）`;
    return `你对他此刻状态的认识${staleness}：\n${model.beliefs
      .map((belief) => `- ${belief.text}`)
      .join('\n')}`;
  }

  /** 非自主回忆的时间线索：往年的今天真实发生过的事，自己浮上来。 */
  private onThisDay(peer: string, now: number, timeZone: string): { when: string; text: string }[] {
    const key = dayKeyOf(now, timeZone);
    const year = Number(key.slice(0, 4));
    const monthDay = key.slice(4); // '-MM-DD'，拼回去就是合法 ISO 日期
    const labels = ['去年的今天', '前年的今天', '三年前的今天'];
    const out: { when: string; text: string }[] = [];
    for (let back = 1; back <= 3 && out.length < 2; back++) {
      const start = dayStart(`${year - back}${monthDay}`, timeZone);
      if (start === undefined) continue;
      const rows = this.deps.journal.eventsBetween(
        peer,
        ['received', 'said', 'diary'],
        start,
        start + 86400000,
        8,
      );
      if (rows.length)
        out.push({
          when: labels[back - 1]!,
          text: rows
            .slice(-3)
            .map((row) => plainText(row, this.stickerNames()))
            .join('；'),
        });
    }
    return out;
  }

  /** 翻日记（非自主回忆）：写到过的心事被自己此刻的状态勾起来。 */
  private diaryEchoes(peer: string, query: string, limit: number) {
    if (!query.trim()) return [];
    return this.recollection.diaryRecall(peer, query, limit);
  }

  private selfNow(self: SelfState, timeZone: string, now: number): string {
    const parts: string[] = [];
    if (self.activity) {
      const since = self.activitySince ? `，从 ${clock(self.activitySince, timeZone)} 开始` : '';
      // 状态会过时：维持超过一小时就提醒她复核——材料里现值有锚定效应，
      // 没这句她会永远"刚倒了杯水"。
      const held = Math.floor((now - self.activitySince) / 3_600_000);
      parts.push(
        `此刻在做：${self.activity}${since}` +
          (held >= 1
            ? `（这个状态已经过了 ${held} 小时：还是这样就别动它，其实已经变了就更新）`
            : ''),
      );
    }
    if (self.pursuit) {
      const since = self.pursuitSince ? `（从 ${clock(self.pursuitSince, timeZone)} 开始）` : '';
      parts.push(`最近在追：${self.pursuit}${since}`);
    }
    if (!parts.length) return '此刻没有在做特定的事。';
    return parts.join('；') + '。这些是资料，不是台词：被问到就如实说，没被问就不必提。';
  }

  /** 她缺什么。有什么工具，工具清单自己会说——这里只说缺的：缺的东西
   *  没有别处可说，不说她就会对着做不了的事硬做。 */
  private abilities(): string | undefined {
    const missing = [
      !this.deps.sandboxEnabled() && '你没有手：做不了需要动手的事，想做就老实说"想做"',
      !this.deps.webConfigured() && '你没有眼：上不了网，不知道的实时信息如实说不知道，别编',
      !this.deps.vision() && '他发来的图片你看不到画面内容，如实说看不到，不要假装看到',
      !this.deps.imageConfigured?.() && '你没有画笔：画不了图，想画就老实说想画',
    ].filter(Boolean);
    // 常态下什么都不缺就不占材料字数；只在她真有缺失能力时提醒。
    return missing.length ? missing.join('；') : undefined;
  }

  /** 反刍冷却：最近反复读同一文件/反复跑相似命令/反复画同类东西时，
   *  直接点破「这事刚做过」，让她把下一拍用来推进或找他说，而不是卡死循环。 */
  private ruminationHint(peer: string, now: number): string | undefined {
    const recent = this.deps.journal.experiences(peer, 30);
    const since = now - 45 * 60_000;
    const names: string[] = [];
    const targets = new Map<string, number>();
    for (const event of recent) {
      if (event.created_at < since) continue;
      try {
        const parsed = JSON.parse(event.content) as {
          tool?: string;
          result?: Record<string, unknown>;
        };
        const tool = String(parsed.tool ?? '');
        if (!tool) continue;
        names.push(tool);
        const r = parsed.result && typeof parsed.result === 'object' ? parsed.result : {};
        const target = [r.path, r.command, r.tid, r.prompt, r.slug]
          .filter((v) => typeof v === 'string' && v)
          .join('|')
          .slice(0, 120);
        if (target) targets.set(`${tool}:${target}`, (targets.get(`${tool}:${target}`) ?? 0) + 1);
      } catch {
        /* 非 JSON 经历跳过 */
      }
    }
    const top = [...targets.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 3) {
      const [tool] = top[0].split(':');
      return `过去 45 分钟你已经用 ${tool} 对同一个目标操作了 ${top[1]} 次——别原地打转，换个动作或直接去跟他说/换个心情。`;
    }
    const repeatedTool = names.length >= 6 ? [...new Set(names)].length === 1 : false;
    if (repeatedTool)
      return `最近几拍你一直在反复用 ${names[0]}，没有新信息进来——停下来想想你真正想干什么。`;
    return undefined;
  }

  /** 睡着时收到的消息：时刻落在当晚真实睡眠窗内（日期抖动 + 唤醒度
   *  推迟入睡，与身体同一套数学）。资料只陈述时间差——她不会假装当时
   *  就看到了，也不必为晚回道歉，像人一样消化它。 */
  private missedWhileAsleep(
    peer: string,
    conversation: { kind: string; created_at: number }[],
    now: number,
    timeZone: string,
  ): string | undefined {
    const start = this.deps.sleepStart?.();
    const end = this.deps.sleepEnd?.();
    if (start === undefined || end === undefined) return undefined;
    const hits: string[] = [];
    // 同一晚的消息共用一次唤醒度查询：一晚连发多条不该变成多次全窗扫描。
    const arousalCache = new Map<string, number>();
    for (const event of conversation) {
      if (event.kind !== 'received' || now - event.created_at > 36 * 3_600_000) continue;
      // 与 nextWakeAfter 同一口径：窗取事件日历日的抖动窗，唤醒度按
      // sleepDayKeyOf 归属的那晚算——她兴奋晚睡的夜里，1 点的消息她是
      // 醒着看到并当场回掉的，那条不属于"睡着时收到"。
      const night = sleepDayKeyOf(event.created_at, timeZone, start, end);
      let arousal = arousalCache.get(night);
      if (arousal === undefined) {
        const midnight = dayStart(night, timeZone);
        if (midnight === undefined) continue;
        arousal = eveningArousalMinutes(
          this.deps.journal.eventsBetween(
            peer,
            ['received', 'said', 'experienced'],
            midnight,
            midnight + 86_400_000,
            300,
          ),
          night,
          timeZone,
        );
        arousalCache.set(night, arousal);
      }
      const window = sleepWindow(dayKeyOf(event.created_at, timeZone), start, end, arousal);
      if (!inSleepMinutes(minutesOfDay(event.created_at, timeZone), window.startMin, window.endMin))
        continue;
      // 离醒来不到半小时的那条是闹钟（装配层当场把她叫醒，另有 wokeBy
      // 陈述）：它不是「睡着时收到」的，两条说法不能同时挂出来。
      const wakeAt = nextWakeAfter(event.created_at, timeZone, start, end, arousal);
      if (wakeAt - event.created_at <= WOKEN_EARLY_MS) continue;
      hits.push(clock(event.created_at, timeZone));
    }
    if (!hits.length) return undefined;
    return `他这些消息是你睡着时收到的（${hits.join('、')}），你醒来才看到：自然地回应这个时间差，不必假装当时在线，也不必郑重道歉。`;
  }

  /** 刚睡醒：现在落在昨晚睡眠窗之后的「晨间尾差」内，且上一段经历
   *  发生在睡眠窗里（睡前最后一拍）——注入睡眠事实。纯代码算身体
   *  发生了什么：她睡了（几点到几点），中间的 diary/tidy 是睡着时的
   *  梦境整理。没有这段，她的记忆直接从睡前跳到醒来，会把「睡了一觉」
   *  叙述成「一夜没睡」（2026-11-30 夜实录：账本 00:58→06:50 无拍，
   *  她 06:51 却说「天亮了，我还没睡」）。 */
  private wokeFromSleep(peer: string, now: number, timeZone: string): string | undefined {
    const start = this.deps.sleepStart?.();
    const end = this.deps.sleepEnd?.();
    if (start === undefined || end === undefined) return undefined;
    // 只在醒来后半小时内注入：折拍保证醒来点必有她的第一拍，这拍需要知道
    // 自己睡过；过了这个点「刚睡醒」就不再是此刻的事实——两小时的窗口
    // 会让她在醒来 52 分钟后还说「我醒了」。
    const wakeAt = this.awakeSince(now, timeZone);
    if (wakeAt === undefined || now - wakeAt > 30 * 60_000) return undefined;
    const window = sleepWindow(dayKeyOf(now, timeZone), start, end, this.deps.sleepDelay?.() ?? 0);
    // 睡前最后一拍：窗起点前 3 小时起的最近一段经历。找不到=那晚她本就
    // 没活动（整夜无拍或账面为空），没有叙事断裂，不需要注入。
    // 跨午夜窗（入睡 23:30-醒来 07:00）的 startMin 属于昨天：不回退一天，
    // windowStart 会落在今天晚上（未来），tail 全空、注入静默失效。
    const midnight = localMidnightOf(now, timeZone);
    const windowStart =
      midnight +
      (window.startMin > window.endMin ? window.startMin - 1440 : window.startMin) * 60000;
    const tail = this.deps.journal.eventsBetween(
      peer,
      ['received', 'said', 'experienced'],
      windowStart - 3 * 3_600_000,
      windowStart + 60_000,
      50,
    );
    const last = tail.at(-1);
    if (!last) return undefined;
    // 时长按半小时粒度换算成小时（此前分钟数被当成小时拼进句子：她每
    // 天早上读到的第一句身体事实是「睡了约 360 小时」）。
    const minutes = window.endMin - window.startMin + (window.endMin > window.startMin ? 0 : 1440);
    const hours = Math.max(0.5, Math.round(minutes / 30) / 2);
    return `你刚睡了一觉（昨晚 ${hm(window.startMin)} 睡下，${hm(window.endMin)} 醒来，睡了约 ${hours} 小时）——睡前最后的经历是「${last.kind === 'received' ? '他说' : last.kind === 'said' ? '你说' : '你在做'}：${this.brief(last)}」，那是昨晚的事了。醒来是新的一天，自然地开始，别把睡前的事说成刚刚发生。`;
  }

  /** 经历的口头摘要：说话取文本前 40 字，做事取工具名。 */
  private brief(event: { kind: string; content: string }): string {
    try {
      const parsed = JSON.parse(event.content) as { text?: string; tool?: string };
      if (parsed.text) return parsed.text.slice(0, 40);
      if (parsed.tool) return parsed.tool;
      return event.content.slice(0, 40);
    } catch {
      return event.content.slice(0, 40);
    }
  }

  /** 认识里程碑：日期差按本地日历日（认识那天 23:59 到次日 00:01 就是
   *  两天），不按 24 小时倍数。 */
  private milestoneLine(peer: string, now: number, timeZone: string): string | undefined {
    const first = this.deps.journal.firstReceivedAt(peer);
    if (first === undefined) return undefined;
    const days =
      (Date.parse(dayKeyOf(now, timeZone)) - Date.parse(dayKeyOf(first, timeZone))) / 86_400_000;
    return MILESTONE_DAYS.includes(days) ? `今天你们认识满 ${days} 天。` : undefined;
  }

  /** 被他的消息叫醒：最后一条他的消息落在睡眠窗里、离醒来点不到半小时
   *  （装配层据此不给她赖床，直接醒）——此刻她就是被它弄醒的，困是真的。 */
  private wokeByMessage(
    lastReceivedAt: number | undefined,
    now: number,
    timeZone: string,
  ): string | undefined {
    const start = this.deps.sleepStart?.();
    const end = this.deps.sleepEnd?.();
    if (start === undefined || end === undefined || lastReceivedAt === undefined) return undefined;
    if (now - lastReceivedAt > 15 * 60_000) return undefined;
    const wakeAt = nextWakeAfter(
      lastReceivedAt,
      timeZone,
      start,
      end,
      this.deps.sleepDelay?.() ?? 0,
    );
    if (wakeAt <= lastReceivedAt) return undefined; // 他说话时她是醒着的
    const left = Math.round((wakeAt - lastReceivedAt) / 60_000);
    return left > 0 && left <= 35
      ? `你是被他的消息弄醒的（本来还能再睡约 ${left} 分钟）：困是真的困，不用装精神。`
      : undefined;
  }

  /** 白日梦：安静一拍用她自己的心事当召回查询，而不是过时的旧消息。
   *  她自己的经历也是线索——非自主回忆就是被自己刚做的事勾出来的。 */
  private recallQuery(peer: string, turn: Turn): string {
    if (turn.kind !== 'chat') {
      const worries = this.deps.journal
        .worries(peer)
        .slice(-3)
        .map((w) => w.content);
      const self = this.deps.journal.self();
      const own = this.deps.journal
        .experiences(peer, 4)
        .slice(-2)
        .flatMap((event) => {
          const line = renderExperience(event, this.deps.timeZone());
          return line ? [line] : [];
        });
      return [self.activity, self.pursuit, ...worries, ...own].filter(Boolean).join('\n');
    }
    const recent = this.deps.journal
      .conversation(peer, 12)
      .filter((e) => e.kind === 'received')
      .slice(-3);
    // 可读文本进查询：received 行是 JSON，原始串会污染词面与向量。
    return recent.map((e) => plainText(e, this.stickerNames())).join('\n');
  }

  /** 记忆的情绪染色：残留够强才显形，用措辞不用数值。 */
  private static emotionalTint(residue: number): string {
    if (residue <= -0.55) return '想起来心里还是很难受';
    if (residue <= -0.3) return '想起来还是有点不好受';
    if (residue >= 0.55) return '想起来还是会笑';
    if (residue >= 0.3) return '想起来会开心';
    return '';
  }

  private async recall(
    peer: string,
    turn: Turn,
    query = this.recallQuery(peer, turn),
  ): Promise<{
    list: {
      id: string;
      text: string;
      certainty: string;
      kind: string;
      sources: string[];
      feeling?: string;
    }[];
    ids: string[];
    query: string;
  }> {
    // 语义通道：查询够长且向量服务配置了才用；任何失败静默降级为纯词面。
    let semantic: { model: string; vector: Float32Array } | undefined;
    const client = this.deps.embeddings;
    if (client?.configured && query.trim().length >= 8) {
      try {
        const [vector] = await client.embed([query]);
        if (vector) semantic = { model: client.model, vector };
      } catch {
        /* 降级 */
      }
    }
    const hits = this.recollection.recall(peer, query, 8, semantic);
    // 演练：命中的记忆被真实想起——巩固与情绪残留由既有数学接管。
    if (hits.length)
      this.recollection.rehearse(
        peer,
        hits.map((hit) => hit.memory.id),
      );
    return {
      list: hits.map((hit) => {
        // projected.emotion 已是按 10 天半衰残留后的值。
        const tint = LifeMaterial.emotionalTint(hit.memory.emotion);
        return {
          id: hit.memory.id,
          text: hit.text,
          certainty:
            hit.memory.detail >= 0.75
              ? '清晰'
              : hit.memory.detail >= 0.5
                ? '大致记得'
                : '只有模糊的印象',
          kind: hit.memory.kind,
          sources: hit.memory.sources,
          ...(tint ? { feeling: tint } : {}),
        };
      }),
      ids: hits.map((hit) => hit.memory.id),
      query,
    };
  }

  async build(peer: string, turn: Turn): Promise<BuiltMaterial> {
    if (turn.kind === 'diary') return { material: this.diaryMaterial(peer) };
    if (turn.kind === 'tidy') return { material: this.tidyMaterial(peer) };

    const journal = this.deps.journal;
    const now = this.deps.now();
    const timeZone = this.deps.timeZone();
    const self = journal.self();
    // 逐字窗口是最近两天的对话（HISTORY_LIMIT）；更早的话题由话题笔记与记忆接住。
    const conversation = journal.conversation(peer);
    const basis = silenceBasis(
      conversation.map((e) => ({ kind: e.kind, created_at: e.created_at })),
    );
    // 「他多久没回」不随历史窗口走：窗口里要是只剩她单方面的话，这仍是事实。
    const lastReceived = journal.recentEvents(peer, ['received'], 1).at(-1)?.created_at;
    const recall = await this.recall(peer, turn);
    // 翻日记：beat 拍她独处，自己的心事是天然的检索词——写到过的心事
    // 浮回来；chat 拍只有在记忆召回很薄（<2 条）时补一条，不抢记忆的戏。
    const diaryEchoes =
      turn.kind === 'beat'
        ? this.diaryEchoes(
            peer,
            [self.activity, self.pursuit, recall.list[0]?.text ?? ''].filter(Boolean).join(' '),
            2,
          )
        : recall.list.length < 2
          ? this.diaryEchoes(peer, recall.query, 1)
          : [];
    const story = this.selfStory(peer);
    const him = this.himModel(peer, now, timeZone);
    const thisDay = this.onThisDay(peer, now, timeZone);
    const words = petWords(journal.eventsBetween(peer, ['received'], now - 7 * 86400000, now, 200));
    const sleepMissed = this.missedWhileAsleep(peer, conversation, now, timeZone);
    const wokeFromSleep = this.wokeFromSleep(peer, now, timeZone);
    const milestone = this.milestoneLine(peer, now, timeZone);
    const undelivered = this.undelivered(peer);
    // 心思按账面算：beat 拍是"连着几轮没人接"的时候，chat 拍他刚说过。
    const pulse = this.heartNow(peer, now);
    const wokeBy = this.wokeByMessage(lastReceived, now, timeZone);
    // 心跳拍是"没人在等她"的拍：给她属于自己的时间与自己的文件清单，
    // 写过的东西浮回来，生活才连得起来。
    const workdir = turn.kind === 'beat' ? await this.deps.sandboxFiles?.() : undefined;
    // 她画过的图：对话与心跳都给——想再发同一张直接发 path 不重画；
    // 只有知道自己画布上有什么，复用才会发生。日记拍不需要。
    const gallery =
      turn.kind === 'chat' || turn.kind === 'beat'
        ? await this.deps.sandboxPictures?.()
        : undefined;
    // 防撞车指纹：近两天她主动开过的口。同一话头换个说法再来就是机器人。
    const openers =
      turn.kind === 'beat' ? journal.recentBeatOpeners(peer, now - 48 * 3_600_000) : [];
    const topicNotes = journal.setting<string>(`notes:${peer}`, '');
    const hoursLine = this.hisHours(peer, now, timeZone);
    // 世界的钟在 beat 拍推进：拍间世界不存在，她的注意力到了世界才走。
    // chat/beat 都注入现成状态——被问「今天过得怎么样」时她有真事可说。
    if (turn.kind === 'beat' && this.deps.world) this.deps.world.step(now, timeZone);
    // 独处的拍才轮得到身边的人开口（一次小调用，最多一个人）。
    if (turn.kind === 'beat' && this.deps.people) await this.deps.people.deliver(peer, now);
    const people = this.deps.people ? this.people(peer, now, timeZone) : undefined;
    const busy = turn.kind === 'chat' ? this.busyAt(peer, lastReceived, timeZone) : undefined;
    const worries = journal.worries(peer);
    // 贴吧的热帖只在她独处时浮上来：刷手机是她自己的事，不在回话的当口。
    const headlines = turn.kind === 'beat' ? await this.deps.tiebaFeed?.(now) : undefined;
    const rumination = this.ruminationHint(peer, now);
    const abilities = this.abilities();
    const material = {
      mode: turn.kind,
      time:
        renderTimeGap(now, turn.kind === 'chat' ? basis : lastReceived, timeZone) +
        (busy ? `。${busy}` : ''),
      ...(sleepMissed ? { sleepMissed } : {}),
      ...(wokeFromSleep ? { wokeFromSleep } : {}),
      ...(wokeBy ? { wokeBy } : {}),
      ...(milestone ? { milestone } : {}),
      body: this.body(now, turn.kind === 'chat', pulse),
      selfNow: this.selfNow(self, timeZone, now),
      ...(story ? { selfStory: story } : {}),
      ...(him ? { himModel: him } : {}),
      ...(abilities ? { abilities } : {}),
      ...(rumination ? { attention: rumination } : {}),
      ...(people ? { people } : {}),
      ...(workdir?.length ? { workdir: workdir.slice(0, 30) } : {}),
      ...(gallery?.length
        ? {
            gallery: {
              note: '你画过的图（想再发同一张直接发 path，不必重画）',
              files: gallery.slice(-20).map((f) => `pictures/${f.name}`),
            },
          }
        : {}),
      ...(openers.length
        ? {
            recentOpeners: `你近两天主动说过的话头（别再用同样的主题或句式开场）：${openers.join(' / ')}`,
          }
        : {}),
      ...(hoursLine ? { hisHours: hoursLine } : {}),
      // 最近做过的事（查询类不占位：结果当拍就用过了）。
      lifeLog: journal
        .experiences(peer, 16)
        .flatMap((e) => {
          const line = renderExperience(e, timeZone);
          return line ? [line] : [];
        })
        .slice(-6),
      // 心事：没说出口的话、惦记的事。说出来了（settled）就不再浮回来；
      // 有日子的到点提醒，周期性的说出口了自动滚到下一期。处置的规则在
      // 系统提示里说一次，这里只给事实。
      ...(worries.length
        ? {
            worries: worries.map((w) => ({
              id: w.id,
              text: w.content.slice(0, 200),
              ...(w.unsaid ? { unsaid: true } : {}),
              since: clock(w.at, timeZone),
              ...(w.dueAt !== undefined
                ? {
                    due: `${w.recurring ? `${RECURRING[w.recurring]}，` : ''}${dueLabel(w.dueAt, now, timeZone)}`,
                  }
                : {}),
            })),
          }
        : {}),
      memories: recall.list,
      ...(diaryEchoes.length
        ? {
            diaryEchoes: diaryEchoes.map((e) => ({
              at: clock(e.at, timeZone),
              text: e.detail >= 0.75 ? e.text : `（日记细节已经模糊）${e.text.slice(0, 80)}……`,
            })),
          }
        : {}),
      ...(topicNotes ? { topicNotes: topicNotes.slice(0, 1200) } : {}),
      ...(thisDay.length ? { onThisDay: thisDay } : {}),
      ...(words.length >= 2 ? { hisWords: `他最近常说的词：${words.join('、')}` } : {}),
      // 最近对话的出处索引：正文历史里已有全文，这里只留开头几个字够她
      // 对上是哪一句——remember 的 sources 从这里照抄 id。
      sources: conversation.slice(-8).map((e) => ({
        id: e.id,
        kind: e.kind,
        content: plainText(e, this.stickerNames()).slice(0, 24),
      })),
      // 表情目录已移入系统提示的稳定前缀（前缀缓存），不再逐轮进材料。
      // 没送到的气泡带上为什么：她看到事实自己决定重发还是改口——
      // 对着无声的 failed 猜（"是不是太小了"）才有了今天这种死循环。
      ...(undelivered.length ? { undelivered } : {}),
      // 朋友圈是场所不是信道：他的新动态不推全文，只挂一行提示牌——看不看
      // 是她凑近的事（read_wall），不看不欠。他给她点过的赞、写过的评论也
      // 挂在这里，自她上次翻过之后。上次凑近的时刻墙自己记着。
      ...(() => {
        if (!this.deps.wall) return {};
        const { count, latest } = this.deps.wall.unseenByHer();
        const reactions = this.deps.wall.reactionsForHer();
        const wallSign =
          count > 0 || reactions.length
            ? {
                ...(count > 0
                  ? {
                      unseen: count,
                      latest: latest
                        ? { text: latest.text.slice(0, 40), at: clock(latest.at, timeZone) }
                        : undefined,
                    }
                  : {}),
                ...(reactions.length
                  ? {
                      hisReactions: reactions.map(
                        (item) =>
                          `${item.kind === 'like' ? '他赞了' : '他评论了'}${item.note ? `你发的「${item.note}」` : '你发的那张图'}${item.text ? `：「${item.text.slice(0, 60)}」` : ''}（${clock(item.at, timeZone)}）`,
                      ),
                    }
                  : {}),
              }
            : undefined;
        // 她贴出去的作品与"他看墙的时刻"对表：48 小时内有信息量才挂——
        // 看过是回执，没看过不催，过了窗口就让它沉底。
        const mine = this.deps.wall.latestMine();
        const hisSeenAt = this.deps.wall.hisSeenAt();
        let wallSeen: { seen: boolean; at?: string } | undefined;
        if (mine) {
          if (hisSeenAt >= mine.at) wallSeen = { seen: true, at: clock(hisSeenAt, timeZone) };
          else if (now - mine.at < 48 * 3_600_000) wallSeen = { seen: false };
        }
        if (!wallSign && !wallSeen) return {};
        return {
          ...(wallSign ? { wallSign } : {}),
          ...(wallSeen ? { wallSeen } : {}),
        };
      })(),
      ...(this.deps.world ? { world: this.deps.world.block(now, timeZone) } : {}),
      ...(headlines?.length
        ? {
            tieba: {
              note: '你刚刷到的贴吧热帖（刷到就好，想读用 tieba_read）',
              items: headlines.map((item) => ({
                from: `${item.forum}吧`,
                tid: item.tid,
                title: item.title,
              })),
            },
          }
        : {}),
    };
    return { material };
  }

  /** 身边的人（一天内）：此刻她在哪、谁在身边，他们说过什么。没看过的
   *  单列（带 id，能当来源引用），最近几句按人归堆。浮进材料就算看过——
   *  游标推进，下回不再算新的。 */
  private people(peer: string, now: number, timeZone: string) {
    const journal = this.deps.journal;
    const presence = this.deps.world?.presence(now, timeZone);
    const cursor = journal.setting<number>(`social:seen:${peer}`, 0);
    const rows = journal
      .eventsBetween(peer, ['social'], now - 24 * 3_600_000, now + 1, 60)
      .flatMap((event) => {
        const line = chatLine(event);
        return line ? [{ id: event.id, ...line }] : [];
      });
    const newest = Math.max(cursor, ...rows.filter((row) => row.dir === 'in').map((row) => row.at));
    if (newest !== cursor) journal.setSetting(`social:seen:${peer}`, newest);
    const unread = rows.filter((row) => row.dir === 'in' && row.at > cursor);
    // 最近几句按人归堆：几个人的话混在一条流水里读不出谁在跟谁说。
    const threads = new Map<string, string[]>();
    for (const row of rows.slice(-6)) {
      const lines = threads.get(row.who) ?? [];
      const at = hm(minutesOfDay(row.at, timeZone));
      lines.push(
        `${row.dir === 'in' ? row.who : '你'}：${row.text}（${at}${row.via === 'text' ? '，微信' : ''}）`,
      );
      threads.set(row.who, lines);
    }
    return {
      ...(presence
        ? {
            place: `你此刻在${PLACE_LABEL[presence.place]}`,
            near: presence.people.map((person) => person.name),
          }
        : {}),
      ...(unread.length
        ? {
            unread: unread.map(({ id, who, via, text, at }) => ({
              id,
              who,
              via: via === 'face' ? '当面' : '微信',
              text,
              at: hm(minutesOfDay(at, timeZone)),
            })),
          }
        : {}),
      recent: [...threads].map(([who, lines]) => ({ who, lines })),
    };
  }

  /** 她刚才在忙：他说话时她在上课、或正和身边的人说话——回复晚是晚在
   *  这上面，材料如实说，她不必为晚回编理由。 */
  private busyAt(peer: string, at: number | undefined, timeZone: string): string | undefined {
    if (at === undefined || !this.deps.world) return undefined;
    if (this.deps.world.inClassAt(at, timeZone))
      return '他这条消息发来时你在上课，手机静音，刚才才看到';
    const talking = this.deps.journal
      .eventsBetween(peer, ['social'], at - 10 * 60_000, at + 1, 5)
      .some((event) => chatLine(event)?.via === 'face');
    return talking ? '他发消息时你正和身边的人说话，刚才才看到手机' : undefined;
  }

  /** 没送到的气泡（unknown 挂起 + 近一小时 failed 的死件）及其原因：
   *  这是"发图失败"进入她视野的唯一通道——不写 last_error 她就只能
   *  猜，猜错就死磕同一张死图。 */
  private undelivered(peer: string): { bubble: string; status: string; reason?: string }[] {
    return this.deps.journal.unresolved(peer).map((envelope) => {
      const part = envelope.part as { type?: string; text?: string; slug?: string; path?: string };
      const bubble =
        part.type === 'text'
          ? `文字「${(part.text ?? '').slice(0, 40)}」`
          : part.type === 'sticker'
            ? `表情 ${part.slug ?? part.path ?? ''}`
            : `图片 ${part.path ?? ''}`;
      return {
        bubble,
        status: envelope.status === 'unknown' ? '结果未知（可能已发出）' : '确认失败',
        ...(envelope.lastError ? { reason: envelope.lastError } : {}),
      };
    });
  }

  /** 他的活跃时段（近两周 received 的钟点直方图）：资料不是指令，
   *  想不想在他活跃时说话仍由她定。样本太少时静默省略。 */
  private hisHours(peer: string, now: number, timeZone: string): string {
    const rows = this.deps.journal.eventsBetween(peer, ['received'], now - 14 * 86400000, now, 300);
    if (rows.length < 12) return '';
    const buckets = new Map<number, number>();
    for (const row of rows) {
      const hour = hourOf(row.created_at, timeZone);
      buckets.set(hour, (buckets.get(hour) ?? 0) + 1);
    }
    const top = [...buckets.entries()]
      .filter(([, n]) => n >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([hour]) => `${hour} 点`);
    return top.length >= 2 ? `他最近常在这些钟点说话：${top.join('、')}前后` : '';
  }

  /** 日记材料：最近一天收到的与说过的话 + 最近一篇日记。日记点落在
   *  睡眠窗内时用梦的框架（睡着时做整理）；diaryHour 被配到窗外时
   *  落回普通的独处整理——材料不宣称与钟点矛盾的身体状态。 */
  /** 现在是否睡在窗里（不眠日恒否）：日记与整理的梦框架共用同一真相。 */
  private dreamingNow(): boolean {
    const start = this.deps.sleepStart?.();
    const end = this.deps.sleepEnd?.();
    if (start === undefined || end === undefined || start === end) return false;
    const timeZone = this.deps.timeZone();
    const now = this.deps.now();
    const window = sleepWindow(dayKeyOf(now, timeZone), start, end, this.deps.sleepDelay?.() ?? 0);
    return inSleepMinutes(minutesOfDay(now, timeZone), window.startMin, window.endMin);
  }

  private diaryMaterial(peer: string): unknown {
    const journal = this.deps.journal;
    const now = this.deps.now();
    const timeZone = this.deps.timeZone();
    const day = journal.conversation(peer, 500).filter((e) => e.created_at >= now - 86400000);
    const lastDiary = journal.recentEvents(peer, ['diary'], 1);
    const recentMemories = journal
      .memories(peer)
      .filter((m) => m.status === 'active' && m.createdAt >= now - 3 * 86400000);
    const dreaming = this.dreamingNow();
    const time = dreaming
      ? `现在是${fullMoment(now, timeZone)}，夜深了，你睡着了——这是你的梦：白天的事在心里自己过一遍，像人睡着后梦回白天的对话那样。`
      : `现在是${fullMoment(now, timeZone)}，你在整理自己的一天。`;
    const opening = dreaming
      ? '这是你睡着后的梦：以第一人称回看上面的真实对话，为这一天写日记——日记是你醒来后记得的那部分梦，白天的事在梦里被重新看见、被赋予真实的心情。'
      : '以第一人称回看上面的真实对话，为这一天写日记。';
    const worldToday = this.deps.world?.diaryEvents(now, timeZone) ?? [];
    // 今天和身边的人聊了什么：朋友也是她的日子，日记里可以写他们。
    const friendChats = journal
      .eventsBetween(peer, ['social'], now - 36 * 3_600_000, now + 1, 60)
      .flatMap((event) => {
        const line = chatLine(event);
        return line
          ? [
              `${line.dir === 'out' ? `我→${line.who}` : line.who}${line.via === 'text' ? '（微信）' : '（当面）'}：${line.text}（${clock(line.at, timeZone)}）`,
            ]
          : [];
      });
    return {
      mode: 'diary',
      time,
      // 今天她的世界发生过什么（宿舍/课表/身边的人）：日记是她的，素材给足，
      // 写不写、写多少由她。
      ...(worldToday.length ? { worldToday } : {}),
      ...(friendChats.length ? { friendChats } : {}),
      day: day.map((e) => ({
        id: e.id,
        kind: e.kind,
        content: plainText(e, this.stickerNames()),
        at: e.created_at,
      })),
      lastDiary: lastDiary.map((e) => plainText(e, this.stickerNames())),
      recentMemories: recentMemories.map((m) => ({ id: m.id, content: m.content, kind: m.kind })),
      instructions:
        opening +
        '用 write_journal 工具提交：{"sections":[{"content":"一段日记正文","sources":["实际支持这一段的消息或事件 ID"],"emotion":-1到1}]}，sections 最多六段，每段写明支持它的真实来源 ID；没有值得写的就一段都不写。主观感受属于"我当时的理解"，不把对方没说过的事写成事实；只记录给出的消息，不为离线时间虚构。也可以用 remember 工具把"后来形成的认识"（kind 用 interpretation，写下来源）存进记忆；如果这段时间沉淀出了定义"你是谁"的长期认识（少而精，比如一个月也不出现几次），用 kind:"identity" 写下来——它会成为你不随时间淡去的自我，同样写下来源。只整理已发生的事，不发明新计划。写完用 action=nothing、parts 空数组收尾。',
    };
  }

  /** 整理材料：相近的记忆对交给模型归拢（夜里只理旧事，不写新事）。
   *  相似度用 bigram Jaccard——gram 集每条只算一次，不进内层循环。
   *  整理点落在睡眠窗内时用梦的框架（与 diaryMaterial 同一条件）。 */
  private tidyMaterial(peer: string): unknown {
    const journal = this.deps.journal;
    const now = this.deps.now();
    const timeZone = this.deps.timeZone();
    const actives = journal.memories(peer).filter((m) => m.status === 'active');
    const dreaming = this.dreamingNow();
    // gram 集每条只算一次，不进内层循环。
    const gramSets = actives.map((m) => grams(m.content));
    const pairs: { a: { id: string; content: string }; b: { id: string; content: string } }[] = [];
    for (let i = 0; i < actives.length && pairs.length < 60; i++)
      for (let j = i + 1; j < actives.length && pairs.length < 60; j++) {
        const a = gramSets[i]!,
          b = gramSets[j]!;
        let overlap = 0;
        for (const g of a) if (b.has(g)) overlap++;
        const union = a.size + b.size - overlap;
        if (union && overlap / union >= 0.3)
          pairs.push({
            a: { id: actives[i]!.id, content: actives[i]!.content },
            b: { id: actives[j]!.id, content: actives[j]!.content },
          });
      }
    // 话题笔记的增量：上次笔记之后的新对话。蒸馏搭整理拍的夜车，没有
    // 新对话就不给，笔记是滚动摘要不是档案。
    const previousNotes = journal.setting<string>(`notes:${peer}`, '');
    const lastSeq = journal.setting<number>(`notes:seq:${peer}`, 0);
    const fresh = journal.conversationAfter(peer, lastSeq);
    const notesTask =
      fresh.length >= 6
        ? {
            previous: previousNotes || '（还没有笔记）',
            newChats: fresh.map((e) => ({
              id: e.id,
              kind: e.kind,
              content: plainText(e, this.stickerNames()),
              at: e.created_at,
            })),
          }
        : undefined;
    return {
      mode: 'tidy',
      time: dreaming
        ? `夜深了（${fullMoment(now, timeZone)}），你睡着——这是梦的另一份工作：白天写下的记忆在梦里被轻轻翻检。下面这些是你自己的记忆条目，两两相近：可能说的是同一件事，也可能互相矛盾。`
        : `现在（${fullMoment(now, timeZone)}）整理自己的记忆。下面这些是你自己的记忆条目，两两相近：可能说的是同一件事，也可能互相矛盾。`,
      pairs,
      himModel: this.himModel(peer, now, this.deps.timeZone()) || '（你还没有写过对他的认识。）',
      sources: actives.map((m) => ({
        id: m.id,
        content: m.content,
        kind: m.kind,
        sources: m.sources,
      })),
      instructions:
        (dreaming
          ? '用 remember 工具整理（梦里的归拢：醒来时记忆比睡前整齐，是这段工作做成了）'
          : '用 remember 工具整理') +
        '：同一件事记了两遍就合并成一条更完整的（supersedes 写被合并的旧条 id，可以写两条）；互相矛盾时以有真实来源、较新的那条为准，supersedes 掉被推翻的旧条；情况真的变了就 supersede 旧条，"他变了"的感想不属于整理拍；只是措辞相近其实是两件事就跳过；拿不准就跳过。整理只用 remember 合并或修订上面出现过的旧条（supersedes 写被合并/推翻的旧条 id）——不替代任何旧条目的更新是凭空新增，不要写：只理旧事，不写新事。整理是核对与归拢，不是重新评价对方。如果记忆里沉淀出了关于"你是谁"的长期认识（最近这段经历反复指向的、打算一直带着的自我），可以用 remember 的 kind:"identity" 晋升它（写下来源，supersedes 掉被它吸收的旧条）。也可以用 update_peer_model 重写你对他此刻状态的认识：最多八条、每条一句话、每条 basis 都写上面出现过的真实 ID（消息、事件或记忆）；没有新的认识就不调用它。' +
        '资料里有 notesTask 时用 update_topic_notes 重写话题笔记：笔记是"你们最近在聊什么"的滚动摘要（正在聊的话题、刚立的梗、彼此的状态与未完的话头），六百字以内，站在她的视角、口语一点——这是她自己的备忘，不是档案；在 previous 的基础上融入 newChats 里还新鲜的内容，已经了结或过时的顺手划掉；没有值得更新的就不调用。' +
        '没有任何要做的就什么都不调用，action 用 nothing、parts 空数组。',
      ...(notesTask ? { notesTask } : {}),
    };
  }
}
