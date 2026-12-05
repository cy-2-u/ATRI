import type { Message, Model } from '../model/types.js';
import type { Journal } from '../storage/journal.js';
import type { WorldFriend, WorldSim } from './world.js';

/** 朋友的消息：室友会来找她，妈妈会唠叨，约的事会落进她的日子里。
 *  世界其余部分零 LLM（模板生成，她转述时用自己的话），只有这里走一次
 *  小调用——模板说不出一个人的口气，而「有人来找她」是她活着的证据里
 *  最硬的一条。消息是普通的 dm 事件：能被记住、写进日记、跟他分享。 */

export type Direction = 'in' | 'out';

/** 一条 dm 事件还原出来的一行聊天。 */
export interface ChatLine {
  dir: Direction;
  who: string;
  text: string;
  at: number;
}

/** dm 事件 → 聊天行；形状不对（脏数据）当没有。 */
export function chatLine(event: { content: string; created_at: number }): ChatLine | undefined {
  try {
    const parsed = JSON.parse(event.content) as Partial<ChatLine>;
    if (typeof parsed.who !== 'string' || typeof parsed.text !== 'string') return undefined;
    return {
      dir: parsed.dir === 'out' ? 'out' : 'in',
      who: parsed.who,
      text: parsed.text,
      at: event.created_at,
    };
  } catch {
    return undefined;
  }
}

/** 一天最多几条：朋友各过各的，不是轮番问候。 */
const DAILY_LIMIT = 7;
/** 统计「今天」的窗口。 */
const DAY_MS = 20 * 3_600_000;
/** 她刚回完至少隔这么久，朋友才可能回——秒回的人没有自己的生活。 */
const REPLY_DELAY_MS = 4 * 60_000;
/** 她的话这么久没人接就翻篇：已读不回，不再等。 */
const GIVE_UP_MS = 6 * 3_600_000;
/** 她发出后不久的头几拍里，每一拍回她的几率；之后随等待衰减——拖着
 *  拖着就不回了是常态，不该人人必回。 */
const REPLY_PER_BEAT = 0.25;
const REPLY_DECAY_MS = 2 * 3_600_000;
/** 一段聊天静默这么久，才算可以另起话头。 */
const THREAD_GAP_MS = 5 * 3_600_000;

export type ChatIntent = 'reply' | 'start';

/** 这一刻这个人会不会给她发消息（纯判定，随机数由调用方注入）。 */
export function inboxIntent(args: {
  last?: ChatLine;
  now: number;
  chat: WorldFriend['chat'];
  hour: number;
  random: () => number;
}): ChatIntent | undefined {
  const { last, now, chat, hour, random } = args;
  // 没人半夜找她。
  if (hour < 8) return undefined;
  if (last?.dir === 'out') {
    const waited = now - last.at;
    if (waited < REPLY_DELAY_MS || waited > GIVE_UP_MS) return undefined;
    return random() < (chat.reply ?? 0.75) * REPLY_PER_BEAT * Math.exp(-waited / REPLY_DECAY_MS)
      ? 'reply'
      : undefined;
  }
  if (last && now - last.at < THREAD_GAP_MS) return undefined;
  // 上午偏少，午后到晚上是聊天的时候。
  return random() < (chat.initiate ?? 0.05) * (hour < 11 ? 0.5 : 1) ? 'start' : undefined;
}

/** 模型给出的正文收拾成一条能发的消息：剥引号，限长；整段是旁白或干脆
 *  没说话就不发。 */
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

export class Companions {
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

  /** 会给她发消息的人（名字与人设）：她手机里的收件人名单。 */
  people(): { name: string; role: string }[] {
    return this.world.chatty().map(({ name, role }) => ({ name, role }));
  }

  /** 她看手机之前：有没有人这会儿给她发消息。一拍最多一条，生成失败
   *  就当这会儿没人找她——不值得惊动谁。只在独处的拍里调用（陪他聊天
   *  时不为别人多等一次调用）。 */
  async deliver(peer: string, now: number): Promise<void> {
    const people = this.world.chatty();
    if (!people.length) return;
    const events = this.journal.eventsBetween(peer, ['dm'], now - DAY_MS, now + 1, 100);
    const threads = new Map<string, ChatLine[]>();
    let today = 0;
    for (const event of events) {
      const line = chatLine(event);
      if (!line) continue;
      if (line.dir === 'in') today++;
      const thread = threads.get(line.who) ?? [];
      thread.push(line);
      threads.set(line.who, thread);
    }
    if (today >= DAILY_LIMIT) return;
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: this.options.timeZone(),
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(now)),
    );
    for (const person of shuffled(people, this.options.random)) {
      const thread = threads.get(person.name) ?? [];
      const last = thread.at(-1);
      const intent = inboxIntent({
        ...(last ? { last } : {}),
        now,
        chat: person.chat,
        hour,
        random: this.options.random,
      });
      if (!intent) continue;
      const text = await this.compose(person, intent, thread, now);
      if (!text) continue;
      this.journal.appendEvent(peer, null, 'dm', { dir: 'in', who: person.name, text });
      return;
    }
  }

  private async compose(
    person: WorldFriend,
    intent: ChatIntent,
    thread: ChatLine[],
    now: number,
  ): Promise<string | undefined> {
    const timeZone = this.options.timeZone();
    const moment = (at: number) =>
      new Intl.DateTimeFormat('zh-CN', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(at));
    const world = this.world.block(now, timeZone);
    const messages: Message[] = [
      {
        role: 'system',
        content: `你在给亚托莉发微信。只发一条消息：一到两句口语，像你平时发微信的样子；直接输出消息正文，不写旁白和引号。没什么值得发的就只输出一个空格。\n你是${person.name}，亚托莉的${person.role}。性格：${person.trait}。说话方式：${person.chat.style}。\n只说真实发生的事（下面列出的，或你们聊过的）；不编造重大事件，可以聊琐事、吃的、课、八卦、心情。`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          time: `现在是${new Intl.DateTimeFormat('zh-CN', {
            timeZone,
            month: 'numeric',
            day: 'numeric',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).format(new Date(now))}`,
          今天: [...world.today, ...world.arcs.map((arc) => `${arc.title}：${arc.stage}`)],
          你们的聊天: thread.slice(-12).map((item) => ({
            who: item.dir === 'in' ? person.name : '亚托莉',
            text: item.text,
            at: moment(item.at),
          })),
          要做的:
            intent === 'reply'
              ? '回她最后一条'
              : '主动找她说点什么：接今天的事、问她点什么、约她都行；实在没有就别发',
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
