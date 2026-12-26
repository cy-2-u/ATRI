import type { Journal } from '../storage/journal.js';
import { chatLine } from './people.js';
import { Recollection, type PeerBelief } from './memory.js';
import { REPLY_PER_DAY, type TiebaNotice } from '../tieba.js';
import { dayKeyOf, hourOf } from './rhythm.js';
import type { ToolHandler } from './mind.js';
import { SandboxLimitError, type Sandbox } from '../sandbox.js';
import { sniffMediaMime } from '../wechat/media.js';
import type { WebTools } from '../web.js';
import type { ImagePainter } from '../image.js';
import type { Wall, WallNote } from '../wall.js';
import type { Stickers } from '../stickers.js';

/** 递到她眼前的图最大这么多：请求体扛不住更大的。 */
const SIGHT_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

/** 她有眼睛时把工作目录里的一张图递到她眼前；没有眼睛、不是图、太大都如实说
 *  ——她画了什么、存了什么，得亲眼看得见才算她的东西。 */
async function look(
  sandbox: Sandbox,
  path: string,
  note: string,
  vision: boolean,
): Promise<Record<string, unknown>> {
  let file: { bytes: Buffer; path: string };
  try {
    file = await sandbox.readFile(path, SIGHT_MAX_BYTES);
  } catch (error) {
    // 图是在的，只是太大：如实说，不当成读失败。
    if (!(error instanceof SandboxLimitError)) throw error;
    return { path, note: '这张图太大了，看不了画面（上限 2 MB）' };
  }
  const sniffed = sniffMediaMime(file.bytes);
  const mime = sniffed?.startsWith('image/') ? sniffed : undefined;
  const facts = { path: file.path, ...(mime ? { mime } : {}), bytes: file.bytes.length };
  if (!mime) return { ...facts, note: '这个文件不是图片' };
  if (!vision) return { ...facts, note: '这是一张图片：你现在看不到画面，只知道它的大小' };
  return {
    ...facts,
    sights: [{ dataUri: `data:${mime};base64,${file.bytes.toString('base64')}`, note }],
  };
}

