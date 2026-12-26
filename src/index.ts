// 网络栈垫片最先加载：node 24.23 竞速 bug 会让 fetch 全线超时（CDN 上传死），见 net.ts。
import './net.js';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Journal } from './storage/journal.js';
import { Settings } from './settings.js';
import { ModelRouter } from './model/router.js';
import { httpTransport } from './model/http.js';
import type { Endpoint } from './model/types.js';
import { Mind } from './domain/mind.js';
import { LifeMaterial } from './domain/material.js';
import { lifeTools, TOOL_SETS } from './domain/tools.js';
import { EmbeddingClient, dripBackfill } from './domain/embeddings.js';
import { beatDelay } from './domain/state.js';
import {
  dayKeyOf,
  dayStart,
  eveningArousalMinutes,
  localMidnightOf,
  nextWakeAfter,
  sleepDayKeyOf,
  wokeAtToday,
} from './domain/rhythm.js';
import { evolveCloseness, seedCloseness } from './domain/relation.js';
import { Runtime, reactionDelay, trailingDebounce, wakeForMessage } from './runtime/runtime.js';
import { WechatBridge } from './wechat/bridge.js';
import { Stickers } from './stickers.js';
import { Sandbox } from './sandbox.js';
import { TavilyWeb } from './web.js';
import { Tieba, feedDue, pickNotices, type TiebaFeed, type TiebaSeen } from './tieba.js';
import { ImagePainter } from './image.js';
import { createServer } from './server.js';
import { Wall } from './wall.js';
import { WebDavBackup } from './backup.js';
import { WorldSim } from './domain/world.js';
import { People, busyDelay, chatLine } from './domain/people.js';

/** 装配层：把内核、身体、感官与管理面接成一个可运行的进程。
 *  她的一切都在这里获得宿主：数据库、人格、心跳、夜与手眼。 */

// 项目根：src/index.ts → atri/，dist/index.js → atri/（Docker 里 /app/dist → /app）。
// 此前是 '../..'——内核还住在 atri/new/ 时代的遗留，搬根后多跳一层，
// 生产镜像里 root 解析成 '/'，管理页 404、人格与表情目录全丢。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.ATRI_DATA_DIR || join(root, 'data'));
mkdirSync(dataDir, { recursive: true });

const readPrompt = (name: string, fallback: string): string => {
  try {
    return readFileSync(join(root, 'shared', 'prompts', name), 'utf8');
  } catch {
    return fallback;
  }
};

const journal = new Journal(join(dataDir, 'atri.db'), Date.now);
const wall = new Wall(journal.db, dataDir);
const settings = new Settings(journal, process.env, {
  persona: readPrompt('persona.md', '你叫亚托莉，生活在虚拟世界中，有自己的兴趣、记忆和选择。'),
});
const config = () => settings.get();

