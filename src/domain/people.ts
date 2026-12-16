import type { Message, Model } from '../model/types.js';
import type { Journal } from '../storage/journal.js';
import { PLACE_LABEL, type WorldFriend, type WorldSim } from './world.js';
import { hourOf, localMidnightOf, zoneFormat } from './rhythm.js';

/** 她身边的人：室友在宿舍、同学在课上、爸妈在家里。她们会跟她说话，她
 *  也会找她们——在身边就是当面说（同一拍里一来一回），不在身边才是发
 *  微信（对方有自己的事，隔几拍才可能回）。世界其余部分零 LLM，只有这里
 *  走小调用——模板说不出一个人的口气，而「有人在她身边」是她活着的证据
 *  里最硬的一条。事件是普通的 social 事件：能被记住、写进日记、跟他分享。 */

export type Via = 'face' | 'text';
export type Direction = 'in' | 'out';

/** 一条 social 事件还原出来的一句话。 */
export interface ChatLine {
  dir: Direction;
  who: string;
  text: string;
  via: Via;
  at: number;
}

/** social 事件 → 一句话；形状不对（脏数据）当没有。 */
export function chatLine(event: { content: string; created_at: number }): ChatLine | undefined {
  try {
    const parsed = JSON.parse(event.content) as Partial<ChatLine>;
    if (typeof parsed.who !== 'string' || typeof parsed.text !== 'string') return undefined;
    return {
      dir: parsed.dir === 'out' ? 'out' : 'in',
      who: parsed.who,
      text: parsed.text,
      via: parsed.via === 'face' ? 'face' : 'text',
      at: event.created_at,
    };
  } catch {
    return undefined;
  }
}

/** 一天最多几条：朋友各过各的，不是轮番问候。 */
const DAILY_LIMIT = 8;
/** 聊天线的回溯窗口；「今天」的额度另按本地日历日算。 */
const DAY_MS = 20 * 3_600_000;
/** 她发出去的微信，至少隔这么久对方才可能回——秒回的人没有自己的生活。 */
const REPLY_DELAY_MS = 4 * 60_000;
/** 她的微信这么久没人接就翻篇：已读不回，不再等。 */
const GIVE_UP_MS = 6 * 3_600_000;
/** 她发出后不久的头几拍里，每一拍回她的几率；之后随等待衰减——拖着
 *  拖着就不回了是常态，不该人人必回。 */
const REPLY_PER_BEAT = 0.25;
const REPLY_DECAY_MS = 2 * 3_600_000;
/** 一段聊天静默这么久，才算可以另起话头：当面聊得勤，微信隔得久。 */
const FACE_GAP_MS = 2 * 3_600_000;
const THREAD_GAP_MS = 5 * 3_600_000;
/** 人在身边比在手机里爱开口。 */
const FACE_EAGER = 3;

export type ChatIntent = 'reply' | 'start';

/** 这一刻这个人会不会开口（纯判定，随机数由调用方注入）。 */
export function speakIntent(args: {
  near: boolean;
  last?: ChatLine;
  now: number;
  chat: WorldFriend['chat'];
  hour: number;
  random: () => number;
}): ChatIntent | undefined {
  const { near, last, now, chat, hour, random } = args;
  // 没人半夜找她。
  if (hour < 8) return undefined;
  if (last?.dir === 'out' && last.via === 'text') {
    const waited = now - last.at;
    if (waited < REPLY_DELAY_MS || waited > GIVE_UP_MS) return undefined;
    return random() < (chat.reply ?? 0.75) * REPLY_PER_BEAT * Math.exp(-waited / REPLY_DECAY_MS)
      ? 'reply'
      : undefined;
  }
  // 当面说过的话当场就回过了（或没接）：没有待回的信，只看话头还热不热。
  if (last && now - last.at < (near ? FACE_GAP_MS : THREAD_GAP_MS)) return undefined;
  if (near) return random() < (chat.initiate ?? 0.05) * FACE_EAGER ? 'start' : undefined;
  // 上午偏少，午后到晚上是聊天的时候。
  return random() < (chat.initiate ?? 0.05) * (hour < 11 ? 0.5 : 1) ? 'start' : undefined;
}

/** 她在忙，他的消息要等一会儿才被看到：上课时手机搁在抽屉里（半分钟到
 *  两分半），和身边的人说话时不盯着屏幕（二十秒到一分半）。已经在聊了
 *  就不挡——人在课堂里也会低头回两句。 */
export function busyDelay(args: {
  inClass: boolean;
  talking: boolean;
  engaged: boolean;
  random: () => number;
}): number {
  if (args.engaged) return 0;
  const { random } = args;
  if (args.inClass) return Math.round(30_000 + random() * 120_000);
  if (args.talking) return Math.round(20_000 + random() * 70_000);
  return 0;
}

/** 模型给出的正文收拾成一句能说的话：剥引号，限长；整段是旁白或干脆
 *  没说话就不算。 */
