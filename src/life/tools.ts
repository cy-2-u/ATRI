import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, Bubble, Recurrence } from '../db/store.js';
import { nextOccurrence } from '../db/store.js';
import type { ToolDef } from '../llm/types.js';
import { clipText, isRecord, num, str, errorMessage, canonicalJson } from '../util.js';
import { parseInstant, dayKeyOf } from '../time.js';
import { calmFeelings, feel, isFeelingKind, liveFeelings, type FeelingKind } from './mood.js';
import type { Recollection } from './memory.js';
import type { WorldSim } from './world.js';
import type { People } from './people.js';
import { Sandbox, SandboxLimitError } from '../external/sandbox.js';
import { Tieba, TiebaBlocked, REPLY_PER_DAY, pickNotices } from '../external/tieba.js';
import { TavilyWeb } from '../external/web.js';
import { ImagePainter } from '../media/image.js';
import { Wall } from '../media/wall.js';
import { Stickers } from '../media/stickers.js';
import { WorkIndex, isImagePath } from './works.js';
import { sniffMediaMime, isVisionMime } from '../external/wechat/media.js';
import { causeCode, ipv4Fetch } from '../net.js';

/** 每拍画图软上限：防她在思路卡壳时连磨十几稿废稿（生产实录单轮画 5–6 张、同一主题 14 稿）。 */
const MAX_DRAWS_PER_TURN = 3;

const SIGHT_MAX = 2 * 1024 * 1024;

export interface ToolContext {
  peer: string;
  turnId: string;
  vision: boolean;
  signal?: AbortSignal;
  /** 是否允许对他发消息（diary/tidy 等梦境拍为 false）。 */
  canSpeak: boolean;
  tz: string;
  now: () => number;
}

export interface ToolOutput {
  text: string;
  images?: string[];
  /** 内部结算成败标记（不改回执正文）：如 run_command 退出码非 0 时记 false，让足迹账本如实显示没做成。 */
  ok?: boolean;
}

/** 工具侧顺手产出的气泡（send_photo / send_sticker / draw_image 勾选发送）。 */
export type EmitSink = (bubble: Bubble) => void;

function textArg(v: unknown, name: string): string {
  const s = str(v).trim();
  if (!s) throw new TypeError(`「${name}」得写点内容`);
  return s;
}

function strList(v: unknown): string[] {
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  if (Array.isArray(v))
    return v
      .map((x) => str(x).trim())
      .filter(Boolean)
      .slice(0, 30);
  return [];
}

