import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { clipObject, shortId } from '../util.js';
import { fromLocal, localTime } from '../time.js';

export type BubbleType = 'text' | 'sticker' | 'image';
export interface Bubble {
  type: BubbleType;
  text?: string;
  slug?: string;
  path?: string;
}

export type EventKind = 'received' | 'said' | 'diary' | 'muse' | 'social' | 'failure';

export interface EventRow {
  seq: number;
  id: string;
  kind: string;
  content: string;
  created_at: number;
  turn_id?: string | null;
}

export interface Memory {
  id: string;
  content: string;
  gist: string;
  kind: 'stated' | 'interpretation' | 'identity';
  sources: string[];
  status: 'active' | 'superseded' | 'forgotten';
  detail: number;
  importance: number;
  emotion: number;
  consolidation: number;
  createdAt: number;
  evaluatedAt: number;
  lastRehearsedAt: number;
}

export type Recurrence = 'day' | 'week' | 'month' | 'year';
export interface Worry {
  content: string;
  dueAt?: number;
  recurring?: Recurrence;
  unsaid?: boolean;
}
export interface LiveWorry extends Worry {
  id: string;
  at: number;
}

export interface OutboxItem {
  id: string;
  turn_id: string;
  peer: string;
  ordinal: number;
  part: Bubble;
  status: string;
  created_at: number;
  delivered_at?: number | null;
  last_error?: string | null;
}

export interface MoodEntry {
  kind: string;
  intensity: number;
  because?: string;
  since: number;
  until?: number;
}