const stickers = new Stickers(root, dataDir, journal);
const onError = (error: unknown): void => {
  console.error('[atri]', error instanceof Error ? error.message : error);
};
// 她的工作目录：默认在数据目录下（随备份走）。恒创建、由 enabled 现读
// 开关：管理页中途开启沙箱后，工具与材料立刻一致——不需要重启进程才长出手。
const sandboxDir = process.env.ATRI_SANDBOX_DIR || join(dataDir, 'sandbox');
const sandbox = new Sandbox(sandboxDir, {
  enabled: () => config().sandbox.enabled,
  sizeLimitBytes: () => config().sandbox.sizeLimitMb * 1024 * 1024,
  timeoutMs: () => config().sandbox.timeoutMs,
  memoryLimitMb: () => config().sandbox.memoryLimitMb,
  timeZone: () => config().timezone,
  network: () => config().sandbox.network,
  // 她的窝：ATRI_SANDBOX_IMAGE 配置了镜像即启用常驻容器；窝的 /work 就是
  // 上面的工作目录——ATRI_SANDBOX_WORKS 是它在宿主上的真实路径（compose
  // 部署时 bind 挂载发生在宿主引擎，容器内的路径它看不见）。她的家是工作
  // 目录旁边的 nest-home（sandbox.ts 推导），镜像更新时窝自动重建。
  dockerImage: () => process.env.ATRI_SANDBOX_IMAGE || undefined,
  dockerWorks: () => process.env.ATRI_SANDBOX_WORKS || undefined,
  onError: (error) => onError(error),
});
const web = new TavilyWeb(() => config().webSearchKey);
// 她的世界：数据文件在才启用（缺失/坏形状直接炸启动——她的生活不该静默变空）。
const world = new WorldSim(join(root, 'shared', 'world', 'world.json'), journal);
// 她的世界（贴吧）：配置现读——管理页贴 BDUSS 后她随时就能逛；公开回帖
// 受平台的防沉迷管着（一天两条），读与轻互动的频率由她自己拿捏。
const tieba = new Tieba({
  cookie: () => config().tieba.bduss,
  enabled: () => config().tieba.enabled,
  replyEnabled: () => config().tieba.replyEnabled,
});
// 画笔与搜索/向量一样恒注册，工具内部现读配置与开关——管理页中途
// 配好画图渠道后，她下一拍就长出画笔，不用重启。
const painter = new ImagePainter(() => ({
  engine: config().image?.engine ?? 'gpt',
  baseUrl: config().image?.baseUrl ?? '',
  apiKey: config().image?.apiKey ?? '',
  model: config().image?.model ?? '',
  nai: config().image?.nai,
}));
const embeddings = new EmbeddingClient(() => ({
  baseUrl: config().embedding?.baseUrl ?? '',
  apiKey: config().embedding?.apiKey ?? '',
  model: config().embedding?.model ?? '',
}));
// WebDAV 备份：配置现读（管理页填好即生效，不用重启），失败落状态。
// 沙箱根单独传：她的画与日记和数据库一样不可再生。
const backup = new WebDavBackup(
  dataDir,
  () => config().webdav,
  () => config().timezone,
  undefined,
  sandboxDir,
);

// 短信 = 设置里的通知方式（timelynotify 设备推送）；旧部署的 ATRI_SMS_KEY
// 已在 Settings 构造时迁入设置，这里只读配置。
const smsConfigured = (): boolean => {
  const notify = config().notify;
  return notify.channel === 'timelynotify' && Boolean(notify.deviceKey);
};

