import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { shortId } from '../ids.js';
import type { Memory, PeerModel } from '../domain/memory.js';
import { evolveSelf, initialSelf, projectSelf, type SelfState } from '../domain/state.js';
import { localTime } from '../domain/rhythm.js';
import { liveFeelings, type Feeling } from '../domain/heart.js';

export interface Bubble {
  type: 'text' | 'sticker' | 'image';
  text?: string;
  slug?: string;
  path?: string;
}

/** 事件行：对话、经历、心事都读自 kernel_events，共用这一个形状。 */
export interface EventRow {
  id: string;
  kind: string;
  content: string;
  created_at: number;
}

/** 心事的周期：这件事每天／每周／每月／每年都要惦记一回。 */
export type Recurrence = 'day' | 'week' | 'month' | 'year';
const isRecurrence = (value: unknown): value is Recurrence =>
  value === 'day' || value === 'week' || value === 'month' || value === 'year';
/** 周期心事说出口后，离下一期不到这么久就视为这一期也提过了：同一天不为
 *  同一件事被拉两次拍。 */
const RENEW_GRACE_MS = 6 * 3_600_000;

/** 心事（muse 事件的内容）：没说出口的话、惦记的事。有日子的带 dueAt——
 *  到点会把那一拍拉过来；周期性的带 recurring——说出口了自动滚到下一期。 */
export interface Worry {
  content: string;
  dueAt?: number;
  recurring?: Recurrence;
  /** 当时想说没能说出口（撞了微信的墙）：他来了就带出来。 */
  unsaid?: boolean;
}

export interface LiveWorry extends Worry {
  id: string;
  at: number;
}

/** 周期心事的下一次发生时刻：day/week 加天数、month/year 加月数，月末溢出
 *  clamp 到月末（1/31 → 2/28，闰日 → 平年 2/28），时分秒毫秒保持不变。
 *  返回值恒 > after（落了好几期的直接追到下一期，不一期期补问）。 */
export function nextOccurrence(timestamp: number, unit: Recurrence, after: number): number {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(after)) throw new TypeError('日期无效');
  if (unit === 'day' || unit === 'week') {
    const step = unit === 'week' ? 7 : 1;
    let result = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() + step,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    );
    while (result <= after) result += step * 86_400_000;
    return result;
  }
  const monthsPerStep = unit === 'year' ? 12 : 1;
  let count = 1;
  for (;;) {
    const total = date.getUTCFullYear() * 12 + date.getUTCMonth() + count * monthsPerStep;
    const year = Math.floor(total / 12);
    const month = total % 12;
    const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    const result = Date.UTC(
      year,
      month,
      day,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    );
    if (result > after) return result;
    count++;
  }
}

const WORRY_FILLER =
  /(?:提醒|答应他|叫上|叫他|喊他|约他|监督他|问他|记得|到点|一下|给他|给她|我们|一起|了|的|要|去|在)/g;
const normalizeWorry = (text: string): string =>
  text
    .toLowerCase()
    .replace(WORRY_FILLER, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');

function bigramsOf(text: string): Set<string> {
  const clean = normalizeWorry(text);
  const out = new Set<string>();
  if (clean.length === 1) out.add(clean);
  for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

const MIN_OF_DAY = (timestamp: number): number => Math.floor(timestamp / 60_000) % 1440;

/** 两条心事是不是同一件（或同一约定的换皮重述）。 */
function sameWorryTopic(
  a: Pick<LiveWorry, 'content' | 'dueAt' | 'recurring'>,
  b: { content: string; dueAt?: number; recurring?: string },
  allowRephrase = false,
): boolean {
  const na = normalizeWorry(a.content),
    nb = normalizeWorry(b.content);
  if (na && na === nb) return true;
  const sim = jaccard(bigramsOf(a.content), bigramsOf(b.content));
  if (allowRephrase && sim >= 0.5) return true;
  if (a.dueAt !== undefined && b.dueAt !== undefined) {
    // 同一到期时刻 ±2 分钟内的多条约定，措辞略有重合即视为同一约定克隆。
    if (
      Math.abs(a.dueAt - b.dueAt) <= 2 * 60_000 &&
      (sim >= 0.15 || na.includes(nb) || nb.includes(na))
    )
      return true;
    // 同周期约定跨天重存：每天同一时刻（±15 分钟）且说的是同一件事。
    if (
      a.recurring &&
      a.recurring === b.recurring &&
      Math.abs(MIN_OF_DAY(a.dueAt) - MIN_OF_DAY(b.dueAt)) <= 15 &&
      sim >= 0.3
    )
      return true;
  }
  return false;
}

/** 她说出口的话里是否已经提到了这件约定（用于开口即履约）。 */
function worryMentioned(content: string, speech: string): boolean {
  const topic = bigramsOf(content);
  if (!topic.size) return false;
  const said = bigramsOf(speech);
  let shared = 0;
  for (const gram of topic) if (said.has(gram)) shared++;
  return shared / topic.size >= 0.5;
}

/** 逐字历史的条数上限（历史消息与材料读同一份账）。约一天半的高密度对话——
 *  更早的话题由夜间蒸馏的话题笔记、read_history 工具与记忆召回接住，带着遗忘
 *  与情绪回来；逐字背得越久越像背聊天记录，每一拍也越贵。 */
export const HISTORY_LIMIT = 56;

export interface HealthStats {
  since: number;
  channel: {
    primaryOk: number;
    primaryFailed: number;
    fallbackOk: number;
    fallbackFailed: number;
  };
  turns: { state: string; n: number }[];
  tools: { tool: string; ok: number; failed: number }[];
}

/** 工具回执进上下文（mind.ts）与落账（receipt）共用的上限，按序列化后的
 *  字符数计。run_command 的 stdout 可达 256KB，原样回注会把上下文瞬间
 *  撑爆；完整的那份也没有任何读者（材料只取摘要），却会跟着每一次构建
 *  被整行读出来解析一遍，还原样进备份。 */
export const RECEIPT_MAX = 14_000;
/** 长字段留头一小段、尾一大段：报错、测试汇总、命令提示都在输出的最后
 *  ——终端里她看到的也是最后一屏。 */
const FIELD_HEAD = 800;
const FIELD_TAIL = 5_600;

export function capReceipt(result: unknown): unknown {
  const body = JSON.stringify(result) ?? '';
  if (body.length <= RECEIPT_MAX) return result;
  // 先逐字段削（一路削到楼层、搜索结果这种嵌套里的正文）：命令、路径、
  // 退出码这些短的原样留着，她才知道自己刚跑了什么、成没成；只削长的
  // （stdout、网页正文）。削完还超才整条硬切。
  const clipped = clipReceipt(result);
  return JSON.stringify(clipped).length <= RECEIPT_MAX
    ? clipped
    : `${body.slice(0, RECEIPT_MAX)}…（输出过长，已截断）`;
}

function clipReceipt(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > FIELD_HEAD + FIELD_TAIL
      ? `${value.slice(0, FIELD_HEAD)}…（中间太长，省略了）…${value.slice(-FIELD_TAIL)}`
      : value;
  if (Array.isArray(value)) return value.map(clipReceipt);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipReceipt(item)]));
  return value;
}

/** 某时刻在某时区的 UTC 偏移（分钟，东正西负）：用量按天分组用。 */
function zoneOffsetMinutes(at: number, timeZone: string): number {
  const p = localTime(at, timeZone);
  return Math.round(
    (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at) / 60000,
  );
}

export interface Turn {
  id: string;
  peer: string;
  version: number;
  /** 某一类的拍：chat 是他刚说了话，beat 是她自己的心跳，diary 与 tidy 是
   *  睡着的梦。到点的心事不是单独的拍：它把最近的一拍提前（见 nextDue）。 */
  kind: 'chat' | 'beat' | 'diary' | 'tidy';
}

