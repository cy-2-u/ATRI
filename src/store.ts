import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createInitialState,
  EMOTIONS,
  memorySalience,
  scoreMemory,
  type Artwork,
  type LifeEvent,
  type Memory,
  type ScheduledThought,
  type SelfState,
} from './domain.js';
import type {
  ChannelMessage,
  ChannelName,
  DeliveryRecord,
  DeliveryStatus,
  EffectRecord,
  EffectStatus,
} from './core/ports.js';

interface MemoryRow {
  id: string;
  body: string;
  kind: string;
  tags: string;
  importance: number;
  created_at: number;
  last_recalled_at: number | null;
  recall_count: number;
  forgotten_at: number | null;
}

interface EventRow {
  id: number;
  kind: string;
  content: string;
  created_at: number;
}

interface ArtworkRow {
  id: string;
  title: string;
  file_name: string;
  mime: string;
  created_at: number;
}

interface ScheduleRow {
  id: string;
  thought: string;
  due_at: number;
  created_at: number;
}

interface DeliveryRow {
  id: string;
  intent_id: string;
  group_id: string | null;
  channel: string;
  text: string;
  status: string;
  detail: string | null;
  remote_id: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
}

interface EffectRow {
  operation_key: string;
  kind: string;
  payload: string;
  status: string;
  detail: string | null;
  remote_id: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
}

function safeLimitValue(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.floor(value!))) : fallback;
}

function safeTokenCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function parseState(payload: string): SelfState {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error('人格状态数据损坏');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('人格状态数据损坏');
  const state = value as Partial<SelfState>;
  const mood = state.mood;
  const needs = state.needs;
  if (
    typeof state.name !== 'string' || typeof state.relationshipName !== 'string' ||
    !mood || typeof mood !== 'object' || !EMOTIONS.includes(mood.emotion as never) ||
    !Number.isFinite(mood.intensity) || typeof mood.reason !== 'string' || !Number.isFinite(mood.changedAt) ||
    !needs || typeof needs !== 'object' ||
    !Number.isFinite(needs.connection) || !Number.isFinite(needs.curiosity) ||
    !Number.isFinite(needs.autonomy) || !Number.isFinite(needs.rest) ||
    !Number.isFinite(state.closeness) || !Number.isFinite(state.lastContactAt) ||
    !Number.isFinite(state.lastThoughtAt) || !Number.isFinite(state.updatedAt)
  ) throw new Error('人格状态数据损坏');
  return state as SelfState;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(
    filePath: string,
    private readonly now: () => number = Date.now,
    name = '小栖',
    relationshipName = '你',
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS self_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_keys (
        event_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbound_keys_created ON inbound_keys(created_at DESC);
      CREATE TABLE IF NOT EXISTS life_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS life_events_created ON life_events(created_at DESC);
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        kind TEXT NOT NULL,
        tags TEXT NOT NULL,
        importance REAL NOT NULL,
        created_at INTEGER NOT NULL,
        last_recalled_at INTEGER,
        recall_count INTEGER NOT NULL DEFAULT 0,
        forgotten_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS memories_active ON memories(forgotten_at, created_at DESC);
      CREATE TABLE IF NOT EXISTS scheduled_thoughts (
        id TEXT PRIMARY KEY,
        thought TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS thoughts_due ON scheduled_thoughts(completed_at, due_at);
      CREATE TABLE IF NOT EXISTS artworks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS model_usage_created ON model_usage(created_at DESC);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        intent_id TEXT NOT NULL,
        group_id TEXT,
        channel TEXT NOT NULL CHECK(channel IN ('wechat','sms')),
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','failed','unknown','unsaid')),
        detail TEXT,
        remote_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS deliveries_channel_created ON deliveries(channel, created_at DESC);
      CREATE INDEX IF NOT EXISTS deliveries_status_updated ON deliveries(status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS effect_runs (
        operation_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed','unknown')),
        detail TEXT,
        remote_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS effect_runs_status_updated ON effect_runs(status, updated_at DESC);
    `);
    const schema = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    if ((schema?.user_version ?? 0) < 1) this.db.exec('PRAGMA user_version=1;');
    const state = this.stateRow();
    if (!state) this.saveState(createInitialState(this.now(), name, relationshipName));
    else parseState(state.payload);
  }

  private stateRow(): { payload: string } | undefined {
    return this.db.prepare('SELECT payload FROM self_state WHERE id=1').get() as
      | { payload: string }
      | undefined;
  }

  readState(): SelfState {
    const row = this.stateRow();
    if (!row) throw new Error('人格状态不存在');
    return parseState(row.payload);
  }

  saveState(state: SelfState): void {
    const payload = JSON.stringify(state);
    parseState(payload);
    this.db
      .prepare('INSERT INTO self_state(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
      .run(payload);
  }

  appendEvent(kind: string, content: string, at = this.now()): number {
    const result = this.db
      .prepare('INSERT INTO life_events(kind,content,created_at) VALUES(?,?,?)')
      .run(kind.slice(0, 40), content.slice(0, 20_000), at);
    return Number(result.lastInsertRowid);
  }

  events(limit = 40, beforeId?: number): LifeEvent[] {
    const safeLimit = safeLimitValue(limit, 40, 200);
    const rows = beforeId === undefined
      ? this.db.prepare('SELECT id,kind,content,created_at FROM life_events ORDER BY id DESC LIMIT ?').all(safeLimit)
      : this.db.prepare('SELECT id,kind,content,created_at FROM life_events WHERE id<? ORDER BY id DESC LIMIT ?').all(beforeId, safeLimit);
    return (rows as unknown as EventRow[]).reverse().map((row) => ({
      id: row.id,
      kind: row.kind,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  countEvents(kind: string, since: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM life_events WHERE kind=? AND created_at>=?')
      .get(kind, since) as { count: number };
    return row.count;
  }

  createMemory(input: {
    id: string;
    body: string;
    kind: string;
    tags: string[];
    importance: number;
    createdAt?: number;
  }): Memory {
    const body = input.body.trim();
    const duplicate = this.db
      .prepare('SELECT * FROM memories WHERE forgotten_at IS NULL AND lower(body)=lower(?) LIMIT 1')
      .get(body) as MemoryRow | undefined;
    if (duplicate) {
      const importance = Math.max(duplicate.importance, input.importance);
      this.db.prepare('UPDATE memories SET importance=? WHERE id=?').run(importance, duplicate.id);
      return this.memoryFromRow({ ...duplicate, importance });
    }

    const createdAt = input.createdAt ?? this.now();
    const tags = [...new Set(input.tags.map((tag) => tag.trim()).filter(Boolean))].slice(0, 8);
    this.db.prepare(`
      INSERT INTO memories(id,body,kind,tags,importance,created_at,last_recalled_at,recall_count,forgotten_at)
      VALUES(?,?,?,?,?,?,NULL,0,NULL)
    `).run(input.id, body, input.kind.slice(0, 40), JSON.stringify(tags), input.importance, createdAt);
    return {
      id: input.id,
      body,
      kind: input.kind,
      tags,
      importance: input.importance,
      createdAt,
      lastRecalledAt: null,
      recallCount: 0,
      forgottenAt: null,
    };
  }

  private memoryFromRow(row: MemoryRow): Memory {
    let tags: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.tags);
      if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === 'string').slice(0, 8);
    } catch {
      // 损坏的标签不应让整个人格空间无法打开；正文和显著度仍保留。
    }
    return {
      id: row.id,
      body: row.body,
      kind: row.kind,
      tags,
      importance: row.importance,
      createdAt: row.created_at,
      lastRecalledAt: row.last_recalled_at,
      recallCount: row.recall_count,
      forgottenAt: row.forgotten_at,
    };
  }

  memories(options: { includeForgotten?: boolean; limit?: number } = {}): Memory[] {
    const limit = safeLimitValue(options.limit, 100, 500);
    const sql = options.includeForgotten
      ? 'SELECT * FROM memories ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM memories WHERE forgotten_at IS NULL ORDER BY created_at DESC LIMIT ?';
    return (this.db.prepare(sql).all(limit) as unknown as MemoryRow[]).map((row) => this.memoryFromRow(row));
  }

  searchMemories(query: string, now = this.now(), limit = 4): Array<Memory & { score: number }> {
    return this.memories({ limit: 300 })
      .map((memory) => ({ ...memory, score: scoreMemory(memory, query, now) }))
      .filter((memory) => memory.score > 0.015)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, limit));
  }

  touchMemory(id: string, at = this.now()): void {
    this.db.prepare(`
      UPDATE memories SET last_recalled_at=?, recall_count=recall_count+1
      WHERE id=? AND forgotten_at IS NULL
    `).run(at, id);
  }

  markForgotten(id: string, at = this.now()): boolean {
    const result = this.db
      .prepare('UPDATE memories SET forgotten_at=? WHERE id=? AND forgotten_at IS NULL')
      .run(at, id);
    return Number(result.changes) > 0;
  }

  deleteMemory(id: string): boolean {
    const result = this.db.prepare('DELETE FROM memories WHERE id=?').run(id);
    return Number(result.changes) > 0;
  }

  forgetFadedMemories(now = this.now()): number {
    let forgotten = 0;
    for (const memory of this.memories({ limit: 500 })) {
      if (memorySalience(memory, now) < 0.025 && this.markForgotten(memory.id, now)) forgotten++;
    }
    return forgotten;
  }

  scheduleThought(item: ScheduledThought): void {
    this.db.prepare(`
      INSERT INTO scheduled_thoughts(id,thought,due_at,created_at,completed_at)
      VALUES(?,?,?,?,NULL)
    `).run(item.id, item.thought, item.dueAt, item.createdAt);
  }

  pendingThoughts(limit = 100): ScheduledThought[] {
    const safeLimit = safeLimitValue(limit, 100, 200);
    const rows = this.db.prepare(`
      SELECT id,thought,due_at,created_at FROM scheduled_thoughts
      WHERE completed_at IS NULL ORDER BY due_at LIMIT ?
    `).all(safeLimit) as unknown as ScheduleRow[];
    return rows.map((row) => ({
      id: row.id,
      thought: row.thought,
      dueAt: row.due_at,
      createdAt: row.created_at,
    }));
  }

  dueThoughts(now = this.now(), limit = 12): ScheduledThought[] {
    const safeLimit = safeLimitValue(limit, 12, 100);
    const rows = this.db.prepare(`
      SELECT id,thought,due_at,created_at FROM scheduled_thoughts
      WHERE completed_at IS NULL AND due_at<=? ORDER BY due_at LIMIT ?
    `).all(now, safeLimit) as unknown as ScheduleRow[];
    return rows.map((row) => ({
      id: row.id,
      thought: row.thought,
      dueAt: row.due_at,
      createdAt: row.created_at,
    }));
  }

  completeThought(id: string, at = this.now()): void {
    this.db.prepare('UPDATE scheduled_thoughts SET completed_at=? WHERE id=?').run(at, id);
  }

  saveArtwork(artwork: Artwork): void {
    this.db.prepare(`
      INSERT INTO artworks(id,title,file_name,mime,created_at) VALUES(?,?,?,?,?)
    `).run(artwork.id, artwork.title, artwork.fileName, artwork.mime, artwork.createdAt);
  }

  artwork(id: string): Artwork | undefined {
    const row = this.db.prepare(`
      SELECT id,title,file_name,mime,created_at FROM artworks WHERE id=?
    `).get(id) as ArtworkRow | undefined;
    return row
      ? {
          id: row.id,
          title: row.title,
          fileName: row.file_name,
          mime: row.mime,
          createdAt: row.created_at,
        }
      : undefined;
  }

  artworks(limit = 20): Artwork[] {
    const rows = limit === Number.MAX_SAFE_INTEGER
      ? this.db.prepare('SELECT id,title,file_name,mime,created_at FROM artworks ORDER BY created_at DESC').all() as unknown as ArtworkRow[]
      : this.db.prepare('SELECT id,title,file_name,mime,created_at FROM artworks ORDER BY created_at DESC LIMIT ?').all(safeLimitValue(limit, 20, 100)) as unknown as ArtworkRow[];
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      fileName: row.file_name,
      mime: row.mime,
      createdAt: row.created_at,
    }));
  }

  recordUsage(usage: { inputTokens: number; outputTokens: number; totalTokens: number }, at = this.now()): void {
    this.db.prepare(`
      INSERT INTO model_usage(input_tokens,output_tokens,total_tokens,created_at) VALUES(?,?,?,?)
    `).run(
      safeTokenCount(usage.inputTokens),
      safeTokenCount(usage.outputTokens),
      safeTokenCount(usage.totalTokens),
      at,
    );
  }

  usageSince(since: number): UsageTotals {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input_tokens,
        COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens
      FROM model_usage WHERE created_at>=?
    `).get(since) as {
      calls: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
    };
    return {
      calls: row.calls,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
    };
  }

  recordInboundKey(eventKey: string, at = this.now()): boolean {
    const result = this.db.prepare(
      'INSERT INTO inbound_keys(event_key,created_at) VALUES(?,?) ON CONFLICT(event_key) DO NOTHING',
    ).run(eventKey.slice(0, 240), at);
    return Number(result.changes) > 0;
  }

  setting<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key=?').get(key.slice(0, 200)) as
      | { value: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  settings(prefix = ''): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key,value FROM app_settings WHERE key>=? AND key<? ORDER BY key').all(prefix, `${prefix}\uffff`) as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => {
      try { return [row.key, JSON.parse(row.value)]; } catch { return [row.key, undefined]; }
    }));
  }

  setSetting(key: string, value: unknown): void {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || encoded.length > 4 * 1024 * 1024) throw new Error('设置内容无效或过大');
    this.db.prepare(`
      INSERT INTO app_settings(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(key.slice(0, 200), encoded);
  }

  private deliveryFromRow(row: DeliveryRow): DeliveryRecord {
    return {
      id: row.id,
      intentId: row.intent_id,
      ...(row.group_id ? { groupId: row.group_id } : {}),
      channel: row.channel as ChannelName,
      text: row.text,
      status: row.status as DeliveryStatus,
      detail: row.detail,
      remoteId: row.remote_id,
      attempts: row.attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  delivery(id: string): DeliveryRecord | undefined {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id=?').get(id) as DeliveryRow | undefined;
    return row ? this.deliveryFromRow(row) : undefined;
  }

  reserveDelivery(message: ChannelMessage, at = this.now()): DeliveryRecord {
    this.db.prepare(`
      INSERT INTO deliveries(
        id,intent_id,group_id,channel,text,status,detail,remote_id,attempts,created_at,updated_at
      ) VALUES(?,?,?,?,?,'pending',NULL,NULL,0,?,?)
      ON CONFLICT(id) DO NOTHING
    `).run(
      message.id,
      message.intentId,
      message.groupId ?? null,
      message.channel,
      message.text,
      message.createdAt,
      at,
    );
    this.db.prepare(`
      UPDATE deliveries
      SET status='sending', attempts=attempts+1, updated_at=?
      WHERE id=? AND status='pending'
    `).run(at, message.id);
    const record = this.delivery(message.id);
    if (!record) throw new Error('投递账本写入失败');
    return record;
  }

  finishDelivery(
    id: string,
    status: Exclude<DeliveryStatus, 'pending' | 'sending'>,
    detail?: string,
    at = this.now(),
    remoteId?: string,
  ): DeliveryRecord {
    const current = this.delivery(id);
    if (!current) throw new Error('投递记录不存在');
    if (!['sent', 'failed', 'unknown', 'unsaid'].includes(current.status)) {
      this.db.prepare(`
        UPDATE deliveries SET status=?, detail=?, remote_id=COALESCE(?, remote_id), updated_at=?
        WHERE id=? AND status NOT IN ('sent','failed','unknown','unsaid')
      `).run(status, detail ?? null, remoteId ?? null, at, id);
    }
    const record = this.delivery(id);
    if (!record) throw new Error('投递记录读取失败');
    return record;
  }

  resolveDelivery(
    id: string,
    status: Extract<DeliveryStatus, 'sent' | 'failed' | 'unsaid'>,
    detail: string,
    at = this.now(),
  ): DeliveryRecord {
    const current = this.delivery(id);
    if (!current) throw new Error('投递记录不存在');
    if (current.status !== 'unknown' && current.status !== 'failed') return current;
    this.db.prepare(`
      UPDATE deliveries SET status=?, detail=?, updated_at=?
      WHERE id=? AND status IN ('unknown','failed')
    `).run(status, detail.slice(0, 240), at, id);
    const record = this.delivery(id);
    if (!record) throw new Error('投递记录读取失败');
    return record;
  }

  deliveries(options: { channel?: ChannelName; status?: DeliveryStatus; limit?: number } = {}): DeliveryRecord[] {
    const limit = safeLimitValue(options.limit, 100, 500);
    const filters: string[] = [];
    const params: Array<string | number | null> = [];
    if (options.channel) {
      filters.push('channel=?');
      params.push(options.channel);
    }
    if (options.status) {
      filters.push('status=?');
      params.push(options.status);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT * FROM deliveries ${where} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, limit) as unknown as DeliveryRow[];
    return rows.map((row) => this.deliveryFromRow(row));
  }

  unresolvedDeliveries(limit = 100): DeliveryRecord[] {
    return this.deliveries({ limit }).filter((row) => row.status === 'unknown' || row.status === 'failed');
  }

  channelStats(channel: ChannelName): {
    lastInboundAt: number | null;
    lastOutboundAt: number | null;
    lastStatus: DeliveryStatus | null;
    unanswered: number;
  } {
    const inbound = this.db.prepare(
      'SELECT MAX(created_at) AS at FROM life_events WHERE kind=?',
    ).get(`user_${channel}`) as { at: number | null };
    const outbound = this.db.prepare(
      'SELECT MAX(created_at) AS at FROM deliveries WHERE channel=?',
    ).get(channel) as { at: number | null };
    const latest = this.deliveries({ channel, limit: 1 })[0];
    const lastInboundAt = inbound.at ?? null;
    const lastOutboundAt = outbound.at ?? null;
    const unanswered = lastOutboundAt === null || (lastInboundAt !== null && lastInboundAt >= lastOutboundAt)
      ? 0
      : this.db.prepare(
          'SELECT COUNT(*) AS count FROM deliveries WHERE channel=? AND status=? AND created_at>?',
        ).get(channel, 'sent', lastInboundAt ?? 0) as { count: number };
    return {
      lastInboundAt,
      lastOutboundAt,
      lastStatus: latest?.status ?? null,
      unanswered: typeof unanswered === 'number' ? unanswered : unanswered.count,
    };
  }

  private effectFromRow(row: EffectRow): EffectRecord {
    return {
      key: row.operation_key,
      kind: row.kind,
      payload: row.payload,
      status: row.status as EffectStatus,
      detail: row.detail,
      remoteId: row.remote_id,
      attempts: row.attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  effect(key: string): EffectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM effect_runs WHERE operation_key=?').get(key) as EffectRow | undefined;
    return row ? this.effectFromRow(row) : undefined;
  }

  reserveEffect(key: string, kind: string, payload: string, at = this.now()): EffectRecord {
    this.db.prepare(`
      INSERT INTO effect_runs(operation_key,kind,payload,status,detail,remote_id,attempts,created_at,updated_at)
      VALUES(?,?,?,'pending',NULL,NULL,0,?,?)
      ON CONFLICT(operation_key) DO NOTHING
    `).run(key, kind.slice(0, 60), payload.slice(0, 2_000), at, at);
    this.db.prepare(`
      UPDATE effect_runs
      SET status='running', attempts=attempts+1, updated_at=?
      WHERE operation_key=? AND status='pending'
    `).run(at, key);
    const record = this.effect(key);
    if (!record) throw new Error('副作用账本写入失败');
    return record;
  }

  finishEffect(
    key: string,
    status: Exclude<EffectStatus, 'pending' | 'running'>,
    detail?: string,
    at = this.now(),
    remoteId?: string,
  ): EffectRecord {
    const current = this.effect(key);
    if (!current) throw new Error('副作用记录不存在');
    if (!['succeeded', 'failed', 'unknown'].includes(current.status)) {
      this.db.prepare(`
        UPDATE effect_runs
        SET status=?, detail=?, remote_id=COALESCE(?, remote_id), updated_at=?
        WHERE operation_key=? AND status NOT IN ('succeeded','failed','unknown')
      `).run(status, detail?.slice(0, 240) ?? null, remoteId ?? null, at, key);
    }
    const record = this.effect(key);
    if (!record) throw new Error('副作用记录读取失败');
    return record;
  }

  effects(limit = 100): EffectRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM effect_runs ORDER BY updated_at DESC LIMIT ?',
    ).all(safeLimitValue(limit, 100, 500)) as unknown as EffectRow[];
    return rows.map((row) => this.effectFromRow(row));
  }

  close(): void {
    this.db.close();
  }
}