// 渠道体检：走与真实轮次同一个 transport 与编码——手搓测试请求会让
// "测试通过、聊天失败"在两套代码上各自成立，探针就失去意义。连通测一发
// 最小消息；角色生效在 system 里埋 SYSTEMOK 标记，渠道丢弃 system 时
// 人设与行为契约全部失效（便宜中转的常见病，v5 时代实锤过）。失败不抛
// 而是随结果对象返回：探针的全部意义就是给管理员看上游诊断，这类错误
// 不该被服务端的"操作失败"兜底吞掉。
const asResult = async <T>(probe: () => Promise<T>): Promise<T | { ok: false; error: string }> => {
  try {
    return await probe();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};
const probeEndpoint = (channel: 'primary' | 'fallback' = 'primary'): Endpoint => {
  const endpoint = channel === 'fallback' ? config().fallback : config().primary;
  if (!endpoint) throw new TypeError('请先启用并保存备用渠道');
  if (!endpoint.apiKey || !endpoint.model) throw new TypeError('请先保存模型名称和 API 密钥');
  return endpoint;
};
// 渠道体检：一个请求并行双测——连通（一发最小消息测延迟）+ 角色生效
// （system 哨兵）。两个探测互不依赖，Promise.all 各自捕获失败，一边死
// 不吞另一边的诊断。识图探测不搬（beta 有，main 的 vision 勾选手动维护，
// 探测改配置越权）。
type PersonaProbe = { ok: boolean; reply: string } | { ok: false; error: string };
const channelProbe = (channel: 'primary' | 'fallback' = 'primary') =>
  asResult(async () => {
    const endpoint = probeEndpoint(channel);
    const started = Date.now();
    const [connectivity, persona] = await Promise.all([
      httpTransport(endpoint, [{ role: 'user', content: 'hi' }], [], {
        deadlineAt: Date.now() + Math.min(endpoint.timeoutMs, 60_000),
      }).then(
        () => undefined as { ok: true } | undefined,
        (error: unknown) => error,
      ),
      httpTransport(
        { ...endpoint, maxTokens: 16 },
        [
          {
            role: 'system',
            content:
              '这是一次系统提示测试。无论用户说什么，你的回复必须且只能是以 SYSTEMOK 开头的内容。',
          },
          { role: 'user', content: '你好呀，今天天气怎么样？随便聊聊' },
        ],
        [],
        { deadlineAt: Date.now() + Math.min(endpoint.timeoutMs, 60_000) },
      ).then(
        (completion): PersonaProbe => {
          const reply = completion.message.content.trim();
          return {
            ok: reply.toUpperCase().startsWith('SYSTEMOK'),
            reply: reply.slice(0, 80) || '（空回复）',
          };
        },
        (error: unknown): PersonaProbe => ({
          ok: false,
          error: String(error instanceof Error ? error.message : error),
        }),
      ),
    ]);
    if (connectivity) throw connectivity; // 连通是底线：死了就只有错误信息
    return {
      ok: true as const,
      latencyMs: Date.now() - started,
      model: endpoint.model,
      format: endpoint.format,
      persona,
    };
  });
const embeddingProbe = () =>
  asResult(async () => {
    const embedding = config().embedding;
    if (!embedding?.model) throw new TypeError('请先保存向量模型名称');
    if (!embedding.apiKey) throw new TypeError('请先填写并保存向量模型密钥');
    if (!embedding.baseUrl) throw new TypeError('请先填写并保存向量模型地址');
    const started = Date.now();
    const vectors = await embeddings.embed(['连通性测试']);
    return {
      ok: true as const,
      latencyMs: Date.now() - started,
      dims: vectors[0]?.length ?? 0,
      model: embedding.model,
    };
  });

const router = new ModelRouter(() => settings.routes(), httpTransport, {
  observe: ({ channel, model, completion, error }) => {
    if (completion)
      journal.recordUsage(
        channel,
        model,
        completion.usage.input,
        completion.usage.output,
        completion.usage.cached,
      );
    else if (error) journal.recordUsage(`${channel}:failed`, model, 0, 0, 0);
  },
});

// 会跟她说话的人：室友在宿舍、同学在课上、爸妈在家。
const people = new People(journal, world, router, {
  now: Date.now,
  timeZone: () => config().timezone,
  random: Math.random,
});

const mind = new Mind(
  router,
  journal,
  // 工具恒注册：搜索单独由 TavilyWeb 现读密钥，沙箱由 Sandbox 现读开关——
  // 启动后才配置的"眼"与"手"不再需要重启进程。
  lifeTools(
    journal,
    {
      sandbox,
      web,
      image: painter,
      wall,
      stickers,
      // 她的眼睛：开着，画完的图与打开的图片才进她的视野。
      vision: () => config().primary.vision,
      timezone: () => config().timezone,
      tiebaReply: {
        browse: (forum) =>
          tieba.fetchForum(forum).then((threads) => ({ forum, threads: threads.slice(0, 8) })),
        reply: (forum, tid, content, pid) => tieba.reply(forum, tid, content, pid),
        read: (tid) => tieba.fetchThread(tid, 6),
        sign: (forum) => tieba.sign(forum),
        like: (tid, pid) => tieba.like(tid, pid),
        // 打开贴吧就弹的通知（攒下的赞与回复）：水位记在 kernel_settings——
        // 重启不清零，弹过的不再重弹；首拉只立基线，接入前的旧账不重放。
        // 拉取失败不挡她逛吧：这一下没响而已。
        notices: async () => {
          const c = config();
          if (!c.tieba.enabled || !c.tieba.bduss) return undefined;
          const seen = journal.setting<TiebaSeen | undefined>('tieba:notices', undefined);
          let fresh;
          try {
            fresh = await tieba.notices();
          } catch {
            return undefined;
          }
          const { notices, seen: next } = pickNotices(fresh, seen, Date.now());
          journal.setSetting('tieba:notices', next);
          return notices;
        },
      },
      // 短信 = 通知设置里的 timelynotify 设备推送；10 秒超时 + 整轮取消信号，
      // 上游不回话不能把她这一拍挂死。
      notify: {
        configured: smsConfigured,
        push: async (smsText: string, signal?: AbortSignal) => {
          const notify = config().notify;
          if (notify.channel !== 'timelynotify' || !notify.deviceKey)
            throw new Error('你发不出短信：这条路没通');
          const timeout = AbortSignal.timeout(10_000);
          const response = await fetch(notify.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              device_key: notify.deviceKey,
              title: notify.title,
              body: smsText,
              group: 'atri',
              ttl: 3600,
              sound: 'multiwayinvitation',
            }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          if (!response.ok) throw new Error(`短信推送失败（HTTP ${response.status}）`);
        },
      },
      people,
    },
    Date.now,
  ),
  // 规则 = 生活律 + 表情目录。目录住在稳定前缀里吃供应商前缀缓存
  // （逐轮 material 里的那份按未缓存计费）；目录变动只废一次缓存。
  // 渲染必须确定性（按 slug 排序、固定格式），字节不稳缓存永远 miss。
  () => {
    const life = readPrompt('life.md', '');
    const catalog = stickers.catalogPrompt();
    return catalog ? `${life}\n\n${catalog}` : life;
  },
  () => config().primary.inputTokens,
  TOOL_SETS,
  // 内联表情幻觉的兜底解析：slug、描述、标签都能匹配回目录。
  (query) => stickers.resolve(query),
);

// 黏人度是她自己的属性：配置值只种一次，之后由相处自己长（夜间维护）。
seedCloseness(journal, config().closeness);

// 今晚的入睡推迟分钟数：18 点后的每段热闹（说话、做事）都让身体多清醒
// 一会儿（封顶 60，纯身体数学）。心跳排拍与深夜材料共用同一份数据。
// 同一晚 30 秒内共用一次统计：连发十条不该变成十次全窗扫描。
let arousalMemo: { day: string; at: number; value: number } | undefined;
const tonightArousal = (): number => {
  const c = config();
  const now = Date.now();
  const day = sleepDayKeyOf(now, c.timezone, c.sleepStart, c.sleepEnd);
  if (arousalMemo?.day === day && now - arousalMemo.at < 30_000) return arousalMemo.value;
  // 归属好的那一晚：now 在凌晨尾段时属于昨晚（sleepDayKeyOf），用那一晚
  // 的本地日历日零点（不依赖 UTC 解析的中间猜测，极端正偏移时区也稳）。
  const midnight =
    day === dayKeyOf(now, c.timezone)
      ? localMidnightOf(now, c.timezone)
      : (dayStart(day, c.timezone) ?? localMidnightOf(now, c.timezone));
  const evening = journal
    .peers()
    .flatMap((peer) =>
      journal.eventsBetween(
        peer,
        ['received', 'said', 'experienced'],
        midnight,
        midnight + 86400000,
        300,
      ),
    );
  const value = eveningArousalMinutes(evening, day, c.timezone);
  arousalMemo = { day, at: now, value };
  return value;
};

const material = new LifeMaterial({
  journal,
  stickers,
  timeZone: () => config().timezone,
  sandboxEnabled: () => sandbox.enabled,
  sandboxFiles: async () => {
    if (!sandbox.enabled) return undefined;
    try {
      return (await sandbox.list('.')).entries;
    } catch {
      return undefined;
    }
  },
  // 她画过的图：pictures/ 清单（最近 40 张）——画布上有什么浮回来，
  // 想再发同一张直接发 path，不重画（beta 实测的 token 节约）。
  sandboxPictures: async () => {
    if (!sandbox.enabled) return undefined;
    try {
      const { entries } = await sandbox.list('pictures');
      return entries.filter((e) => e.kind === 'file').map((e) => ({ name: e.name }));
    } catch {
      return undefined; // 还没画过第一张：目录不存在，正常
    }
  },
  webConfigured: () => Boolean(config().webSearchKey),
  vision: () => config().primary.vision,
  // 画笔 = 画图渠道 + 手（画好的图要落进沙箱才发得出去）。
  imageConfigured: () => Boolean(config().image) && sandbox.enabled,
  embeddings: config().embedding ? embeddings : undefined,
  sleepDelay: tonightArousal,
  sleepStart: () => config().sleepStart,
  sleepEnd: () => config().sleepEnd,
  wall,
  world,
  // 微信的门：她得知道自己发不发得出去。
  wechatRejected: () => bridge.doorClosed,
  people,
  // 她刷到的贴吧热帖：最多六小时换一批（一天最多四次）——她不调工具也
  // 看得见自己的世界在聊什么。贴吧关着或没凭据就不刷；熔断、断网沿用
  // 上次刷到的，不为一条材料去撞墙。
  tiebaFeed: async (now) => {
    const seen = journal.setting<TiebaFeed | undefined>('tieba:feed', undefined);
    if (!feedDue(seen, now)) return seen?.items;
    const c = config();
    if (!c.tieba.enabled || !c.tieba.bduss) return seen?.items;
    let items;
    try {
      items = await tieba.headlines(world.forums());
    } catch {
      return seen?.items;
    }
    if (!items.length) return seen?.items;
    journal.setSetting('tieba:feed', { at: now, items });
    return items;
  },
  now: Date.now,
});

const bridge = new WechatBridge(journal, onError, {
  stickers,
  sandbox,
  dataDir,
});

/** 睡着的她没有心跳：排进睡眠窗的时刻一律推到她醒来（与入站消息同一套
 *  折窗数学）。settings 就绪后才定义，心跳排期与到点的心事都走它。 */
const fold = (at: number): number => {
  const c = config();
  return nextWakeAfter(at, c.timezone, c.sleepStart, c.sleepEnd, tonightArousal());
};

/** 到点的心事把她叫去的时刻：最近一个还没提的有日子的心事（没有就 undefined）。 */
const dueBeat = (peer: string): number | undefined => {
  const due = journal.nextDue(peer);
  return due === undefined ? undefined : fold(due);
};

// 下一拍：人格节拍 + 抖动 + 睡眠窗。心跳关掉就不再排拍。
const nextBeat = (peer: string): number | undefined => {
  const c = config();
  if (!c.heartbeat) return undefined;
  const now = Date.now();
  const self = journal.self();
  // 无聊/想念从今天醒来那一刻起算：一觉睡醒不是「六个小时没人刺激」。
  const natural = fold(
    now +
      beatDelay(
        self,
        now,
        self.closeness,
        Math.random(),
        wokeAtToday(now, c.timezone, c.sleepStart, c.sleepEnd, tonightArousal()),
      ),
  );
  // 到点的心事不是单独的拍：它把最近的一拍提前到这里。
  const due = dueBeat(peer);
  return due === undefined ? natural : Math.min(natural, due);
};

const runtime = new Runtime(journal, mind, {
  persona: () => config().persona,
  material: (turn) => material.build(turn.peer, turn).then((built) => built.material),
  send: (peer, part) => bridge.send(peer, part),
  nextBeat,
  dueBeat,
  onComposing: (peer, active) => bridge.composing(peer, active),
  onError,
  timeoutMs: () => config().turnTimeoutMs,
  // 睡着的她收不到消息：睡眠窗内到达的话推迟到醒来——深夜秒回是机器。
  // 离醒来不到半小时的话，他这一声就是闹钟（见 wakeForMessage），她知道
  // 自己是被吵醒的。她在忙也要等：上课时手机搁在抽屉里，和身边的人说话
  // 时不盯着屏幕（已经在聊了就不挡）。半句话（连词/逗号收尾）多等两秒，
  // 下文合并进来一起答，不对着半句抢答。
  incomingDue: (content: string, peer: string) => {
    const c = config();
    const now = Date.now();
    const last = journal.conversation(peer, 1).at(-1)?.created_at;
    const held = busyDelay({
      inClass: world.inClassAt(now, c.timezone),
      talking: journal
        .eventsBetween(peer, ['social'], now - 10 * 60_000, now + 1, 5)
        .some((event) => chatLine(event)?.via === 'face'),
      engaged: last !== undefined && now - last < 5 * 60_000,
      random: Math.random,
    });
    const due = now + c.debounceMs + trailingDebounce(content) + held;
    return wakeForMessage(
      due,
      nextWakeAfter(due, c.timezone, c.sleepStart, c.sleepEnd, tonightArousal()),
    );
  },
  concurrency: () => config().concurrency,
  // 聊完后的安静期下限：话音刚落她又「主动想起你」不是人——至少 25 分钟。
  quietMs: 25 * 60_000,
  pacing: () => true,
  // 开口反应（beta reactionMs 语义）：首气泡发送前的一小段"她想了一下"
  // ——热对话（两分钟内有来往）0.8–2s，冷启动/心跳 1–4s。与思考并行，
  // 不串行加时；`conversation(peer, 1)` 只取最近一条的 created_at，每轮
  // 一次 16 字节行读，开销可忽略。
  reactionMs: (peer: string) => {
    const last = journal.conversation(peer, 1).at(-1)?.created_at;
    return reactionDelay(last, Date.now());
  },
  stickerSlugs: () => new Set(stickers.list().map((item) => item.slug)),
  vision: () => config().primary.vision,
  readFile: (_peer: string, path: string, maxBytes: number) =>
    Promise.resolve(bridge.readMedia(path, maxBytes)),
});

function unscheduleBeats(): void {
  for (const peer of journal.peers()) journal.unschedule(peer, 'beat');
}
// 启动时若心跳关着，清掉上个进程遗留的 beat 排期，不然到点仍会跑一拍；
// 运行中只在 true→false 切换时清——绑定时 approve 主动排的首拍不受影响。
let heartbeatWasOn = config().heartbeat;
if (!heartbeatWasOn) unscheduleBeats();

/** 周期任务排期：日记与整理各自每天一次（日记点 + 1 小时）；心跳开着但
 *  没有下一拍时补种一拍。beat 链平时自我续排（跑完一拍排下一拍），唯独
 *  第一拍没有母亲——冷启动、迁移换库、开关刚打开，kernel_jobs 里都没有
 *  beat 行，她的意识会永远静默（部署实锤：容器跑 1 小时零调用零 muse）。
 *  幂等：有排期或正在跑就不动。 */
function ensureRecurringJobs(): void {
  const c = config();
  const now = Date.now();
  const jobs = journal.jobs();
  for (const peer of journal.peers()) {
    for (const kind of ['diary', 'tidy'] as const) {
      if (jobs.some((job) => job.peer === peer && job.kind === kind)) continue;
      if (journal.turnRunning(peer, kind)) continue;
      const hour = kind === 'diary' ? c.diaryHour : (c.diaryHour + 1) % 24;
      journal.schedule(peer, kind, nextLocalHour(now, hour, c.timezone));
    }
    if (
      c.heartbeat &&
      !jobs.some((job) => job.peer === peer && job.kind === 'beat') &&
      !journal.turnRunning(peer, 'beat')
    ) {
      const due = nextBeat(peer);
      if (due !== undefined) runtime.schedule(peer, due);
    }
    // 到点的心事把排着的那一拍拉过来：每一轮的收尾已经对过表，这里是
    // 兜底（部署换库清掉旧排期后的缺口在这里补上）。
    const due = c.heartbeat ? dueBeat(peer) : undefined;
    if (due !== undefined) journal.pullEarlier(peer, 'beat', due);
  }
}

/** 目标时区里下一个 hour 点整。DST 变更日最多偏一小时，中国时区无此问题。 */
function nextLocalHour(now: number, hour: number, timeZone: string): number {
  const midnight = localMidnightOf(now, timeZone);
  let candidate = midnight + hour * 3_600_000;
  if (candidate <= now) candidate += 86_400_000;
  return candidate;
}

// 管理密码：环境变量优先；没有就生成一次并写进数据目录。
function adminPassword(): string {
  if (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 12)
    return process.env.ADMIN_PASSWORD;
  const secretPath = join(dataDir, 'admin-secret.txt');
  if (existsSync(secretPath)) {
    const saved = readFileSync(secretPath, 'utf8').trim();
    if (saved.length >= 12) return saved;
  }
  const secret = randomBytes(12).toString('base64url');
  writeFileSync(secretPath, secret, { mode: 0o600 });
  return secret;
}

const app = createServer({
  password: adminPassword(),
  settings,
  journal,
  router,
  runtime,
  bridge,
  stickers,
  sandbox,
  onConfigChange: () => {
    const heartbeatOn = config().heartbeat;
    if (heartbeatWasOn && !heartbeatOn) unscheduleBeats();
    heartbeatWasOn = heartbeatOn;
    ensureRecurringJobs();
    // 沙箱的联网/内存/时区改了，窝要跟着重建——保存配置的那一刻核对一次。
    sandbox.ready().catch(onError);
  },
  channelProbe,
  embeddingProbe,
  backup,
  // https 由外部反代终结时置 true，session cookie 加 Secure 标志
  // （.env.example 的 COOKIE_SECURE，此前声明了但从未接线）。
  secureCookie: process.env.COOKIE_SECURE === 'true',
  staticRoot: join(root, 'public'),
  assetsRoot: join(root, 'assets', 'stickers'),
  customStickersRoot: join(dataDir, 'custom'),
  mediaDir: join(dataDir, 'media'),
  wall,
  world,
});

const port = Number(process.env.ATRI_PORT || 3000);
const host = process.env.ATRI_BIND || '127.0.0.1';

function startBackgroundMaintenance(): void {
  // 夜间排期、关系演化、终态清扫与向量滴灌都是分钟级维护：低频定时器，
  // 空闲时零开销。清扫幂等且便宜（旧库迁入后引用集会放大，这里是它们
  // 唯一的退场通道）。
  const night = setInterval(() => {
    evolveCloseness(journal, Date.now(), config().timezone);
    // 真歧义（sendmessage 超时/断连）10 分钟判死自愈：封通道等确认的
    // 语义有时限，管理员不在时她不该对着满队列闭嘴一整天。确定性失败
    // （上传 5xx/文件不存在）在发送链上已直接 failed，到不了这里。
    journal.expireUnknown(10 * 60_000);
    journal.pruneUsage(90 * 86_400_000);
    // 过程数据（终态轮次/投递件/工具计量）7 天退场：她是长驻进程，
    // 清理不能只在启动时做一次。
    journal.pruneTerminal(7 * 86_400_000);
    journal.pruneToolRuns(7 * 86_400_000);
    ensureRecurringJobs();
  }, 10 * 60_000);
  night.unref();
  evolveCloseness(journal, Date.now(), config().timezone);
  ensureRecurringJobs();
  const drip = setInterval(() => {
    const client = config().embedding ? embeddings : undefined;
    if (!client?.configured) return;
    // 向量不可用已在 embed 内指数退避并静默降级词面召回，不再每 5 分钟刷 error 日志。
    for (const peer of journal.peers()) dripBackfill(journal, client, peer).catch(() => {});
  }, 5 * 60_000);
  drip.unref();
  // 收到的图片只在对话窗口（逐字历史的条数）内会被读到：窗口之外的文件永远
  // 没人再看。启动与每天各扫一次，引用集之外即孤儿（写入与扫描同一进程，
  // 时序上先落盘后入事件——扫掉的只可能是早已无人引用的）。
  const sweep = setInterval(sweepMedia, 24 * 3_600_000);
  sweep.unref();
  sweepMedia();
  // WebDAV 每日备份：凌晨 4 点（错开 3 点她的日记与 4 点+1h 的整理），
  // 定时器 10 分钟一查，过点即补；同一日期只备一次。失败不中断进程，
  // 状态在管理页可见，明天同一时间自动重试。
  const backupTimer = setInterval(() => {
    backup.tick(Date.now()).catch(onError);
  }, 10 * 60_000);
  backupTimer.unref();
  backup.tick(Date.now()).catch(onError); // 启动即查：停机跨天的缺口当天补上
  // 她的窝：启动时核对一次（不在就建、停了就拉起、配置变了就重建）。崩了
  // 引擎会自己拉起，这里兜的是部署与改配置之后的头一回。
  sandbox.ready().catch(onError);
}

function sweepMedia(): void {
  let files: string[];
  try {
    files = readdirSync(join(dataDir, 'media'));
  } catch {
    return;
  }
  // 引用集在 SQL 侧先筛含 media 字段的行，不再逐条解析整部聊天史。
  const referenced = new Set<string>();
  for (const peer of journal.peers())
    for (const path of journal.referencedMedia(peer)) referenced.add(path);
  let swept = 0;
  for (const file of files)
    if (!referenced.has(`media/${file}`)) {
      rmSync(join(dataDir, 'media', file), { force: true });
      swept++;
    }
  if (swept) console.log(`[atri] swept ${swept} orphan media files`);
}

app
  .listen({ port, host })
  .then(() => {
    console.log(`atri listening on http://${host}:${port}`);
    bridge.start(runtime);
    runtime.start();
    startBackgroundMaintenance();
  })
  .catch((error) => {
    onError(error);
    process.exit(1);
  });

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // 优雅收口若卡在某个悬挂请求上，不能拖住容器重启：8 秒强制收尾。
  const hardExit = setTimeout(() => process.exit(1), 8000);
  hardExit.unref();
  try {
    // 先关 HTTP（等在途请求收尾），再停心跳与桥，最后落库收口。
    await app.close();
    await runtime.stop();
    await bridge.stop();
    journal.close();
  } catch (error) {
    onError(error);
  } finally {
    clearTimeout(hardExit);
    process.exit(0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// 游离 Promise 拒决不把长驻进程直接打死：记错误日志，主循环照常活着。
process.on('unhandledRejection', (reason) => onError(reason));