export interface Envelope {
  id: string;
  turn: string;
  peer: string;
  ordinal: number;
  part: Bubble;
  status: string;
  /** 创建时刻（管理页待办展示用）。 */
  created_at?: number;
  /** 最近一次发送失败的原因（sent 后清空）：材料构建的"为什么没送到"。 */
  lastError?: string;
}

interface EnvelopeRow extends Omit<Envelope, 'part' | 'lastError' | 'created_at'> {
  part: string;
  created_at?: number;
  lastError?: string | null;
}

/** 行 → 气泡：解析 part JSON，把 SQL 的 NULL lastError 归一成 undefined。 */
function toEnvelope(row: EnvelopeRow): Envelope {
  return {
    id: row.id,
    turn: row.turn,
    peer: row.peer,
    ordinal: row.ordinal,
    part: JSON.parse(row.part) as Bubble,
    status: row.status,
    ...(row.created_at !== undefined ? { created_at: row.created_at } : {}),
    ...(row.lastError ? { lastError: row.lastError } : {}),
  };
}

/** 内核库的全部 DDL：Journal 与迁移脚本共用同一份真理。 */
export function createSchema(sql: DatabaseSync): void {
  sql.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS kernel_peers (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS kernel_turns (
        id TEXT PRIMARY KEY, peer TEXT NOT NULL REFERENCES kernel_peers(id),
        version INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kernel_turns_live ON kernel_turns(peer,state);
      CREATE TABLE IF NOT EXISTS kernel_events (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        peer TEXT NOT NULL REFERENCES kernel_peers(id), turn_id TEXT,
        kind TEXT NOT NULL, content TEXT NOT NULL, event_key TEXT,
        created_at INTEGER NOT NULL, UNIQUE(peer,event_key)
      );
      CREATE INDEX IF NOT EXISTS kernel_events_peer ON kernel_events(peer,seq);
      CREATE TABLE IF NOT EXISTS kernel_outbox (
        id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES kernel_turns(id),
        peer TEXT NOT NULL REFERENCES kernel_peers(id), ordinal INTEGER NOT NULL,
        part TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        delivered_at INTEGER, UNIQUE(turn_id,ordinal)
      );
      CREATE INDEX IF NOT EXISTS kernel_outbox_ready ON kernel_outbox(peer,status,created_at);
      CREATE TABLE IF NOT EXISTS kernel_memories (
        id TEXT PRIMARY KEY, peer TEXT NOT NULL REFERENCES kernel_peers(id),
        status TEXT NOT NULL, value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kernel_memories_peer ON kernel_memories(peer,status);
      CREATE TABLE IF NOT EXISTS kernel_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kernel_jobs (
        peer TEXT NOT NULL REFERENCES kernel_peers(id), kind TEXT NOT NULL,
        due_at INTEGER NOT NULL, PRIMARY KEY(peer,kind)
      );
      CREATE TABLE IF NOT EXISTS kernel_embeddings (
        id TEXT PRIMARY KEY, model TEXT NOT NULL, vector BLOB NOT NULL, at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kernel_usage (
        seq INTEGER PRIMARY KEY, purpose TEXT NOT NULL, model TEXT NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kernel_usage_at ON kernel_usage(at);
      CREATE TABLE IF NOT EXISTS kernel_wall (
        id TEXT PRIMARY KEY, author TEXT NOT NULL, text TEXT NOT NULL,
        image TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kernel_wall_reactions (
        id TEXT PRIMARY KEY, note_id TEXT NOT NULL REFERENCES kernel_wall(id),
        author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kernel_wall_reactions_note ON kernel_wall_reactions(note_id);
      CREATE UNIQUE INDEX IF NOT EXISTS kernel_wall_like
        ON kernel_wall_reactions(note_id, author) WHERE kind='like';
      CREATE TABLE IF NOT EXISTS kernel_tool_runs (
        id TEXT PRIMARY KEY, peer TEXT NOT NULL, turn_id TEXT NOT NULL,
        signature TEXT NOT NULL, status TEXT NOT NULL, result TEXT, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS kernel_tool_runs_at ON kernel_tool_runs(at);
    `);
  // 早期库没有 last_error 列：幂等补齐（CREATE TABLE 对已有库不生效）。
  const outboxCols = sql.prepare('PRAGMA table_info(kernel_outbox)').all() as { name: string }[];
  if (!outboxCols.some((col) => col.name === 'last_error'))
    sql.exec('ALTER TABLE kernel_outbox ADD COLUMN last_error TEXT');
}

/** 可退场的轮次：已落终态；或挂着 ready 却再没有未决投递件——他插话时
 *  气泡已就绪还没发出的那一轮，receive 只作废 running，气泡取消了状态却
 *  永远停在 ready，不认它就是一类永不退场的行。 */
const STALE_TURN = `SELECT id FROM kernel_turns t WHERE created_at<? AND (
  state IN ('done','failed','interrupted','superseded') OR (state='ready' AND NOT EXISTS (
    SELECT 1 FROM kernel_outbox o WHERE o.turn_id=t.id
      AND o.status IN ('pending','sending','unknown'))))`;

// 新内核使用独立表名，旧数据在迁移验收前保持原样。
export class Journal {
  private readonly sql: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  /** 裸连接（kernel_wall 等独立存储模块共用同一库文件）。 */
  get db(): DatabaseSync {
    return this.sql;
  }

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.sql = new DatabaseSync(path);
    createSchema(this.sql);
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.sql.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private transaction<T>(work: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  setting<T>(key: string, fallback: T): T {
    const row = this.statement('SELECT value FROM kernel_settings WHERE key=?').get(key);
    return row ? (JSON.parse(String(row.value)) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError('设置值必须可序列化');
    this.statement(
      'INSERT INTO kernel_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(key, encoded);
  }

  hasEventKey(peer: string, eventKey: string): boolean {
    if (!eventKey) return false;
    return Boolean(
      this.statement('SELECT 1 AS ok FROM kernel_events WHERE peer=? AND event_key=?').get(
        peer,
        eventKey,
      ),
    );
  }

  receive(peer: string, eventKey: string, content: string, dueAt = this.now()): boolean {
    if (!eventKey) throw new TypeError('入站消息必须有去重标识');
    return this.transaction(() => {
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      const inserted = this.statement(
        "INSERT OR IGNORE INTO kernel_events(id,peer,kind,content,event_key,created_at) VALUES(?,?,'received',?,?,?)",
      ).run(shortId(), peer, content, eventKey, this.now());
      if (!inserted.changes) return false;
      this.statement('UPDATE kernel_peers SET version=version+1 WHERE id=?').run(peer);
      this.statement(
        "UPDATE kernel_turns SET state='superseded' WHERE peer=? AND state='running'",
      ).run(peer);
      this.statement(
        "UPDATE kernel_outbox SET status='cancelled' WHERE peer=? AND status='pending'",
      ).run(peer);
      this.statement(
        "INSERT INTO kernel_jobs(peer,kind,due_at) VALUES(?,'chat',?) ON CONFLICT(peer,kind) DO UPDATE SET due_at=excluded.due_at",
      ).run(peer, dueAt);
      this.setSetting('self', evolveSelf(this.self(), this.now(), { kind: 'received' }));
      return true;
    });
  }

  begin(peer: string, kind: Turn['kind']): Turn {
    return this.transaction(() => {
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      const running = this.statement(
        "SELECT id FROM kernel_turns WHERE peer=? AND state='running'",
      ).get(peer);
      if (running) throw new Error('同一联系人已有思考中的任务');
      const version = Number(
        this.statement('SELECT version FROM kernel_peers WHERE id=?').get(peer)!.version,
      );
      const turn = { id: shortId(), peer, version, kind };
      this.statement(
        "INSERT INTO kernel_turns(id,peer,version,kind,state,created_at) VALUES(?,?,?,?,'running',?)",
      ).run(turn.id, peer, version, kind, this.now());
      return turn;
    });
  }

  draft(turn: Turn, parts: Bubble[]): boolean {
    if (parts.length > 6) throw new TypeError('单轮气泡超过上限');
    for (const part of parts) {
      if (
        part.type === 'text'
          ? !part.text?.trim()
          : part.type === 'sticker'
            ? !part.slug && !part.path
            : part.type === 'image'
              ? !part.path
              : true
      )
        throw new TypeError('气泡内容不完整');
    }
    return this.transaction(() => {
      if (!this.live(turn)) return false;
      parts.forEach((part, ordinal) => {
        this.statement(
          "INSERT INTO kernel_outbox(id,turn_id,peer,ordinal,part,status,created_at) VALUES(?,?,?,?,?,'pending',?)",
        ).run(shortId(), turn.id, turn.peer, ordinal, JSON.stringify(part), this.now());
      });
      this.statement('UPDATE kernel_turns SET state=? WHERE id=?').run(
        parts.length ? 'ready' : 'done',
        turn.id,
      );
      return true;
    });
  }

  /** 这一轮还能不能记账：仍在思考中（running），且没被新消息作废。 */
  private live(turn: Turn): boolean {
    const row = this.statement(
      'SELECT t.state,t.version,p.version AS current FROM kernel_turns t JOIN kernel_peers p ON p.id=t.peer WHERE t.id=? AND t.peer=?',
    ).get(turn.id, turn.peer);
    return Boolean(
      row &&
      row.state === 'running' &&
      row.version === row.current &&
      Number(row.version) === turn.version,
    );
  }

  pending(peer: string): Envelope[] {
    return (
      this.statement(
        "SELECT id,turn_id AS turn,peer,ordinal,part,status FROM kernel_outbox WHERE peer=? AND status='pending' ORDER BY created_at,turn_id,ordinal",
      ).all(peer) as unknown as EnvelopeRow[]
    ).map(toEnvelope);
  }

  /** 发送失败待确认/未收场的件（unknown 封通道，failed 是刚死还没有
   *  后续动作的）：带 last_error，材料构建还原失败原因。failed 只取
   *  近一小时的——老死件早被她的后续轮次覆盖，再浮出来是噪音。 */
  unresolved(peer: string, failedWindowMs = 3_600_000): Envelope[] {
    return (
      this.statement(
        `SELECT id,turn_id AS turn,peer,ordinal,part,status,created_at,last_error AS lastError FROM kernel_outbox
         WHERE peer=? AND (status IN ('sending','unknown') OR (status='failed' AND created_at > ?))
         ORDER BY created_at,ordinal`,
      ).all(peer, this.now() - failedWindowMs) as unknown as EnvelopeRow[]
    ).map(toEnvelope);
  }

  startDelivery(id: string): boolean {
    return this.transaction(() => {
      const row = this.statement('SELECT peer FROM kernel_outbox WHERE id=?').get(id);
      if (!row) return false;
      const blocked = this.statement(
        "SELECT id FROM kernel_outbox WHERE peer=? AND status IN ('sending','unknown')",
      ).get(String(row.peer));
      if (blocked) return false;
      return Boolean(
        this.statement(
          "UPDATE kernel_outbox SET status='sending' WHERE id=? AND status='pending'",
        ).run(id).changes,
      );
    });
  }

  /** 记录一次投递结果。error 是失败时的原始原因（CDN 拒收/文件不存在
   *  等）：落 last_error 列供材料构建还原"为什么没送到"，她下一轮看到
   *  事实自己决定重试还是改口，而不是对着无声的 failed 猜。
   *  改判规则：sending 落任何终态（正常路径）；unknown 可被收场成
   *  failed（自愈/人工）或救回成 sent；failed 只能被人工救回成 sent
   *  ——图其实发出去了、消息其实到了，都可能发生。终态（sent/已取消）
   *  与 pending（未领件）一律拒绝；sent→失败不允许，said 已入账。 */
  delivery(id: string, status: 'sent' | 'unknown' | 'failed', error?: string): boolean {
    return this.transaction(() => {
      const row = this.statement('SELECT * FROM kernel_outbox WHERE id=?').get(id);
      if (!row) return false;
      const current = String(row.status);
      const allowed =
        current === 'sending' ||
        (current === 'unknown' && status !== 'unknown') ||
        (current === 'failed' && status === 'sent');
      if (!allowed) return false;
      this.statement(
        'UPDATE kernel_outbox SET status=?,delivered_at=?,last_error=? WHERE id=?',
      ).run(
        status,
        status === 'sent' ? this.now() : null,
        status === 'sent' ? null : (error ?? null),
        id,
      );
      if (status === 'sent') {
        this.statement(
          "INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,'said',?,?)",
        ).run(id, String(row.peer), String(row.turn_id), String(row.part), this.now());
        this.setSetting('self', evolveSelf(this.self(), this.now(), { kind: 'delivered' }));
      }
      const unresolved = this.statement(
        "SELECT id FROM kernel_outbox WHERE turn_id=? AND status IN ('pending','sending','unknown')",
      ).get(String(row.turn_id));
      // 这一轮的投递件全部终态：ready 转 done。
      if (!unresolved)
        this.statement("UPDATE kernel_turns SET state='done' WHERE id=? AND state='ready'").run(
          String(row.turn_id),
        );
      return true;
    });
  }

  /** 悬置过久的 unknown 发送按失败收场：unknown 封住投递通道（blocked），
   *  管理员不在时她会对着满 pending 的队列一直闭嘴。等确认的语义有时限，
   *  超时后交给"没发出去"的真实——说不成的话下一拍自然会重想。 */
  expireUnknown(timeoutMs: number): number {
    return this.transaction(() => {
      const changed = Number(
        this.statement(
          "UPDATE kernel_outbox SET status='failed' WHERE status='unknown' AND created_at <= ?",
        ).run(this.now() - timeoutMs).changes,
      );
      if (changed)
        this.statement(
          "UPDATE kernel_turns SET state='done' WHERE state='ready' AND id NOT IN (SELECT turn_id FROM kernel_outbox WHERE status IN ('pending','sending','unknown'))",
        ).run();
      return changed;
    });
  }

  /** 一条工具回执落进「她经历过」的账。超长的只留开头（capReceipt）。 */
  receipt(turn: Turn, tool: string, result: unknown, succeeded: boolean): string {
    return this.transaction(() => {
      const id = shortId();
      this.statement(
        'INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,?,?,?)',
      ).run(
        id,
        turn.peer,
        turn.id,
        succeeded ? 'experienced' : 'attempted',
        JSON.stringify({ tool, result: capReceipt(result) }),
        this.now(),
      );
      return id;
    });
  }

  /** mutates 工具幂等（#5，beta tool_runs 语义）：id = episode:signature
   *  （episode 是"同一批输入触发的思考"，main 里即 turn 版本锚定的这轮）
   *  ——同一轮里同参数重复调用直接回放缓存结果，draw 重试不重画。
   *  running 态出现在恢复路径（崩溃/重启）时由 recover 改判 unknown，
   *  回放时带 uncertain 注记：副作用已发生与否不可知，禁止盲目重做。 */
  toolStart(
    id: string,
    peer: string,
    turnId: string,
    signature: string,
  ): { status: string; result?: unknown } | undefined {
    return this.transaction(() => {
      const existing = this.statement('SELECT status,result FROM kernel_tool_runs WHERE id=?').get(
        id,
      );
      if (existing) {
        const status = String(existing.status);
        return {
          status,
          ...(existing.result ? { result: JSON.parse(String(existing.result)) } : {}),
        };
      }
      this.statement(
        "INSERT INTO kernel_tool_runs(id,peer,turn_id,signature,status,at) VALUES(?,?,?,?, 'running',?)",
      ).run(id, peer, turnId, signature, this.now());
      return undefined;
    });
  }

  toolFinish(id: string, status: string, result: unknown): void {
    this.statement('UPDATE kernel_tool_runs SET status=?,result=?,at=? WHERE id=?').run(
      status,
      JSON.stringify(result ?? null),
      this.now(),
      id,
    );
  }

  /** 通用事件写入（日记段等模型产出的持久记录）。 */
  appendEvent(peer: string, turnId: string | null, kind: string, content: unknown): string {
    return this.transaction(() => {
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      const id = shortId();
      this.statement(
        'INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,?,?,?)',
      ).run(id, peer, turnId ?? null, kind, JSON.stringify(content), this.now());
      return id;
    });
  }

  self(): SelfState {
    return projectSelf(this.setting<SelfState>('self', initialSelf(this.now())));
  }

  /** 还在她心里的情绪：过期的当场散掉（读时收敛，不需要定时器）。 */
  feelings(peer: string): Feeling[] {
    const stored = this.setting<Feeling[]>(`feel:${peer}`, []);
    const alive = liveFeelings(stored, this.now());
    if (alive.length !== stored.length) this.setSetting(`feel:${peer}`, alive);
    return alive;
  }

  setFeelings(peer: string, active: Feeling[]): void {
    this.setSetting(`feel:${peer}`, active);
  }

  /** 她对"他"的心智模型：夜间整理时由她亲手修订的当前信念集，带最后
   *  核实时间——材料里按陈旧度呈现，提醒她这些是会过时的认识。 */
  peerModel(peer: string): PeerModel | undefined {
    return this.setting<PeerModel | undefined>(`peer-model:${peer}`, undefined);
  }

  savePeerModel(peer: string, model: PeerModel): void {
    this.setSetting(`peer-model:${peer}`, model);
  }

  /** 日夜共用的事件读取（日记、整理材料的取材来源）。 */
  recentEvents(peer: string, kinds: string[], limit = 40): EventRow[] {
    if (!kinds.length) return [];
    const placeholders = kinds.map(() => '?').join(',');
    const size = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      this.statement(
        `SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind IN (${placeholders}) ORDER BY seq DESC LIMIT ?`,
      ).all(peer, ...kinds, size) as unknown as EventRow[]
    ).reverse();
  }

  setEmbedding(id: string, model: string, vector: Float32Array): void {
    this.statement(
      'INSERT INTO kernel_embeddings(id,model,vector,at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model,vector=excluded.vector,at=excluded.at',
    ).run(id, model, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), this.now());
  }

  embeddingsOf(ids: string[], model: string): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    // 一次 IN 查询替代逐 id 查（记忆几十上百条时 N+1 直接打满一轮主线程）；
    // SQLite 参数上限 999，按 500 分批。
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      if (!chunk.length) continue;
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.statement(
        `SELECT id,vector FROM kernel_embeddings WHERE model=? AND id IN (${placeholders})`,
      ).all(model, ...chunk) as unknown as { id: string; vector: Buffer }[];
      for (const row of rows)
        out.set(
          row.id,
          new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength / 4),
        );
    }
    return out;
  }

  /** 语义检索的语料：收到的消息、确认送达的话、日记段与活跃记忆。
   *  缺嵌入的判断下沉进 SQL（NOT EXISTS）——不再为"已有哪些"加载全量 id。 */
  searchable(
    peer: string,
    model: string,
    limit = 400,
  ): { id: string; kind: string; text: string }[] {
    const rows = this.statement(
      `SELECT id,kind,content FROM kernel_events
       WHERE peer=? AND kind IN ('received','said','diary')
         AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=kernel_events.id AND x.model=?)
       ORDER BY seq DESC LIMIT ?`,
    ).all(peer, model, Math.floor(limit)) as unknown as {
      id: string;
      kind: string;
      content: string;
    }[];
    const memoryRows = this.statement(
      `SELECT value FROM kernel_memories
       WHERE peer=? AND status='active'
         AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=kernel_memories.id AND x.model=?)
       ORDER BY rowid DESC LIMIT ?`,
    ).all(peer, model, Math.floor(limit / 2)) as unknown as { value: string }[];
    const out: { id: string; kind: string; text: string }[] = [];
    for (const row of rows) {
      let text = row.content;
      if (row.kind !== 'received') {
        try {
          const parsed = JSON.parse(row.content) as Bubble & { content?: string };
          text = parsed.text ?? parsed.content ?? row.content;
        } catch {
          /* 原样 */
        }
      }
      out.push({ id: row.id, kind: row.kind, text });
    }
    for (const row of memoryRows) {
      const memory = JSON.parse(row.value) as Memory;
      out.push({
        id: memory.id,
        kind: 'memory',
        text: memory.kind === 'stated' ? memory.content : `${memory.content}（${memory.gist}）`,
      });
    }
    return out.slice(0, 128);
  }

  /** 待补嵌入的精确计数（管理页用）：searchable 会把语料截到一批的
   *  上限，拿它的 length 当积压数会在 128 处封顶。 */
  searchablePendingCount(peer: string, model: string): number {
    const events = this.statement(
      `SELECT count(*) AS n FROM kernel_events
       WHERE peer=? AND kind IN ('received','said','diary')
         AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=kernel_events.id AND x.model=?)`,
    ).get(peer, model) as { n: number };
    const memories = this.statement(
      `SELECT count(*) AS n FROM kernel_memories
       WHERE peer=? AND status='active'
         AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=kernel_memories.id AND x.model=?)`,
    ).get(peer, model) as { n: number };
    return Number(events.n) + Number(memories.n);
  }

  recordUsage(purpose: string, model: string, input: number, output: number, cached: number): void {
    this.statement(
      'INSERT INTO kernel_usage(purpose,model,input,output,cached,at) VALUES(?,?,?,?,?,?)',
    ).run(
      purpose,
      model,
      Math.max(0, Math.floor(input)),
      Math.max(0, Math.floor(output)),
      Math.max(0, Math.floor(cached)),
      this.now(),
    );
  }

  usage(
    days = 7,
    timeZone?: string,
  ): {
    day: string;
    purpose: string;
    calls: number;
    input: number;
    output: number;
    cached: number;
  }[] {
    const since = this.now() - Math.max(1, Math.min(90, days)) * 86400000;
    // 按她的时区切日：'天'是人读的钟点，不是 UTC 的凌晨八点。
    const offsetMs = timeZone ? zoneOffsetMinutes(this.now(), timeZone) * 60000 : 0;
    return this.statement(
      `SELECT date((at + ?)/1000,'unixepoch') AS day, purpose, count(*) AS calls,
              sum(input) AS input, sum(output) AS output, sum(cached) AS cached
       FROM kernel_usage WHERE at>=? GROUP BY day, purpose ORDER BY day DESC, purpose`,
    ).all(offsetMs, since) as unknown as {
      day: string;
      purpose: string;
      calls: number;
      input: number;
      output: number;
      cached: number;
    }[];
  }

  experiences(peer: string, limit = 20): EventRow[] {
    return (
      this.statement(
        "SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind IN ('experienced','attempted') ORDER BY seq DESC LIMIT ?",
      ).all(peer, Math.max(1, Math.min(100, Math.floor(limit)))) as unknown as EventRow[]
    ).reverse();
  }

  /** 逐字历史的条数上限：历史消息与读同一份账的材料共用一个窗口（定义
   *  见 HISTORY_LIMIT）。 */
  conversation(peer: string, limit = HISTORY_LIMIT): EventRow[] {
    const size = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      this.statement(
        "SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind IN ('received','said') ORDER BY seq DESC LIMIT ?",
      ).all(peer, size) as unknown as EventRow[]
    ).reverse();
  }

  /** 管理页事件读取。事件流只增不减（muse 每轮都可能写一条），默认只给
   *  最近 500 条——4 秒轮询不该随相处年限线性变贵。 */
  events(peer: string, kinds?: string[], limit = 500): EventRow[] {
    const size = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = (kinds?.length
      ? this.statement(
          `SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY seq DESC LIMIT ?`,
        ).all(peer, ...kinds, size)
      : this.statement(
          'SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? ORDER BY seq DESC LIMIT ?',
        ).all(peer, size)) as unknown as EventRow[];
    return rows.reverse();
  }

  /** 时间窗内的事件：半开区间 [from, to)，按 seq 升序。超量时保留
   *  最近的 limit 条（窗口是"最近 N 小时"语义，截最早的会让新鲜事消失）。 */
  eventsBetween(peer: string, kinds: string[], from: number, to: number, limit = 100): EventRow[] {
    if (!kinds.length || from >= to) return [];
    const placeholders = kinds.map(() => '?').join(',');
    return this.statement(
      `SELECT id,kind,content,created_at FROM (
         SELECT seq,id,kind,content,created_at FROM kernel_events
         WHERE peer=? AND kind IN (${placeholders}) AND created_at>=? AND created_at<?
         ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq`,
    ).all(
      peer,
      ...kinds,
      from,
      to,
      Math.max(1, Math.min(500, Math.floor(limit))),
    ) as unknown as EventRow[];
  }

  /** seq 大于 after 的对话事件（话题笔记的增量查询）。 */
  conversationAfter(peer: string, after: number, limit = 200): (EventRow & { seq: number })[] {
    return this.statement(
      `SELECT id,seq,kind,content,created_at FROM kernel_events
       WHERE peer=? AND kind IN ('received','said') AND seq>?
       ORDER BY seq LIMIT ?`,
    ).all(peer, after, Math.max(1, Math.min(500, Math.floor(limit)))) as unknown as (EventRow & {
      seq: number;
    })[];
  }

  /** 第一条收到消息的时刻：你们认识的纪元（里程碑资料用）。 */
  firstReceivedAt(peer: string): number | undefined {
    const row = this.statement(
      "SELECT min(created_at) AS at FROM kernel_events WHERE peer=? AND kind='received'",
    ).get(peer);
    return row?.at === undefined || row.at === null ? undefined : Number(row.at);
  }

  /** 她还看得见的对话所引用的媒体路径集（孤儿媒体清扫用）：只认逐字历史
   *  窗口（HISTORY_LIMIT）内的事件——窗口外的图她再也读不到，留着只是占盘
   *  （此前认的是全部历史：事件只增不减，收到的图就永远不删）。outbox 在途
   *  件（pending/sending/unknown）一并计入：清扫跑在气泡投递中时，还没落成
   *  said 事件的图不能被当孤儿删掉，否则 send 报「文件不存在」。 */
  referencedMedia(peer: string, limit = HISTORY_LIMIT): Set<string> {
    const out = new Set<string>();
    const take = (content: string): void => {
      try {
        const parsed = JSON.parse(content) as {
          media?: { path?: unknown }[];
          type?: unknown;
          path?: unknown;
        };
        if (Array.isArray(parsed?.media))
          for (const item of parsed.media) if (typeof item?.path === 'string') out.add(item.path);
        // 出站图气泡（said 落账的 part）：路径就是它自己的 path 字段。
        if (parsed?.type === 'image' && typeof parsed.path === 'string') out.add(parsed.path);
      } catch {
        /* 文本里恰好带这些字样，不是 JSON */
      }
    };
    for (const row of this.conversation(peer, limit)) take(row.content);
    for (const row of this.statement(
      "SELECT part FROM kernel_outbox WHERE peer=? AND status IN ('pending','sending','unknown') AND part LIKE '%\"path\":%'",
    ).all(peer) as unknown as { part: string }[])
      take(row.part);
    return out;
  }

  /** 心事的原始行（解析后的 muse，含已了结的——settled 名单要认得它们才能
   *  过期）：最近的 muse，加上带日子的（它们不按存下的时间活，按日子活）。
   *  按发生先后排——「最近四条」取的是队尾，顺序错了取到的就是最旧的四条。 */
  private worryRows(peer: string): (EventRow & { seq: number; value: Worry })[] {
    type Row = EventRow & { seq: number };
    const out = new Map<string, Row & { value: Worry }>();
    const take = (rows: Row[]) => {
      for (const row of rows) {
        if (out.has(row.id)) continue;
        try {
          const value = JSON.parse(row.content) as Worry;
          if (typeof value?.content === 'string' && value.content.trim())
            out.set(row.id, { ...row, value });
        } catch {
          /* 坏行跳过 */
        }
      }
    };
    take(
      this.statement(
        "SELECT seq,id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind='muse' ORDER BY seq DESC LIMIT 200",
      ).all(peer) as unknown as Row[],
    );
    take(
      this.statement(
        "SELECT seq,id,kind,content,created_at FROM kernel_events WHERE peer=? AND kind='muse' AND content LIKE '%\"dueAt\"%' ORDER BY seq DESC LIMIT 200",
      ).all(peer) as unknown as Row[],
    );
    return [...out.values()].sort((a, b) => a.seq - b.seq);
  }

  /** 还没淡忘的心事（含已了结的）：普通心事按创建时间活七天；有日子的按
   *  日子活——日子过了七天还没提，惦记也就淡了（周期性的说出口就续期，
   *  日子总在未来）。 */
  private freshWorries(peer: string): LiveWorry[] {
    const now = this.now();
    return this.worryRows(peer).flatMap((row): LiveWorry[] => {
      const { content, unsaid } = row.value;
      const raw = row.value.dueAt;
      const dueAt = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
      const recurring = isRecurrence(row.value.recurring) ? row.value.recurring : undefined;
      const fresh =
        dueAt !== undefined ? dueAt > now - 7 * 86_400_000 : row.created_at > now - 7 * 86_400_000;
      if (!fresh) return [];
      return [
        {
          id: row.id,
          at: row.created_at,
          content: content.trim(),
          ...(dueAt !== undefined ? { dueAt } : {}),
          ...(recurring && dueAt !== undefined ? { recurring } : {}),
          ...(unsaid === true ? { unsaid: true } : {}),
        },
      ];
    });
  }

  /** 还挂在她心里的：没淡忘、也没了结的心事。同一件事被模型换句话反复
   *  记下时（同一到期时刻 / 同周期同一时刻 / 高度相似文本）合并成一条视图，
   *  历史事件不动，材料与排期只看见一份干净的惦记。 */
  private liveWorries(peer: string): LiveWorry[] {
    const settled = new Set(this.setting<string[]>(`settled:${peer}`, []));
    const list = this.freshWorries(peer).filter((item) => !settled.has(item.id));
    const now = this.now();
    // 未过期的优先、同未过期里最新的优先：保留的是最新意图。
    const ranked = [...list].sort((a, b) => {
      const aFuture = a.dueAt === undefined || a.dueAt >= now ? 1 : 0;
      const bFuture = b.dueAt === undefined || b.dueAt >= now ? 1 : 0;
      return bFuture - aFuture || b.at - a.at;
    });
    const kept: LiveWorry[] = [];
    for (const item of ranked) {
      if (kept.some((other) => sameWorryTopic(other, item))) continue;
      kept.push(item);
    }
    return kept.sort((a, b) => a.at - b.at);
  }

  /** 浮回材料的心事：有日子的在前（按日子先后，最多六条），其后是最近
   *  没说出口的话（最多四条）。说出来了或放下了的（settled）不再浮回来。 */
  worries(peer: string): LiveWorry[] {
    const live = this.liveWorries(peer);
    const timed = live
      .filter((item) => item.dueAt !== undefined)
      .sort((a, b) => a.dueAt! - b.dueAt!)
      .slice(0, 6);
    const plain = live.filter((item) => item.dueAt === undefined).slice(-4);
    return [...timed, ...plain];
  }

  /** 存一条心事，返回它的 id。同一件事（含换句话重述、同一时刻的约定）还
   *  挂在心里就不再攒一条：日子与周期改在那一条上，材料里不会出现几十行
   *  一样的惦记。 */
  worry(peer: string, turnId: string | null, value: Worry): string {
    const clean = value.content.trim().slice(0, 160);
    if (!clean) throw new TypeError('心事不能为空');
    value = { ...value, content: clean };
    const twin = this.liveWorries(peer).find((item) => sameWorryTopic(item, value, true));
    if (!twin)
      return this.appendEvent(peer, turnId, 'muse', {
        content: value.content.trim(),
        ...(value.dueAt !== undefined ? { dueAt: value.dueAt } : {}),
        ...(value.recurring && value.dueAt !== undefined ? { recurring: value.recurring } : {}),
        ...(value.unsaid === true ? { unsaid: true } : {}),
      });
    if (value.dueAt === undefined && value.recurring === undefined) return twin.id;
    // 没有日子的周期没有意义：日子没了，周期跟着没。
    const dueAt = value.dueAt ?? twin.dueAt;
    const recurring = dueAt !== undefined ? (value.recurring ?? twin.recurring) : undefined;
    this.statement('UPDATE kernel_events SET content=? WHERE id=? AND peer=?').run(
      JSON.stringify({
        content: twin.content,
        ...(dueAt !== undefined ? { dueAt } : {}),
        ...(recurring ? { recurring } : {}),
        ...(twin.unsaid ? { unsaid: true } : {}),
      }),
      twin.id,
      peer,
    );
    return twin.id;
  }

  /** 心事了结：说出口了、想通了，就不再浮回来。周期性的心事说出口就是
   *  这一期的了了——日子滚到下一期接着挂，不进了结名单。坏 id 静默跳过。 */
  settle(peer: string, ids: string[]): void {
    const now = this.now();
    const fresh = this.freshWorries(peer);
    const alive = new Map(fresh.map((item) => [item.id, item]));
    const settled = new Set(this.setting<string[]>(`settled:${peer}`, []));
    const expanded = new Set<string>();
    for (const id of ids) {
      const target = alive.get(id);
      if (!target) continue;
      for (const candidate of fresh)
        if (sameWorryTopic(candidate, target)) expanded.add(candidate.id);
    }
    for (const id of expanded) {
      const item = alive.get(id);
      if (!item || settled.has(id)) continue;
      if (item.recurring && item.dueAt !== undefined) {
        let dueAt = nextOccurrence(item.dueAt, item.recurring, now);
        // 刚提过就别几小时后又提：离下一期太近的这一期算提过了（今天的
        // 那一期刚问了，或还没到点就提前说了），再往后推一期。
        if (dueAt - now < RENEW_GRACE_MS) dueAt = nextOccurrence(dueAt, item.recurring, now);
        this.statement('UPDATE kernel_events SET content=? WHERE id=? AND peer=?').run(
          JSON.stringify({
            content: item.content,
            dueAt,
            recurring: item.recurring,
            ...(item.unsaid ? { unsaid: true } : {}),
          }),
          id,
          peer,
        );
      } else settled.add(id);
    }
    // 了结名单只留还没淡忘的：早已淡忘的旧心事跟着过期，名单不无限长。
    this.setSetting(
      `settled:${peer}`,
      [...settled].filter((id) => alive.has(id)),
    );
  }

  /** 最近一个该把她叫到点的心事时刻（还没提的）：未来时刻取最早；刚过期
   *  但自到期以来还没被拉拍处理过的约定立即返回 now（把它叫醒兑现，别被
   *  25 分钟安静期推走）。过了宽限窗或已叫过一次的挂在材料「已到」里。 */
  nextDue(peer: string): number | undefined {
    const now = this.now();
    const checkpoint = this.setting<number>(`worry:wake-checkpoint:${peer}`, 0);
    const overdue = this.liveWorries(peer).some(
      (item) =>
        item.dueAt !== undefined &&
        item.dueAt <= now &&
        item.dueAt > now - 2 * 3_600_000 &&
        item.dueAt > checkpoint,
    );
    if (overdue) return now;
    const due = this.liveWorries(peer)
      .filter((item) => item.dueAt !== undefined && item.dueAt > now)
      .map((item) => item.dueAt!);
    return due.length ? Math.min(...due) : undefined;
  }

  /** 一轮思考跑完后推进到期唤醒水位：这批已过期约定视为已经叫过她一次，
   *  避免没立刻说出口就每分钟把拍拉回来。 */
  markWorryWakeChecked(peer: string, at = this.now()): void {
    this.setSetting(`worry:wake-checkpoint:${peer}`, at);
  }

  /** 开口即履约：这一轮实际说出去的话若命中了某个到期（或 1 小时内将到期）
   *  约定的主题词，说明她已经提了这件事——无需模型自己填 settled，自动
   *  了结（普通退场、周期滚到下一期）。返回被自动了结的心事 id。 */
  settleMentioned(peer: string, spokenTexts: string[], now = this.now()): string[] {
    const speech = spokenTexts.filter(Boolean).join('\n');
    if (!speech.trim()) return [];
    const due = this.liveWorries(peer).filter(
      (item) =>
        item.dueAt !== undefined &&
        item.dueAt <= now + 3_600_000 &&
        item.dueAt > now - 7 * 86_400_000,
    );
    const matched = due
      .filter((item) => worryMentioned(item.content, speech))
      .map((item) => item.id);
    if (matched.length) this.settle(peer, matched);
    return matched;
  }

  private healthCache?: { at: number; peer: string; value: HealthStats };

  /** 近 24h 运行质量：渠道主/备分流与失败占比、轮次状态分布、工具执行成败。
   *  管理页每 4 秒轮询一次，结果缓存 20 秒避免反复解析最近上千条工具回执。 */
  healthStats(peer: string): HealthStats {
    if (
      this.healthCache &&
      this.healthCache.peer === peer &&
      this.now() - this.healthCache.at < 20_000
    )
      return this.healthCache.value;
    const value = this.computeHealthStats(peer);
    this.healthCache = { at: this.now(), peer, value };
    return value;
  }

  private computeHealthStats(peer: string) {
    const now = this.now();
    const since = now - 24 * 3_600_000;
    const usage = this.statement(
      'SELECT purpose, count(*) n FROM kernel_usage WHERE at >= ? GROUP BY purpose',
    ).all(since) as unknown as { purpose: string; n: number }[];
    const channel = { primaryOk: 0, primaryFailed: 0, fallbackOk: 0, fallbackFailed: 0 };
    for (const row of usage) {
      const n = Number(row.n);
      if (row.purpose === 'primary') channel.primaryOk = n;
      else if (row.purpose === 'fallback') channel.fallbackOk = n;
      else if (row.purpose === 'primary:failed') channel.primaryFailed = n;
      else if (row.purpose === 'fallback:failed') channel.fallbackFailed = n;
    }
    const turns = this.statement(
      'SELECT state, count(*) n FROM kernel_turns WHERE created_at >= ? GROUP BY state',
    ).all(since) as unknown as { state: string; n: number }[];
    // 按 seq 倒序取最近 1500 条（写反成 LIMIT 会取到 24h 内最早的一批）。
    const toolRows = (
      this.statement(
        "SELECT content, kind FROM kernel_events WHERE peer=? AND kind IN ('experienced','attempted') AND created_at >= ? ORDER BY seq DESC LIMIT 1500",
      ).all(peer, since) as unknown as { content: string; kind: string }[]
    ).reverse();
    const toolMap = new Map<string, { ok: number; failed: number }>();
    for (const row of toolRows) {
      try {
        const parsed = JSON.parse(row.content) as {
          tool?: string;
          result?: { ok?: unknown; error?: unknown; liked?: unknown; replied?: unknown };
        };
        const tool = String(parsed.tool ?? '');
        if (!tool) continue;
        const entry = toolMap.get(tool) ?? { ok: 0, failed: 0 };
        const res = parsed.result ?? {};
        const bad = row.kind === 'attempted' || res.ok === false || Boolean(res.error);
        if (bad) entry.failed++;
        else entry.ok++;
        toolMap.set(tool, entry);
      } catch {
        /* 坏行跳过 */
      }
    }
    return {
      since,
      channel,
      turns,
      tools: [...toolMap.entries()]
        .map(([tool, value]) => ({ tool, ...value }))
        .sort((a, b) => b.ok + b.failed - (a.ok + a.failed) || a.tool.localeCompare(b.tool))
        .slice(0, 10),
    };
  }

  /** 用量流水超龄退场：查询窗口本来只有 90 天，行没有理由比它活得更久。 */
  pruneUsage(olderThanMs: number): number {
    return Number(
      this.statement('DELETE FROM kernel_usage WHERE at <= ?').run(this.now() - olderThanMs)
        .changes,
    );
  }

  /** 过程数据的退场通道：可退场轮次见 STALE_TURN，连同它的投递件与效果行
   *  一起走。事件表（她的历史）不动——said 早已入事件，投递件只是送达
   *  过程的记录。此前三张表只增不减，begin/claim 每拍的 running 查询随表
   *  线性变慢。还有未决投递件的（效果未结算）一律保留。返回清掉的轮次数。 */
  pruneTerminal(olderThanMs: number): number {
    return this.transaction(() => {
      const cutoff = this.now() - olderThanMs;
      this.statement(`DELETE FROM kernel_outbox WHERE turn_id IN (${STALE_TURN})`).run(cutoff);
      return Number(
        this.statement(`DELETE FROM kernel_turns WHERE id IN (${STALE_TURN})`).run(cutoff).changes,
      );
    });
  }

  /** 工具计量超龄退场：它是计量不是经历。此前只在启动恢复时清——长驻
   *  进程十六天没清过一行。 */
  pruneToolRuns(olderThanMs: number): number {
    return Number(
      this.statement('DELETE FROM kernel_tool_runs WHERE at<?').run(this.now() - olderThanMs)
        .changes,
    );
  }

  /** 她近两天主动开过的口（心跳拍产出的气泡）：防同一话头反复出现的
   *  指纹清单。返回按时间先后、每条截短的可读文本。 */
  recentBeatOpeners(peer: string, sinceMs: number): string[] {
    const rows = this.statement(
      `SELECT e.content AS content FROM kernel_events e
       JOIN kernel_turns t ON t.id = e.turn_id
       WHERE e.peer=? AND e.kind='said' AND t.kind='beat' AND e.created_at>=?
       ORDER BY e.seq DESC LIMIT 6`,
    ).all(peer, sinceMs) as unknown as { content: string }[];
    const out: string[] = [];
    for (const row of rows.reverse()) {
      try {
        const part = JSON.parse(row.content) as { type?: string; text?: string };
        if (part?.type === 'text' && part.text?.trim())
          out.push(part.text.trim().replace(/\s+/g, ' ').slice(0, 40));
      } catch {
        /* 非气泡行跳过 */
      }
    }
    return out;
  }

  /** 自他上次说话以来她送达的气泡数，与其中单方面开口的轮数（beat 轮）：
   *  微信的门与「别单方面刷屏」共用这份账。左联轮次表——退场了的轮次
   *  不该让气泡从额度里消失。 */
  outreachSince(peer: string, since: number, until = Infinity): { bubbles: number; turns: number } {
    const row = this.statement(
      `SELECT COUNT(*) AS bubbles,
              COUNT(DISTINCT CASE WHEN t.kind='beat' THEN e.turn_id END) AS turns
       FROM kernel_events e LEFT JOIN kernel_turns t ON t.id=e.turn_id
       WHERE e.peer=? AND e.kind='said' AND e.created_at>? AND e.created_at<?`,
    ).get(peer, since, until) as { bubbles: unknown; turns: unknown };
    return { bubbles: Number(row?.bubbles ?? 0), turns: Number(row?.turns ?? 0) };
  }

  /** 按 ID 精确取事件（read_history 的原文核对通道），保持传入顺序，
   *  不存在的 ID 静默跳过。 */
  eventsByIds(
    peer: string,
    ids: string[],
  ): { id: string; kind: string; content: string; created_at: number }[] {
    return ids.flatMap((id) => {
      const row = this.statement(
        'SELECT id,kind,content,created_at FROM kernel_events WHERE peer=? AND id=?',
      ).get(peer, id);
      return row
        ? [row as unknown as { id: string; kind: string; content: string; created_at: number }]
        : [];
    });
  }

  /** 信念与认识的依据可以是事件，也可以是已立住的记忆（心智模型的整理
   *  发生在夜里，那时候模型手里是记忆条目而不是原始事件）。 */
  supports(peer: string, ids: string[]): number {
    const wanted = [...new Set(ids)];
    let found = 0;
    for (const id of wanted) {
      if (this.statement('SELECT id FROM kernel_events WHERE peer=? AND id=?').get(peer, id)) {
        found++;
        continue;
      }
      if (
        this.statement(
          "SELECT id FROM kernel_memories WHERE peer=? AND id=? AND status='active'",
        ).get(peer, id)
      )
        found++;
    }
    return found;
  }

  memories(peer: string): Memory[] {
    return this.statement('SELECT value,status FROM kernel_memories WHERE peer=?')
      .all(peer)
      .map((row) => ({ ...JSON.parse(String(row.value)), status: String(row.status) }) as Memory);
  }

  saveMemory(peer: string, memory: Memory, supersedes: string[] = []): void {
    this.saveMemories(peer, [memory], supersedes);
  }

  /** 批量写记忆（演练一次更新多条）：共用一个事务，不再每条各起一次
   *  BEGIN/COMMIT。校验语义与单条完全一致。 */
  saveMemories(peer: string, memories: Memory[], supersedes: string[] = []): void {
    if (!memories.length && !supersedes.length) return;
    this.transaction(() => {
      // 校验退役后的下游防崩：模型可能用不存在的联系人/来源记账（照单全收），
      // 这里补建 peer 行防外键炸；supersedes 引用不存在的记忆是 no-op 不抛错。
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      const ownerStmt = this.statement('SELECT peer FROM kernel_memories WHERE id=?');
      const upsert = this.statement(
        'INSERT INTO kernel_memories(id,peer,status,value) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value',
      );
      for (const memory of memories) {
        const owner = ownerStmt.get(memory.id);
        if (owner && owner.peer !== peer) throw new Error('不能修改其他联系人的记忆');
        upsert.run(memory.id, peer, memory.status, JSON.stringify(memory));
      }
      for (const id of supersedes)
        this.statement(
          "UPDATE kernel_memories SET status='superseded' WHERE id=? AND peer=? AND status='active'",
        ).run(id, peer);
    });
  }

  schedule(peer: string, kind: Turn['kind'], dueAt: number): void {
    if (!Number.isFinite(dueAt)) throw new TypeError('任务时间必须有限');
    const due = Math.round(dueAt);
    this.transaction(() => {
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      this.statement(
        'INSERT INTO kernel_jobs(peer,kind,due_at) VALUES(?,?,?) ON CONFLICT(peer,kind) DO UPDATE SET due_at=excluded.due_at',
      ).run(peer, kind, due);
    });
  }

  /** 撤掉某种尚未认领的排期（心跳关闭时清掉遗留的 beat 拍）。 */
  unschedule(peer: string, kind: Turn['kind']): void {
    this.statement('DELETE FROM kernel_jobs WHERE peer=? AND kind=?').run(peer, kind);
  }

  /** 只提前不推后：已有的排期比这晚才改（到点的心事把最近的一拍拉过来，
   *  没有排期就种一拍）。 */
  pullEarlier(peer: string, kind: Turn['kind'], dueAt: number): void {
    if (!Number.isFinite(dueAt)) throw new TypeError('任务时间必须有限');
    this.transaction(() => {
      this.statement('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
      this.statement(
        'INSERT INTO kernel_jobs(peer,kind,due_at) VALUES(?,?,?) ON CONFLICT(peer,kind) DO UPDATE SET due_at=MIN(due_at,excluded.due_at)',
      ).run(peer, kind, Math.round(dueAt));
    });
  }

  jobs(): { peer: string; kind: Turn['kind']; due_at: number }[] {
    return this.statement(
      "SELECT peer,kind,due_at FROM kernel_jobs ORDER BY due_at,CASE kind WHEN 'chat' THEN 0 ELSE 1 END",
    ).all() as unknown as { peer: string; kind: Turn['kind']; due_at: number }[];
  }

  claim(peer: string, kind: Turn['kind']): Turn | undefined {
    return this.transaction(() => {
      const job = this.statement('SELECT due_at FROM kernel_jobs WHERE peer=? AND kind=?').get(
        peer,
        kind,
      );
      if (!job || Number(job.due_at) > this.now()) return undefined;
      if (this.statement("SELECT id FROM kernel_turns WHERE peer=? AND state='running'").get(peer))
        return undefined;
      if (
        !this.blocked(peer) &&
        this.statement("SELECT id FROM kernel_outbox WHERE peer=? AND status='pending'").get(peer)
      )
        return undefined;
      const version = Number(
        this.statement('SELECT version FROM kernel_peers WHERE id=?').get(peer)!.version,
      );
      const turn: Turn = { id: shortId(), peer, version, kind };
      this.statement(
        "INSERT INTO kernel_turns(id,peer,version,kind,state,created_at) VALUES(?,?,?,?,'running',?)",
      ).run(turn.id, peer, version, kind, this.now());
      this.statement('DELETE FROM kernel_jobs WHERE peer=? AND kind=?').run(peer, kind);
      return turn;
    });
  }

  fail(turn: Turn, error: string): void {
    this.transaction(() => {
      const changed = this.statement(
        "UPDATE kernel_turns SET state='failed' WHERE id=? AND state='running'",
      ).run(turn.id).changes;
      if (changed)
        this.statement(
          "INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,'failure',?,?)",
        ).run(shortId(), turn.peer, turn.id, error, this.now());
    });
  }

  /** 被打断的轮次（他插话/停机 abort）：落 interrupted 终态，不落
   *  failure 事件——失败计数是 chat 重试的闸门，打断不是渠道故障，
   *  不该占走真超时的重试资格。与 recover() 的 interrupted 同语义。 */
  interrupt(turn: Turn): void {
    this.statement(
      "UPDATE kernel_turns SET state='interrupted' WHERE id=? AND state='running'",
    ).run(turn.id);
  }

  deliveryPeers(): string[] {
    return this.statement("SELECT DISTINCT peer FROM kernel_outbox WHERE status='pending'")
      .all()
      .map((row) => String(row.peer));
  }

  peers(): string[] {
    return (
      this.statement('SELECT id FROM kernel_peers ORDER BY rowid').all() as unknown as {
        id: string;
      }[]
    ).map((row) => row.id);
  }

  turnRunning(peer: string, kind: Turn['kind']): boolean {
    return Boolean(
      this.statement("SELECT id FROM kernel_turns WHERE peer=? AND kind=? AND state='running'").get(
        peer,
        kind,
      ),
    );
  }

  /** 最近连续失败了几轮 chat（从最新往前数，遇到非 failed 即停）。
   *  chat 失败重试的闸门按连续失败链算：上一轮失败恢复成功后再失败，
   *  不该被十几分钟前早已翻篇的旧 failure 挡掉重试。 */
  failedChatStreak(peer: string): number {
    const rows = this.statement(
      "SELECT state FROM kernel_turns WHERE peer=? AND kind='chat' ORDER BY created_at DESC, rowid DESC LIMIT 20",
    ).all(peer) as unknown as { state: string }[];
    let streak = 0;
    for (const row of rows) {
      if (row.state !== 'failed') break;
      streak++;
    }
    return streak;
  }

  blocked(peer: string): boolean {
    return Boolean(
      this.statement(
        "SELECT id FROM kernel_outbox WHERE peer=? AND status IN ('sending','unknown') LIMIT 1",
      ).get(peer),
    );
  }

  /** 机器人账号换绑：peer id 形如 wechat:{account}:{address}——账号换了，
   *  人没换，她的记忆、对话、心事、排期整体搬到新账号的 peer 下。
   *  jobs 的 (peer,kind) 冲突时旧数据优先（她的历史不可丢）。 */
  remapPeers(oldAccount: string, newAccount: string): void {
    if (oldAccount === newAccount) return;
    const old = `wechat:${oldAccount}:`;
    const fresh = `wechat:${newAccount}:`;
    this.transaction(() => {
      // 先立新 peer 行：子表的 peer 外键要指到真实存在的行。
      for (const row of this.statement('SELECT id FROM kernel_peers WHERE id LIKE ?').all(
        `${old}%`,
      ) as unknown as {
        id: string;
      }[])
        this.statement('INSERT OR IGNORE INTO kernel_peers(id,version) VALUES(?,?)').run(
          fresh + row.id.slice(old.length),
          0,
        );
      for (const table of [
        'kernel_events',
        'kernel_memories',
        'kernel_jobs',
        'kernel_turns',
        'kernel_outbox',
        'kernel_tool_runs',
      ]) {
        this.statement(
          `UPDATE OR REPLACE ${table} SET peer = ?1 || substr(peer, ?2) WHERE substr(peer, 1, ?3) = ?4`,
        ).run(fresh, old.length + 1, old.length, old);
      }
      // 以 peer 为键的设置整体照搬，撞名时旧账号的优先（与表一致：她的历史
      // 不可丢）——了结的心事、心智模型、话题笔记及其游标、朋友消息的
      // 已读游标都是她的资产，换绑不能丢。心里的情绪是几分钟的瞬态：
      // 新账号此刻的感受留着，旧账号的不搬。旧账号的联系人册与同步游标
      // 随账号退场——账号换了，它们不再被任何路径读到。
      for (const key of [`wechat:contacts:${oldAccount}`, `wechat:cursor:${oldAccount}`])
        this.statement('DELETE FROM kernel_settings WHERE key=?').run(key);
      this.statement('DELETE FROM kernel_settings WHERE key LIKE ?').run(`feel:${old}%`);
      this.statement(
        "UPDATE OR REPLACE kernel_settings SET key = replace(key, ?1, ?2) WHERE instr(key, ?1) > 0 AND (key LIKE 'settled:%' OR key LIKE 'peer-model:%' OR key LIKE 'notes:%' OR key LIKE 'social:seen:%')",
      ).run(old, fresh);
      this.statement('DELETE FROM kernel_peers WHERE id LIKE ?').run(`${old}%`);
    });
  }

  recover(): void {
    this.transaction(() => {
      this.statement("UPDATE kernel_outbox SET status='unknown' WHERE status='sending'").run();
      // 被崩溃打断的轮次原样重排。
      this.statement(
        "INSERT INTO kernel_jobs(peer,kind,due_at) SELECT peer,kind,? FROM kernel_turns WHERE state='running' ON CONFLICT(peer,kind) DO NOTHING",
      ).run(this.now());
      this.statement("UPDATE kernel_turns SET state='interrupted' WHERE state='running'").run();
      // 崩溃时 running 中的 mutates 工具副作用不可知：改判 unknown，
      // 回放时带 uncertain 注记。tool_runs 是计量不是经历，7 天即清。
      this.statement(
        "UPDATE kernel_tool_runs SET status='unknown',result=? WHERE status='running'",
      ).run(JSON.stringify({ error: '执行中断，不能假定未产生副作用' }));
      this.pruneToolRuns(7 * 86_400_000);
    });
  }

  close(): void {
    this.statements.clear();
    this.sql.close();
  }
}