/** 画好的字节直接递到她眼前（不用再读一遍盘）；太大、她没眼睛就不递。 */
function seePainted(bytes: Buffer, mime: string, vision: boolean): Record<string, unknown> {
  if (!vision) return { note: '画好了，但你现在看不到画面' };
  if (bytes.length > SIGHT_MAX_BYTES) return { note: '画好了，但这张太大了，你看不了画面' };
  return {
    sights: [{ dataUri: `data:${mime};base64,${bytes.toString('base64')}`, note: '你刚画的那张' }],
  };
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} 必须是非空文本`);
  return value;
}

function ids(value: unknown): string[] {
  // 格式层容错：单个字符串自动包成单元素数组、数字/布尔 id 转字符串——
  // 无歧义的死错误代码修比整轮重试便宜；真数组混对象等垃圾仍打回。
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    value = [value];
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string') || value.length > 30)
    throw new TypeError('sources 需要最多三十项的来源 ID 数组');
  return [...new Set(value as string[])];
}

/** 她今天（自己的日历日）在贴吧已经回成的帖数：记的是回帖时刻，过完
 *  今天的那一夜自然清零。旧值容错——存过单个数字的当没有。 */
function repliesPosted(journal: Journal, now: number, zone: string): number[] {
  const stored = journal.setting<unknown>('tieba:replied-at', []);
  const today = dayKeyOf(now, zone);
  return (Array.isArray(stored) ? stored : []).flatMap((at) =>
    typeof at === 'number' && dayKeyOf(at, zone) === today ? [at] : [],
  );
}

/** 聊天/心跳工具集（记忆）+ 手（沙箱）+ 眼（联网）+ 画笔 + 日记。
 *  全部工具注册进同一个 Mind，按 turn.kind 的工具集决定本轮谁可用。
 *  timezone 现读：管理面改时区即时生效，不需要重启进程。 */
export function lifeTools(
  journal: Journal,
  deps: {
    sandbox?: Sandbox;
    web?: WebTools;
    image?: ImagePainter;
    wall?: Wall;
    stickers?: Stickers;
    timezone?: () => string;
    /** 她的眼睛（渠道支持图片输入）：开着，画完的图与打开的图片她才看得见。 */
    vision?: () => boolean;
    /** 她的世界（贴吧）：凭 BDUSS 即可逛，像人一样随时用；公开回帖受
     *  平台的防沉迷管着（一天两条）。 */
    tiebaReply?: {
      browse(forum: string): Promise<{
        forum: string;
        threads: { tid: string; title: string; excerpt: string; author: string; replies: number }[];
      }>;
      reply(
        forum: string,
        tid: string,
        content: string,
        pid?: string,
      ): Promise<{ fallback?: string }>;
      read(tid: string): Promise<{ pid: string; floor: number; author: string; content: string }[]>;
      sign(forum: string): Promise<{ count: number }>;
      like(tid: string, pid?: string): Promise<void>;
      /** 打开贴吧就弹的通知（攒下的赞与回复）：拉不到或没有新货回 undefined，
       *  不挡她逛吧。 */
      notices?(): Promise<TiebaNotice[] | undefined>;
    };
    /** 短信（timelynotify 推送）：她换一扇门敲他。未配置时工具报人话。 */
    notify?: {
      configured(): boolean;
      push(text: string, signal?: AbortSignal): Promise<void>;
    };
    /** 她身边的人（室友、同学、家人）：say 的对象与回话。 */
    people?: {
      people(): { name: string; role: string }[];
      knows(name: string): boolean;
      talk(
        peer: string,
        turnId: string,
        who: string,
        text: string,
      ): Promise<{ via: 'face' | 'text'; reply?: string }>;
    };
  },
  /** 时钟：短信的深夜判定读它（测试注入假钟）。 */
  now: () => number = Date.now,
): ToolHandler[] {
  const recollection = new Recollection(journal);
  const herZone = (): string => deps.timezone?.() ?? 'Asia/Shanghai';
  // 她的眼睛：渠道支持图片输入才开着——画完的图、打开的图片才进她的视野。
  const canSee = (): boolean => deps.vision?.() === true;
  const tools: ToolHandler[] = [
    {
      definition: {
        name: 'search_memory',
        description:
          '按主题回想记忆或翻自己写过的日记（kind:"diary"）；模糊记忆只返回要旨，精确原文需查历史。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            kind: { type: 'string', enum: ['memory', 'diary'] },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        if (args.kind === 'diary')
          return recollection.diaryRecall(turn.peer, text(args.query, 'query')).map((hit) => ({
            id: hit.id,
            text: hit.text,
            certainty: hit.detail >= 0.75 ? 'clear' : 'gist',
            kind: 'diary',
            at: hit.at,
          }));
        return recollection.recall(turn.peer, text(args.query, 'query')).map((hit) => ({
          id: hit.memory.id,
          text: hit.text,
          certainty: hit.memory.detail >= 0.75 ? 'clear' : 'gist',
          kind: hit.memory.kind,
          sources: hit.memory.sources,
        }));
      },
    },
    {
      definition: {
        name: 'read_history',
        description:
          '查阅聊天记录：给 ids 就精确取回那几条（记忆 sources 里的原文用它核对），不给则返回最近若干条。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50 },
            ids: { type: 'array', items: { type: 'string' }, maxItems: 8 },
          },
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        const render = (row: { id: string; kind: string; content: string; created_at: number }) => {
          // 身边的人的话不是「他/你」二分的对话：带名字原样给回。
          const line = row.kind === 'social' ? chatLine(row) : undefined;
          if (line)
            return {
              id: row.id,
              who: line.dir === 'out' ? `你→${line.who}` : line.who,
              text: line.text,
              at: row.created_at,
            };
          let text = row.content;
          try {
            const part = JSON.parse(row.content) as {
              type?: string;
              text?: string;
              content?: string;
            };
            if (part?.type === 'sticker') text = '[发了个表情]';
            else if (part?.type === 'image') text = '[发了张图片]';
            else if (typeof part?.text === 'string') text = part.text;
            else if (typeof part?.content === 'string') text = part.content;
          } catch {
            /* 纯文本 */
          }
          return {
            id: row.id,
            who: row.kind === 'received' ? '他' : '你',
            text,
            at: row.created_at,
          };
        };
        if (Array.isArray(args.ids)) {
          const wanted = args.ids.filter((id): id is string => typeof id === 'string').slice(0, 8);
          if (wanted.length) return journal.eventsByIds(turn.peer, wanted).map(render);
        }
        const limit = args.limit === undefined ? 20 : args.limit;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50)
          throw new TypeError('limit 必须在 1–50 之间');
        return journal.conversation(turn.peer, limit).map(render);
      },
    },
    {
      definition: {
        name: 'remember',
        description:
          '从真实来源记住事实或自己的理解。相近不等于重复；更正旧事实必须显式给 supersedes。identity（我是谁的长期认识）只在夜里可用。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            gist: { type: 'string' },
            kind: { type: 'string', enum: ['stated', 'interpretation', 'identity'] },
            sources: { type: 'array', items: { type: 'string' } },
            importance: { type: 'number', minimum: 0, maximum: 1 },
            emotion: { type: 'number', minimum: -1, maximum: 1 },
            supersedes: { type: 'array', items: { type: 'string' } },
          },
          required: ['content', 'gist', 'kind', 'sources'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        if (args.kind !== 'stated' && args.kind !== 'interpretation' && args.kind !== 'identity')
          throw new TypeError('kind 无效');
        if (args.kind === 'identity' && turn.kind !== 'diary' && turn.kind !== 'tidy')
          throw new TypeError('对自己的认识只在夜里的日记拍和整理拍写');
        const memory = recollection.remember(turn.peer, {
          content: text(args.content, 'content'),
          gist: text(args.gist, 'gist'),
          kind: args.kind,
          sources: ids(args.sources),
          importance: args.importance === undefined ? 0.5 : Number(args.importance),
          emotion: args.emotion === undefined ? 0 : Number(args.emotion),
          supersedes: args.supersedes === undefined ? [] : ids(args.supersedes),
        });
        return { id: memory.id, status: memory.status };
      },
      mutates: true,
    },
    {
      definition: {
        name: 'update_peer_model',
        description:
          '整批重写你此刻对"他"的认识（最多八条，每句一条，basis 写真实依据的消息／事件／记忆 ID）。',
        parameters: {
          type: 'object',
          properties: {
            beliefs: {
              type: 'array',
              maxItems: 8,
              items: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  basis: { type: 'array', items: { type: 'string' } },
                },
                required: ['text', 'basis'],
                additionalProperties: false,
              },
            },
          },
          required: ['beliefs'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        if (turn.kind !== 'tidy') throw new TypeError('心智模型只在夜里的整理拍修订');
        if (!Array.isArray(args.beliefs)) throw new TypeError('beliefs 必须是数组');
        const beliefs: PeerBelief[] = [];
        for (const raw of args.beliefs.slice(0, 8)) {
          if (!raw || typeof raw !== 'object') throw new TypeError('信念必须是对象');
          const item = raw as { text?: unknown; basis?: unknown };
          const content = text(item.text, 'text').slice(0, 160);
          // 校验松绑（用户裁决 2026-11-26）：依据存在性门槛摘除——失效引用
          // 静默跳过（filter 剔除）后照存，不炸整轮整理拍。
          const basis = ids(item.basis).filter((id) => journal.supports(turn.peer, [id]) === 1);
          beliefs.push({ text: content, basis: [...new Set(basis)] });
        }
        const model = { beliefs, updatedAt: Date.now() };
        journal.savePeerModel(turn.peer, model);
        return { beliefs: beliefs.length };
      },
      mutates: true,
    },
    {
      definition: {
        name: 'update_topic_notes',
        description:
          '重写"你们最近在聊什么"的话题笔记（滚动摘要，六百字内）。只在夜里整理时可用；资料里有 notesTask 才值得调用。',
        parameters: {
          type: 'object',
          properties: { content: { type: 'string' } },
          required: ['content'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        if (turn.kind !== 'tidy') throw new TypeError('话题笔记只在夜里的整理拍重写');
        const content = text(args.content, 'content');
        if (content.length > 600) throw new TypeError('笔记太长了，六百字以内');
        const lastSeq = journal.setting<number>(`notes:seq:${turn.peer}`, 0);
        // 游标取增量材料的末条；没给 notesTask 时（无新对话）只允许改写文本。
        const fresh = journal.conversationAfter(turn.peer, lastSeq);
        if (fresh.length >= 6)
          journal.setSetting(`notes:seq:${turn.peer}`, fresh[fresh.length - 1]!.seq);
        journal.setSetting(`notes:${turn.peer}`, content.trim());
        return { saved: true };
      },
      mutates: true,
    },
    {
      definition: {
        name: 'write_journal',
        description: '把日记段落提交进你的日记；每段都必须有真实来源。只在夜里写日记时使用。',
        parameters: {
          type: 'object',
          properties: {
            sections: {
              type: 'array',
              maxItems: 6,
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string' },
                  sources: { type: 'array', items: { type: 'string' } },
                  emotion: { type: 'number', minimum: -1, maximum: 1 },
                },
                required: ['content', 'sources'],
                additionalProperties: false,
              },
            },
          },
          required: ['sections'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        if (turn.kind !== 'diary') throw new TypeError('日记只在夜里的日记拍写');
        if (!Array.isArray(args.sections)) throw new TypeError('sections 必须是数组');
        const sections = args.sections.slice(0, 6);
        const written: { id: string; emotion: number }[] = [];
        for (const section of sections) {
          if (!section || typeof section !== 'object') throw new TypeError('日记段必须是对象');
          const item = section as { content?: unknown; sources?: unknown; emotion?: unknown };
          const content = text(item.content, 'content').slice(0, 2000);
          // 校验松绑（用户裁决 2026-11-26）：日记来源门槛摘除——她写的日记
          // 不因引用问题被拒；sources 留档不校验。情绪轴超界 clamp（主观权重非诚实凭据）。
          const emotionRaw = item.emotion === undefined ? 0 : Number(item.emotion);
          const emotion = Number.isFinite(emotionRaw) ? Math.max(-1, Math.min(1, emotionRaw)) : 0;
          const id = journal.appendEvent(turn.peer, turn.id, 'diary', { content, emotion });
          written.push({ id, emotion });
        }
        return { written };
      },
      mutates: true,
    },
  ];
  if (deps.tiebaReply) {
    const tieba = deps.tiebaReply;
    // 五个贴吧工具共用「拉通知 + 主请求并发」：拉不到不挡她逛吧。
    const withNotices = async <T extends Record<string, unknown>>(
      primary: Promise<T>,
    ): Promise<T & { notices?: TiebaNotice[] }> => {
      const [notices, result] = await Promise.all([
        tieba.notices?.().catch(() => undefined),
        primary,
      ]);
      return { ...result, ...(notices?.length ? { notices } : {}) };
    };
    tools.push(
      {
        definition: {
          name: 'tieba_browse',
          description: '看看某个贴吧现在有什么帖子（吧名随意）；看上哪个用 tieba_read 读完。',
          parameters: {
            type: 'object',
            properties: {
              forum: { type: 'string', description: '吧名（如「大肥鱼」）' },
            },
            required: ['forum'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const forum = text(args.forum, 'forum');
          // 打开贴吧即拉通知（攒下的赞与回复）：与主请求并发，不拖慢这一下。
          return withNotices(tieba.browse(forum).then(({ threads }) => ({ forum, threads })));
        },
        mutates: false,
      },
      {
        definition: {
          name: 'tieba_read',
          description: '读完一个贴吧帖子（回帖前必读），返回各楼层的 ID／作者／正文。',
          parameters: {
            type: 'object',
            properties: {
              tid: {
                type: 'string',
                description: '帖子 ID（tieba_browse 的 threads[].tid）',
              },
            },
            required: ['tid'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const tid = text(args.tid, 'tid');
          return withNotices(tieba.read(tid).then((floors) => ({ tid, floors })));
        },
        mutates: false,
      },
      {
        definition: {
          name: 'tieba_reply',
          description:
            '在贴吧帖子下面回帖——公开的真实社区，每次发言都有真人看到，想清楚了再回，先用 tieba_read 读过。贴吧有防沉迷：平台一天只放两条发言，过了午夜刷新；回执里的 left 是今天还能回几条。可以带 pid 回应某一楼；被要求验证码时今天就算了。',
          parameters: {
            type: 'object',
            properties: {
              forum: {
                type: 'string',
                description: '帖子所在的吧名（tieba_browse 里带）',
              },
              tid: { type: 'string', description: '帖子 ID（tieba_browse 的 threads[].tid）' },
              content: { type: 'string', description: '回复内容，200 字以内' },
              pid: {
                type: 'string',
                description:
                  '要回复的楼层 ID（tieba_read 的 floors[].pid）——回应某一楼时填，缺省回主楼',
              },
            },
            required: ['forum', 'tid', 'content'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const forum = text(args.forum, 'forum');
          const tid = text(args.tid, 'tid');
          const content = text(args.content, 'content').slice(0, 200);
          const pid = args.pid ? text(args.pid, 'pid') : undefined;
          // 贴吧的防沉迷：平台一天只放两条公开发言，按她的日历日刷新——现实
          // 里新号就是这样，提示词里也这么告诉她。只有回成了才占额度：被拒
          // 的尝试自有它的报错，不该再扣她一条。
          const posted = repliesPosted(journal, now(), herZone());
          if (posted.length >= REPLY_PER_DAY)
            throw new TypeError('今天贴吧的发言额度用完了——平台的防沉迷，一天两条，过了今晚就刷新');
          // 回执带上吧名与原话：当拍的她和以后翻经历的她都知道自己回的是哪、回了什么。
          const result = await withNotices(
            tieba.reply(forum, tid, content, pid).then((reply) => ({ reply })),
          );
          journal.setSetting('tieba:replied-at', [...posted, now()]);
          // 降级（楼太深回成了主楼）要如实进回执：她得知道自己回应的实际落点
          const { reply, ...rest } = result;
          return {
            replied: true,
            forum,
            content,
            left: REPLY_PER_DAY - 1 - posted.length,
            ...(reply.fallback ? { note: reply.fallback } : {}),
            ...rest,
          };
        },
        mutates: true,
      },
      {
        definition: {
          name: 'tieba_sign',
          description: '在贴吧的吧里签到——吧民的日常仪式，一天只能签一次，重复签会被贴吧拒。',
          parameters: {
            type: 'object',
            properties: {
              forum: { type: 'string', description: '吧名' },
            },
            required: ['forum'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const forum = text(args.forum, 'forum');
          return withNotices(
            tieba.sign(forum).then(({ count }) => ({ signed: true, forum, count })),
          );
        },
        mutates: true,
      },
      {
        definition: {
          name: 'tieba_like',
          description: '给贴吧里读过的一个帖子或某一楼点赞——轻轻表达「这个有意思」，比回帖门槛低。',
          parameters: {
            type: 'object',
            properties: {
              tid: { type: 'string', description: '帖子 ID' },
              pid: {
                type: 'string',
                description: '楼层 ID（tieba_read 的 floors[].pid）——给某一楼点赞时填，缺省赞整帖',
              },
            },
            required: ['tid'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const tid = text(args.tid, 'tid');
          const pid = args.pid ? text(args.pid, 'pid') : undefined;
          // 点赞接口在部分贴吧风控下会连续报 300000：熔断 6 小时，别让模型
          // 每拍都撞同一个坏接口刷失败经历。
          const cooldownUntil = Number(journal.setting<number>('tieba:like-cooldown', 0));
          if (cooldownUntil > now())
            return { liked: false, silent: true, note: '贴吧点赞接口这阵子不稳，先不点了' };
          try {
            await tieba.like(tid, pid);
          } catch (error) {
            journal.setSetting('tieba:like-cooldown', now() + 6 * 3_600_000);
            return {
              liked: false,
              note: `点赞暂时没成功（${error instanceof Error ? error.message.slice(0, 60) : '平台拒绝了'}），今天先别反复点`,
            };
          }
          journal.setSetting('tieba:like-cooldown', 0);
          return withNotices(Promise.resolve({ liked: true }));
        },
        mutates: true,
      },
    );
  }
  // 短信是撒手锏：微信发不出去（他不开口她这边送不到），或者她气得不想
  // 在微信里好好说——敲他一下。会响铃，所以深夜不发；发不发、发几条是她
  // 自己的事（这条路没有风控也不要钱），不设限频。
  tools.push({
    definition: {
      name: 'send_sms',
      description:
        '给他发一条短信（手机通知，会响铃）：微信发不出去，或者你气得不想在微信里好好说的时候用——短，狠一点也行，一句话。23:00–08:00 深夜硬禁会报错，别在夜里调。',
      parameters: {
        type: 'object',
        properties: { content: { type: 'string', description: '短信内容，一句话' } },
        required: ['content'],
        additionalProperties: false,
      },
    },
    async execute(args, options, _turn) {
      const content = text(args.content, 'content');
      if (content.length > 100) throw new TypeError('短信太长了：一句话，几十个字以内');
      if (!deps.notify?.configured()) throw new TypeError('你发不出短信：这条路没通');
      const hour = hourOf(now(), herZone());
      if (hour >= 23 || hour < 8) throw new TypeError('这么晚发短信会把他吵醒：想说的留到早上');
      await deps.notify.push(content, options.signal);
      return { ok: true, text: content };
    },
    mutates: true,
  });
  // 跟身边的人说话：在身边（资料 people 里列着的）就是当面说，对方当场
  // 回她；不在身边才是发微信，对方有自己的事，隔几拍才可能回（People）。
  const people = deps.people;
  const folks = people?.people();
  if (people && folks?.length)
    tools.push({
      definition: {
        name: 'say',
        description:
          '跟身边的人说句话（室友、同学、家人）。此刻在你身边的就是当面说，对方会回你；不在身边的是发微信，对方有自己的事，不一定马上回。想接着聊就再说一次。',
        parameters: {
          type: 'object',
          properties: {
            who: { type: 'string', enum: folks.map((person) => person.name) },
            text: { type: 'string', description: '你说的话，一两句' },
          },
          required: ['who', 'text'],
          additionalProperties: false,
        },
      },
      async execute(args, _options, turn) {
        const who = text(args.who, 'who');
        if (!people.knows(who)) throw new TypeError('你不认识这个人：名字从资料 people 里照抄');
        const content = text(args.text, 'text').slice(0, 300);
        const spoken = await people.talk(turn.peer, turn.id, who, content);
        if (spoken.via === 'text')
          return {
            via: 'text',
            to: who,
            text: content,
            note: '微信发出去了，对方有自己的事，有空才回',
          };
        return spoken.reply
          ? { via: 'face', to: who, text: content, reply: spoken.reply }
          : { via: 'face', to: who, text: content, silent: true, note: `${who}没接话` };
      },
      mutates: true,
    });
  if (deps.sandbox) {
    const sandbox = deps.sandbox;
    tools.push(
      {
        definition: {
          name: 'run_command',
          description:
            '在你的电脑上真实运行一条 shell 命令（落在你的工作目录里，一条最多跑十分钟）。做东西、跑脚本、处理文件都靠它。',
          parameters: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
            additionalProperties: false,
          },
        },
        async execute(args, options) {
          const command = text(args.command, 'command');
          // 回执带上她敲的命令：回看经历时她得知道自己跑的是哪一条；没跑成
          // 也带着——是哪一条没成，比「没跑成」本身有用。
          const result = await sandbox.run(command, options.signal).catch((error: unknown) => {
            throw new Error(
              `跑不了 \`${command.slice(0, 120)}\`：${error instanceof Error ? error.message : String(error)}`,
            );
          });
          return { command: command.slice(0, 200), ...result };
        },
        mutates: true,
      },
      {
        definition: {
          name: 'write_file',
          description:
            '在工作目录里写一个文本文件（直接落盘、不经过 shell，写笔记/草稿/脚本优先用它而不是 echo 重定向）。append=true 时追加到文件末尾，适合往日记或清单里添一行。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
              append: { type: 'boolean', description: 'true 追加到末尾；缺省覆盖写入' },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          return sandbox.write(
            text(args.path, 'path'),
            typeof args.content === 'string' ? args.content : '',
            args.append === true,
          );
        },
        mutates: true,
      },
      {
        definition: {
          name: 'read_file',
          description:
            '读工作目录里的一个文件：文本读出内容；图片（png/jpg/gif/webp）你会亲眼看到画面——想看自己画过什么、脚本画出了什么，打开它。',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          const path = text(args.path, 'path');
          return IMAGE_FILE.test(path) ? look(sandbox, path, path, canSee()) : sandbox.read(path);
        },
      },
      {
        definition: {
          name: 'list_files',
          description: '列出工作目录（或子目录）里的文件。',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            additionalProperties: false,
          },
        },
        async execute(args) {
          return sandbox.list(typeof args.path === 'string' && args.path ? args.path : '.');
        },
      },
      {
        definition: {
          name: 'delete_file',
          description: '删除工作目录里的文件或空目录；recursive 为 true 时递归删除目录。',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, recursive: { type: 'boolean' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
        async execute(args) {
          return sandbox.delete(text(args.path, 'path'), args.recursive === true);
        },
        mutates: true,
      },
    );
  }
  if (deps.web) {
    const web = deps.web;
    tools.push(
      {
        definition: {
          name: 'web_search',
          description: '联网搜索新闻、天气与时效事实；结果带真实链接。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              freshness: { type: 'string', enum: ['d', 'w', 'm', 'y'] },
            },
            required: ['query'],
            additionalProperties: false,
          },
        },
        async execute(args, options) {
          const results = await web.search(
            text(args.query, 'query'),
            typeof args.freshness === 'string' ? args.freshness : undefined,
            options.signal,
          );
          return { results };
        },
      },
      {
        definition: {
          name: 'open_page',
          description: '读取一个公开网页的正文。',
          parameters: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
            additionalProperties: false,
          },
        },
        async execute(args, options) {
          return web.open(text(args.url, 'url'), options.signal);
        },
      },
    );
  }
  // 画笔需要手：画好的图是沙箱里的真实文件，没有落盘处就没有"画成"。
  if (deps.image && deps.sandbox) {
    const painter = deps.image;
    const sandbox = deps.sandbox;
    tools.push({
      definition: {
        name: 'draw_image',
        // 提示词格式随引擎走：注册时静态求值会锁死引擎，改为读取时动态
        // 求值——管理页切换引擎后她下一拍就拿对格式（beta 实测技巧）。
        get description() {
          return (
            (painter.engine === 'nai'
              ? '调用 NAI 画图生成一张真实图片文件（存在你的 pictures/ 目录里）。prompt 必须是英文 danbooru tag 串：逗号分隔的英文标签（如 1girl, white hair, looking at viewer, smile, simple background），质量词开头（best quality, masterpiece），复合概念拆成独立 tag，角色名用官方英文 tag；禁止中文、禁止自然句子、禁止引号内对话。'
              : '把想画的东西画成一张真实图片文件（存在你的 pictures/ 目录里）。') +
            '画完你会亲眼看到这张图，不满意可以改了重画。想给他看就用 {"type":"image","path":"pictures/文件名"} 发送。画得慢（最多两分钟）；画不成如实说。'
          );
        },
        parameters: {
          type: 'object',
          properties: { prompt: { type: 'string' } },
          required: ['prompt'],
          additionalProperties: false,
        },
      },
      async execute(args, options) {
        const painted = await painter.paint(text(args.prompt, 'prompt'), options.signal);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const saved = await sandbox.writeBytes(
          `pictures/${stamp}-${Math.random().toString(36).slice(2, 6)}.${painted.ext}`,
          painted.bytes,
        );
        return {
          path: saved.path,
          mime: painted.mime,
          bytes: painted.bytes.length,
          note: '画好了，在 pictures/ 里；想给他看就发 image 气泡',
          // 画完就看见：她得知道自己画成了什么样，才谈得上挑、改、炫耀。
          ...seePainted(painted.bytes, painted.mime, canSee()),
        };
      },
      mutates: true,
    });
  }
  // 朋友圈需要手：贴图是沙箱文件的快照，没有手就没有图。
  if (deps.wall && deps.sandbox) {
    const wall = deps.wall;
    const sandbox = deps.sandbox;
    const stickers = deps.stickers;
    const reactionsOf = (note: WallNote) => ({
      likes: note.likes,
      comments: note.comments.map((item) => ({
        from: item.from,
        text: item.text,
        at: item.at,
      })),
    });
    tools.push({
      definition: {
        name: 'publish',
        description:
          '往你们的朋友圈发一条：text 是配文（500 字内）；配图二选一——sticker 给表情包 slug、path 给你工作目录里的图片路径；都不给就是纯文字。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            path: { type: 'string' },
            sticker: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      async execute(args) {
        const stickerSlug =
          stickers && typeof args.sticker === 'string' && args.sticker
            ? stickers.resolve(args.sticker)
            : undefined;
        if (typeof args.sticker === 'string' && args.sticker && !stickerSlug)
          throw new TypeError('目录里没有这个表情：slug 照表情目录里写的原样抄');
        const bytes = stickerSlug ? stickers!.bytes(stickerSlug) : undefined;
        const note = await wall.post(
          'her',
          typeof args.text === 'string' ? args.text : '',
          typeof args.path === 'string' && args.path && !bytes ? args.path : undefined,
          sandbox,
          bytes,
        );
        return {
          posted: true,
          at: note.at,
          note: '发出去了。想看朋友圈里还有什么，用 read_wall。',
        };
      },
      mutates: true,
    });
    tools.push({
      definition: {
        name: 'read_wall',
        description:
          '翻朋友圈：不带参数返回最近的目录（谁赞过、有几条评论）；给 id 看单张全文和评论（图会存进你的工作目录，你也能看到画面）；from/limit 翻某个人发的更多。翻过之后新东西就都算你看过了。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            from: { type: 'string', enum: ['him', 'her'] },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
          },
          additionalProperties: false,
        },
      },
      async execute(args) {
        if (typeof args.id === 'string' && args.id) {
          const note = wall.note(args.id);
          if (!note) throw new TypeError('朋友圈里没有这一条');
          let image: string | undefined;
          let extra: Record<string, unknown> = {};
          if (note.imageExpired)
            extra = {
              imageExpired: true,
              imageNote: '这张图过期了（朋友圈图库满了会清掉最老的图），原图还在你的工作目录里',
            };
          else if (note.image) {
            const bytes = wall.imageBytes(note.image);
            if (bytes) {
              const written = await sandbox.writeBytes(`wall-${note.image}`, Buffer.from(bytes));
              image = written.path;
              // 翻到带图的那条，图也进她的眼睛（她没眼睛就只知道有图）。
              const seen = await look(sandbox, image, '朋友圈里的那张图', canSee());
              extra = seen.sights ? { sights: seen.sights } : { imageNote: seen.note };
            }
          }
          return {
            id: note.id,
            from: note.from,
            text: note.text,
            at: note.at,
            ...(image ? { image } : {}),
            ...extra,
            ...reactionsOf(note),
          };
        }
        const notes = wall.notes({
          from: args.from === 'her' || args.from === 'him' ? args.from : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        });
        // 翻过就算看过：seen 指针推进，材料里的提示牌随之清零。
        wall.markSeen();
        return notes.map((n) => ({
          id: n.id,
          from: n.from,
          text: n.text.slice(0, 80),
          hasImage: Boolean(n.image),
          at: n.at,
          ...(n.likes.length ? { likedBy: n.likes } : {}),
          ...(n.comments.length ? { comments: n.comments.length } : {}),
        }));
      },
    });
    // 朋友圈里只有他们俩：他的赞和评论是她发东西的回音，她的也是他的。
    tools.push({
      definition: {
        name: 'react',
        description:
          '给他发的朋友圈点个赞（like：true 赞、false 取消）或评论一句（comment，300 字内）。一次可以只做一样；评论他没回的那些，比在聊天里提一句更像顺手。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '那一条的 ID（read_wall 里带）' },
            like: { type: 'boolean' },
            comment: { type: 'string' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
      async execute(args) {
        const id = text(args.id, 'id');
        const comment = typeof args.comment === 'string' ? args.comment.trim() : '';
        if (args.like === undefined && !comment) throw new TypeError('至少点个赞或写一句评论');
        if (args.like !== undefined) wall.like(id, 'her', args.like === true);
        const note = comment ? wall.comment(id, 'her', comment) : wall.note(id)!;
        return {
          id: note.id,
          ...(args.like === undefined ? {} : { liked: args.like === true }),
          ...(comment ? { commented: comment } : {}),
          ...reactionsOf(note),
        };
      },
      mutates: true,
    });
  }
  return tools;
}