const s = (type: string, description: string) => ({ type, description });
const objSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: true,
});

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'remember',
    description:
      '把值得记住的事记进长期记忆：他的偏好、你们的事、你的感悟。content 是具体记得的事，gist 是一句话要旨。',
    parameters: objSchema(
      {
        content: s('string', '记忆正文（简短清楚）'),
        gist: s('string', '一句话要旨（20字内）'),
        kind: {
          type: 'string',
          enum: ['stated', 'interpretation', 'identity'],
          description:
            'stated=仅限主人在微信/手机短信里亲口说的（同学周言、林小雨说的话不算）；interpretation=你的观察推断（包括同学告诉你的事、你自己总结的规律）；identity=定义你是谁的核心认识',
        },
        importance: s('number', '0–1，长期偏好/约定接近 1，随口一提 0.3 左右'),
        emotion: s('number', '-1 到 1，想起这件事的情绪色彩'),
        sources: s('array', '依据的来源（可省略）'),
        supersedes: s('array', '被这条更正的旧记忆 ID（可省略）'),
      },
      ['content'],
    ),
  },
  {
    name: 'search_memory',
    description: '主动翻找过去的记忆、他说过的话或日记。想知道以前怎么说的就用它，别硬猜。',
    parameters: objSchema(
      { query: s('string', '想找的关键词或一句话'), limit: s('number', '最多返回几条，默认 8') },
      ['query'],
    ),
  },
  {
    name: 'read_history',
    description: '查最近你和他的聊天记录原文。',
    parameters: objSchema({
      limit: s('number', '最近多少条，默认 20'),
      keyword: s('string', '只找包含这个词的，可省略'),
    }),
  },
  {
    name: 'inner',
    description:
      '如实告诉内心账本你此刻的情绪变化（不是台词，不会在聊天里念出来）。被哄好了就 calm=true。',
    parameters: objSchema({
      kind: {
        type: 'string',
        enum: ['pout', 'angry', 'hurt', 'jealous', 'shy', 'happy', 'excited', 'down'],
        description: '当前最占上风的情绪',
      },
      intensity: s('number', '0–1 强度'),
      because: s('string', '一句话起因（写给账本看）'),
      calm: s('boolean', '被哄好/想通了，平息负面情绪'),
    }),
  },
  {
    name: 'note',
    description:
      '记下一件心事或约定：到点要做的事、以后想跟他说的话、没来得及说出口的话。有具体时间用 at（ISO 或 HH:MM）或 inMinutes（多少分钟后），周期用 recurring。',
    parameters: objSchema(
      {
        content: s('string', '这件事的内容，比如「叫他起床」「问问他考试结果」'),
        at: s(
          'string',
          '具体时刻：带时区 ISO（2026-12-28T08:00:00+08:00）或本地 2026-12-28 08:00 或 HH:MM',
        ),
        inMinutes: s('number', '多少分钟后提醒/去做'),
        recurring: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
        unsaid: s('boolean', '是不是「当时想说没来得及说出口」的话'),
      },
      ['content'],
    ),
  },
  {
    name: 'let_go',
    description:
      '放下或完成一件心事：可以传心事列表里给它的编号（如 1、2）或它的 id，或者直接传这件事的关键词（比如「叫起床」）。说出口了、想通了就用它。',
    parameters: objSchema({
      ref: s('string', '心事编号、id 或内容关键词'),
      refs: s('array', '也可以一次传多个'),
    }),
  },
  {
    name: 'update_peer_model',
    description:
      '更新你对他近况的认识：他最近在忙什么、状态如何、有什么持续的喜好。会整体替换这份短档案。',
    parameters: objSchema(
      {
        beliefs: {
          type: 'array',
          description: '3–8 条简短认识字符串数组',
          items: { type: 'string' },
        },
      },
      ['beliefs'],
    ),
  },
  {
    name: 'update_topic_notes',
    description: '更新你们当前聊到哪儿的摘要（方便隔久了接回话头）。传完整的最新摘要。',
    parameters: objSchema({ text: s('string', '最新话题摘要') }, ['text']),
  },
  {
    name: 'write_journal',
    description: '写一篇日记（只给自己看，不会发给他）。',
    parameters: objSchema(
      { content: s('string', '日记正文'), emotion: s('number', '情绪色彩 -1 到 1') },
      ['content'],
    ),
  },
  {
    name: 'send_photo',
    description:
      '把你工作目录里的一张真实图片发给他（以前画过的作品、做过的梗图都可以，先用 find_works 找，别急着重新画）。path 用 find_works、list_files 或 draw_image 回执里的路径。',
    parameters: objSchema(
      {
        path: s('string', '图片在沙箱里的路径，如 pictures/xxx.png'),
        caption: s('string', '可选的一句话（跟在图片后面发出），可留空'),
      },
      ['path'],
    ),
  },
  {
    name: 'send_sticker',
    description:
      '给他发一个表情包（也可以直接在正文那句话后写 [表情：代号]，更省事且位置更准）。传表情目录里的中文代号（如 委屈、哄我）或一个含义/场景关键词，系统会匹配。',
    parameters: objSchema(
      { slug: s('string', '表情目录里的中文代号（如 委屈、哄我），或含义/场景关键词') },
      ['slug'],
    ),
  },
  {
    name: 'save_sticker',
    description:
      '把你工作目录里的一张梗图/作品永久收进你的表情包目录，回执会告诉你中文代号，以后写 [表情：代号] 就能随时发出来。做好的图特别适合存成自己的专属表情。',
    parameters: objSchema(
      {
        path: s('string', '工作目录里的图片路径，如 pictures/xxx.png'),
        desc: s('string', '这个表情表达什么意思/什么情绪场景（以后你按这句话挑它）'),
        slug: s('string', '可选的小写英文短名（字母/数字/_/-），不填自动生成'),
        tags: s('array', '可选的场景标签数组，如 ["得意","晒图"]'),
      },
      ['path', 'desc'],
    ),
  },
  {
    name: 'keep_work',
    description:
      '把做过的东西（图片、脚本、故事、小工具等）登记进作品名册，写清楚它是干什么的，以后一句 find_works 就能找回来复用。draw_image 会自动登记，run_command/write_file 做的满意成品建议顺手登记。',
    parameters: objSchema(
      {
        path: s('string', '工作目录里的文件路径'),
        desc: s('string', '一句话说明它是什么、适合什么场景用'),
        tags: s('array', '可选关键词标签数组'),
      },
      ['path', 'desc'],
    ),
  },
  {
    name: 'find_works',
    description:
      '按关键词找你以前画过的画、做过的梗图和文件（查作品名册并顺手按文件名搜工作目录）。想画/想做某样东西之前先搜一下有没有现成的，找得到就直接 send_photo 或 publish 复用。',
    parameters: objSchema(
      {
        query: s('string', '想找的主题或关键词，比如「夕阳」「猫」「委屈梗图」；留空列最近作品'),
        kind: { type: 'string', enum: ['image', 'file', 'all'], description: '默认 all' },
        limit: s('number', '最多返回几条，默认 6'),
      },
      ['query'],
    ),
  },
  {
    name: 'say',
    description: '跟你身边的人说话：室友/同学在身边就当面聊（对方当场回你），不在身边就发微信。',
    parameters: objSchema({ who: s('string', '对方名字'), text: s('string', '你说的话') }, [
      'who',
      'text',
    ]),
  },
  {
    name: 'run_command',
    description:
      '在你自己的电脑上跑命令（python、node、装包、写脚本、处理图片都可以）。默认 60 秒超时，可用 timeoutMs 指定更长（受系统沙箱超时上限约束）。',
    parameters: objSchema(
      {
        command: s('string', '要在终端里执行的命令'),
        timeoutMs: s('number', '超时毫秒，默认 60000，最短 5000'),
      },
      ['command'],
    ),
  },
  {
    name: 'write_file',
    description: '在你的工作目录写文件（脚本、笔记、数据等）。',
    parameters: objSchema(
      { path: s('string', '相对路径，如 notes/todo.txt'), content: s('string', '文件内容') },
      ['path', 'content'],
    ),
  },
  {
    name: 'read_file',
    description:
      '读你工作目录里的文件；如果是图片，画面会直接附在回执后面让你亲眼看到（你有眼睛，直接看画面本身）。',
    parameters: objSchema({ path: s('string', '文件路径') }, ['path']),
  },
  {
    name: 'list_files',
    description: '列工作目录里的文件。',
    parameters: objSchema({ path: s('string', '目录路径，默认当前目录 .') }),
  },
  {
    name: 'delete_file',
    description: '删掉工作目录里的某个文件（目录非空时需 recursive=true）。',
    parameters: objSchema(
      {
        path: s('string', '文件路径'),
        recursive: s('boolean', '是否连同子内容一起删掉文件夹（默认 false）'),
      },
      ['path'],
    ),
  },
  {
    name: 'draw_image',
    description:
      '画一张新图，存进 pictures/ 自动记入作品名册并让你亲眼看效果。想发给他再调 send_photo（或这里 send=true）。画之前若可能画过类似的，先用 find_works 找找旧作。',
    parameters: objSchema(
      {
        prompt: s('string', '画面描述：NAI 引擎用 danbooru 英文 tag，GPT 引擎用自然语言'),
        title: s('string', '一句话中文主题（如「夕阳下的猫耳少女」），方便以后搜到这张图复用'),
        send: s('boolean', '画完直接发给他（默认 false）'),
      },
      ['prompt'],
    ),
  },
  {
    name: 'send_sms',
    description:
      '给他发一条手机短信/推送（最多 300 字）。像真人用手机短信一样：想用这个方式找他、或者微信联系不上想换一条路时都可以直接用，不限制深夜，也不用在微信发不出后才准用。',
    parameters: objSchema({ content: s('string', '推送正文，300 字以内') }, ['content']),
  },
  {
    name: 'publish',
    description:
      '在你们俩的朋友圈（墙）发一条：成品图、文字或表情包。不要把同一句话既发微信又发朋友圈。',
    parameters: objSchema({
      text: s('string', '正文'),
      path: s('string', '沙箱里的图片路径（可选）'),
      slug: s('string', '或直接发某个表情包 slug（可选）'),
    }),
  },
  {
    name: 'read_wall',
    description:
      '翻看你们俩的朋友圈：看看他发了什么、他对你的便签有没有点赞评论。带 id（完整 id 或 6 位短编号）就看那一条的细节与配图。',
    parameters: objSchema({
      from: { type: 'string', enum: ['her', 'him'] },
      id: s('string', '便签 id 或短编号（传了就只看这一条）'),
      limit: s('number', '条数，默认 10'),
    }),
  },
  {
    name: 'react',
    description: '给他的朋友圈便签点赞或回一句话。',
    parameters: objSchema(
      {
        id: s('string', '便签 id'),
        text: s('string', '评论内容（只点赞就留空）'),
        like: s('boolean', '是否点赞，默认 true'),
      },
      ['id'],
    ),
  },
  {
    name: 'web_search',
    description: '上网搜东西：新闻、知识、你想追的领域。',
    parameters: objSchema(
      {
        query: s('string', '搜索词'),
        freshness: { type: 'string', enum: ['day', 'week', 'month'] },
      },
      ['query'],
    ),
  },
  {
    name: 'open_page',
    description: '打开一个公开网页读正文。',
    parameters: objSchema({ url: s('string', 'http/https 链接') }, ['url']),
  },
  {
    name: 'tieba_browse',
    description: '逛你常去的贴吧，看热帖列表；也可以指定吧名 forum。',
    parameters: objSchema({ forum: s('string', '吧名（不填则刷默认关注的吧）') }),
  },
  {
    name: 'tieba_read',
    description: '读一个贴吧帖子的楼层内容。',
    parameters: objSchema({ tid: s('string', '帖子 tid'), forum: s('string', '吧名') }, ['tid']),
  },
  {
    name: 'tieba_reply',
    description: '在贴吧回帖（每天限 2 条，想清楚再回，200 字以内）。',
    parameters: objSchema(
      {
        forum: s('string', '吧名'),
        tid: s('string', '帖子 tid'),
        content: s('string', '回帖内容'),
        quotePid: s('string', '回某一楼时传它的 pid（可选）'),
      },
      ['forum', 'tid', 'content'],
    ),
  },
  {
    name: 'tieba_sign',
    description: '给某个吧签到。',
    parameters: objSchema({ forum: s('string', '吧名') }, ['forum']),
  },
  {
    name: 'tieba_like',
    description: '给一个帖或某楼点个赞。',
    parameters: objSchema({ tid: s('string', '帖子 tid'), pid: s('string', '楼层 pid（可选）') }, [
      'tid',
    ]),
  },
];