export function cleanMessage(raw: string): string | undefined {
  const body = raw
    .trim()
    .replace(/^[「“"']+|[」”"']+$/g, '')
    .replace(/\s*\n+\s*/g, '\n')
    .trim();
  if (!body || /^（[^）]*）$/.test(body)) return undefined;
  return body.slice(0, 300);
}

const shuffled = <T>(items: T[], random: () => number): T[] => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

export class People {
  constructor(
    private readonly journal: Journal,
    private readonly world: WorldSim,
    private readonly model: Model,
    private readonly options: {
      now(): number;
      timeZone(): string;
      random(): number;
    },
  ) {}

  /** 会跟她说话的人（名字与身份）。 */
  people(): { name: string; role: string }[] {
    return this.world.chatty().map(({ name, role }) => ({ name, role }));
  }

  knows(name: string): boolean {
    return this.world.chatty().some((person) => person.name === name);
  }

  /** 近一段日子里每个人跟她说过的线。 */
  private threads(peer: string, now: number, since?: number): Map<string, ChatLine[]> {
    const threads = new Map<string, ChatLine[]>();
    const from = since === undefined ? now - DAY_MS : Math.min(now - DAY_MS, since);
    for (const event of this.journal.eventsBetween(peer, ['social'], from, now + 1, 100)) {
      const line = chatLine(event);
      if (!line) continue;
      const thread = threads.get(line.who) ?? [];
      thread.push(line);
      threads.set(line.who, thread);
    }
    return threads;
  }

  /** 她看手机之前：有没有人这会儿跟她说话。一拍最多一个开口，生成失败
   *  就当这会儿没人找她——不值得惊动谁。只在独处的拍里调用（陪他聊天
   *  时不为别人多等一次调用）。 */
  async deliver(peer: string, now: number): Promise<void> {
    const { place, people } = this.world.presence(now, this.options.timeZone());
    const chatty = this.world.chatty();
    if (!chatty.length) return;
    const dayStart = localMidnightOf(now, this.options.timeZone());
    const threads = this.threads(peer, now, dayStart);
    let today = 0;
    for (const thread of threads.values())
      for (const line of thread) if (line.dir === 'in' && line.at >= dayStart) today++;
    if (today >= DAILY_LIMIT) return;
    const hour = hourOf(now, this.options.timeZone());
    for (const person of shuffled(chatty, this.options.random)) {
      const thread = threads.get(person.name) ?? [];
      const last = thread.at(-1);
      const near = people.some((who) => who.name === person.name);
      const intent = speakIntent({
        near,
        ...(last ? { last } : {}),
        now,
        chat: person.chat,
        hour,
        random: this.options.random,
      });
      if (!intent) continue;
      const via: Via = near ? 'face' : 'text';
      const text = await this.compose(person, via, thread, now, PLACE_LABEL[place], intent, last);
      if (!text) continue;
      this.journal.appendEvent(peer, null, 'social', { dir: 'in', who: person.name, text, via });
      return;
    }
  }

  /** 她开口。在身边的当场听到回话（同一拍里一来一回，一次小调用；对方
   *  也可以不接话）；不在身边的发微信，对方有自己的事，隔几拍才可能回。 */
  async talk(
    peer: string,
    turnId: string,
    who: string,
    said: string,
  ): Promise<{ via: Via; reply?: string }> {
    const now = this.options.now();
    const { place, people } = this.world.presence(now, this.options.timeZone());
    const person = this.world.chatty().find((item) => item.name === who)!;
    const via: Via = people.some((item) => item.name === who) ? 'face' : 'text';
    this.journal.appendEvent(peer, turnId, 'social', { dir: 'out', who, text: said, via });
    if (via === 'text') return { via };
    const thread = [...(this.threads(peer, now).get(who) ?? [])];
    const reply = await this.compose(
      person,
      via,
      thread,
      now,
      PLACE_LABEL[place],
      'reply',
      thread.at(-1),
    );
    if (reply)
      this.journal.appendEvent(peer, turnId, 'social', { dir: 'in', who, text: reply, via });
    return { via, ...(reply ? { reply } : {}) };
  }

  private async compose(
    person: WorldFriend,
    via: Via,
    thread: ChatLine[],
    now: number,
    place: string,
    intent: ChatIntent,
    heard?: ChatLine,
  ): Promise<string | undefined> {
    const timeZone = this.options.timeZone();
    const moment = (at: number) =>
      zoneFormat('zh-CN', timeZone, {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(at);
    const world = this.world.block(now, timeZone);
    const channel =
      via === 'face'
        ? `你和亚托莉此刻都在${place}，当着面说话。只说你开口的这一句：一两句口语，像平时当面说话那样；直接输出说的话，不写旁白、动作和引号。没什么可说的就只输出一个空格。`
        : '你在给亚托莉发微信。只发一条消息：一到两句口语，像你平时发微信的样子；直接输出消息正文，不写旁白和引号。没什么值得发的就只输出一个空格。';
    const messages: Message[] = [
      {
        role: 'system',
        content: `${channel}\n你是${person.name}，亚托莉的${person.role}。性格：${person.trait}。说话方式：${person.chat.style}。\n只说真实发生的事（下面列出的，或你们聊过的）；不编造重大事件，可以聊琐事、吃的、课、八卦、心情。`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          时间: zoneFormat('zh-CN', timeZone, {
            month: 'numeric',
            day: 'numeric',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).format(now),
          今天: [...world.today, ...world.arcs.map((arc) => `${arc.title}：${arc.stage}`)],
          你们的聊天: thread.slice(-12).map((item) => ({
            who: item.dir === 'in' ? person.name : '亚托莉',
            text: item.text,
            at: moment(item.at),
          })),
          要做的:
            intent === 'reply'
              ? `回应亚托莉刚才${via === 'face' ? '当面' : '在微信里'}说的这句：「${heard?.text ?? ''}」`
              : via === 'face'
                ? `当着面找她说点什么：接今天的事、问她点什么、约她出去都行；实在没有就别开口`
                : '给她发微信说点什么：接今天的事、问她点什么、约她都行；实在没有就别发',
        }),
      },
    ];
    try {
      const completion = await this.model.complete(messages, [], {
        deadlineAt: this.options.now() + 25_000,
      });
      return cleanMessage(completion.message.content);
    } catch {
      return undefined;
    }
  }
}