export interface SelfState {
  stimulatedAt: number;
  lastReceivedAt: number;
  lastDeliveredAt: number;
  activity: string;
  activitySince: number;
  pursuit: string;
  pursuitSince: number;
  closeness: number;
  closenessDay: string;
  /** 最近一次独处在忙什么类型的事（用来识别「连着十拍都在干同一件事」）。 */
  recentFocus?: string[];
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=OFF;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS kernel_peers (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS kernel_turns (
  id TEXT PRIMARY KEY, peer TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kernel_turns_live ON kernel_turns(peer, state);
CREATE TABLE IF NOT EXISTS kernel_events (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, peer TEXT NOT NULL,
  turn_id TEXT, kind TEXT NOT NULL, content TEXT NOT NULL, event_key TEXT,
  created_at INTEGER NOT NULL, UNIQUE(peer, event_key)
);
CREATE INDEX IF NOT EXISTS kernel_events_peer ON kernel_events(peer, seq);
CREATE INDEX IF NOT EXISTS kernel_events_kind ON kernel_events(peer, kind, seq);
CREATE TABLE IF NOT EXISTS kernel_outbox (
  id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, peer TEXT NOT NULL,
  ordinal INTEGER NOT NULL, part TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, delivered_at INTEGER, last_error TEXT,
  UNIQUE(turn_id, ordinal)
);
CREATE INDEX IF NOT EXISTS kernel_outbox_ready ON kernel_outbox(peer, status, created_at);
CREATE TABLE IF NOT EXISTS kernel_memories (
  id TEXT PRIMARY KEY, peer TEXT NOT NULL, status TEXT NOT NULL, value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS kernel_memories_peer ON kernel_memories(peer, status);
CREATE TABLE IF NOT EXISTS kernel_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kernel_jobs (
  peer TEXT NOT NULL, kind TEXT NOT NULL, due_at INTEGER NOT NULL,
  PRIMARY KEY(peer, kind)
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
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL, author TEXT NOT NULL,
  kind TEXT NOT NULL, text TEXT, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS kernel_wall_like
  ON kernel_wall_reactions(note_id, author) WHERE kind='like';
CREATE TABLE IF NOT EXISTS kernel_tool_runs (
  id TEXT PRIMARY KEY, peer TEXT NOT NULL, turn_id TEXT NOT NULL,
  signature TEXT NOT NULL, status TEXT NOT NULL, result TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kernel_tool_runs_at ON kernel_tool_runs(at);
CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY, turn_id TEXT, purpose TEXT NOT NULL, channel TEXT NOT NULL,
  model TEXT NOT NULL, ok INTEGER NOT NULL, latency_ms INTEGER NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL,
  finish TEXT, detail TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS llm_calls_at ON llm_calls(at);
CREATE TABLE IF NOT EXISTS tool_ledger (
  id TEXT PRIMARY KEY, turn_id TEXT, name TEXT NOT NULL, args TEXT NOT NULL,
  summary TEXT NOT NULL, ok INTEGER NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_ledger_at ON tool_ledger(at);
`;

export function nextOccurrence(
  timestamp: number,
  unit: Recurrence,
  after: number,
  timeZone = 'Asia/Shanghai',
): number {
  const base = localTime(timestamp, timeZone);
  const step = unit === 'week' ? 7 : 1;
  if (unit === 'day' || unit === 'week') {
    let count = 1;
    for (; count < 1000; count++) {
      const result = fromLocal({ ...base, day: base.day + count * step }, timeZone);
      if (result > after) return result;
    }
    return after + 86_400_000;
  }
  const monthsPerStep = unit === 'year' ? 12 : 1;
  const anchorDay = Math.min(base.day, new Date(Date.UTC(base.year, base.month, 0)).getUTCDate());
  for (let count = 1; count < 200; count++) {
    const total = base.year * 12 + (base.month - 1) + count * monthsPerStep;
    const year = Math.floor(total / 12);
    const month = (total % 12) + 1;
    const dim = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const result = fromLocal({ ...base, year, month, day: Math.min(anchorDay, dim) }, timeZone);
    if (result > after) return result;
  }
  return after + 30 * 86_400_000;
}

export class Store {
  readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(
    readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    // v6 兼容增量列：投递抢占时间（sending 超时按真实抢占时刻算，不按入队时刻误杀）
    const cols = this.db.prepare('PRAGMA table_info(kernel_outbox)').all() as unknown as {
      name: string;
    }[];
    if (!cols.some((c) => c.name === 'claimed_at'))
      this.db.exec('ALTER TABLE kernel_outbox ADD COLUMN claimed_at INTEGER');
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  private txDepth = 0;

  tx<T>(work: () => T): T {
    // 支持同连接嵌套调用（如 rehearse 事务内调 saveMemory）：外层 BEGIN/COMMIT/ROLLBACK，
    // 内层并入外层事务，避免 SQLite 抛 cannot start a transaction within a transaction。
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return work();
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = work();
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  close(): void {
    this.cache.clear();
    this.db.close();
  }

  /** 微信换绑账号时整体迁移 peer 前缀与关联设置，历史和记忆不丢。 */
  remapPeers(oldAccount: string, newAccount: string): void {
    if (!oldAccount || !newAccount || oldAccount === newAccount) return;
    this.tx(() => {
      const peers = this.peers().filter((p) => p.startsWith(`wechat:${oldAccount}:`));
      for (const oldPeer of peers) {
        const newPeer = oldPeer.replace(`wechat:${oldAccount}:`, `wechat:${newAccount}:`);
        this.ensurePeer(newPeer);
        this.stmt('UPDATE OR IGNORE kernel_events SET peer=? WHERE peer=?').run(newPeer, oldPeer);
        this.stmt('UPDATE OR IGNORE kernel_outbox SET peer=? WHERE peer=?').run(newPeer, oldPeer);
        this.stmt('UPDATE OR IGNORE kernel_memories SET peer=? WHERE peer=?').run(newPeer, oldPeer);
        this.stmt('UPDATE OR IGNORE kernel_turns SET peer=? WHERE peer=?').run(newPeer, oldPeer);
        this.stmt('UPDATE OR IGNORE kernel_jobs SET peer=? WHERE peer=?').run(newPeer, oldPeer);
        this.stmt('UPDATE OR IGNORE kernel_tool_runs SET peer=? WHERE peer=?').run(
          newPeer,
          oldPeer,
        );
        // UPDATE OR IGNORE 在新 peer 已有同键行时会留下旧 peer 孤儿行：一并清掉，并删除旧 peer 主行，
        // 否则 peers() 永远带着幽灵旧 peer，后台持续给它排 beat/diary 任务。
        for (const table of [
          'kernel_events',
          'kernel_outbox',
          'kernel_memories',
          'kernel_turns',
          'kernel_jobs',
          'kernel_tool_runs',
        ])
          this.stmt(`DELETE FROM ${table} WHERE peer=?`).run(oldPeer);
        this.stmt('DELETE FROM kernel_peers WHERE id=?').run(oldPeer);
        for (const prefix of ['feel:', 'notes:', 'notes:seq:', 'peer-model:', 'worry:last-wake:']) {
          const row = this.stmt('SELECT value FROM kernel_settings WHERE key=?').get(
            prefix + oldPeer,
          ) as { value: string } | undefined;
          if (row) {
            if (
              this.stmt('SELECT 1 AS ok FROM kernel_settings WHERE key=?').get(prefix + newPeer) ===
              undefined
            )
              this.setSetting(prefix + newPeer, JSON.parse(row.value));
            this.stmt('DELETE FROM kernel_settings WHERE key=?').run(prefix + oldPeer);
          }
        }
      }
      const contacts = this.setting('wechat:contacts:' + oldAccount, undefined);
      if (contacts !== undefined) {
        this.setSetting('wechat:contacts:' + newAccount, contacts);
        this.deleteSetting('wechat:contacts:' + oldAccount);
      }
      const cursor = this.setting('wechat:cursor:' + oldAccount, undefined);
      if (cursor !== undefined) {
        this.setSetting('wechat:cursor:' + newAccount, cursor);
        this.deleteSetting('wechat:cursor:' + oldAccount);
      }
    });
  }

  // ---------- settings ----------
  setting<T>(key: string, fallback: T): T {
    const row = this.stmt('SELECT value FROM kernel_settings WHERE key=?').get(key) as
      { value: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown): void {
    const encoded = JSON.stringify(value ?? null);
    this.stmt(
      'INSERT INTO kernel_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(key, encoded);
  }

  deleteSetting(key: string): void {
    this.stmt('DELETE FROM kernel_settings WHERE key=?').run(key);
  }

  // ---------- self / mood / notes ----------
  self(): SelfState {
    const fallback: SelfState = {
      stimulatedAt: this.now(),
      lastReceivedAt: 0,
      lastDeliveredAt: 0,
      activity: '',
      activitySince: this.now(),
      pursuit: '',
      pursuitSince: this.now(),
      closeness: 0.5,
      closenessDay: '',
      recentFocus: [],
    };
    const raw = this.setting<Partial<SelfState>>('self', {});
    return {
      ...fallback,
      ...raw,
      closeness: typeof raw.closeness === 'number' ? Math.min(1, Math.max(0, raw.closeness)) : 0.5,
      recentFocus: Array.isArray(raw.recentFocus)
        ? raw.recentFocus.filter((s) => typeof s === 'string')
        : [],
    };
  }

  saveSelf(next: SelfState): void {
    this.setSetting('self', next);
  }

  moods(peer: string): MoodEntry[] {
    const list = this.setting<MoodEntry[]>(`feel:${peer}`, []);
    return Array.isArray(list) ? list : [];
  }

  saveMoods(peer: string, list: MoodEntry[]): void {
    this.setSetting(`feel:${peer}`, list);
  }

  notes(peer: string): string {
    return this.setting<string>(`notes:${peer}`, '');
  }

  saveNotes(peer: string, text: string): void {
    this.setSetting(`notes:${peer}`, text);
  }

  peerModel(
    peer: string,
  ): { beliefs: { text: string; basis?: string[] }[]; updatedAt: number } | undefined {
    return this.setting(`peer-model:${peer}`, undefined);
  }

  savePeerModel(
    peer: string,
    value: { beliefs: { text: string; basis?: string[] }[]; updatedAt: number },
  ): void {
    this.setSetting(`peer-model:${peer}`, value);
  }

  // ---------- events & turns ----------
  ensurePeer(peer: string): void {
    this.stmt('INSERT OR IGNORE INTO kernel_peers(id) VALUES(?)').run(peer);
  }

  hasEventKey(peer: string, eventKey: string): boolean {
    return Boolean(
      this.stmt('SELECT 1 FROM kernel_events WHERE peer=? AND event_key=?').get(peer, eventKey),
    );
  }

  /** 收到他的消息：只落账和排 chat，绝不清空她已经打好准备发出的话。 */
  receive(peer: string, eventKey: string, content: string, dueAt: number): boolean {
    if (!eventKey) throw new TypeError('入站消息缺少去重标识');
    return this.tx(() => {
      this.ensurePeer(peer);
      const inserted = this.stmt(
        "INSERT OR IGNORE INTO kernel_events(id,peer,kind,content,event_key,created_at) VALUES(?,?,'received',?,?,?)",
      ).run(shortId(), peer, content, eventKey, this.now());
      if (!inserted.changes) return false;
      this.stmt('UPDATE kernel_peers SET version=version+1 WHERE id=?').run(peer);
      this.schedule(peer, 'chat', dueAt);
      const self = this.self();
      self.stimulatedAt = this.now();
      self.lastReceivedAt = this.now();
      this.saveSelf(self);
      return true;
    });
  }

  appendEvent(
    peer: string,
    kind: EventKind | string,
    content: unknown,
    turnId?: string | null,
  ): string {
    this.ensurePeer(peer);
    const id = shortId();
    this.stmt(
      'INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,?,?,?)',
    ).run(
      id,
      peer,
      turnId ?? null,
      kind,
      typeof content === 'string' ? JSON.stringify({ text: content }) : JSON.stringify(content),
      this.now(),
    );
    return id;
  }

  appendRawEvent(
    peer: string,
    kind: string,
    rawJson: string,
    turnId?: string | null,
    at?: number,
  ): string {
    this.ensurePeer(peer);
    const id = shortId();
    this.stmt(
      'INSERT INTO kernel_events(id,peer,turn_id,kind,content,created_at) VALUES(?,?,?,?,?,?)',
    ).run(id, peer, turnId ?? null, kind, rawJson, at ?? this.now());
    return id;
  }

  events(peer: string, kinds?: string[], limit = 500): EventRow[] {
    const lim = Math.max(1, Math.min(5000, Math.floor(limit)));
    if (!kinds?.length)
      return this.stmt(
        'SELECT seq,id,kind,content,created_at,turn_id FROM kernel_events WHERE peer=? ORDER BY seq DESC LIMIT ?',
      ).all(peer, lim) as unknown as EventRow[];
    const ph = kinds.map(() => '?').join(',');
    return this.stmt(
      `SELECT seq,id,kind,content,created_at,turn_id FROM kernel_events WHERE peer=? AND kind IN (${ph}) ORDER BY seq DESC LIMIT ?`,
    ).all(peer, ...kinds, lim) as unknown as EventRow[];
  }

  eventsAscending(peer: string, kinds: string[], limit: number): EventRow[] {
    return this.events(peer, kinds, limit).reverse();
  }

  /** 指定本地日 [start, end) 内是否已有某类事件（日记幂等用）。 */
  hasEventInRange(peer: string, kind: string, from: number, to: number): boolean {
    return Boolean(
      this.stmt(
        'SELECT 1 AS ok FROM kernel_events WHERE peer=? AND kind=? AND created_at>=? AND created_at<? LIMIT 1',
      ).get(peer, kind, from, to),
    );
  }

  hasToolInTurn(turnId: string, name: string): boolean {
    return Boolean(
      this.stmt('SELECT 1 AS ok FROM tool_ledger WHERE turn_id=? AND name=? LIMIT 1').get(
        turnId,
        name,
      ),
    );
  }

  eventsBetween(peer: string, kinds: string[], from: number, to: number, limit = 300): EventRow[] {
    if (!kinds.length) return [];
    const ph = kinds.map(() => '?').join(',');
    return this.stmt(
      `SELECT seq,id,kind,content,created_at,turn_id FROM kernel_events
       WHERE peer=? AND kind IN (${ph}) AND created_at>=? AND created_at<? ORDER BY seq ASC LIMIT ?`,
    ).all(peer, ...kinds, from, to, limit) as unknown as EventRow[];
  }

  /** 最近一轮对话（收到的 + 确认发出去的），供上下文回放。 */
  conversation(peer: string, limit = 48): EventRow[] {
    return this.eventsAscending(peer, ['received', 'said'], limit);
  }

  /** 心动/主动开口账本专用：锚定真实最近一条 received（不被她后续连发刷出窗口），
   *  附带锚点前后各一段上下文（供计算上一轮未接轮数与她主动说的全部轮数/条数）。 */
  outreachEvents(peer: string, beforeLimit = 40, afterLimit = 200): EventRow[] {
    const lastInRow = this.stmt(
      "SELECT COALESCE(MAX(created_at), 0) m FROM kernel_events WHERE peer=? AND kind='received'",
    ).get(peer) as { m: number };
    const lastIn = lastInRow.m;
    const anchorAndAfter = this.stmt(
      `SELECT seq,id,kind,content,created_at,turn_id FROM (
         SELECT seq,id,kind,content,created_at,turn_id FROM kernel_events
         WHERE peer=? AND kind IN ('received','said') AND created_at>=? ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
    ).all(peer, lastIn, afterLimit) as unknown as EventRow[];
    const recentBefore = this.stmt(
      `SELECT seq,id,kind,content,created_at,turn_id FROM (
         SELECT seq,id,kind,content,created_at,turn_id FROM kernel_events
         WHERE peer=? AND kind IN ('received','said') AND created_at<? ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
    ).all(peer, lastIn, beforeLimit) as unknown as EventRow[];
    return [...recentBefore, ...anchorAndAfter];
  }

  /** 他最后一条 received 之后没有任何成功发出的 said：说明还有话没接上，重启/看门狗恢复时用来补 chat 拍。 */
  hasUnansweredIncoming(peer: string): boolean {
    const row = this.stmt(
      "SELECT MAX(CASE WHEN kind='received' THEN created_at ELSE 0 END) lastIn, MAX(CASE WHEN kind='said' THEN created_at ELSE 0 END) lastSaid FROM kernel_events WHERE peer=? AND kind IN ('received','said')",
    ).get(peer) as { lastIn: number | null; lastSaid: number | null } | undefined;
    return Boolean(row?.lastIn && row.lastIn > (row.lastSaid ?? 0));
  }

  markSaid(peer: string, turnId: string | null, part: Bubble, at = this.now()): void {
    this.appendRawEvent(peer, 'said', JSON.stringify(part), turnId, at);
    const self = this.self();
    self.lastDeliveredAt = at;
    this.saveSelf(self);
  }

  // ---------- outbox (发送队列) ----------
  enqueueBubbles(peer: string, turnId: string, parts: Bubble[]): OutboxItem[] {
    const clean = parts
      .filter((p) => (p.type === 'text' ? Boolean(p.text?.trim()) : Boolean(p.slug || p.path)))
      .slice(0, 8);
    return this.tx(() => {
      const out: OutboxItem[] = [];
      const baseOrdinal = Number(
        (
          this.stmt('SELECT COALESCE(MAX(ordinal),-1) m FROM kernel_outbox WHERE turn_id=?').get(
            turnId,
          ) as { m: number }
        ).m,
      );
      clean.forEach((part, i) => {
        const id = shortId();
        this.stmt(
          "INSERT INTO kernel_outbox(id,turn_id,peer,ordinal,part,status,created_at) VALUES(?,?,?,?,?,'pending',?)",
        ).run(id, turnId, peer, baseOrdinal + 1 + i, JSON.stringify(part), this.now());
        out.push({
          id,
          turn_id: turnId,
          peer,
          ordinal: baseOrdinal + 1 + i,
          part,
          status: 'pending',
          created_at: this.now(),
        });
      });
      return out;
    });
  }

  pendingOutbox(peer: string): OutboxItem[] {
    const rows = this.stmt(
      "SELECT * FROM kernel_outbox WHERE peer=? AND status='pending' ORDER BY created_at ASC, ordinal ASC",
    ).all(peer) as unknown as (Omit<OutboxItem, 'part'> & { part: string })[];
    return rows.map((r) => ({ ...r, part: JSON.parse(r.part) as Bubble }));
  }

  allOutbox(peer: string, limit = 100): OutboxItem[] {
    const rows = this.stmt(
      'SELECT * FROM kernel_outbox WHERE peer=? ORDER BY created_at DESC LIMIT ?',
    ).all(peer, limit) as unknown as (Omit<OutboxItem, 'part'> & { part: string })[];
    return rows.map((r) => ({ ...r, part: JSON.parse(r.part) as Bubble }));
  }

  /** 图片/表情因瞬时上传失败退回 pending 重试（保持原 created_at 顺序优先）。 */
  requeueOutbox(id: string, lastError: string): void {
    this.stmt(
      "UPDATE kernel_outbox SET status='pending', last_error=?, claimed_at=NULL WHERE id=? AND status IN ('sending','failed')",
    ).run(lastError.slice(0, 200), id);
  }

  /** 某时刻后最终失败（failed）或送达未知（unknown）的投递，用于投递硬账如实提醒她。 */
  recentFailedOutbox(
    sinceAt: number,
  ): { at: number; part: Bubble; error: string; status: 'failed' | 'unknown' }[] {
    const rows = this.stmt(
      "SELECT part, last_error, created_at, delivered_at, status FROM kernel_outbox WHERE (status='failed' OR status='unknown') AND created_at >= ? ORDER BY created_at DESC LIMIT 20",
    ).all(sinceAt) as unknown as {
      part: string;
      last_error: string | null;
      created_at: number;
      delivered_at: number | null;
      status: 'failed' | 'unknown';
    }[];
    return rows
      .filter(
        (r) =>
          r.status === 'unknown' ||
          !['门关着未发出', '人工标记失败', '门关着，存为没说出口的话'].includes(
            r.last_error || '',
          ),
      )
      .map((r) => ({
        at: r.created_at,
        part: JSON.parse(r.part) as Bubble,
        error: r.last_error || '投递失败',
        status: r.status,
      }));
  }

  /** 乐观领取一条待发件（记录真实领取时刻）。 */
  claimOutbox(id: string): boolean {
    return (
      Number(
        this.stmt(
          "UPDATE kernel_outbox SET status='sending', claimed_at=? WHERE id=? AND status='pending'",
        ).run(this.now(), id).changes,
      ) > 0
    );
  }

  /** 把 outbox 条目落为终态；只有本事务真正改动了行才在 sent 时写 said 事件，防重复记账。 */
  finishOutbox(
    id: string,
    status: 'sent' | 'unknown' | 'failed',
    error?: string,
    expectedFrom?: string,
  ): boolean {
    return this.tx(() => {
      const row = this.stmt('SELECT peer, turn_id, part, status FROM kernel_outbox WHERE id=?').get(
        id,
      ) as { peer: string; turn_id: string; part: string; status: string } | undefined;
      if (!row) return false;
      if (expectedFrom && row.status !== expectedFrom) return false;
      if (row.status === 'sent' || row.status === 'cancelled') return false;
      this.stmt('UPDATE kernel_outbox SET status=?, delivered_at=?, last_error=? WHERE id=?').run(
        status,
        status === 'sent' ? this.now() : null,
        error ?? null,
        id,
      );
      if (status === 'sent') this.markSaid(row.peer, row.turn_id, JSON.parse(row.part) as Bubble);
      return true;
    });
  }

  /** 超时的 sending / unknown 自动收场（sending 按领取时刻、unknown 按入队/结算后 ttlMs），绝不卡死后续投递。 */
  expireStaleOutbox(ttlMs = 120_000): number {
    const cutoff = this.now() - ttlMs;
    const stale = this.stmt(
      "SELECT id FROM kernel_outbox WHERE (status='sending' AND COALESCE(claimed_at, created_at)<=?) OR (status='unknown' AND created_at<=?)",
    ).all(cutoff, cutoff) as unknown as { id: string }[];
    for (const item of stale) this.finishOutbox(item.id, 'failed', '投递超时未确认');
    // 重启后遗留的 pending 超 1 小时：过时的话别追着发，记成「当时想说没发出去」
    const oldCutoff = this.now() - 3600_000;
    const oldPending = this.stmt(
      "SELECT id, peer, part FROM kernel_outbox WHERE status='pending' AND created_at<=?",
    ).all(oldCutoff) as unknown as { id: string; peer: string; part: string }[];
    for (const item of oldPending) {
      this.stmt("UPDATE kernel_outbox SET status='cancelled' WHERE id=?").run(item.id);
      try {
        const p = JSON.parse(item.part) as Bubble;
        if (p.type === 'text' && p.text)
          this.appendEvent(item.peer, 'muse', {
            content: `（当时没发出去的话）${p.text.slice(0, 120)}`,
            unsaid: true,
          });
      } catch {
        /* ignore */
      }
    }
    return stale.length + oldPending.length;
  }

  unresolvedDeliveries(peer: string): OutboxItem[] {
    const rows = this.stmt(
      "SELECT * FROM kernel_outbox WHERE peer=? AND (status IN ('pending','sending','unknown') OR (status='failed' AND last_error NOT IN ('人工标记失败','门关着，存为没说出口的话','门关着未发出') AND created_at>?)) ORDER BY created_at DESC LIMIT 300",
    ).all(peer, this.now() - 3600_000) as unknown as (Omit<OutboxItem, 'part'> & {
      part: string;
    })[];
    return rows.map((r) => ({ ...r, part: JSON.parse(r.part) as Bubble }));
  }

  resolveDelivery(id: string, status: 'sent' | 'failed'): boolean {
    const row = this.stmt('SELECT status FROM kernel_outbox WHERE id=?').get(id) as
      { status: string } | undefined;
    if (!row || !['sending', 'unknown', 'failed', 'pending'].includes(row.status)) return false;
    return this.finishOutbox(id, status, status === 'failed' ? '人工标记失败' : undefined);
  }

  // ---------- jobs (chat / beat / diary / tidy / embed 等定时唤醒) ----------
  schedule(peer: string, kind: string, dueAt: number): void {
    this.stmt(
      'INSERT INTO kernel_jobs(peer,kind,due_at) VALUES(?,?,?) ON CONFLICT(peer,kind) DO UPDATE SET due_at=MIN(due_at, excluded.due_at)',
    ).run(peer, kind, Math.floor(dueAt));
  }

  setJob(peer: string, kind: string, dueAt: number): void {
    this.stmt(
      'INSERT INTO kernel_jobs(peer,kind,due_at) VALUES(?,?,?) ON CONFLICT(peer,kind) DO UPDATE SET due_at=excluded.due_at',
    ).run(peer, kind, Math.floor(dueAt));
  }

  unschedule(peer: string, kind: string): void {
    this.stmt('DELETE FROM kernel_jobs WHERE peer=? AND kind=?').run(peer, kind);
  }

  jobs(): { peer: string; kind: string; due_at: number }[] {
    return this.stmt(
      'SELECT peer,kind,due_at FROM kernel_jobs ORDER BY due_at ASC',
    ).all() as unknown as {
      peer: string;
      kind: string;
      due_at: number;
    }[];
  }

  /** 启动时把上次进程退出遗留的 running 轮次标为 interrupted，避免永远显示 running。
   *  返回被中断轮次的明细，供调度器补回被删掉且未完成的 chat 拍。 */
  reapRunningTurns(): { id: string; peer: string; kind: string }[] {
    const rows = this.stmt(
      "SELECT id, peer, kind FROM kernel_turns WHERE state='running'",
    ).all() as unknown as { id: string; peer: string; kind: string }[];
    if (rows.length)
      this.stmt("UPDATE kernel_turns SET state='interrupted' WHERE state='running'").run();
    return rows;
  }

  /** 最近被中断或失败的轮次及其已做的工具摘要：让下一轮她知道自己干到哪一步断了，别装没发生。 */
  recentInterruptedWork(
    peer: string,
    sinceAt: number,
  ): { at: number; state: string; tools: string[] }[] {
    const rows = this.stmt(
      "SELECT id, state, created_at FROM kernel_turns WHERE peer=? AND kind IN ('chat','beat') AND state IN ('interrupted','failed') AND created_at>=? ORDER BY created_at DESC LIMIT 3",
    ).all(peer, sinceAt) as unknown as { id: string; state: string; created_at: number }[];
    return rows
      .map((r) => {
        const tools = this.stmt(
          'SELECT summary, ok FROM tool_ledger WHERE turn_id=? ORDER BY at ASC LIMIT 8',
        ).all(r.id) as unknown as { summary: string; ok: number }[];
        return {
          at: r.created_at,
          state: r.state,
          tools: tools.map((t) => `${t.ok ? '' : '（失败）'}${t.summary}`),
        };
      })
      .filter((x) => x.tools.length > 0);
  }

  beginTurn(peer: string, kind: string): { id: string } {
    this.ensurePeer(peer);
    const id = shortId();
    const version = Number(
      (this.stmt('SELECT version FROM kernel_peers WHERE id=?').get(peer) as { version: number })
        .version,
    );
    this.stmt(
      "INSERT INTO kernel_turns(id,peer,version,kind,state,created_at) VALUES(?,?,?,?, 'running', ?)",
    ).run(id, peer, version, kind, this.now());
    return { id };
  }

  endTurn(id: string, state: 'done' | 'failed' | 'interrupted', error?: string): void {
    this.stmt('UPDATE kernel_turns SET state=? WHERE id=?').run(state, id);
    if (error) {
      const row = this.stmt('SELECT peer FROM kernel_turns WHERE id=?').get(id) as
        { peer: string } | undefined;
      if (row) this.appendRawEvent(row.peer, 'failure', error, id);
    }
  }

  recentTurns(limit = 50): { id: string; kind: string; state: string; created_at: number }[] {
    return this.stmt(
      'SELECT id,kind,state,created_at FROM kernel_turns ORDER BY created_at DESC LIMIT ?',
    ).all(limit) as unknown as { id: string; kind: string; state: string; created_at: number }[];
  }

  failedChatStreak(peer: string): number {
    const rows = this.stmt(
      "SELECT state FROM kernel_turns WHERE peer=? AND kind='chat' ORDER BY created_at DESC LIMIT 5",
    ).all(peer) as unknown as { state: string }[];
    let n = 0;
    for (const r of rows) {
      if (r.state === 'failed') n++;
      else if (r.state === 'done') break;
    }
    return n;
  }

  peers(): string[] {
    return (this.stmt('SELECT id FROM kernel_peers').all() as unknown as { id: string }[]).map(
      (r) => r.id,
    );
  }

  // ---------- memories ----------
  memories(peer: string, includeInactive = false): Memory[] {
    const rows = this.stmt(
      includeInactive
        ? 'SELECT value FROM kernel_memories WHERE peer=? ORDER BY rowid DESC'
        : "SELECT value FROM kernel_memories WHERE peer=? AND status='active' ORDER BY rowid DESC",
    ).all(peer) as unknown as { value: string }[];
    const out: Memory[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.value) as Memory);
      } catch {
        /* skip corrupt */
      }
    }
    return out;
  }

  saveMemory(peer: string, memory: Memory, supersedes: string[] = []): void {
    this.tx(() => {
      this.stmt(
        'INSERT INTO kernel_memories(id,peer,status,value) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, value=excluded.value',
      ).run(memory.id, peer, memory.status, JSON.stringify(memory));
      for (const oldId of supersedes) {
        if (!oldId || oldId === memory.id) continue;
        const row = this.stmt('SELECT value FROM kernel_memories WHERE id=?').get(oldId) as
          { value: string } | undefined;
        if (!row) continue;
        try {
          const old = JSON.parse(row.value) as Memory;
          if (old.status === 'active') {
            old.status = 'superseded';
            this.stmt('UPDATE kernel_memories SET status=?, value=? WHERE id=?').run(
              'superseded',
              JSON.stringify(old),
              oldId,
            );
          }
        } catch {
          /* ignore */
        }
      }
    });
  }

  // ---------- embeddings ----------
  setEmbedding(id: string, model: string, vector: Float32Array): void {
    this.stmt(
      'INSERT INTO kernel_embeddings(id,model,vector,at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET vector=excluded.vector, at=excluded.at',
    ).run(id, model, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), this.now());
  }

  embeddingsOf(ids: string[], model: string): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      if (!chunk.length) continue;
      const rows = this.stmt(
        `SELECT id,vector FROM kernel_embeddings WHERE model=? AND id IN (${chunk.map(() => '?').join(',')})`,
      ).all(model, ...chunk) as unknown as { id: string; vector: Buffer }[];
      for (const r of rows)
        out.set(
          r.id,
          new Float32Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength / 4),
        );
    }
    return out;
  }

  searchableWithoutEmbedding(model: string, limit = 64): { id: string; text: string }[] {
    const out: { id: string; text: string }[] = [];
    const mem = this.stmt(
      `SELECT m.id, m.value FROM kernel_memories m
       WHERE m.status='active' AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=m.id AND x.model=?)
       ORDER BY rowid DESC LIMIT ?`,
    ).all(model, limit) as unknown as { id: string; value: string }[];
    for (const r of mem) {
      try {
        const p = JSON.parse(r.value) as { content?: string; gist?: string };
        const text = (p.content ?? '').trim();
        if (text) out.push({ id: r.id, text: text.slice(0, 1500) });
      } catch {
        /* skip */
      }
    }
    if (out.length >= limit) return out.slice(0, limit);
    const ev = this.stmt(
      `SELECT e.id, e.kind, e.content FROM kernel_events e
       WHERE e.kind IN ('received','said','diary')
         AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=e.id AND x.model=?)
       ORDER BY e.seq DESC LIMIT ?`,
    ).all(model, limit - out.length) as unknown as { id: string; kind: string; content: string }[];
    for (const r of ev) {
      let text = r.content;
      try {
        const p = JSON.parse(r.content) as { text?: string; content?: string };
        text = p.text ?? p.content ?? r.content;
      } catch {
        /* raw */
      }
      if (text.trim()) out.push({ id: r.id, text: text.slice(0, 1500) });
    }
    return out;
  }

  pendingEmbeddingCount(model: string): number {
    const r = this.stmt(
      `SELECT
        (SELECT count(*) FROM kernel_events e WHERE e.kind IN ('received','said','diary')
          AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=e.id AND x.model=?1)) +
        (SELECT count(*) FROM kernel_memories m WHERE m.status='active'
          AND NOT EXISTS (SELECT 1 FROM kernel_embeddings x WHERE x.id=m.id AND x.model=?1)) AS n`,
    ).get(model) as { n: number };
    return Number(r.n);
  }

  // ---------- worries (心事) ----------
  /** 心事存 kernel_events kind='muse'；了结时直接把该行 kind 更新为 'muse_done'（持久、无条数上限截断、
   *  读操作零写副作用）。兼容旧库遗留的 settled:{peer} 数组（读取时过滤一次，并在下次 settle 时落盘迁移）。
   *  排序唯一权威：「到点在前 → unsaid 在前 → 新的在前」，提示词编号、let_go 编号、note 回执共用。 */
  worries(peer: string): LiveWorry[] {
    const rawSettled = this.setting<unknown>(`settled:${peer}`, []);
    const legacySettled = new Set(
      Array.isArray(rawSettled) ? rawSettled.filter((x): x is string => typeof x === 'string') : [],
    );
    const rows = this.stmt(
      "SELECT id, content, created_at FROM kernel_events WHERE peer=? AND kind='muse' ORDER BY seq DESC LIMIT 1000",
    ).all(peer) as unknown as { id: string; content: string; created_at: number }[];
    const active: LiveWorry[] = [];
    const staleIds: string[] = [];
    for (const row of rows) {
      if (legacySettled.has(row.id)) {
        staleIds.push(row.id);
        continue;
      }
      try {
        const p = JSON.parse(row.content) as Worry;
        if (!p || typeof p.content !== 'string' || !p.content.trim()) continue;
        if (
          p.dueAt !== undefined &&
          (!Number.isFinite(p.dueAt) || p.dueAt <= 0 || p.dueAt > 8.64e15)
        ) {
          staleIds.push(row.id);
          continue;
        }
        active.push({
          id: row.id,
          at: row.created_at,
          content: p.content,
          ...(typeof p.dueAt === 'number' ? { dueAt: p.dueAt } : {}),
          ...(p.recurring ? { recurring: p.recurring } : {}),
          ...(p.unsaid ? { unsaid: true } : {}),
        });
      } catch {
        staleIds.push(row.id);
      }
    }
    // 未经时限的随手心事只保留最近 12 条（在下次写入时落盘，不在纯读时改库）
    const untimed = active.filter((w) => w.dueAt === undefined);
    const list =
      untimed.length > 12
        ? active.filter(
            (w) => w.dueAt !== undefined || !untimed.slice(12).some((u) => u.id === w.id),
          )
        : active;
    const overflowIds = untimed.length > 12 ? untimed.slice(12).map((w) => w.id) : [];
    if (staleIds.length || overflowIds.length || legacySettled.size)
      this.persistSettledCleanup(peer, [...staleIds, ...overflowIds]);
    const now = this.now();
    return list.sort((a, b) => {
      const da = a.dueAt !== undefined && a.dueAt <= now ? 0 : 1;
      const db = b.dueAt !== undefined && b.dueAt <= now ? 0 : 1;
      if (da !== db) return da - db;
      if (Boolean(a.unsaid) !== Boolean(b.unsaid)) return a.unsaid ? -1 : 1;
      return b.at - a.at;
    });
  }

  /** 把旧 settled 数组里对应的事件行一次性标记为 muse_done 并清空 settled 键，避免反复处理历史遗留。 */
  private persistSettledCleanup(peer: string, ids: string[]): void {
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      this.stmt(
        `UPDATE kernel_events SET kind='muse_done' WHERE peer=? AND id IN (${placeholders})`,
      ).run(peer, ...ids);
    }
    if (this.setting<unknown>(`settled:${peer}`, undefined) !== undefined)
      this.deleteSetting(`settled:${peer}`);
  }

  addWorry(peer: string, value: Worry, turnId?: string | null): string {
    const id = this.appendEvent(
      peer,
      'muse',
      {
        content: value.content.slice(0, 300),
        ...(value.dueAt !== undefined ? { dueAt: value.dueAt } : {}),
        ...(value.recurring ? { recurring: value.recurring } : {}),
        ...(value.unsaid ? { unsaid: true } : {}),
      },
      turnId,
    );
    return id;
  }

  settleWorries(peer: string, ids: string[]): number {
    const clean = [...new Set(ids.filter((x): x is string => typeof x === 'string' && Boolean(x)))];
    if (!clean.length) return 0;
    let changed = 0;
    this.tx(() => {
      for (let i = 0; i < clean.length; i += 200) {
        const batch = clean.slice(i, i + 200);
        const r = this.stmt(
          `UPDATE kernel_events SET kind='muse_done' WHERE peer=? AND kind='muse' AND id IN (${batch.map(() => '?').join(',')})`,
        ).run(peer, ...batch);
        changed += Number(r.changes);
      }
    });
    // 若旧库 settled 键里已含这些 id，顺手清掉整个遗留键（上面行状态已是权威）
    if (changed > 0 && this.setting<unknown>(`settled:${peer}`, undefined) !== undefined)
      this.deleteSetting(`settled:${peer}`);
    return changed;
  }

  /** 按编号（1..N，对应 worries 列表）、完整/前 6 位 id 或关键词放下心事。 */
  releaseWorries(peer: string, refs: string[]): string[] {
    const active = this.worries(peer);
    const removed: string[] = [];
    for (const ref of refs) {
      const q = ref.trim();
      if (!q) continue;
      const idx = /^\d+$/.test(q) ? Number(q) : NaN;
      const byIndex =
        Number.isInteger(idx) && idx >= 1 && idx <= active.length ? active[idx - 1] : undefined;
      const idMatches = active.filter((w) => w.id === q || w.id.startsWith(q));
      const byId = byIndex
        ? undefined
        : idMatches.length === 1 || (idMatches.length > 1 && q.length >= 8)
          ? (active.find((w) => w.id === q) ?? idMatches[0])
          : undefined;
      // 关键词放下：active 已按新到旧排序，find 取最近写的那一条（旧实现 .at(-1) 挑中最旧的）
      const byText = byIndex || byId ? undefined : active.find((w) => w.content.includes(q));
      const hit = byIndex ?? byId ?? byText;
      if (hit && !removed.includes(hit.id)) removed.push(hit.id);
    }
    if (removed.length) this.settleWorries(peer, removed);
    return removed;
  }

  /** 说出口的话命中了某条心事/约定 → 自动了结或滚动到下一期（不让一句话念叨一晚上）。
   *  只自动结了【无具体时间】的随口心事；带 dueAt 的约定只有到点或她说放下了才结算，
   *  防止随口一句「明天」把三天后的正事误勾掉。 */
  settleMentionedWorries(peer: string, spoken: string[], _timeZone?: string): string[] {
    if (!spoken.length) return [];
    const blob = spoken.join(' ');
    const gramsOf = (s: string): Set<string> => {
      const clean = s.replace(/[\s\p{P}\p{S}]/gu, '');
      const out = new Set<string>();
      for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2));
      return out;
    };
    const saidGrams = gramsOf(blob);
    const touched: string[] = [];
    for (const w of this.worries(peer)) {
      if (w.dueAt !== undefined) continue;
      if (w.unsaid) continue;
      const g = gramsOf(w.content.replace(/(提醒|答应|记得|到点|一下|叫他|问他|监督)/g, ''));
      if (g.size < 3) continue;
      let overlap = 0;
      for (const item of g) if (saidGrams.has(item)) overlap++;
      if (overlap / g.size < 0.55) continue;
      touched.push(w.id);
    }
    if (touched.length) this.settleWorries(peer, touched);
    return touched;
  }

  nextWorryDue(peer: string): number | undefined {
    const dues = this.worries(peer)
      .map((w) => w.dueAt)
      .filter((d): d is number => typeof d === 'number');
    return dues.length ? Math.min(...dues) : undefined;
  }

  /** 当前到点的心事（供 worry 唤醒判定）。 */
  dueWorries(peer: string): LiveWorry[] {
    const now = this.now();
    return this.worries(peer).filter((w) => w.dueAt !== undefined && w.dueAt <= now);
  }

  /** 周期心事被唤醒处理后滚动到下一期：旧期标完成并插入新 dueAt 的事件行（不覆盖原行 created_at）。 */
  rolloverWorry(peer: string, id: string, timeZone = 'Asia/Shanghai'): boolean {
    if (!this.worries(peer).some((w) => w.id === id && w.recurring)) return false;
    const row = this.stmt('SELECT content FROM kernel_events WHERE id=? AND peer=? AND kind=?').get(
      id,
      peer,
      'muse',
    ) as { content: string } | undefined;
    if (!row) return false;
    try {
      const p = JSON.parse(row.content) as Worry;
      if (p.dueAt === undefined || !p.recurring) return false;
      const next = nextOccurrence(p.dueAt, p.recurring, this.now(), timeZone);
      this.settleWorries(peer, [id]);
      this.addWorry(peer, { ...p, dueAt: next });
      return true;
    } catch {
      return false;
    }
  }

  // ---------- tool ledger & idempotency ----------
  toolRunLookup(key: string): { status: string; result?: unknown } | undefined {
    const row = this.stmt('SELECT status, result FROM kernel_tool_runs WHERE id=?').get(key) as
      { status: string; result: string | null } | undefined;
    if (!row) return undefined;
    return {
      status: row.status,
      ...(row.result !== null ? { result: JSON.parse(row.result) as unknown } : {}),
    };
  }

  toolRunStart(key: string, peer: string, turnId: string, sig: string): void {
    this.stmt(
      'INSERT OR IGNORE INTO kernel_tool_runs(id,peer,turn_id,signature,status,at) VALUES(?,?,?,?,?,?)',
    ).run(key, peer, turnId, sig, 'running', this.now());
  }

  /** 执行前先占位 running：若进程在副作用途中被杀，重启后同参数重放能看到 running 台账而不是盲发第二次。 */
  toolRunReserve(key: string, peer: string, turnId: string, sig: string): void {
    this.stmt(
      "INSERT INTO kernel_tool_runs(id,peer,turn_id,signature,status,at) VALUES(?,?,?,?, 'running', ?) ON CONFLICT(id) DO NOTHING",
    ).run(key, peer, turnId, sig, this.now());
  }

  toolRunFinish(key: string, ok: boolean, result: unknown): void {
    this.stmt('UPDATE kernel_tool_runs SET status=?, result=?, at=? WHERE id=?').run(
      ok ? 'done' : 'failed',
      JSON.stringify(clipObject(result, 1600, 8000)),
      this.now(),
      key,
    );
  }

  toolRunsInTurn(turnId: string, name: string): { status: string }[] {
    return this.stmt('SELECT status FROM kernel_tool_runs WHERE turn_id=? AND signature=?').all(
      turnId,
      name,
    ) as unknown as { status: string }[];
  }

  /** 执行前占位后若工具自身抛错，必须把 running 收成 failed，否则下次重试被永久当成「执行途中断过」。 */
  toolRunMarkFailed(key: string): void {
    this.stmt(
      "UPDATE kernel_tool_runs SET status='failed', result=? WHERE id=? AND status='running'",
    ).run(JSON.stringify({ text: '执行时抛出异常，未确认完成' }), key);
  }

  logTool(turnId: string | null, name: string, args: unknown, summary: string, ok: boolean): void {
    this.stmt(
      'INSERT INTO tool_ledger(id,turn_id,name,args,summary,ok,at) VALUES(?,?,?,?,?,?,?)',
    ).run(
      shortId(),
      turnId,
      name,
      JSON.stringify(clipObject(args, 400, 1200)),
      summary.slice(0, 240),
      ok ? 1 : 0,
      this.now(),
    );
  }

  recentTools(limit = 30): {
    id: string;
    turn_id: string | null;
    name: string;
    args: string;
    summary: string;
    ok: number;
    at: number;
  }[] {
    return this.stmt('SELECT * FROM tool_ledger ORDER BY at DESC LIMIT ?').all(
      limit,
    ) as unknown as {
      id: string;
      turn_id: string | null;
      name: string;
      args: string;
      summary: string;
      ok: number;
      at: number;
    }[];
  }

  // ---------- model usage & telemetry ----------
  recordUsage(purpose: string, model: string, input: number, output: number, cached: number): void {
    this.stmt(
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

  recordLlmCall(entry: {
    turnId?: string | null;
    purpose: string;
    channel: string;
    model: string;
    ok: boolean;
    latencyMs: number;
    input: number;
    output: number;
    cached: number;
    finish?: string;
    detail?: string;
  }): void {
    this.stmt(
      'INSERT INTO llm_calls(id,turn_id,purpose,channel,model,ok,latency_ms,input,output,cached,finish,detail,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      shortId(),
      entry.turnId ?? null,
      entry.purpose,
      entry.channel,
      entry.model,
      entry.ok ? 1 : 0,
      Math.round(entry.latencyMs),
      Math.floor(entry.input),
      Math.floor(entry.output),
      Math.floor(entry.cached),
      entry.finish ?? null,
      entry.detail?.slice(0, 200) ?? null,
      this.now(),
    );
  }

  recentLlmCalls(limit = 80): Record<string, unknown>[] {
    return this.stmt('SELECT * FROM llm_calls ORDER BY at DESC LIMIT ?').all(
      limit,
    ) as unknown as Record<string, unknown>[];
  }

  llmSummary(hours = 24): { total: number; ok: number; avgLatencyMs: number; capHits: number } {
    const since = this.now() - hours * 3_600_000;
    const row = this.stmt(
      'SELECT count(*) AS total, COALESCE(SUM(ok),0) AS ok, COALESCE(AVG(latency_ms),0) AS avgLatencyMs FROM llm_calls WHERE at>=?',
    ).get(since) as { total: number; ok: number; avgLatencyMs: number };
    const cap = this.stmt(
      "SELECT count(*) AS n FROM llm_calls WHERE at>=? AND (finish LIKE '%length%' OR detail LIKE '%截断%')",
    ).get(since) as { n: number };
    return {
      total: Number(row.total),
      ok: Number(row.ok),
      avgLatencyMs: Math.round(row.avgLatencyMs),
      capHits: Number(cap.n),
    };
  }

  usage(days = 7, timeZone = 'Asia/Shanghai'): Record<string, unknown>[] {
    const now = this.now();
    let tzOffset = 8 * 3600_000;
    try {
      const l = localTime(now, timeZone);
      // 本地墙钟当作 UTC 的时间戳减去真实 UTC 分钟戳即当前时区偏移
      tzOffset =
        Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, 0) -
        Math.floor(now / 60_000) * 60_000;
    } catch {
      tzOffset = 0;
    }
    return this.stmt(
      `SELECT date((at + ?)/1000,'unixepoch') AS day, purpose, count(*) AS calls,
       sum(input) AS input, sum(output) AS output, sum(cached) AS cached
       FROM kernel_usage WHERE at>=? GROUP BY day, purpose ORDER BY day DESC, purpose`,
    ).all(tzOffset, this.now() - days * 86_400_000);
  }

  healthStats(): { turns: Record<string, unknown>[]; llm24h: Record<string, unknown>[] } {
    const turns = this.stmt(
      'SELECT kind, state, count(*) AS n FROM kernel_turns WHERE created_at>? GROUP BY kind, state',
    ).all(this.now() - 24 * 3_600_000);
    const llm24h = this.stmt(
      'SELECT channel, model, ok, count(*) AS n, round(avg(latency_ms)) AS avg_ms, sum(cached) AS cached, sum(input) AS input FROM llm_calls WHERE at>? GROUP BY channel, model, ok',
    ).all(this.now() - 24 * 3_600_000);
    return { turns, llm24h };
  }

  /** 定期清理运维流水（绝不碰她的记忆/事件/日记）。 */
  pruneOperational(): void {
    this.stmt('DELETE FROM llm_calls WHERE at < ?').run(this.now() - 30 * 86_400_000);
    this.stmt('DELETE FROM tool_ledger WHERE at < ?').run(this.now() - 14 * 86_400_000);
    this.stmt('DELETE FROM kernel_usage WHERE at < ?').run(this.now() - 90 * 86_400_000);
    // 只清超过 7 天且非 running 的工具幂等记录：running 残留也一并超时清理
    this.stmt('DELETE FROM kernel_tool_runs WHERE at < ?').run(this.now() - 7 * 86_400_000);
    this.stmt("DELETE FROM kernel_tool_runs WHERE status='running' AND at < ?").run(
      this.now() - 30 * 60_000,
    );
    // 孤儿向量清理（事件被外部清理时向量不悬空残留）
    this.stmt(
      'DELETE FROM kernel_embeddings WHERE NOT EXISTS (SELECT 1 FROM kernel_events e WHERE e.id=kernel_embeddings.id) AND NOT EXISTS (SELECT 1 FROM kernel_memories m WHERE m.id=kernel_embeddings.id)',
    ).run();
    this.stmt(
      "DELETE FROM kernel_outbox WHERE status IN ('sent','failed','cancelled','unknown') AND created_at < ?",
    ).run(this.now() - 7 * 86_400_000);
    this.stmt(
      "DELETE FROM kernel_turns WHERE state IN ('done','failed','interrupted','superseded') AND created_at < ?",
    ).run(this.now() - 7 * 86_400_000);
  }
}