export interface ToolsDeps {
  store: Store;
  memory: Recollection;
  world: WorldSim;
  people: People;
  stickers: Stickers;
  wall: Wall;
  sandbox?: Sandbox;
  tieba: Tieba;
  web: TavilyWeb;
  painter: ImagePainter;
  settings: {
    get(): {
      sandbox: { timeoutMs: number };
      notify: { channel: string; deviceKey: string; url: string; title: string };
    };
  };
  onError?: (err: unknown) => void;
  now?: () => number;
  fetcher?: typeof fetch;
  /** 作品索引（不传则按 store 自建，方便测试直接构造）。 */
  works?: WorkIndex;
}

export class ToolBox {
  readonly works: WorkIndex;
  constructor(private readonly d: ToolsDeps) {
    this.works = d.works ?? new WorkIndex(d.store);
  }

  /** 永不向外抛错：所有异常都变成她能读懂的回执。 */
  async execute(
    name: string,
    rawArgs: unknown,
    ctx: ToolContext,
    emit: EmitSink,
    incompleteArgs = false,
  ): Promise<ToolOutput> {
    const args = isRecord(rawArgs) ? rawArgs : {};
    const argsPreview = clipText(canonicalJson(args), 400);
    // 在 try 外声明，供 catch 里把执行前占位的 running 台账收成 failed，防崩溃重放误判。
    let pendingLedgerKey: string | undefined;
    try {
      if (incompleteArgs)
        return {
          text: `刚才的「${name}」参数写到一半被截断了（收到：${argsPreview.slice(0, 120)}…），为了安全这次没有执行。麻烦把参数写短一点再试一次。`,
        };
      // 同轮相同副作用工具幂等去重：避免死循环连发 5 次同一条回帖/同一句话
      const sideEffect = [
        'tieba_reply',
        'publish',
        'send_photo',
        'send_sticker',
        'save_sticker',
        'draw_image',
        'send_sms',
        'remember',
        'write_journal',
        'tieba_sign',
        'tieba_like',
        'say',
        'react',
      ].includes(name);
      const ledgerKey = createHash('sha1')
        .update(`${ctx.turnId}:${name}:${canonicalJson(args)}`)
        .digest('hex');
      if (sideEffect) {
        const seen = this.d.store.toolRunLookup(ledgerKey);
        if (seen?.status === 'done' && seen.result) {
          const prev = seen.result as ToolOutput;
          return { ...prev, text: `（这一拍里同样的事刚做过了，没重复做）\n${prev.text}` };
        }
        if (seen?.status === 'running') {
          // 上次进程在工具执行途中被杀/中断，台账停在 running：外部世界可能已经收到过。
          // 宁可让她先核实，绝不盲目自动重发。
          this.d.store.toolRunFinish(ledgerKey, false, {
            text: '上次执行途中被中断，外部结果未确认',
          });
          return {
            text: `上一次「${name}」做到一半进程断过，不确定外面有没有收到。先别原样重发——想发给他的图/话先确认他收没收到（或用 read_history / 作品名册核对），换种说法或换个文件名再试。`,
          };
        }
        this.d.store.toolRunReserve(ledgerKey, ctx.peer, ctx.turnId, name);
        pendingLedgerKey = ledgerKey;
      }

      const out = await this.dispatch(name, args, ctx, emit);
      pendingLedgerKey = undefined;
      if (sideEffect) {
        this.d.store.toolRunFinish(ledgerKey, out.ok !== false, out);
      }
      this.d.store.logTool(ctx.turnId, name, args, out.text.slice(0, 160), out.ok !== false);
      return out;
    } catch (error) {
      if (pendingLedgerKey) this.d.store.toolRunMarkFailed(pendingLedgerKey);
      const message = errorMessage(error);
      if (error instanceof TiebaBlocked) {
        this.d.store.logTool(ctx.turnId, name, argsPreview, `贴吧熔断：${message}`, false);
        return {
          text: `贴吧触发了平台风控，今天先别逛贴吧了（预计 ${new Date((error as TiebaBlocked).until).toLocaleTimeString('zh-CN', { timeZone: ctx.tz, hour: '2-digit', minute: '2-digit', hour12: false })} 后再看）。去玩点别的吧。`,
        };
      }
      this.d.onError?.(error);
      this.d.store.logTool(ctx.turnId, name, argsPreview, `失败：${message.slice(0, 120)}`, false);
      return {
        text: `「${name}」没做成：${clipText(message, 400)}。这不是你的错，换个做法或者直接跟他说话都可以。`,
      };
    }
  }

