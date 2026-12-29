import type { Store, Bubble } from '../db/store.js';
import type { ModelGateway } from '../llm/gateway.js';
import type { Settings } from '../settings.js';
import { canonicalJson, errorMessage } from '../util.js';
import { foldSleep, inSleepWindow, localMidnightOf, localTime, wakeForIncoming } from '../time.js';
import { PromptBuilder } from './prompt.js';
import { parseSpeech } from './speech.js';
import { TOOL_DEFS, ToolBox, type ToolContext, type ToolOutput } from './tools.js';
import { beatDelay, computeAwakeAt } from './heart.js';
import { evolveCloseness, seedCloseness } from './relation.js';
import type { WorldSim } from './world.js';
import type { People } from './people.js';
import type { Recollection } from './memory.js';
import { dripBackfill, type EmbeddingClient } from './embeddings.js';
import type { Stickers } from '../media/stickers.js';
import type { WechatBridge } from '../external/wechat/bridge.js';
import { Tieba, FEED_EVERY_MS, feedDue, type TiebaFeed } from '../external/tieba.js';
import type { Wall } from '../media/wall.js';
import type { WebDavBackup } from './backup.js';

export type TurnMode = 'chat' | 'beat' | 'diary';

export interface RuntimeDeps {
  store: Store;
  settings: Settings;
  gateway: ModelGateway;
  prompt: PromptBuilder;
  tools: ToolBox;
  memory: Recollection;
  world: WorldSim;
  people: People;
  stickers: Stickers;
  wall: Wall;
  bridge: WechatBridge;
  tieba: Tieba;
  embeddings?: EmbeddingClient;
  backup?: WebDavBackup;
  dataDir: string;
  now?: () => number;
  random?: () => number;
  log?: (msg: string) => void;
  onError?: (error: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

export class LifeRuntime {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (msg: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  private timer?: ReturnType<typeof setTimeout>;
  private timerId = 0;
  private dueAt = Infinity;
  private working = false;
  private dirty = false;
  private stopped = false;
  /** 兜底看门狗：即使某条外部 Promise 卡死或定时器状态异常，每 30s 也能把过期任务重新拉起。 */
  private watchdog?: ReturnType<typeof setInterval>;
  private loopStartedAt = 0;
  /** 已因 CDN 瞬时上传失败自动重试过一次的图片/表情 outbox id，防无限重发。 */
  private readonly mediaRetriedIds = new Set<string>();

  /** 每 peer 一把逻辑锁：不取消已排队的回复，只在跑完当前轮后接着跑新消息。 */
  private readonly peerBusy = new Set<string>();
  private readonly peerChatDirty = new Set<string>();
  private lastMaintenanceAt = 0;
  private dripRunning = false;
  private maintenanceRunning = false;
  private readonly typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 正在跑的轮次取消控制器：看门狗强杀或 stop() 时必须真正 abort，否则旧轮次后台继续画/发。 */
  private activeTurn?: { abort: AbortController; startedAt: number; peer: string; mode: string };

  constructor(private readonly d: RuntimeDeps) {
    this.now = d.now ?? Date.now;
    this.random = d.random ?? Math.random;
    this.log = d.log ?? ((m) => console.log(`[atri] ${m}`));
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.d.prompt.readMediaDataUri = (p, mime) => {
      const bytes = this.d.bridge.readMedia(p, 5 * 1024 * 1024);
      return bytes ? `data:${mime};base64,${bytes.toString('base64')}` : undefined;
    };
  }

  start(): void {
    this.stopped = false;
    // 上次进程被杀留下的 running 轮次与超 30 分钟工具记录回收，避免永远「进行中」
    const interrupted = this.d.store.reapRunningTurns();
    for (const t of interrupted) {
      if (t.kind !== 'chat') continue;
      // tick 是先删 chat job 再跑轮次：进程中途被杀 chat 拍就彻底丢了；只在他还有话没被回上时补回。
      if (this.d.store.hasUnansweredIncoming(t.peer))
        this.d.store.schedule(t.peer, 'chat', this.now() + 2_000);
    }
    this.d.store.pruneOperational();
    seedCloseness(this.d.store, this.d.settings.get().closeness);
    this.d.bridge.start(this);
    this.ensureBaselineJobs();
    this.pumpOutbox().catch((e) => this.d.onError?.(e));
    this.kick(this.now() + 500);
    if (!this.watchdog) {
      this.watchdog = setInterval(() => this.watchdogTick(), 30_000);
      this.watchdog.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
    for (const t of this.typingTimers.values()) clearTimeout(t);
    this.typingTimers.clear();
    this.activeTurn?.abort.abort(new Error('运行时停止，主动取消当前轮次'));
    await this.d.bridge.stop();
  }

  private ensureBaselineJobs(): void {
    const now = this.now();
    for (const peer of this.d.store.peers()) {
      if (!this.d.store.jobs().some((j) => j.peer === peer && j.kind === 'beat')) {
        this.d.store.schedule(peer, 'beat', this.nextBeatTime(now));
      }
      this.scheduleWorryIfMissing(peer, now);
    }
  }

  notifyScheduled(): void {
    this.kick(this.now());
  }

  /** 收他的消息：落账、排 chat（带防抖/忙碌/睡眠折叠）、立刻唤醒调度器。
   *  绝不取消 outbox 里她已写好准备发的话。 */
  receive(peer: string, eventKey: string, content: string): void {
    const cfg = this.d.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    const now = this.now();
    // 连发尾随防抖：在他连续打字时把窗口顺延到最后一句话 + debounceMs
    const pendingJob = this.d.store.jobs().find((j) => j.peer === peer && j.kind === 'chat');
    let due = now + cfg.debounceMs + Math.floor(this.random() * 600);
    if (pendingJob && pendingJob.due_at > now)
      due = Math.max(due, Math.min(now + 8_000, pendingJob.due_at));

    // 上课时若 5 分钟内刚给他发过话（热聊中），不额外多等；lastDeliveredAt 是她最近投递出去的时刻。
    const inClass = this.d.world.inClassAt(now, tz);
    const lastSpokeRecently = now - this.d.store.self().lastDeliveredAt < 5 * 60_000;
    if (inClass && !lastSpokeRecently) due += Math.round(20_000 + this.random() * 60_000);

    due = wakeForIncoming(
      foldSleep(due, tz, cfg.sleepStart, cfg.sleepEnd, 0),
      tz,
      cfg.sleepStart,
      cfg.sleepEnd,
      this.random,
    );

    const fresh = this.d.store.receive(peer, eventKey, content, due);
    if (!fresh) return;
    this.d.store.setSetting('social:touch', now);

    // 门由他重新推开：状态存在 bridge 里，receiveOne 已 setDoor(false)。
    this.kick(due);
    this.pumpOutbox().catch((e) => this.d.onError?.(e));
  }

  kick(at: number): void {
    if (this.stopped || !Number.isFinite(at)) return;
    // working 期间外部 kick 一律置 dirty，由当前 runLoop 在本轮结束后按最新 jobs 表统一排期，
    // 绝不在思考途中改动 this.timer / this.dueAt（避免与定时器回调互相覆盖句柄）。
    if (this.working) {
      this.dirty = true;
      return;
    }
    this.arm(at);
  }

  private arm(at: number): void {
    if (this.stopped || at >= this.dueAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = at;
    const delayMs = Math.max(0, Math.min(2_147_483_647, at - this.now()));
    const myId = ++this.timerId;
    const myTimer = setTimeout(() => {
      // 身份守卫：只有“当前这一只”定时器触发才允许清空 this.timer/dueAt；
      // 迟到或被替换的旧定时器回调绝不能抹掉新定时器。
      if (this.timer !== myTimer || this.timerId !== myId) return;
      this.timer = undefined;
      this.dueAt = Infinity;
      this.runLoop().catch((e) => this.d.onError?.(e));
    }, delayMs);
    this.timer = myTimer;
    this.timerId = myId;
    this.timer.unref?.();
  }

  private watchdogTick(): void {
    if (this.stopped) return;
    const now = this.now();
    // 一轮思考正常有 turnTimeoutMs 兜底，超过它再多给 2 分钟仍卡着，强制释放 working 锁重新调度
    const turnTimeout = this.d.settings.get().turnTimeoutMs || 360_000;
    if (this.working && now - this.loopStartedAt > turnTimeout + 120_000) {
      this.d.onError?.(
        new Error(
          `调度循环超过 ${Math.round((now - this.loopStartedAt) / 1000)}s 未完成，看门狗强制重排`,
        ),
      );
      // 先真掐断仍在跑的模型流/工具信号，防旧轮次在后台继续产副作用
      this.activeTurn?.abort.abort(new Error('看门狗判定整轮卡死，强制取消'));
      this.working = false;
      this.dirty = true;
      for (const p of this.peerBusy) this.peerBusy.delete(p);
      // 卡死轮次可能吃掉过 chat 拍，确认库里还有没有没发的消息；有未回应来信就补排 chat。
      for (const peer of this.d.store.peers()) {
        if (
          !this.d.store.jobs().some((j) => j.peer === peer && j.kind === 'chat') &&
          this.d.store.hasUnansweredIncoming(peer)
        ) {
          this.d.store.schedule(peer, 'chat', now + 1_000);
        }
      }
    }
    const jobs = this.d.store.jobs();
    const nextDue = jobs.length ? Math.min(...jobs.map((j) => j.due_at)) : Infinity;
    // 无定时器或已有任务过期超过 15s 还没被接走：立即 kick
    if (!this.timer || (Number.isFinite(nextDue) && nextDue <= now - 15_000)) {
      this.kick(Math.min(now, Number.isFinite(nextDue) ? nextDue : now));
    }
  }

  private async runLoop(): Promise<void> {
    if (this.working) {
      this.dirty = true;
      return;
    }
    this.working = true;
    this.loopStartedAt = this.now();
    try {
      do {
        this.dirty = false;
        let nextAt: number | undefined;
        try {
          nextAt = await this.tick();
        } catch (e) {
          this.d.onError?.(e);
          nextAt = this.now() + 5_000;
        }
        // 必须以 tick 完成后的当前时刻重新核对 jobs 表：防止 tick 内计算出的 nextAt 已被新 kick 超越
        const all = this.d.store.jobs();
        const jobDue = all.length ? Math.min(...all.map((j) => j.due_at)) : Infinity;
        const target = Math.min(nextAt ?? Infinity, jobDue);
        if (Number.isFinite(target)) this.arm(target);
      } while (this.dirty && !this.stopped);
    } finally {
      this.working = false;
      // 收尾保险：working 转 false 后，若数据库里仍有未来/已到期任务却没有任何定时器在等，立刻补一个
      if (!this.stopped && !this.timer) {
        const all = this.d.store.jobs();
        if (all.length) {
          const due = Math.min(...all.map((j) => j.due_at));
          this.arm(Math.min(due, this.now() + 5_000));
        }
      }
    }
  }

  async tick(): Promise<number | undefined> {
    const now = this.now();
    const cfg = this.d.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    this.d.store.expireStaleOutbox(120_000);

    // 先投递已经排队的话（回复他优先）
    await this.pumpOutbox();

    // 后台维护（低频）：本地排期与数据库部分同步做完；贴吧、备份、NPC 模型生成等
    // 外部慢请求扔到后台单飞执行，绝不能卡在到期聊天任务（回复用户）前面。
    this.maintenance(now, tz);

    // 同一拍到期的任务（如 beat + diary 同时撞上）在一轮里全部处理，不留一分钟后的孤儿任务
    const dueJobs = this.d.store
      .jobs()
      .filter((j) => j.due_at <= now)
      .sort((a, b) => a.due_at - b.due_at);

    for (const dueJob of dueJobs) {
      const { peer, kind } = dueJob;
      // 只清这一刻已到点的任务，不误删运行途中新排上的同名任务
      this.d.store.db
        .prepare('DELETE FROM kernel_jobs WHERE peer=? AND kind=? AND due_at<=?')
        .run(peer, kind, now);

      if (kind === 'chat') {
        if (this.peerBusy.has(peer)) {
          this.peerChatDirty.add(peer);
          this.d.store.setJob(peer, 'chat', now + 3_000);
        } else {
          await this.runChatSafe(peer);
        }
      } else if (kind === 'beat') {
        const sleeping = inSleepWindow(
          localTime(now, tz).hour * 60 + localTime(now, tz).minute,
          cfg.sleepStart,
          cfg.sleepEnd,
        );
        const hasPendingChat = this.d.store
          .jobs()
          .some((j) => j.peer === peer && j.kind === 'chat');
        if (!this.peerBusy.has(peer) && !sleeping && !hasPendingChat && cfg.heartbeat) {
          await this.runBeatSafe(peer);
        }
        this.scheduleNextBeat(peer, this.now());
      } else if (kind === 'diary') {
        if (!this.peerBusy.has(peer)) await this.runDreamSafe(peer);
        this.scheduleDiary(peer);
      } else if (kind === 'worry') {
        const dueW = this.d.store.dueWorries(peer);
        if (!this.peerBusy.has(peer) && dueW.length) {
          // last-wake 只在处理成功后记账：失败不压住 2h，由 scheduleWorryWake 落到 5 分钟后重试
          const listText = dueW.map((w) => `「${w.content}」`).join('、');
          const ok = await this.runBeatSafe(
            peer,
            `有一件挂着的事到时间了：${listText}。想想现在该怎么处理——该跟他说就用正文直接说，该记下结果用 remember；已经处理完、不用再惦记的非周期事用 let_go 放下。`,
          );
          if (ok) {
            this.d.store.setSetting(`worry:last-wake:${peer}`, this.now());
            for (const w of dueW) {
              if (w.recurring) this.d.store.rolloverWorry(peer, w.id, tz);
              // 一次性到点事项处理成功后自动了结：否则它永远排在心事榜第一并每 2 小时重催同一件事
              else this.d.store.settleWorries(peer, [w.id]);
            }
          }
        }
        this.scheduleWorryWake(peer);
      }

      if (this.stopped) break;
    }
    // 跑完一轮后，如果期间来了新 chat 消息或本轮排了新 job，立刻接着转
    if (dueJobs.length) this.pumpOutbox().catch((e) => this.d.onError?.(e));

    const remaining = this.d.store.jobs();
    const nextJobDue = remaining.length ? Math.min(...remaining.map((j) => j.due_at)) : Infinity;
    const nextOutbox = this.d.store.peers().some((p) => this.d.store.pendingOutbox(p).length > 0)
      ? now + 3_000
      : Infinity;
    return Math.min(nextJobDue, nextOutbox);
  }

  private scheduleNextBeat(peer: string, from: number): void {
    const cfg = this.d.settings.get();
    if (!cfg.heartbeat) {
      this.d.store.unschedule(peer, 'beat');
      return;
    }
    const at = this.nextBeatTime(from);
    this.d.store.schedule(peer, 'beat', at);
  }

  private nextBeatTime(from: number): number {
    const cfg = this.d.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    const self = this.d.store.self();
    const awakeSince = computeAwakeAt(from, tz, cfg.sleepEnd);
    const delay = beatDelay(self, from, self.closeness, this.random(), awakeSince);
    const next = foldSleep(
      from + delay,
      tz,
      cfg.sleepStart,
      cfg.sleepEnd,
      10 * 60_000,
      this.random,
    );
    return Math.max(from + 3 * 60_000, next);
  }

  private scheduleDiary(peer: string): void {
    const cfg = this.d.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    const now = this.now();
    const midnight = localMidnightOf(now, tz);
    let due = midnight + cfg.diaryHour * 3_600_000;
    // 当天日记时点已过或只剩不足 20 分钟：直接排明天，绝不用 now+1min 原地自旋
    if (due <= now + 20 * 60_000) due += 86_400_000;
    // 轻微随机（±10 分钟）避免机械准点
    due += Math.round((this.random() - 0.5) * 20 * 60_000);
    this.d.store.setJob(peer, 'diary', Math.max(now + 20 * 60_000, due));
  }

  private scheduleWorryWake(peer: string): void {
    const nextDue = this.d.store.nextWorryDue(peer);
    this.d.store.unschedule(peer, 'worry');
    if (nextDue !== undefined) {
      const cfg = this.d.settings.get();
      const tz = cfg.timezone || 'Asia/Shanghai';
      const now = this.now();
      // 心事到点叫醒；同一批心事若一直放不下，2 小时内最多催一次，绝不每秒空转
      const lastWake = this.d.store.setting<number>(`worry:last-wake:${peer}`, 0);
      const earliest = lastWake
        ? Math.max(now + 5 * 60_000, lastWake + 2 * 3_600_000)
        : now + 5 * 60_000;
      const raw = nextDue <= now ? earliest : Math.max(earliest, nextDue);
      const at = foldSleep(Math.max(now + 5 * 60_000, raw), tz, cfg.sleepStart, cfg.sleepEnd, 0);
      this.d.store.setJob(peer, 'worry', at);
    }
  }

  private maintenance(now: number, tz: string): void {
    if (now - this.lastMaintenanceAt < 60_000) return;
    this.lastMaintenanceAt = now;
    // 周期清理运维流水（原先只在启动时 prune 一次，长跑进程表会无限增长）
    if (now - Number(this.d.store.setting('ops:last-prune', 0)) > 6 * 3_600_000) {
      this.d.store.setSetting('ops:last-prune', now);
      try {
        this.d.store.pruneOperational();
      } catch (e) {
        this.d.onError?.(e);
      }
    }
    const cfg = this.d.settings.get();

    evolveCloseness(this.d.store, now, tz);
    for (const peer of this.d.store.peers()) {
      this.scheduleDiaryIfMissing(peer, now);
      this.scheduleWorryIfMissing(peer, now);
    }

    // 向量滴灌：不阻塞思考主链路，且上一轮没灌完不叠跑
    if (this.d.embeddings?.configured && !this.dripRunning) {
      this.dripRunning = true;
      dripBackfill(this.d.store, this.d.embeddings, undefined, 32)
        .catch(() => undefined)
        .finally(() => {
          this.dripRunning = false;
        });
    }

    // 外部慢 I/O（贴吧 curl 单吧最长 30s、NPC 模型生成最长 25s）：后台单飞
    if (this.maintenanceRunning) return;
    this.maintenanceRunning = true;
    void this.externalMaintenance(now, tz, cfg.sleepStart, cfg.sleepEnd)
      .catch((e) => this.d.onError?.(e))
      .finally(() => {
        this.maintenanceRunning = false;
      });
  }

  private async externalMaintenance(
    now: number,
    tz: string,
    sleepStart: number,
    sleepEnd: number,
  ): Promise<void> {
    const cfg = this.d.settings.get();
    // 贴吧热帖后台刷新（纯外部请求，不触发模型）
    if (cfg.tieba.enabled && this.d.world.forums().length) {
      const feed = this.d.store.setting<TiebaFeed | undefined>('tieba:feed', undefined);
      if (
        feedDue(feed, now) &&
        now - Number(this.d.store.setting('tieba:feed-try', 0)) > FEED_EVERY_MS
      ) {
        this.d.store.setSetting('tieba:feed-try', now);
        try {
          const items = await this.d.tieba.headlines(this.d.world.forums());
          if (items.length) this.d.store.setSetting('tieba:feed', { at: now, items });
        } catch (e) {
          if (isTiebaBlocked(e))
            this.d.store.setSetting('tieba:blocked-until', (e as { until: number }).until);
        }
      }
    }

    // 每日 WebDAV 备份
    await this.d.backup?.tick(now).catch(() => undefined);

    // 朋友的消息偶发落到世界里（只在非睡眠时段、低概率）
    for (const peer of this.d.store.peers()) {
      if (
        !inSleepWindow(
          localTime(now, tz).hour * 60 + localTime(now, tz).minute,
          sleepStart,
          sleepEnd,
        ) &&
        this.random() < 0.08
      )
        await this.d.people.deliver(peer, now);
    }
  }

  private scheduleDiaryIfMissing(peer: string, _now?: number): void {
    const jobs = this.d.store.jobs();
    if (!jobs.some((j) => j.peer === peer && j.kind === 'diary')) this.scheduleDiary(peer);
  }

  private scheduleWorryIfMissing(peer: string, _now: number): void {
    const jobs = this.d.store.jobs();
    const due = this.d.store.nextWorryDue(peer);
    if (due === undefined) {
      if (jobs.some((j) => j.peer === peer && j.kind === 'worry'))
        this.d.store.unschedule(peer, 'worry');
      return;
    }
    if (!jobs.some((j) => j.peer === peer && j.kind === 'worry')) this.scheduleWorryWake(peer);
  }

  // ---------- 三拍主逻辑 ----------

  private async runChatSafe(peer: string): Promise<void> {
    try {
      await this.runTurn(peer, 'chat');
    } catch (e) {
      this.d.onError?.(e);
    }
  }

  private async runBeatSafe(peer: string, note?: string): Promise<boolean> {
    try {
      await this.runTurn(peer, 'beat', note ? { instructions: note } : undefined);
      return true;
    } catch (e) {
      this.d.onError?.(e);
      return false;
    }
  }

  private async runDreamSafe(peer: string): Promise<void> {
    const now = this.now();
    const tz = this.d.settings.get().timezone || 'Asia/Shanghai';
    const dayStart = localMidnightOf(now, tz);
    // 按数据库当天已有 diary 事件判幂等：重启不会重写、peer A 写了不挡 peer B
    if (this.d.store.hasEventInRange(peer, 'diary', dayStart, dayStart + 86_400_000)) return;
    try {
      await this.runTurn(peer, 'diary', {
        instructions:
          '现在是凌晨，你刚做完梦醒来前的安静时刻。请写一篇日记（用 write_journal 工具，或直接写正文，会替你存进日记本）：记昨天真实发生过的事、你的感受、对他的想法。写完后，顺手用 remember 把值得长期记住的事记下来、用 let_go 放下已经过期的旧事，再用 update_peer_model 更新你对他近况的认识（3–8 条），用 update_topic_notes 整理一份你们最近聊的话题摘要。不要对他说话。',
      });
    } catch (e) {
      this.d.onError?.(e);
    }
  }

  async runTurn(
    peer: string,
    mode: TurnMode,
    extra?: { instructions?: string; query?: string },
  ): Promise<{ bubbles: Bubble[]; text: string }> {
    const cfg = this.d.settings.get();
    const tz = cfg.timezone || 'Asia/Shanghai';
    // beat 拍是世界推进的唯一时钟（world.step 自身按日幂等推进剧情线、按拍抽日常琐事）
    if (mode === 'beat') {
      try {
        this.d.world.step(this.now(), tz);
      } catch (e) {
        this.d.onError?.(e);
      }
    }
    this.peerBusy.add(peer);
    const startedAt = this.now();
    let totalText = '';
    let turn: { id: string } | undefined;
    const turnBudgetMs = Math.max(30_000, cfg.turnTimeoutMs);
    // 整轮真实可取消：到 turnTimeoutMs 立刻掐断正在跑的 HTTP 流与沙箱命令，不只检查下一轮
    const turnAbort = new AbortController();
    const turnTimer = setTimeout(
      () => turnAbort.abort(new Error(`整轮思考超过 ${cfg.turnTimeoutMs}ms 超时`)),
      turnBudgetMs,
    );
    turnTimer.unref?.();

    // 正文与工具产出的气泡放到 try 外层声明：超时/异常中断时也能把已做好的话与图落库，不再整批丢光。
    const emitted: Bubble[] = [];
    const spokenParts: Bubble[] = [];
    const enqueuedKeys = new Set<string>();
    const canSpeak = mode === 'chat' || mode === 'beat';
    let diarySaved = false;
    const enqueueProduced = (finalPass: boolean): string => {
      if (!turn) return '';
      if (mode === 'diary') {
        if (!finalPass || diarySaved) return '';
        diarySaved = true;
        const diaryText = spokenParts
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n\n')
          .trim();
        if (diaryText && !this.d.store.hasToolInTurn(turn.id, 'write_journal')) {
          this.d.store.appendEvent(peer, 'diary', { content: diaryText, emotion: 0 }, turn.id);
        }
        return '';
      }
      if (!canSpeak || (!spokenParts.length && !emitted.length)) return '';
      const finalBubbles = orderBubbles(spokenParts, emitted).filter((b) => {
        const key = `${b.type}:${b.text ?? b.path ?? b.slug ?? ''}`;
        if (enqueuedKeys.has(key)) return false;
        enqueuedKeys.add(key);
        return true;
      });
      if (!finalBubbles.length) return '';
      // 微信门/额度检查：beat 门关着时，想说的话存成 unsaid 心事攒着，不丢也不硬撞
      if (this.d.bridge.doorClosed && mode === 'beat') {
        for (const b of finalBubbles) {
          if (b.type === 'text' && b.text)
            this.d.store.addWorry(peer, { content: b.text.slice(0, 200), unsaid: true }, turn.id);
        }
        return '';
      }
      this.d.store.enqueueBubbles(peer, turn.id, finalBubbles);
      return finalBubbles
        .filter((b) => b.text)
        .map((b) => b.text)
        .join(' ');
    };
    this.activeTurn = { abort: turnAbort, startedAt, peer, mode };

    try {
      turn = this.d.store.beginTurn(peer, mode);
      const { messages } = await this.d.prompt.build(peer, mode, extra);

      const ctx: ToolContext = {
        peer,
        turnId: turn.id,
        vision: Boolean(cfg.primary.vision || cfg.fallback?.vision),
        tz,
        now: this.now,
        canSpeak,
        signal: turnAbort.signal,
      };

      const dreamOnlyBlocked = [
        'send_photo',
        'send_sticker',
        'save_sticker',
        'send_sms',
        'publish',
        'react',
      ];
      const tools = TOOL_DEFS.filter((t) => canSpeak || !dreamOnlyBlocked.includes(t.name));

      const absorbText = (rawText: string, keepNonText: boolean) => {
        const speech = parseSpeech(rawText || '', (q) => this.d.stickers.resolve(q));
        void keepNonText;
        for (const b of speech.bubbles) {
          if (b.type !== 'text') {
            // 中间轮内联表情同样保留原位（orderBubbles 统一收敛全文最多 1 个表情）
            if (b.type === 'sticker') spokenParts.push(b);
            continue;
          }
          if (!b.text) continue;
          if (spokenParts.some((x) => x.type === 'text' && x.text === b.text)) continue;
          spokenParts.push(b);
        }
      };

      const maxRounds = 8;
      let lastHadToolCalls = false;
      for (let round = 0; round < maxRounds; round++) {
        if (turnAbort.signal.aborted) throw new Error('整轮思考超时，已中断本轮');
        const deadlineAt = Math.min(
          startedAt + turnBudgetMs,
          this.now() + Math.max(60_000, cfg.primary.timeoutMs * 2),
        );
        const completion = await this.d.gateway.complete(messages, tools, {
          purpose: mode === 'chat' ? 'chat' : mode,
          turnId: turn.id,
          deadlineAt,
          signal: turnAbort.signal,
        });

        // 一边调工具一边说的正文（比如「等我一下 [表情：眨眼]」）连同它的原位表情留住；
        // 表情跨轮统一由 orderBubbles 收敛为全文最多 1 个，图片则只从工具产出或最终轮产出。
        absorbText(completion.text || '', !completion.calls.length);
        lastHadToolCalls = completion.calls.length > 0;
        if (!completion.calls.length) break;

        // 工具多轮往返：assistant 带 calls + 每个工具一条 tool 回执（图放进 tool.images 由 http 层转成 user 视觉块）
        messages.push({
          role: 'assistant',
          content: completion.text || '',
          calls: completion.calls.map((c) => ({
            id: c.id,
            name: c.name,
            arguments: c.arguments,
            ...(c.incompleteArgs ? { incompleteArgs: true } : {}),
          })),
        });
        for (const call of completion.calls) {
          if (turnAbort.signal.aborted) throw new Error('整轮思考超时，工具调用已中断');
          const out: ToolOutput = await this.d.tools.execute(
            call.name,
            call.arguments,
            ctx,
            (b) => emitted.push(b),
            Boolean(call.incompleteArgs),
          );
          messages.push({
            role: 'tool',
            callId: call.id,
            name: call.name,
            content: out.text,
            ...(out.images ? { images: out.images } : {}),
          });
        }
      }

      // 跑满工具轮数上限后还想着继续干活：补一次不带工具的收尾调用，别干了活一句话不交代。
      if (lastHadToolCalls && !turnAbort.signal.aborted) {
        try {
          const wrap = await this.d.gateway.complete(messages, [], {
            purpose: mode === 'chat' ? 'chat' : mode,
            turnId: turn.id,
            deadlineAt: Math.min(startedAt + turnBudgetMs, this.now() + 45_000),
            signal: turnAbort.signal,
          });
          absorbText(wrap.text || '', true);
        } catch (e) {
          this.d.onError?.(e);
        }
      }

      totalText = enqueueProduced(true);
      if (mode === 'beat' && !totalText && !emitted.length) {
        // 独处安静的一拍也是真实生活
        const self = this.d.store.self();
        if (!self.activity) self.activity = '发了一会儿呆';
        this.d.store.saveSelf(self);
      }
      if (mode === 'chat' || mode === 'beat') {
        const allSpoken = orderBubbles(spokenParts, emitted);
        this.d.store.settleMentionedWorries(
          peer,
          allSpoken.filter((b) => b.type === 'text').map((b) => b.text ?? ''),
          tz,
        );
        this.scheduleWorryWake(peer);
      }

      this.d.store.endTurn(turn.id, 'done');
      this.log(
        `${mode} 完成（${((this.now() - startedAt) / 1000).toFixed(1)}s，正文气泡 ${spokenParts.length} 个）`,
      );
      this.pumpOutbox().catch((e) => this.d.onError?.(e));
      return { bubbles: spokenParts, text: totalText };
    } catch (error) {
      // 中断/超时前已产出的文字和图照常入队（只补未入队部分），不让一句话都没留下。
      try {
        enqueueProduced(false);
      } catch (flushError) {
        this.d.onError?.(flushError);
      }
      const msg = errorMessage(error).slice(0, 400);
      if (turn) {
        this.d.store.endTurn(
          turn.id,
          turnAbort.signal.aborted ? 'interrupted' : 'failed',
          turnAbort.signal.aborted ? undefined : msg,
        );
        if (turnAbort.signal.aborted) {
          this.d.store.appendEvent(
            peer,
            'failure',
            `上一拍思考中断：${msg}（已完成的话/图已照常入队）`,
            turn.id,
          );
        }
      }
      // 连续聊天失败时给她安排一次有退避的重试（不把失败写进对话历史污染上下文）；
      // 超时中断不自动立刻重排 chat，防陷入「反复超时磨稿」死循环（恢复由启动收割与看门狗兜底）。
      if (mode === 'chat' && !turnAbort.signal.aborted && this.stopped === false) {
        const streak = this.d.store.failedChatStreak(peer);
        const retryDelay = Math.min(180_000, 15_000 * Math.max(1, streak));
        if (streak <= 4) this.d.store.schedule(peer, 'chat', this.now() + retryDelay);
      }
      throw error;
    } finally {
      clearTimeout(turnTimer);
      if (this.activeTurn?.abort === turnAbort) this.activeTurn = undefined;
      this.peerBusy.delete(peer);
      if (this.peerChatDirty.has(peer)) {
        this.peerChatDirty.delete(peer);
        this.d.store.schedule(peer, 'chat', this.now() + 1_000);
        this.kick(this.now() + 1_000);
      }
    }
  }

  // ---------- 出队投递（严格顺序、不关新消息、不永久卡死） ----------

  private pumpPromise: Promise<void> | undefined;
  private pumpAgain = false;

  pumpOutbox(): Promise<void> {
    // 单飞串行：所有并发调用共享同一个投递 Promise；投递途中新来的消息通过 pumpAgain 标记
    // 在同一轮循环里接着扫，不另起并发 pumpOutboxSerial（也不递归）。
    if (this.pumpPromise) {
      this.pumpAgain = true;
      return this.pumpPromise;
    }
    this.pumpAgain = false;
    const run = (async () => {
      do {
        this.pumpAgain = false;
        await this.pumpOutboxSerial();
      } while (this.pumpAgain && !this.stopped);
    })().finally(() => {
      this.pumpPromise = undefined;
      this.pumpAgain = false;
    });
    this.pumpPromise = run;
    return run;
  }

  private async pumpOutboxSerial(): Promise<void> {
    try {
      for (let pass = 0; pass < 8; pass++) {
        let progressed = false;
        for (const peer of this.d.store.peers()) {
          // 单批最多投 12 条，防异常堆积
          for (let i = 0; i < 12; i++) {
            const items = this.d.store.pendingOutbox(peer);
            const next = items[0];
            if (!next) break;
            if (!this.d.store.claimOutbox(next.id)) continue;
            if (this.d.bridge.doorClosed) {
              // 门关着：一条都不真发，退回 pending 并把这条存成未说出口的话
              this.d.store.finishOutbox(next.id, 'failed', '门关着，存为没说出口的话');
              if (next.part.text)
                this.d.store.addWorry(
                  peer,
                  { content: next.part.text.slice(0, 200), unsaid: true },
                  next.turn_id,
                );
              this.cancelRestAsUnsaid(peer);
              break;
            }

            this.setTyping(peer, true);
            try {
              const res = await this.d.bridge.send(peer, next.part);
              if (res === 'sent') {
                this.d.store.finishOutbox(next.id, 'sent');
              } else if (Array.isArray(res)) {
                const [status, message] = res;
                if (message === 'DOOR_CLOSED') {
                  this.d.store.finishOutbox(next.id, 'failed', '微信回复额度用完（ret -14）');
                  if (next.part.text)
                    this.d.store.addWorry(
                      peer,
                      { content: next.part.text.slice(0, 200), unsaid: true },
                      next.turn_id,
                    );
                  this.cancelRestAsUnsaid(peer);
                  break;
                }
                if (status === 'unknown') {
                  // 标 unknown 但立即尝试放行后续队列（TTL 两分钟后自清理，绝不卡死）
                  this.d.store.finishOutbox(next.id, 'unknown', message);
                } else if (
                  (next.part.type === 'image' || next.part.type === 'sticker') &&
                  /CDN 上传|ETIMEDOUT|ECONNRESET|超时|连接失败/.test(message) &&
                  this.mediaRetriedIds.size < 64 &&
                  !this.mediaRetriedIds.has(next.id)
                ) {
                  // 图片上传阶段失败时消息必然未送达（不会重复发）：延迟 6s 退回 pending 自动重试一次
                  this.d.store.requeueOutbox(next.id, message);
                  this.mediaRetriedIds.add(next.id);
                  await this.sleep(6_000);
                } else {
                  this.d.store.finishOutbox(next.id, 'failed', message);
                }
              } else {
                this.d.store.finishOutbox(next.id, 'failed', String(res));
              }
            } catch (e) {
              this.d.store.finishOutbox(next.id, 'failed', errorMessage(e).slice(0, 200));
            } finally {
              this.setTyping(peer, false);
            }
            // 真人间隔：下一条气泡间隔 0.8–2 秒，不是瞬间刷屏
            progressed = true;
            if (this.d.store.pendingOutbox(peer).length)
              await this.sleep(Math.round(800 + this.random() * 1200));
          }
        }
        if (!progressed || this.stopped) break;
        const morePending = this.d.store
          .peers()
          .some((p) => this.d.store.pendingOutbox(p).length > 0);
        if (!morePending) break;
      }
    } finally {
      this.clearTypingTimers();
    }
  }

  private cancelRestAsUnsaid(peer: string): void {
    for (const item of this.d.store.pendingOutbox(peer)) {
      this.d.store.finishOutbox(item.id, 'failed', '门关着未发出');
      if (item.part.text)
        this.d.store.addWorry(
          peer,
          { content: item.part.text.slice(0, 200), unsaid: true },
          item.turn_id,
        );
    }
  }

  private setTyping(peer: string, active: boolean): void {
    const prev = this.typingTimers.get(peer);
    if (prev) {
      clearTimeout(prev);
      this.typingTimers.delete(peer);
    }
    this.d.bridge.composing(peer, active).catch(() => undefined);
    if (active) {
      const t = setTimeout(() => {
        this.d.bridge.composing(peer, false).catch(() => undefined);
        this.typingTimers.delete(peer);
      }, 15_000);
      t.unref?.();
      this.typingTimers.set(peer, t);
    }
  }

  private clearTypingTimers(): void {
    for (const p of this.d.store.peers()) this.d.bridge.composing(p, false).catch(() => undefined);
  }
}

function isTiebaBlocked(e: unknown): boolean {
  return Boolean(
    e && typeof e === 'object' && typeof (e as { until?: unknown }).until === 'number',
  );
}
function dedupeBubbles(list: Bubble[]): Bubble[] {
  const out: Bubble[] = [];
  for (const b of list) {
    if (out.some((x) => canonicalJson(x) === canonicalJson(b))) continue;
    out.push(b);
  }
  return out;
}
/** 正文序列（含内联表情）保持原位相对顺序；工具发出的图片跟在正文后（正文为空时也在图片后再放 caption），
 *  caption 紧跟图片；工具 send_sticker 只在正文没带内联表情时补到末尾（全文最多 1 个表情）。 */
function orderBubbles(text: Bubble[], extra: Bubble[]): Bubble[] {
  // 正文气泡超量时合并尾部而不是 slice 截断：最后一句总结常被工具碎片挤掉，绝不能丢。
  const deduped = dedupeBubbles(text);
  const body = deduped.slice(0, 5);
  const tailText = deduped
    .slice(5)
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n\n')
    .trim();
  if (tailText) {
    const last = body.at(-1);
    if (last && last.type === 'text')
      body[body.length - 1] = { type: 'text', text: `${last.text}\n\n${tailText}` };
    else body.push({ type: 'text', text: tailText });
  }
  const captions = extra.filter((b) => b.type === 'text' && b.text?.trim());
  const images = dedupeBubbles(extra.filter((b) => b.type === 'image')).slice(0, 3);
  const toolStickers = dedupeBubbles(extra.filter((b) => b.type === 'sticker')).slice(0, 1);

  const out: Bubble[] = [];
  let insertedMedia = false;
  let stickerCount = 0;
  for (const b of body) {
    if (b.type === 'sticker') {
      if (stickerCount >= 1) continue;
      stickerCount++;
    }
    out.push(b);
    if (!insertedMedia && b.type === 'text' && images.length) {
      out.push(...images);
      out.push(...captions);
      insertedMedia = true;
    }
  }
  if (!insertedMedia && (images.length || captions.length)) {
    out.push(...images);
    out.push(...captions);
  }
  if (!stickerCount && toolStickers.length) out.push(toolStickers[0]!);
  return dedupeBubbles(out).slice(0, 8);
}