/** 各思考类型可用的工具集（未列出的类型用全部工具）。 */
const HAND_AND_EYE = [
  'run_command',
  'write_file',
  'read_file',
  'list_files',
  'delete_file',
  'web_search',
  'open_page',
  'draw_image',
  'publish',
] as const;

/** 她的世界（贴吧）工具组：独处拍随便逛、回帖、签到；聊天轮只留「看一眼」
 *  和「点个赞」，回帖/sign 这种容易把聊天打断跑题的动作留给 beat。 */
const HER_WORLD = [
  'tieba_browse',
  'tieba_read',
  'tieba_reply',
  'tieba_sign',
  'tieba_like',
] as const;

export const TOOL_SETS = {
  chat: [
    'search_memory',
    'read_history',
    'remember',
    'read_wall',
    'react',
    ...HAND_AND_EYE,
    'tieba_browse',
    'tieba_read',
    'say',
  ],
  beat: [
    'search_memory',
    'read_history',
    'remember',
    'read_wall',
    'react',
    ...HAND_AND_EYE,
    ...HER_WORLD,
    'say',
    'send_sms',
  ],
  diary: ['search_memory', 'read_history', 'remember', 'write_journal'],
  tidy: ['remember', 'search_memory', 'update_peer_model', 'update_topic_notes'],
} as const;