  /** 各工具真正干活的 switch：内部允许任意早 return，统一交回 execute 收口台账、幂等与日志。 */
  private async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    emit: EmitSink,
  ): Promise<ToolOutput> {
    let out: ToolOutput;
    switch (name) {
      case 'remember': {
        const content = textArg(args.content, 'content');
        const gist = str(args.gist).trim() || content.slice(0, 24);
        let kind: 'stated' | 'interpretation' | 'identity' =
          args.kind === 'stated' || args.kind === 'identity' ? args.kind : 'interpretation';
        // 防串世界：正文提到同学/室友时，不允许标成“他亲口说的 stated”，自动降为 interpretation
        if (kind === 'stated' && /周言|林小雨|陈默|同学|室友/.test(content))
          kind = 'interpretation';
        const m = this.d.memory.remember(ctx.peer, {
          content: clipText(content, 1800),
          gist: clipText(gist, 120),
          kind,
          sources: strList(args.sources),
          importance: Math.min(1, Math.max(0, num(args.importance, 0.6))),
          emotion: Math.min(1, Math.max(-1, num(args.emotion, 0))),
          supersedes: strList(args.supersedes),
        });
        out = {
          text: `记住了（${m.kind === 'stated' ? '他亲口说的' : m.kind === 'identity' ? '关于你自己' : '你的印象'}）：${m.gist}`,
        };
        break;
      }
      case 'search_memory': {
        const q = textArg(args.query, 'query');
        const limit = Math.min(15, Math.max(1, num(args.limit, 8)));
        const hits = await this.d.memory.recallSemantic(ctx.peer, q, limit);
        this.d.memory.rehearse(
          ctx.peer,
          hits.map((h) => h.memory.id),
        );
        const diaries = this.d.memory.diaryRecall(ctx.peer, q, 3);
        const parts: string[] = [];
        if (hits.length)
          parts.push(
            hits
              .map(
                (h, i) =>
                  `${i + 1}. [${h.memory.kind}] ${h.text}（id=${h.memory.id.slice(0, 6)}，印象${h.memory.detail >= 0.7 ? '清晰' : '有点模糊'}）`,
              )
              .join('\n'),
          );
        if (diaries.length)
          parts.push(
            '相关日记印象：\n' +
              diaries
                .map((x) => `- ${dayKeyOf(x.at, ctx.tz)}：${clipText(x.text, 160)}`)
                .join('\n'),
          );
        out = {
          text: parts.length
            ? parts.join('\n\n')
            : '翻了一遍没想起跟这个特别相关的事，但可以确定发生过的事别硬编。',
        };
        break;
      }
      case 'read_history': {
        const kw = str(args.keyword).trim();
        // 带关键词时从近到远按页翻查（最多回溯 2000 条），不再只看最近 80 条就回「没找到」。
        const poolSize = kw ? 2000 : 80;
        let rows = this.d.store.eventsAscending(ctx.peer, ['received', 'said'], poolSize);
        if (kw) rows = rows.filter((r) => this.eventText(r.content).includes(kw));
        const limit = Math.min(60, Math.max(1, num(args.limit, 20)));
        rows = rows.slice(-limit);
        out = {
          text: rows.length
            ? rows
                .map(
                  (r) =>
                    `${dayKeyOf(r.created_at, ctx.tz) === dayKeyOf(ctx.now(), ctx.tz) ? '今天' : new Date(r.created_at).toLocaleDateString('zh-CN', { timeZone: ctx.tz, month: '2-digit', day: '2-digit' })} ${new Date(r.created_at).toLocaleTimeString('zh-CN', { timeZone: ctx.tz, hour: '2-digit', minute: '2-digit', hour12: false })} ${r.kind === 'received' ? '他' : '你'}：${this.eventText(r.content)}`,
                )
                .join('\n')
            : '没找到对应的聊天记录。',
        };
        break;
      }
      case 'inner': {
        const intent = parseInnerToolArgs(args);
        if (intent) {
          const now = ctx.now();
          let moods = this.d.store.moods(ctx.peer);
          if (intent.calm) moods = calmFeelings(moods, now);
          if (intent.kind)
            moods = feel(moods, intent.kind, intent.intensity ?? 0.55, intent.because, now);
          this.d.store.saveMoods(ctx.peer, liveFeelings(moods, now));
        }
        out = { text: '好，这份心情记在心里了。' };
        break;
      }
      case 'note': {
        const content = textArg(args.content, 'content');
        const MAX_AHEAD_MS = 366 * 24 * 3_600_000;
        const validDue = (t: number | undefined): t is number =>
          t !== undefined && Number.isFinite(t) && t > ctx.now() && t <= ctx.now() + MAX_AHEAD_MS;
        let dueAt: number | undefined;
        if (args.inMinutes !== undefined) {
          const mins = Number(args.inMinutes);
          if (!Number.isFinite(mins) || mins <= 0 || mins > 366 * 24 * 60)
            return {
              ok: false,
              text: 'inMinutes 要是 1 分钟到一年内之间的数字（多少分钟后提醒）。',
            };
          dueAt = ctx.now() + mins * 60_000;
        } else if (args.at !== undefined && str(args.at).trim()) {
          const t = parseInstant(args.at, ctx.tz, ctx.now());
          if (!t)
            return {
              ok: false,
              text: `没看懂这个时间「${str(args.at)}」（时刻或日期不存在/已过去）。可以用 18:30、2026-12-28 08:00，或 inMinutes 传分钟数。`,
            };
          dueAt = t;
          if (!validDue(dueAt))
            return { ok: false, text: '这个时间太久了（只支持未来一年内），换个近一点的时间吧。' };
        }
        const rec = ['day', 'week', 'month', 'year'].includes(str(args.recurring))
          ? (args.recurring as Recurrence)
          : undefined;
        // 周期约定必须有一个触发锚点：没给时间时按「下一个整点」起算（否则周期约定永远不会响）
        if (rec && dueAt === undefined) {
          const anchor = new Date(ctx.now() + 60_000);
          anchor.setMinutes(0, 0, 0);
          dueAt = nextOccurrence(anchor.getTime(), rec, ctx.now(), ctx.tz);
        }
        const id = this.d.store.addWorry(
          ctx.peer,
          {
            content: clipText(content, 300),
            ...(dueAt !== undefined ? { dueAt } : {}),
            ...(rec ? { recurring: rec } : {}),
            ...(args.unsaid === true ? { unsaid: true } : {}),
          },
          ctx.turnId,
        );
        const whenText =
          dueAt !== undefined
            ? `，会在 ${new Date(dueAt).toLocaleString('zh-CN', { timeZone: ctx.tz, hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 浮上来${rec ? '（之后按周期重复）' : ''}`
            : '';
        const live = this.d.store.worries(ctx.peer);
        const idx = live.findIndex((w) => w.id === id) + 1;
        out = {
          text: `记下了：「${content}」${whenText}（编号 ${idx || '?'}，短ID ${id.slice(0, 6)}）`,
        };
        break;
      }
      case 'let_go': {
        const refs = [...strList(args.refs), ...strList(args.ref)];
        if (!refs.length) return { ok: false, text: '没说要放下哪一件心事。' };
        // 编号 / 短 id / 完整 id / 关键词统一由 store.releaseWorries 解析（与提示词编号同源）
        const removed = this.d.store.releaseWorries(ctx.peer, refs);
        out = {
          text: removed.length
            ? `放下了 ${removed.length} 件心事。`
            : '没在挂着的心事里找到那条（可能之前已经放下了）。',
        };
        break;
      }
      case 'update_peer_model': {
        const rawB = Array.isArray(args.beliefs) ? args.beliefs : [];
        const beliefs = rawB
          .map((b) => (isRecord(b) ? str(b.text) : str(b)).trim())
          .filter(Boolean)
          .slice(0, 12)
          .map((text) => ({ text: clipText(text, 200) }));
        this.d.store.savePeerModel(ctx.peer, { beliefs, updatedAt: ctx.now() });
        out = { text: `更新了你对他近况的认识（${beliefs.length} 条）。` };
        break;
      }
      case 'update_topic_notes': {
        const text = textArg(args.text, 'text');
        this.d.store.saveNotes(ctx.peer, clipText(text, 4000));
        this.d.store.setSetting(`notes:seq:${ctx.peer}`, ctx.now());
        out = { text: '话题摘要已更新。' };
        break;
      }
      case 'write_journal': {
        const content = textArg(args.content, 'content');
        this.d.store.appendEvent(
          ctx.peer,
          'diary',
          {
            content: clipText(content, 6000),
            emotion: Math.min(1, Math.max(-1, num(args.emotion, 0))),
          },
          ctx.turnId,
        );
        out = { text: '这一篇写进日记本了。' };
        break;
      }
      case 'send_photo': {
        if (!ctx.canSpeak) return { ok: false, text: '这会儿在梦里/整理思绪，不发图片给他。' };
        const p = textArg(args.path, 'path');
        if (!this.d.sandbox?.enabled)
          return { ok: false, text: '你的电脑（沙箱）现在没开，图片发不出去。' };
        try {
          const f = await this.d.sandbox.readFile(p, 5 * 1024 * 1024);
          if (!sniffMediaMime(f.bytes)?.startsWith('image/'))
            return { ok: false, text: `${p} 不是一张图片，发不了。` };
        } catch (e) {
          return {
            ok: false,
            text: `没找到这张图片（${p}）：${errorMessage(e)}。先用 list_files 看看 pictures/ 里有哪些图。`,
          };
        }
        emit({ type: 'image', path: p });
        const caption = str(args.caption).trim();
        if (caption) emit({ type: 'text', text: caption });
        out = {
          text: `好，${p} 这张图已经放进待发队列，会跟着你的正文一起发出去（别漏了写正文）。`,
        };
        break;
      }
      case 'send_sticker': {
        if (!ctx.canSpeak) return { ok: false, text: '这会儿不发表情给他。' };
        const q = str(args.slug || args.name).trim();
        const slug = this.d.stickers.resolve(q);
        if (!slug)
          return { ok: false, text: `目录里没有跟「${q}」对得上的表情，别硬发，直接说话就好。` };
        emit({ type: 'sticker', slug });
        out = { text: `表情「${this.d.stickers.codeOf(slug)}」会跟着你的话一起发出去。` };
        break;
      }
      case 'save_sticker': {
        if (!this.d.sandbox?.enabled)
          return { ok: false, text: '沙箱未启用，读不到工作目录里的图片。' };
        const p = textArg(args.path, 'path');
        const desc = textArg(args.desc, 'desc');
        let f: { bytes: Buffer };
        try {
          f = await this.d.sandbox.readFile(p, 3 * 1024 * 1024);
        } catch (e) {
          return {
            ok: false,
            text: `读不到这张图（${p}）：${errorMessage(e)}。用 find_works 或 list_files 确认路径。`,
          };
        }
        const mime = sniffMediaMime(f.bytes);
        if (!mime || !isVisionMime(mime))
          return {
            ok: false,
            text: `${p} 不是支持的图片格式（需要 PNG/JPEG/GIF/WebP），存不了表情。`,
          };
        let slug = str(args.slug)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 36);
        if (!slug) slug = `meme_${createHash('sha1').update(f.bytes).digest('hex').slice(0, 8)}`;
        const existingSlugs = new Set(this.d.stickers.list(true).map((s) => s.slug));
        let candidate = slug;
        for (let n = 2; existingSlugs.has(candidate); n++) candidate = `${slug.slice(0, 36)}_${n}`;
        try {
          const res = this.d.stickers.add({
            slug: candidate,
            description: clipText(desc, 180),
            tags: [...strList(args.tags), desc.slice(0, 20)],
            base64: f.bytes.toString('base64'),
          });
          const enabledNow = this.d.stickers.list().some((s) => s.slug === res.slug);
          out = {
            text: res.duplicate
              ? `这张图以前就收进表情库了（代号「${res.code}」），以后在正文那句话后写 [表情：${res.code}] 就能发。`
              : enabledNow
                ? `收进你的专属表情包啦！代号是「${res.code}」。以后想发这个梗，在正文那句话后写 [表情：${res.code}] 就行（也可以调 send_sticker 传「${res.code}」）。${
                    res.autoDisabled.length
                      ? `（表情位满了，自动把不常用的旧表情先停用了腾位，图片还在，后台可重新启用。）`
                      : ''
                  }`
                : `图片已存进自定义表情（代号「${res.code}」），但当前不在启用目录里（目录超了预算或被停用）；后台表情页可以管理。`,
          };
        } catch (e) {
          out = { text: `没存成表情：${errorMessage(e)}` };
        }
        break;
      }
      case 'keep_work': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用，工作目录不在。' };
        const p = textArg(args.path, 'path');
        const desc = textArg(args.desc, 'desc');
        if (!this.d.sandbox.has(p))
          return {
            ok: false,
            text: `工作目录里没有 ${p} 这个文件（或不是普通文件），先用 list_files 确认一下。`,
          };
        const item = this.works.upsert(p, desc, strList(args.tags), ctx.now());
        out = {
          text: `记进作品名册了：${item.path} ——「${item.desc}」。以后 find_works 搜相关词就能找到它。`,
        };
        break;
      }
      case 'find_works': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用，作品文件读不到。' };
        const q = str(args.query).trim();
        const kind = args.kind === 'image' || args.kind === 'file' ? args.kind : 'all';
        const limit = Math.min(12, Math.max(1, num(args.limit, 6)));
        const scored = this.works.search(q, 40);
        const alive = this.works
          .alive(this.d.sandbox.root, scored)
          .filter((w) => kind === 'all' || w.kind === kind);
        const picked = new Map<string, { path: string; desc: string; tags: string[] }>();
        for (const w of alive.slice(0, limit))
          picked.set(w.path, { path: w.path, desc: w.desc, tags: w.tags });

        // 名册没填满或关键词能命中文件名时，浅层扫一遍工作目录补漏（不碰 node_modules，最多看 1500 项）。
        if (picked.size < limit || q) {
          const terms = q
            .toLowerCase()
            .split(/[\s,，、]+/)
            .map((x) => x.trim())
            .filter((x) => x.length >= 2);
          const found = this.scanWorkFiles(q.toLowerCase(), terms, kind, 60);
          for (const f of found) {
            if (picked.size >= limit) break;
            if (!picked.has(f.path))
              picked.set(f.path, {
                path: f.path,
                desc: '（未登记说明的文件，可 read_file 确认）',
                tags: [],
              });
          }
        }
        const list = [...picked.values()].slice(0, limit);
        out = {
          text: list.length
            ? `找到这些你以前做过的：\n${list
                .map(
                  (w, i) =>
                    `${i + 1}. ${w.path}：${w.desc}${w.tags.length ? `（标签：${w.tags.join('、')}）` : ''}`,
                )
                .join(
                  '\n',
                )}\n觉得合适就直接用 send_photo 发图片（path 照抄上面路径），或用 publish 晒到朋友圈，不用重画。`
            : q
              ? `名册和文件名里都没搜到跟「${q}」对得上的旧作品。可以用 list_files 看看 pictures/，确实没有再做新的。`
              : '作品名册还是空的。用 draw_image 画画或 keep_work 登记作品后会自动记在这里。',
        };
        break;
      }
      case 'say': {
        const who = textArg(args.who, 'who');
        const text = textArg(args.text, 'text');
        if (!this.d.people.knows(who))
          return {
            ok: false,
            text: `你认识的人里没有叫「${who}」的（身边会有谁可以看资料里的 people）。`,
          };
        const res = await this.d.people.talk(ctx.peer, ctx.turnId, who, clipText(text, 500));
        out = {
          text:
            res.via === 'face'
              ? res.reply
                ? `${who}（当面）回你：「${res.reply}」`
                : `${who}（当面）听了，没接话，忙自己的去了。`
              : `给 ${who} 发了微信：「${text}」，对方有自己的事，可能过一阵才回。（注意：${who} 是你的同学/朋友，这条微信是发给同学的，不是发给他。）`,
        };
        break;
      }
      case 'run_command': {
        const cmd = textArg(args.command, 'command');
        if (!this.d.sandbox?.enabled)
          return { ok: false, text: '你现在没有能跑命令的电脑（沙箱未启用）。' };
        // 沙箱上限 0 表示「不限制」（sandbox.commandTimeoutMs 语义一致），此时不能 Math.min(0, ...) 变成立即超时。
        const capMs = this.d.settings.get().sandbox.timeoutMs;
        const wanted = Math.max(5000, num(args.timeoutMs, 60_000));
        const timeoutMs = capMs > 0 ? Math.min(capMs, wanted) : wanted;
        // 超时预算直接交给沙箱内部计时器：超时与外部 turn 取消分开标记，不会再混为「被中断」。
        const res = await this.d.sandbox.run(cmd, ctx.signal, timeoutMs);
        const body =
          [res.stdout && `stdout:\n${res.stdout}`, res.stderr && `stderr:\n${res.stderr}`]
            .filter(Boolean)
            .join('\n') || '（没有输出）';
        const timedOut = res.timedOut;
        const hint =
          !res.ok &&
          !timedOut &&
          /(?:python|python3|bash): (?:not found|command not found)|sh: 1: (?:python|python3|bash): not found/.test(
            res.stderr,
          )
            ? '\n提示：当前沙箱镜像没有这个命令（默认 node 镜像不带 python/bash）。能用 node 就换 node 写；确实需要 python 请到后台换装了 python 的沙箱镜像，别反复重跑同一条命令。'
            : '';
        out = {
          text: clipText(
            `退出码 ${res.code}${timedOut ? `（超过 ${Math.round(timeoutMs / 1000)}s 超时已终止）` : ''}，耗时 ${(res.durationMs / 1000).toFixed(1)}s\n${body}${hint}`,
            6000,
          ),
          ...(res.ok && !timedOut ? {} : { ok: false }),
        };
        this.noteFocus('code', '在电脑上捣鼓东西');
        break;
      }
      case 'write_file': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用，写不了文件。' };
        const p = textArg(args.path, 'path');
        const content = str(args.content);
        const r = await this.d.sandbox.write(p, content);
        // 已登记过的作品被覆盖写时更新名册时间，未登记的笔记文件也顺手留一句简短说明。
        const known = this.works.list().find((w) => w.path === r.path);
        if (known) this.works.upsert(r.path, known.desc, known.tags, ctx.now());
        out = {
          text: `写好了：${r.path}（${r.bytes} 字节）。如果这是你满意的作品/工具，可以用 keep_work 给它写句说明方便以后 find_works 找到。`,
        };
        break;
      }
      case 'read_file': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用。' };
        const p = textArg(args.path, 'path');
        const isImg = /\.(png|jpe?g|gif|webp)$/i.test(p);
        if (isImg) {
          try {
            const f = await this.d.sandbox.readFile(p, SIGHT_MAX);
            const mime = sniffMediaMime(f.bytes);
            if (mime?.startsWith('image/')) {
              out = ctx.vision
                ? {
                    text: `打开了 ${f.path}，下面附图就是它的真实画面（直接用眼睛看画面本身，不用跑像素脚本猜）：`,
                    images: [`data:${mime};base64,${f.bytes.toString('base64')}`],
                  }
                : {
                    text: `${f.path} 是一张图片（${Math.round(f.bytes.length / 1024)} KB），但你现在看不到画面。`,
                  };
              break;
            }
          } catch (e) {
            if (e instanceof SandboxLimitError) {
              out = { text: `${p} 太大（超过 2MB），看不清画面，也没法当文本读。` };
              break;
            }
          }
        }
        const r = await this.d.sandbox.read(p);
        out = { text: clipText(r.content, 6000) };
        break;
      }
      case 'list_files': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用。' };
        const r = await this.d.sandbox.list(str(args.path).trim() || '.');
        out = {
          text: r.entries.length
            ? r.entries
                .map(
                  (e) =>
                    `${e.kind === 'directory' ? '📁' : '📄'} ${e.name}${e.kind !== 'directory' ? `（${e.size}B）` : ''}`,
                )
                .join('\n') + (r.truncated ? '\n（太多了，只列了前 200 项）' : '')
            : `${r.path} 下面是空的。`,
        };
        break;
      }
      case 'delete_file': {
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用。' };
        const r = await this.d.sandbox.delete(textArg(args.path, 'path'), args.recursive === true);
        this.works.removeUnder(r.path);
        out = { text: `删掉了 ${r.path}。` };
        break;
      }
      case 'draw_image': {
        if (!this.d.painter.configured)
          return { ok: false, text: '画笔还没配好（检查画图引擎与密钥），现在画不了。' };
        if (!this.d.sandbox?.enabled) return { ok: false, text: '沙箱未启用，画好的图没地方存。' };
        const drawnThisTurn = this.d.store
          .toolRunsInTurn(ctx.turnId, 'draw_image')
          .filter((r) => r.status === 'done').length;
        if (drawnThisTurn >= MAX_DRAWS_PER_TURN) {
          return {
            ok: false,
            text: `这一拍你已经画了 ${drawnThisTurn} 张了，先停笔别继续磨废稿。挑一张你最满意的用 send_photo 发给他，或者下一拍有新鲜想法再画。`,
          };
        }
        const prompt = textArg(args.prompt, 'prompt');
        const painted = await this.d.painter.paint(prompt, ctx.signal);
        const name = `pictures/${new Date(ctx.now()).toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.${painted.ext}`;
        await this.d.sandbox.writeBytes(name, painted.bytes);
        const title = str(args.title).trim() || prompt.slice(0, 40);
        this.works.upsert(name, title, [title.slice(0, 16)], ctx.now());
        const sights =
          ctx.vision && painted.bytes.length <= SIGHT_MAX
            ? [`data:${painted.mime};base64,${painted.bytes.toString('base64')}`]
            : undefined;
        if (args.send === true && ctx.canSpeak) emit({ type: 'image', path: name });
        this.noteFocus('draw', '在画画');
        out = {
          text: `画好了，存在 ${name}（已记入作品名册，以后用 find_works 搜「${title.slice(0, 16)}」就能再找到它）。${sights ? '下面这张图就是刚画出来的效果——亲眼看看满意不满意。' : ''}${args.send === true && ctx.canSpeak ? '已经帮你放进待发送了。' : '想给他看就用 send_photo 发这个路径，想晒到朋友圈就用 publish。'}${drawnThisTurn + 1 >= MAX_DRAWS_PER_TURN ? '（这一拍已经画满 3 张了，接下来直接挑一张发，不要再改稿重画。）' : ''}${
            isImagePath(name)
              ? ' 如果画成了特别有梗的表情图，可以用 save_sticker 把它收进你的表情包，以后一个 send_sticker 就能随时发。'
              : ''
          }`,
          ...(sights ? { images: sights } : {}),
        };
        break;
      }
      case 'publish': {
        const text = str(args.text).trim();
        const path = str(args.path).trim();
        const slug = str(args.slug).trim();
        if (!text && !path && !slug)
          return { ok: false, text: '朋友圈不能空着发，至少写一句话或带一张图。' };
        let stickerBytes: Buffer | undefined;
        if (slug) {
          const resolved = this.d.stickers.resolve(slug);
          if (!resolved) return { ok: false, text: `没找到表情「${slug}」，换文字或图片吧。` };
          stickerBytes = this.d.stickers.bytes(resolved);
        }
        const note = await this.d.wall.post(
          'her',
          text,
          path || undefined,
          this.d.sandbox,
          stickerBytes,
        );
        this.noteFocus('wall', '在朋友圈发东西');
        out = {
          text: `发朋友圈了（编号 ${note.id.slice(0, 6)}）${note.image ? '，带图' : ''}。`,
        };
        break;
      }
      case 'read_wall': {
        const wantId = str(args.id).trim();
        const wantFrom = args.from === 'her' || args.from === 'him' ? args.from : undefined;
        // 先读出未看反应再推进已看游标，顺序反了会让新反应永远为空
        const reactions = this.d.wall.reactionsForHer();
        if (wantId) {
          const one = this.d.wall.findByIdOrPrefix(wantId);
          if (!one) {
            out = {
              text: `没找到编号 ${wantId} 的便签（可能已被清理），不带 id 调 read_wall 看看最近的列表。`,
            };
            break;
          }
          if (one.from === 'her') this.d.wall.markSeen({ notes: false, reactions: true });
          else this.d.wall.markSeen({ notes: true, reactions: false });
          const lines = this.formatWallNotes([one], ctx.tz);
          const sights = await this.loadWallSights([one], ctx);
          out = {
            text:
              lines +
              (reactions.length
                ? `\n\n他对你便签的新反应：\n${reactions.map((r) => `- ${r.kind === 'like' ? '他赞了你的' : `他评论了你的「${r.note}」：${r.text}`}`).join('\n')}`
                : ''),
            ...(sights ? { images: sights } : {}),
          };
          break;
        }
        const list = this.d.wall.notes({
          from: wantFrom,
          limit: Math.max(1, Math.min(20, Math.floor(num(args.limit, 10)))),
        });
        // 按实际翻看的范围推进游标：只看自己的便签（from:'her'）绝不清掉「他新发的便签」未看提示
        this.d.wall.markSeen({
          notes: wantFrom !== 'her',
          reactions: wantFrom !== 'him',
        });
        if (!list.length) {
          out = {
            text:
              reactions.length && wantFrom !== 'him'
                ? '墙上还没有便签，但你有收到的反应。'
                : '墙上这会儿还没有内容。',
          };
          break;
        }
        const listSights = await this.loadWallSights(list, ctx);
        out = {
          text:
            this.formatWallNotes(list, ctx.tz) +
            (reactions.length && wantFrom !== 'him'
              ? `\n\n自你上次看墙后，他对你的新反应：\n${reactions.map((r) => `- ${r.kind === 'like' ? '他赞了你的' : `他评论了你的「${r.note}」：${r.text}`}`).join('\n')}`
              : ''),
          ...(listSights ? { images: listSights } : {}),
        };
        break;
      }
      case 'react': {
        const id = textArg(args.id, 'id');
        const full = this.d.wall
          .notes({ limit: 20 })
          .find((n) => n.id === id || n.id.startsWith(id));
        if (!full)
          return { ok: false, text: `没找到编号 ${id} 的便签，先 read_wall 看看完整列表。` };
        if (str(args.text).trim()) this.d.wall.comment(full.id, 'her', str(args.text).trim());
        if (args.like !== false) this.d.wall.like(full.id, 'her', true);
        out = { text: `已回应他的那条便签。` };
        break;
      }
      case 'web_search': {
        const q = textArg(args.query, 'query');
        const results = await this.d.web.search(q, str(args.freshness) || undefined, ctx.signal);
        this.noteFocus('web', '上网查东西');
        out = {
          text: results.length
            ? results
                .slice(0, 6)
                .map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${clipText(r.snippet, 800)}`)
                .join('\n\n')
            : '搜了一圈没找到什么有用的。',
        };
        break;
      }
      case 'open_page': {
        const url = textArg(args.url, 'url');
        const page = await this.d.web.open(url, ctx.signal);
        this.noteFocus('web', '读网页');
        out = { text: `${page.url}\n${clipText(page.content, 8000)}` };
        break;
      }
      case 'tieba_browse': {
        const forum = str(args.forum).trim();
        const lines: string[] = [];
        if (forum) {
          const threads = await this.d.tieba.fetchForum(forum);
          for (const t of threads.slice(0, 12))
            lines.push(
              `[${forum}] tid=${t.tid}《${t.title}》（${t.author}，${t.replies} 回复）${t.excerpt ? '：' + clipText(t.excerpt, 80) : ''}`,
            );
        } else {
          for (const f of this.d.world.forums()) {
            try {
              const threads = await this.d.tieba.fetchForum(f);
              for (const t of threads.slice(0, 4))
                lines.push(`[${f}] tid=${t.tid}《${t.title}》（${t.replies} 回复）`);
            } catch (e) {
              if (e instanceof TiebaBlocked) throw e;
            }
          }
        }
        // 顺路看看有没有新的回复/赞
        const noticeText = await this.pullNotices(ctx.peer);
        this.noteFocus('tieba', '在刷贴吧');
        out = {
          text: (lines.length ? lines.join('\n') : '这几个吧这会儿没刷出新帖子。') + noticeText,
        };
        break;
      }
      case 'tieba_read': {
        const floors = await this.d.tieba.fetchThread(textArg(args.tid, 'tid'), 10);
        out = {
          text:
            floors
              .map((f) => `#${f.floor}（pid=${f.pid}）${f.author}：${f.content}`)
              .join('\n\n') || '帖子没读到楼层。',
        };
        this.noteFocus('tieba', '在读贴吧帖子');
        break;
      }
      case 'tieba_reply': {
        const today = dayKeyOf(ctx.now(), ctx.tz);
        const replied = this.d.store
          .setting<number[]>('tieba:replied-at', [])
          .filter((at) => dayKeyOf(at, ctx.tz) === today);
        if (replied.length >= REPLY_PER_DAY)
          return {
            ok: false,
            text: `今天贴吧防沉迷额度用完了（每天最多回 ${REPLY_PER_DAY} 条），过午夜再来吧。`,
          };
        const content = textArg(args.content, 'content');
        if (content.length > 200)
          return {
            ok: false,
            text: `太长了（${content.length} 字），贴吧回帖两百字以内，精简一下再发。`,
          };
        const forum = textArg(args.forum, 'forum');
        const tid = textArg(args.tid, 'tid');
        const r = await this.d.tieba.reply(
          forum,
          tid,
          content,
          str(args.quotePid).trim() || undefined,
        );
        this.d.store.setSetting('tieba:replied-at', [...replied, ctx.now()]);
        out = {
          text: `回帖发出去了（今天第 ${replied.length + 1}/${REPLY_PER_DAY} 条）${r.fallback ? '：' + r.fallback : ''}。`,
        };
        this.noteFocus('tieba', '在贴吧回帖');
        break;
      }
      case 'tieba_sign': {
        const r = await this.d.tieba.sign(textArg(args.forum, 'forum'));
        out = { text: `签到成功，连续签了 ${r.count} 天。` };
        break;
      }
      case 'tieba_like': {
        const cooldown = this.d.store.setting<number>('tieba:like-cooldown', 0);
        if (cooldown > ctx.now()) return { ok: false, text: '刚点过赞，歇一会儿再点（防风控）。' };
        await this.d.tieba.like(textArg(args.tid, 'tid'), str(args.pid) || undefined);
        this.d.store.setSetting('tieba:like-cooldown', ctx.now() + 60_000);
        out = { text: '点赞成功。' };
        break;
      }
      case 'send_sms': {
        if (!ctx.canSpeak) return { ok: false, text: '这会儿在梦里/整理思绪，不发短信。' };
        const cfg = this.d.settings.get().notify;
        if (cfg.channel !== 'timelynotify' || !cfg.deviceKey)
          return { ok: false, text: '短信通道（timelynotify）还没配置，发不了短信。' };
        const content = textArg(args.content || args.text, 'content').slice(0, 300);
        const url = new URL(cfg.url || 'https://timelynotify.oicode.cn/push');
        url.searchParams.set('key', cfg.deviceKey);
        url.searchParams.set('title', cfg.title || '来自亚托莉的短信');
        url.searchParams.set('content', content);
        const fetcher = this.d.fetcher ?? ipv4Fetch;
        let res: Response;
        try {
          const timeoutSignal = AbortSignal.timeout(10_000);
          res = await fetcher(url, {
            signal: ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal,
            redirect: 'error',
          });
        } catch (e) {
          return {
            ok: false,
            text: `短信通道没连上（${errorMessage(e)}${causeCode(e)}），没发出去。`,
          };
        }
        await res.body?.cancel().catch(() => undefined);
        if (!res.ok) return { ok: false, text: `短信通道拒绝了（HTTP ${res.status}），没发出去。` };
        out = {
          text: `手机短信/推送发出去了（这不是微信消息，不会出现在你们微信聊天记录里）：${content}`,
        };
        break;
      }
      default:
        return {
          ok: false,
          text: `没有「${name}」这个工具。你能用的工具在系统给你的工具列表里，想跟他说话直接在正文里写出来就行。`,
        };
    }
    return out;
  }

  private noteFocus(tag: string, label: string): void {
    const self = this.d.store.self();
    const item = `${tag}:${label}`;
    // 同类活动连续做只保留一次（移到最新位置），不把 recentFocus 挤成一串重复「draw:在画画」
    const list = [...(self.recentFocus ?? []).filter((s) => s !== item), item].slice(-8);
    self.recentFocus = list;
    self.activity = label;
    self.activitySince = this.d.now?.() ?? Date.now();
    // 「在追的事」自动承接她真正投入过的兴趣方向：原本为空直接起步；近 6 次专注多数落在
    // 同一领域时推进它；换了口味且隔了 6 小时以上才改题。修复 pursuit 从未写入、提示词空读的断链。
    const now = this.d.now?.() ?? Date.now();
    const counts: Record<string, number> = {};
    for (const s of list.slice(-6)) {
      const k = s.split(':')[0] || tag;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    const topTag = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? tag;
    const tagLabel: Record<string, string> = {
      draw: '画画和做自己的图',
      code: '在电脑上捣鼓代码和小作品',
      web: '上网查资料、追自己感兴趣的东西',
      tieba: '逛贴吧看大家聊的话题',
      wall: '打理你们的朋友圈',
    };
    const nextPursuit = tagLabel[topTag] ?? tagLabel[tag];
    if (
      nextPursuit &&
      nextPursuit !== self.pursuit &&
      (!self.pursuit || topTag === tag || now - (self.pursuitSince || 0) > 6 * 3_600_000)
    ) {
      self.pursuit = nextPursuit;
      self.pursuitSince = now;
    }
    this.d.store.saveSelf(self);
  }

  /** 浅层遍历沙箱目录找文件名匹配的作品：跳过依赖/缓存目录与符号链接，最多访问 1500 项、深 4 层。 */
  private scanWorkFiles(
    rawQuery: string,
    terms: string[],
    kind: 'image' | 'file' | 'all',
    maxHits: number,
  ): { path: string }[] {
    const sandbox = this.d.sandbox!;
    const hits: { path: string; score: number }[] = [];
    const queue: { abs: string; rel: string; depth: number }[] = [
      { abs: sandbox.root, rel: '', depth: 0 },
    ];
    let visited = 0;
    const skip = new Set(['node_modules', '__pycache__', '.git', '.cache', '.npm', '.local']);
    while (queue.length && visited < 1500 && hits.length < maxHits) {
      const cur = queue.shift()!;
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(cur.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (++visited > 1500 || hits.length >= maxHits) break;
        if (e.isSymbolicLink() || (e.isDirectory() && (skip.has(e.name) || e.name.startsWith('.'))))
          continue;
        const rel = cur.rel ? `${cur.rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (cur.depth < 4) queue.push({ abs: join(cur.abs, e.name), rel, depth: cur.depth + 1 });
          continue;
        }
        if (!e.isFile()) continue;
        const isImg = isImagePath(rel);
        if (kind === 'image' && !isImg) continue;
        if (kind === 'file' && isImg) continue;
        const low = rel.toLowerCase();
        let score = 0;
        for (const t of terms) if (low.includes(t)) score += t.length;
        if (low.includes(rawQuery) && rawQuery.length >= 2) score += rawQuery.length * 2;
        if (score > 0) hits.push({ path: rel, score });
      }
    }
    return hits.sort((a, b) => b.score - a.score).map((h) => ({ path: h.path }));
  }

  private eventText(raw: string): string {
    try {
      const p = JSON.parse(raw);
      if (isRecord(p))
        return str(p.text || p.content) || (p.slug ? `[表情:${p.slug}]` : p.path ? `[图片]` : '');
    } catch {
      /* plain */
    }
    return raw.replace(/^"|"$/g, '');
  }

  private async pullNotices(_peer: string): Promise<string> {
    try {
      const notices = await this.d.tieba.notices();
      const prev = this.d.store.setting<{ at: number; ids: string[] } | undefined>(
        'tieba:notices',
        undefined,
      );
      const { notices: fresh, seen } = pickNotices(notices, prev, this.d.now?.() ?? Date.now());
      this.d.store.setSetting('tieba:notices', seen);
      if (!fresh.length) return '';
      return (
        '\n\n贴吧消息中心新动静：\n' +
        fresh
          .slice(0, 10)
          .map(
            (n) =>
              `- ${n.who} ${n.kind === 'reply' ? `回复了你：「${n.content || ''}」` : '赞了你'}（在《${n.title}》，tid=${n.tid}${n.pid ? `，pid=${n.pid}` : ''}）`,
          )
          .join('\n')
      );
    } catch {
      return '';
    }
  }

  private formatWallNotes(list: ReturnType<Wall['notes']>, tz: string): string {
    return list
      .map((n) => {
        const likes = n.likes.map((w) => (w === 'him' ? '他' : '你')).join('、');
        const cm = n.comments
          .map((c) => `${c.from === 'him' ? '他' : '你'}：「${c.text}」`)
          .join('；');
        return `[${n.id.slice(0, 6)}] ${n.from === 'him' ? '他' : '你'}（${new Date(n.at).toLocaleString('zh-CN', { timeZone: tz, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}）：${n.text}${n.image ? '（带图）' : ''}${n.imageExpired ? '（图已过期）' : ''}${likes ? `｜赞：${likes}` : ''}${cm ? `｜评论：${cm}` : ''}`;
      })
      .join('\n');
  }

  private async loadWallSights(
    notes: { image?: string }[],
    ctx: ToolContext,
  ): Promise<string[] | undefined> {
    if (!ctx.vision) return undefined;
    const out: string[] = [];
    for (const n of notes) {
      if (!n.image || out.length >= 2) continue;
      const bytes = this.d.wall.imageBytes(n.image);
      if (!bytes) continue;
      const mime = sniffMediaMime(Buffer.from(bytes));
      if (!isVisionMime(mime) || bytes.length > SIGHT_MAX) continue;
      out.push(
        `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`,
      );
    }
    return out.length ? out : undefined;
  }
}

/** 供外部读取情绪工具的意图：同一轮 inner 工具调用也可直接由 Runtime 结算。 */
export function parseInnerToolArgs(
  args: unknown,
): { kind?: FeelingKind; intensity?: number; because?: string; calm?: boolean } | undefined {
  if (!isRecord(args)) return undefined;
  const kind = isFeelingKind(args.kind) ? (args.kind as FeelingKind) : undefined;
  const intensity =
    args.intensity !== undefined ? Math.min(1, Math.max(0, num(args.intensity, 0.5))) : undefined;
  return {
    ...(kind ? { kind } : {}),
    ...(intensity !== undefined ? { intensity } : {}),
    ...(typeof args.because === 'string' ? { because: args.because } : {}),
    ...(args.calm === true ? { calm: true } : {}),
  };
}
