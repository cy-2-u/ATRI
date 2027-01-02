import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ModelCallRecord } from './llm.js';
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
  superseded_by?: string | null;
  consolidation?: number;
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
  repeat_rule: 'daily' | 'weekly' | 'monthly' | null;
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
  private readonly filePath: string;

  constructor(
    filePath: string,
    private readonly now: () => number = Date.now,
    name = '小栖',
    relationshipName = '你',
  ) {
    this.filePath = resolve(filePath);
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
      CREATE TABLE IF NOT EXISTS inbound_receipts (
        event_key TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK(status IN ('processing','complete','uncertain')),
        owner TEXT,
        detail TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbound_receipts_updated ON inbound_receipts(updated_at DESC);
      CREATE TABLE IF NOT EXISTS inbound_work (
        event_key TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK(source IN ('wechat','sms')),
        text TEXT NOT NULL,
        media TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('pending','uncertain')) DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbound_work_pending ON inbound_work(status, created_at);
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
      CREATE TABLE IF NOT EXISTS memory_vectors (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (memory_id, model)
      );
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
        description TEXT NOT NULL DEFAULT '',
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
      CREATE TABLE IF NOT EXISTS model_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL CHECK(channel IN ('primary','fallback')),
        purpose TEXT NOT NULL,
        model TEXT NOT NULL,
        ok INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        finish_reason TEXT,
        truncated INTEGER NOT NULL DEFAULT 0,
        detail TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS model_calls_created ON model_calls(created_at DESC);
      CREATE TABLE IF NOT EXISTS wall_notes (
        id TEXT PRIMARY KEY,
        author TEXT NOT NULL CHECK(author IN ('her','him')),
        text TEXT NOT NULL,
        image TEXT,
        image_expired INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wall_notes_created ON wall_notes(created_at DESC);
      CREATE TABLE IF NOT EXISTS wall_comments (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES wall_notes(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK(author IN ('her','him')),
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wall_comments_note ON wall_comments(note_id, created_at);
      CREATE TABLE IF NOT EXISTS wall_likes (
        note_id TEXT NOT NULL REFERENCES wall_notes(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK(author IN ('her','him')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(note_id, author)
      );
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
    const receiptColumns = this.db.prepare('PRAGMA table_info(inbound_receipts)').all() as Array<{ name: string }>;
    const receiptColumnNames = new Set(receiptColumns.map((column) => column.name));
    if (!receiptColumnNames.has('owner')) this.db.exec('ALTER TABLE inbound_receipts ADD COLUMN owner TEXT');
    if (!receiptColumnNames.has('detail')) this.db.exec('ALTER TABLE inbound_receipts ADD COLUMN detail TEXT');
    const thoughtColumns = this.db.prepare('PRAGMA table_info(scheduled_thoughts)').all() as Array<{ name: string }>;
    const thoughtColumnNames = new Set(thoughtColumns.map((column) => column.name));
    if (!thoughtColumnNames.has('claimed_by')) this.db.exec('ALTER TABLE scheduled_thoughts ADD COLUMN claimed_by TEXT');
    if (!thoughtColumnNames.has('claimed_at')) this.db.exec('ALTER TABLE scheduled_thoughts ADD COLUMN claimed_at INTEGER');
    if (!thoughtColumnNames.has('last_error')) this.db.exec('ALTER TABLE scheduled_thoughts ADD COLUMN last_error TEXT');
    if (!thoughtColumnNames.has('uncertain_at')) this.db.exec('ALTER TABLE scheduled_thoughts ADD COLUMN uncertain_at INTEGER');
    if (!thoughtColumnNames.has('repeat_rule')) this.db.exec('ALTER TABLE scheduled_thoughts ADD COLUMN repeat_rule TEXT CHECK(repeat_rule IN (\'daily\',\'weekly\',\'monthly\'))');
    const memoryColumns = this.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
    const memoryColumnNames = new Set(memoryColumns.map((column) => column.name));
    if (!memoryColumnNames.has('superseded_by')) this.db.exec('ALTER TABLE memories ADD COLUMN superseded_by TEXT');
    if (!memoryColumnNames.has('consolidation')) this.db.exec('ALTER TABLE memories ADD COLUMN consolidation REAL NOT NULL DEFAULT 0');
    const modelCallColumns = this.db.prepare('PRAGMA table_info(model_calls)').all() as Array<{ name: string }>;
    if (!modelCallColumns.some((column) => column.name === 'cached_tokens')) {
      this.db.exec('ALTER TABLE model_calls ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0');
    }
    const artworkColumns = this.db.prepare('PRAGMA table_info(artworks)').all() as Array<{ name: string }>;
    if (!artworkColumns.some((column) => column.name === 'description')) {
      this.db.exec("ALTER TABLE artworks ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    }
    const eventColumns = this.db.prepare('PRAGMA table_info(life_events)').all() as Array<{ name: string }>;
    if (!eventColumns.some((column) => column.name === 'channel')) {
      this.db.exec('ALTER TABLE life_events ADD COLUMN channel TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS memories_superseded ON memories(superseded_by)');
    // 旧表以 memory_id 单列为主键时，本地与远端向量会互相覆盖；无损迁移为 (memory_id, model) 复合主键。
    const vectorPk = (this.db.prepare('PRAGMA table_info(memory_vectors)').all() as Array<{ name: string; pk: number }>)
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (vectorPk.join(',') !== 'memory_id,model') {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          ALTER TABLE memory_vectors RENAME TO memory_vectors_legacy;
          CREATE TABLE memory_vectors (
            memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
            model TEXT NOT NULL,
            dim INTEGER NOT NULL,
            vector BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (memory_id, model)
          );
          INSERT INTO memory_vectors(memory_id,model,dim,vector,updated_at)
            SELECT memory_id,model,dim,vector,MAX(updated_at) FROM memory_vectors_legacy GROUP BY memory_id,model;
          DROP TABLE memory_vectors_legacy;
          COMMIT;
        `);
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    const schema = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    if ((schema?.user_version ?? 0) < 6) this.db.exec('PRAGMA user_version=6;');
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

  appendEvent(kind: string, content: string, at = this.now(), channel?: string): number {
    const result = this.db
      .prepare('INSERT INTO life_events(kind,content,created_at,channel) VALUES(?,?,?,?)')
      .run(kind.slice(0, 40), content.slice(0, 20_000), at, channel ?? null);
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

  deleteEvent(id: number): void {
    this.db.prepare('DELETE FROM life_events WHERE id=?').run(id);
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
      .prepare('SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL AND lower(body)=lower(?) LIMIT 1')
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
      ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
      consolidation: Number(row.consolidation) || 0,
    };
  }

  memories(options: { includeForgotten?: boolean; limit?: number } = {}): Memory[] {
    const limit = options.limit === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : safeLimitValue(options.limit, 100, 500);
    const sql = options.includeForgotten
      ? 'SELECT * FROM memories ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL ORDER BY created_at DESC LIMIT ?';
    return (this.db.prepare(sql).all(limit) as unknown as MemoryRow[]).map((row) => this.memoryFromRow(row));
  }

  memory(id: string): Memory | undefined {
    const row = this.db.prepare('SELECT * FROM memories WHERE id=?').get(id) as MemoryRow | undefined;
    return row ? this.memoryFromRow(row) : undefined;
  }

  supersedeMemory(oldId: string, newId: string): boolean {
    return Number(this.db.prepare('UPDATE memories SET superseded_by=? WHERE id=? AND forgotten_at IS NULL AND superseded_by IS NULL').run(newId, oldId).changes) > 0;
  }

  allActiveMemories(limit = 5_000): Memory[] {
    return (this.db.prepare('SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL ORDER BY created_at DESC LIMIT ?')
      .all(safeLimitValue(limit, 5_000, 20_000)) as unknown as MemoryRow[]).map((row) => this.memoryFromRow(row));
  }

  saveMemoryVector(memoryId: string, vector: Float32Array, model: string, at = this.now()): void {
    const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    this.db.prepare(`INSERT INTO memory_vectors(memory_id,model,dim,vector,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(memory_id,model) DO UPDATE SET dim=excluded.dim,vector=excluded.vector,updated_at=excluded.updated_at`)
      .run(memoryId, model.slice(0, 120), vector.length, bytes, at);
  }

  readMemoryVectors(model: string): Map<string, Float32Array> {
    const rows = this.db.prepare('SELECT memory_id,dim,vector FROM memory_vectors WHERE model=?').all(model.slice(0, 120)) as Array<{ memory_id: string; dim: number; vector: Uint8Array }>;
    const result = new Map<string, Float32Array>();
    for (const row of rows) {
      if (!row.dim || row.vector.byteLength < row.dim * 4) continue;
      const aligned = new Uint8Array(row.vector.byteLength);
      aligned.set(row.vector);
      result.set(row.memory_id, new Float32Array(aligned.buffer, 0, row.dim));
    }
    return result;
  }

  missingVectorMemoryIds(model: string, limit = 64): Array<{ id: string; text: string }> {
    const rows = this.db.prepare(`SELECT m.id,m.body,m.tags FROM memories m
      LEFT JOIN memory_vectors v ON v.memory_id=m.id AND v.model=?
      WHERE m.forgotten_at IS NULL AND m.superseded_by IS NULL AND v.memory_id IS NULL
      ORDER BY m.importance DESC, m.created_at DESC LIMIT ?`).all(model.slice(0, 120), safeLimitValue(limit, 64, 256)) as Array<{ id: string; body: string; tags: string }>;
    return rows.map((row) => ({ id: row.id, text: `${row.body} ${row.tags}`.slice(0, 1_000) }));
  }

  vectorCount(model?: string): number {
    const row = model
      ? this.db.prepare('SELECT COUNT(*) AS count FROM memory_vectors WHERE model=?').get(model.slice(0, 120))
      : this.db.prepare('SELECT COUNT(*) AS count FROM memory_vectors').get();
    return (row as { count: number }).count;
  }

  activeMemoryCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL').get() as { count: number }).count;
  }

  memoryCount(includeForgotten = false): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM memories ${includeForgotten ? 'WHERE forgotten_at IS NOT NULL' : 'WHERE forgotten_at IS NULL AND superseded_by IS NULL'}`).get() as { count: number };
    return row.count;
  }

  searchMemories(query: string, now = this.now(), limit = 4): Array<Memory & { score: number }> {
    const terms = [...new Set(query.toLocaleLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]/g) ?? [])]
      .filter((term) => term.length > 1 || /[\u3400-\u9fff]/.test(term)).slice(0, 32);
    const rows = terms.length
      ? this.db.prepare(`SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL AND (${terms.map(() => 'instr(lower(body || tags),?)>0').join(' OR ')})
        ORDER BY created_at DESC LIMIT 300`).all(...terms) as unknown as MemoryRow[]
      : this.db.prepare(`SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL ORDER BY importance DESC,created_at DESC LIMIT 100`).all() as unknown as MemoryRow[];
    return rows.map((row) => this.memoryFromRow(row))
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
    this.db.prepare('DELETE FROM memory_vectors WHERE memory_id=?').run(id);
    return Number(result.changes) > 0;
  }

  forgetFadedMemories(now = this.now(), batchSize = 200): number {
    const rows = this.db.prepare("SELECT * FROM memories WHERE forgotten_at IS NULL AND superseded_by IS NULL AND kind NOT IN ('identity') AND created_at<? ORDER BY created_at LIMIT ?")
      .all(now - 30 * 86_400_000, safeLimitValue(batchSize, 200, 1_000)) as unknown as MemoryRow[];
    let forgotten = 0;
    for (const row of rows) {
      const memory = this.memoryFromRow(row);
      if (memorySalience(memory, now) < 0.025 && this.markForgotten(memory.id, now)) forgotten++;
    }
    return forgotten;
  }

  scheduleThought(item: ScheduledThought): void {
    this.db.prepare(`
      INSERT INTO scheduled_thoughts(id,thought,due_at,created_at,completed_at,repeat_rule)
      VALUES(?,?,?,?,NULL,?)
    `).run(item.id, item.thought, item.dueAt, item.createdAt, item.repeat ?? null);
  }

  pendingThoughts(limit = 100): ScheduledThought[] {
    const safeLimit = safeLimitValue(limit, 100, 200);
    const rows = this.db.prepare(`
      SELECT id,thought,due_at,created_at,repeat_rule FROM scheduled_thoughts
      WHERE completed_at IS NULL AND uncertain_at IS NULL AND claimed_by IS NULL ORDER BY due_at LIMIT ?
    `).all(safeLimit) as unknown as ScheduleRow[];
    return rows.map((row) => ({
      id: row.id,
      thought: row.thought,
      dueAt: row.due_at,
      createdAt: row.created_at,
      ...(row.repeat_rule ? { repeat: row.repeat_rule } : {}),
    }));
  }

  dueThoughts(now = this.now(), limit = 12): ScheduledThought[] {
    const safeLimit = safeLimitValue(limit, 12, 100);
    const rows = this.db.prepare(`
      SELECT id,thought,due_at,created_at,repeat_rule FROM scheduled_thoughts
      WHERE completed_at IS NULL AND uncertain_at IS NULL AND claimed_by IS NULL AND due_at<=? ORDER BY due_at LIMIT ?
    `).all(now, safeLimit) as unknown as ScheduleRow[];
    return rows.map((row) => ({
      id: row.id,
      thought: row.thought,
      dueAt: row.due_at,
      createdAt: row.created_at,
      ...(row.repeat_rule ? { repeat: row.repeat_rule } : {}),
    }));
  }

  completeRecurringThought(item: ScheduledThought, nextDueAt: number, owner: string, at = this.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const done = this.completeThought(item.id, at, owner);
      if (done && item.repeat) this.scheduleThought({ ...item, id: randomUUID(), dueAt: nextDueAt, createdAt: at });
      this.db.exec('COMMIT');
      return done;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  completeThought(id: string, at = this.now(), owner?: string): boolean {
    return Number(this.db.prepare(`UPDATE scheduled_thoughts SET completed_at=?,claimed_by=NULL,claimed_at=NULL,last_error=NULL
      WHERE id=? AND completed_at IS NULL AND (? IS NULL OR claimed_by=?)`).run(at, id, owner ?? null, owner ?? null).changes) > 0;
  }

  claimThought(id: string, owner: string, at = this.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=NULL,claimed_at=NULL,uncertain_at=?,last_error='处理认领过期，需核对现实动作后人工决定'
        WHERE id=? AND completed_at IS NULL AND uncertain_at IS NULL AND claimed_by IS NOT NULL AND claimed_at<?`)
        .run(at, id, at - 30 * 60_000);
      const claimed = Number(this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=?,claimed_at=?,last_error=NULL
        WHERE id=? AND completed_at IS NULL AND uncertain_at IS NULL AND due_at<=? AND claimed_by IS NULL`)
        .run(owner, at, id, at).changes) > 0;
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseThought(id: string, owner: string, error: string, at = this.now(), sideEffectStarted = false): void {
    if (sideEffectStarted) {
      this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=NULL,claimed_at=NULL,uncertain_at=?,last_error=?
        WHERE id=? AND completed_at IS NULL AND uncertain_at IS NULL AND (claimed_by=? OR claimed_at<?)`)
        .run(at, `已有现实动作，处理中断，需人工核对：${error}`.slice(0, 240), id, owner, at - 30 * 60_000);
      return;
    }
    this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=NULL,claimed_at=NULL,last_error=?
      WHERE id=? AND completed_at IS NULL AND uncertain_at IS NULL AND claimed_by=?`)
      .run(error.slice(0, 240), id, owner);
  }

  cancelThought(id: string, at = this.now()): boolean {
    // 已被认领、正在执行的提醒不能被取消，避免一边执行一边报“已放下”。
    return Number(this.db.prepare(`UPDATE scheduled_thoughts SET completed_at=?,claimed_by=NULL,claimed_at=NULL,last_error=NULL
      WHERE id=? AND completed_at IS NULL AND claimed_by IS NULL`).run(at, id).changes) > 0;
  }

  recoverThoughtClaims(at = this.now()): number {
    return Number(this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=NULL,claimed_at=NULL,uncertain_at=?,last_error='上次处理中断，需核对现实动作后人工决定'
      WHERE completed_at IS NULL AND uncertain_at IS NULL AND claimed_by IS NOT NULL`).run(at).changes);
  }

  unresolvedThoughts(limit = 100): ScheduledThought[] {
    const safeLimit = safeLimitValue(limit, 100, 200);
    const rows = this.db.prepare(`SELECT id,thought,due_at,created_at,repeat_rule FROM scheduled_thoughts
      WHERE completed_at IS NULL AND uncertain_at IS NOT NULL ORDER BY due_at LIMIT ?`).all(safeLimit) as unknown as ScheduleRow[];
      return rows.map((row) => ({ id: row.id, thought: row.thought, dueAt: row.due_at, createdAt: row.created_at, ...(row.repeat_rule ? { repeat: row.repeat_rule } : {}) }));
  }

  saveArtwork(artwork: Artwork): void {
    this.db.prepare(`
      INSERT INTO artworks(id,title,description,file_name,mime,created_at) VALUES(?,?,?,?,?,?)
    `).run(artwork.id, artwork.title, artwork.description ?? '', artwork.fileName, artwork.mime, artwork.createdAt);
  }

  private mapArtwork(row: ArtworkRow & { description?: string }): Artwork {
    return {
      id: row.id,
      title: row.title,
      ...(row.description ? { description: row.description } : {}),
      fileName: row.file_name,
      mime: row.mime,
      createdAt: row.created_at,
    };
  }

  artwork(id: string): Artwork | undefined {
    const row = this.db.prepare(`
      SELECT id,title,description,file_name,mime,created_at FROM artworks WHERE id=?
    `).get(id) as ArtworkRow | undefined;
    return row ? this.mapArtwork(row) : undefined;
  }

  artworks(limit = 20, query = ''): Artwork[] {
    const rows = query.trim()
      ? this.db.prepare(`SELECT id,title,description,file_name,mime,created_at FROM artworks
        WHERE instr(lower(title || ' ' || description || ' ' || file_name),lower(?))>0 ORDER BY created_at DESC LIMIT ?`).all(query.trim().slice(0, 100), safeLimitValue(limit, 20, 200)) as unknown as ArtworkRow[]
      : this.db.prepare('SELECT id,title,description,file_name,mime,created_at FROM artworks ORDER BY created_at DESC LIMIT ?').all(safeLimitValue(limit, 20, 200)) as unknown as ArtworkRow[];
    return rows.map((row) => this.mapArtwork(row));
  }

  deleteArtwork(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM artworks WHERE id=?').run(id).changes) > 0;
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

  claimInbound(eventKey: string, owner: string, at = this.now(), processingLimit = 30 * 60_000): 'claimed' | 'duplicate' | 'processing' | 'uncertain' {
    const key = eventKey.slice(0, 240);
    const expired = this.db.prepare(`
      UPDATE inbound_receipts SET status='uncertain',owner=NULL,detail=?,updated_at=?
      WHERE event_key=? AND status='processing' AND updated_at<?
    `).run('上次处理中断，是否产生过副作用尚未核对', at, key, at - processingLimit);
    if (Number(expired.changes) > 0) {
      this.db.prepare("UPDATE inbound_work SET status='uncertain' WHERE event_key=?").run(key);
    }
    const result = this.db.prepare(`
      INSERT INTO inbound_receipts(event_key,status,owner,detail,updated_at) VALUES(?,'processing',?,NULL,?)
      ON CONFLICT(event_key) DO NOTHING
    `).run(key, owner, at);
    if (Number(result.changes) > 0) return 'claimed';
    const current = this.inboundStatus(key);
    return current === 'complete' ? 'duplicate' : current === 'uncertain' ? 'uncertain' : 'processing';
  }

  completeInbound(eventKey: string, owner: string, at = this.now()): boolean {
    return Number(this.db.prepare(`
      UPDATE inbound_receipts SET status='complete',owner=NULL,detail=NULL,updated_at=?
      WHERE event_key=? AND status='processing' AND owner=?
    `).run(at, eventKey.slice(0, 240), owner).changes) > 0;
  }

  releaseInbound(eventKey: string, owner: string): void {
    this.db.prepare(`DELETE FROM inbound_receipts WHERE event_key=? AND status='processing' AND owner=?`)
      .run(eventKey.slice(0, 240), owner);
  }

  /** 合并批中附带处理的消息：若从未被单独认领，直接落 complete 收据，防外部重推重复回复。 */
  completeUnclaimedInbound(eventKey: string, at = this.now()): boolean {
    const result = this.db.prepare(`INSERT INTO inbound_receipts(event_key,status,owner,detail,updated_at) VALUES(?,'complete',NULL,NULL,?)
      ON CONFLICT(event_key) DO NOTHING`).run(eventKey.slice(0, 240), at);
    return Number(result.changes) > 0;
  }

  uncertainUnclaimedInbound(eventKey: string, detail: string, at = this.now()): void {
    this.db.prepare(`INSERT INTO inbound_receipts(event_key,status,owner,detail,updated_at) VALUES(?,'uncertain',NULL,?,?)
      ON CONFLICT(event_key) DO NOTHING`).run(eventKey.slice(0, 240), detail.slice(0, 240), at);
    // 保留 inbound_work 供 /api/inbound/issues（INNER JOIN）展示，由人工核对后确认或重试。
    this.db.prepare("UPDATE inbound_work SET status='uncertain' WHERE event_key=?").run(eventKey.slice(0, 240));
  }

  uncertainInbound(eventKey: string, owner: string, detail: string, at = this.now()): void {
    this.db.prepare(`
      UPDATE inbound_receipts SET status='uncertain',owner=NULL,detail=?,updated_at=?
      WHERE event_key=? AND status='processing' AND owner=?
    `).run(detail.slice(0, 240), at, eventKey.slice(0, 240), owner);
  }

  saveInboundWork(item: { eventKey: string; source: 'wechat' | 'sms'; text: string; media: string[] }, at = this.now()): void {
    this.db.prepare(`INSERT INTO inbound_work(event_key,source,text,media,status,created_at) VALUES(?,?,?,?,'pending',?)
      ON CONFLICT(event_key) DO NOTHING`).run(item.eventKey.slice(0, 240), item.source, item.text.slice(0, 12_000), JSON.stringify(item.media.slice(0, 2)), at);
  }

  // 仅删除已无持久待办引用的图片；文件本身必须匹配落盘时的受控命名格式。
  removeInboundWork(eventKey: string): void {
    const key = eventKey.slice(0, 240);
    const row = this.db.prepare('SELECT media FROM inbound_work WHERE event_key=?').get(key) as { media: string } | undefined;
    this.db.prepare('DELETE FROM inbound_work WHERE event_key=?').run(key);
    if (row) {
      try {
        const refs: unknown = JSON.parse(row.media);
        if (Array.isArray(refs)) this.removeInboundMedia(refs.filter((item): item is string => typeof item === 'string'));
      } catch { /* 损坏索引跳过附件清理 */ }
    }
  }

  markInboundWorkUncertain(): number {
    // 进程重启意味着原认领者已经死亡：receipt 也必须同步转 uncertain，否则 receipt 停在 processing 时
    // 既不自动恢复也不进待核对列表，人工确认/重试接口也无法处理这条孤儿消息。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = Number(this.db.prepare(`UPDATE inbound_work SET status='uncertain'
        WHERE status='pending' AND event_key IN (SELECT event_key FROM inbound_receipts WHERE status IN ('processing','uncertain'))`).run().changes);
      this.db.prepare(`UPDATE inbound_receipts SET status='uncertain',owner=NULL,
        detail=COALESCE(detail,'进程重启时正在处理，是否已产生副作用需人工核对'),updated_at=?
        WHERE status='processing' AND event_key IN (SELECT event_key FROM inbound_work WHERE status='uncertain')`).run(this.now());
      this.db.exec('COMMIT');
      return rows;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  recoverableInboundWork(limit = 20, beforeCreatedAt?: number): Array<{ eventKey: string; source: 'wechat' | 'sms'; text: string; media: string[]; createdAt: number }> {
    const rows = this.db.prepare(`SELECT event_key,source,text,media,created_at FROM inbound_work
      WHERE status='pending' AND event_key NOT IN (SELECT event_key FROM inbound_receipts) AND (? IS NULL OR created_at < ?) ORDER BY created_at LIMIT ?`)
      .all(beforeCreatedAt ?? null, beforeCreatedAt ?? null, safeLimitValue(limit, 20, 100)) as Array<{ event_key: string; source: 'wechat' | 'sms'; text: string; media: string; created_at: number }>;
    return rows.flatMap((row) => {
      try {
        const media: unknown = JSON.parse(row.media);
        if (!Array.isArray(media) || media.some((item) => typeof item !== 'string' || !/^media\/[A-Za-z0-9._-]+$/.test(item))) return [];
        return [{ eventKey: row.event_key, source: row.source, text: row.text, media: media as string[], createdAt: row.created_at }];
      } catch { return []; }
    });
  }

  inboundStatus(eventKey: string): string | undefined {
    return (this.db.prepare('SELECT status FROM inbound_receipts WHERE event_key=?').get(eventKey.slice(0, 240)) as { status: string } | undefined)?.status;
  }

  uncertainInboundWork(limit = 100): Array<{ eventKey: string; source: 'wechat' | 'sms'; text: string; media: string[]; detail: string }> {
    const rows = this.db.prepare(`SELECT w.event_key,w.source,w.text,w.media,r.detail FROM inbound_work w
      JOIN inbound_receipts r ON r.event_key=w.event_key
      WHERE r.status IN ('uncertain','processing') AND w.status='uncertain' ORDER BY w.created_at LIMIT ?`).all(safeLimitValue(limit, 100, 200)) as Array<{ event_key: string; source: 'wechat' | 'sms'; text: string; media: string; detail: string | null }>;
    return rows.map((row) => {
      let media: string[] = [];
      try {
        const value: unknown = JSON.parse(row.media);
        if (Array.isArray(value)) media = value.filter((item): item is string => typeof item === 'string' && /^media\/[A-Za-z0-9._-]+$/.test(item)).slice(0, 2);
      } catch { /* 损坏附件索引不阻止正文核对 */ }
      return { eventKey: row.event_key, source: row.source, text: row.text, media, detail: row.detail ?? '处理结果未确认' };
    });
  }

  acknowledgeInbound(eventKey: string, detail: string, at = this.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = Number(this.db.prepare(`UPDATE inbound_receipts SET status='complete',owner=NULL,detail=?,updated_at=?
        WHERE event_key=? AND (status='uncertain' OR (status='processing' AND updated_at<?))`).run(detail.slice(0, 240), at, eventKey.slice(0, 240), at - 30 * 60_000).changes) > 0;
      if (changed) this.removeInboundWork(eventKey);
      this.db.exec('COMMIT');
      return changed;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  retryInbound(eventKey: string, at = this.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = Number(this.db.prepare(`UPDATE inbound_work SET status='pending'
        WHERE event_key=? AND status IN ('pending','uncertain')
        AND EXISTS (SELECT 1 FROM inbound_receipts WHERE event_key=inbound_work.event_key
          AND (status='uncertain' OR (status='processing' AND updated_at<?)))`).run(eventKey.slice(0, 240), at - 30 * 60_000).changes) > 0;
      if (!pending) { this.db.exec('ROLLBACK'); return false; }
      const changed = Number(this.db.prepare(`DELETE FROM inbound_receipts WHERE event_key=? AND (status='uncertain' OR (status='processing' AND updated_at<?))`).run(eventKey.slice(0, 240), at - 30 * 60_000).changes) > 0;
      if (!changed) { this.db.exec('ROLLBACK'); return false; }
      this.appendEvent('inbound_manual_retry', eventKey, at);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  resolveThought(id: string, action: 'done' | 'retry', at = this.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = action === 'done'
        ? Number(this.db.prepare(`UPDATE scheduled_thoughts SET completed_at=?,claimed_by=NULL,claimed_at=NULL,last_error=NULL
          WHERE id=? AND completed_at IS NULL AND uncertain_at IS NOT NULL`).run(at, id).changes) > 0
        : Number(this.db.prepare(`UPDATE scheduled_thoughts SET claimed_by=NULL,claimed_at=NULL,uncertain_at=NULL,last_error=NULL,due_at=?
          WHERE id=? AND completed_at IS NULL AND uncertain_at IS NOT NULL`).run(at, id).changes) > 0;
      if (changed) this.appendEvent('reminder_manual_resolved', `${id}:${action}`, at);
      this.db.exec('COMMIT');
      return changed;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  pruneInbound(before: number): number {
    return Number(this.db.prepare(`DELETE FROM inbound_receipts WHERE status='complete' AND updated_at<?`).run(before).changes);
  }

  pruneOperationalData(before: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM model_calls WHERE created_at<?').run(before);
      this.db.prepare('DELETE FROM model_usage WHERE created_at<?').run(before);
      this.db.prepare(`DELETE FROM effect_runs WHERE status IN ('succeeded','failed') AND updated_at<?`).run(before);
      // 对话页把 deliveries 当作 90 天内的展示窗口；超出窗口的旧送达账本可清理，但提示模型/查询不能依赖它存在。
      this.db.prepare(`DELETE FROM deliveries WHERE status IN ('sent','unsaid') AND updated_at<?`).run(before);
      this.db.prepare(`DELETE FROM life_events WHERE kind IN ('delivery_sent','delivery_unsaid','delivery_failed','delivery_unknown') AND created_at<?`).run(before);
      this.db.prepare(`DELETE FROM scheduled_thoughts WHERE completed_at IS NOT NULL AND completed_at<?`).run(before);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // 文件清理放在 DB 事务外并逐个容错：与 /api/backup 下载后的 finally removeBackup 并发 ENOENT 不能回滚整轮清理或拖死心跳。
    try {
      for (const name of readdirSync(dirname(this.filePath)).slice(0, 1_000)) {
        if (!/^backup-[a-f0-9-]{36}\.sqlite$/i.test(name)) continue;
        const path = join(dirname(this.filePath), name);
        try {
          const stat = statSync(path, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.mtimeMs < this.now() - 24 * 3_600_000) unlinkSync(path);
        } catch { /* 已被下载清理并发删除或无权限时跳过单文件 */ }
      }
      // 入站图片在 chat 完成或人工确认后就不再有任何读取者；只清超过保留期且无 inbound_work 引用的孤儿文件，防 media 无限增长。
      const referenced = new Set<string>();
      for (const row of this.db.prepare('SELECT media FROM inbound_work').all() as Array<{ media: string }>) {
        try {
          const items: unknown = JSON.parse(row.media);
          if (Array.isArray(items)) for (const item of items) if (typeof item === 'string') referenced.add(item);
        } catch { /* 忽略坏行 */ }
      }
      for (const name of readdirSync(this.mediaDir()).slice(0, 10_000)) {
        if (!/^\d+-[a-z0-9]+\.(png|jpeg|jpg|gif|webp)$/i.test(name)) continue;
        if (referenced.has(`media/${name}`)) continue;
        const path = join(this.mediaDir(), name);
        try {
          const stat = statSync(path, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.mtimeMs < before) unlinkSync(path);
        } catch { /* 单文件并发删除或权限问题忽略 */ }
      }
    } catch { /* 目录不存在时无需清理 */ }
  }

  private mediaDir(): string { return join(dirname(this.filePath), 'media'); }

  /** 模型上下文里的真实对话历史：排除模拟社交与投递回执噪声，包含未说出口事件以免模型以为话说过了。 */
  dialogueHistory(limit = 30): LifeEvent[] {
    const safeLimit = safeLimitValue(limit, 30, 200);
    const rows = this.db.prepare("SELECT id,kind,content,created_at,channel FROM life_events WHERE kind IN ('user','user_wechat','user_sms','assistant','unsaid') ORDER BY id DESC LIMIT ?")
      .all(safeLimit) as unknown as Array<EventRow & { channel: string | null }>;
    return rows.map((row) => ({ id: row.id, kind: row.kind, content: row.content, createdAt: row.created_at, channel: row.channel })).reverse();
  }

  /** 网页对话页专用事件流：只取真实对话轮次，不被投递回执/模拟社交/独处随想挤占窗口。 */
  conversationEvents(limit = 300): LifeEvent[] {
    const safeLimit = safeLimitValue(limit, 300, 500);
    const rows = this.db.prepare("SELECT id,kind,content,created_at,channel FROM life_events WHERE kind IN ('user','user_wechat','user_sms','assistant') ORDER BY id DESC LIMIT ?")
      .all(safeLimit) as unknown as Array<EventRow & { channel: string | null }>;
    return rows.map((row) => ({ id: row.id, kind: row.kind, content: row.content, createdAt: row.created_at, channel: row.channel })).reverse();
  }

  /** 分页或按游标读取历史原文，供 read_history 工具使用。 */
  historyPage(options: { limit?: number; beforeId?: number; query?: string } = {}): LifeEvent[] {
    const limit = safeLimitValue(options.limit, 30, 100);
    const query = (options.query ?? '').trim().slice(0, 120);
    let sql = 'SELECT id,kind,content,created_at FROM life_events WHERE kind IN (\'user\',\'user_wechat\',\'user_sms\',\'assistant\',\'unsaid\',\'social\')';
    const params: Array<string | number> = [];
    if (options.beforeId !== undefined && Number.isFinite(options.beforeId)) { sql += ' AND id<?'; params.push(Math.floor(options.beforeId)); }
    if (query) { sql += ' AND instr(lower(content),lower(?))>0'; params.push(query); }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as unknown as EventRow[];
    return rows.map((row) => ({ id: row.id, kind: row.kind, content: row.content, createdAt: row.created_at })).reverse();
  }

  /** 统计某一天（本地时区）真实互动回合，用于亲密度每日漂移。 */
  dailyRelationFacts(dayStart: number, dayEnd: number): { userTurns: number; reciprocalTurns: number; herInitiatives: number; answeredInitiatives: number } {
    const rows = this.db.prepare("SELECT kind,created_at FROM life_events WHERE created_at>=? AND created_at<? AND kind IN ('user','user_wechat','user_sms','assistant') ORDER BY created_at")
      .all(dayStart, dayEnd) as Array<{ kind: string; created_at: number }>;
    // 现实通道真实发出的文字/图片/表情（含工具主动发送）也算她的开口；和自然回复写入的 assistant 事件按 60 秒邻近去重。
    const outboundRows = this.db.prepare("SELECT created_at FROM deliveries WHERE channel IN ('wechat','sms') AND status IN ('sent','unknown') AND created_at>=? AND created_at<? ORDER BY created_at")
      .all(dayStart, dayEnd) as Array<{ created_at: number }>;
    const herRaw: number[] = rows.filter((row) => row.kind === 'assistant').map((row) => row.created_at);
    for (const out of outboundRows) {
      if (!herRaw.some((at) => Math.abs(at - out.created_at) <= 60_000)) herRaw.push(out.created_at);
    }
    herRaw.sort((a, b) => a - b);
    const userTimes = rows.filter((row) => row.kind !== 'assistant').map((row) => row.created_at);
    // 只有“中间没有对方插话”的连续她的发言（5 分钟内的多气泡/图+文）才折叠为一回合；对方一回信立即开启新回合。
    const herTurns: number[] = [];
    let uCursor = 0;
    for (const at of herRaw) {
      while (uCursor < userTimes.length && userTimes[uCursor]! <= at) uCursor++;
      const prevHer = herTurns.at(-1);
      const lastUserBefore = uCursor > 0 ? userTimes[uCursor - 1]! : 0;
      if (prevHer === undefined || prevHer < lastUserBefore || at - prevHer > 5 * 60_000) herTurns.push(at);
    }

    let lastUserAt = 0;
    let userTurns = 0, reciprocalTurns = 0, herInitiatives = 0, answeredInitiatives = 0;
    let userIndex = 0;
    const initiativeTimes: number[] = [];
    for (const at of herTurns) {
      while (userIndex < userTimes.length && userTimes[userIndex]! <= at) {
        if (userTimes[userIndex]! - lastUserAt > 5 * 60_000) { userTurns++; lastUserAt = userTimes[userIndex]!; }
        userIndex++;
      }
      if (lastUserAt > 0 && at - lastUserAt <= 30 * 60_000) {
        reciprocalTurns++;
        lastUserAt = 0;
      } else {
        herInitiatives++;
        initiativeTimes.push(at);
      }
    }
    while (userIndex < userTimes.length) {
      if (userTimes[userIndex]! - lastUserAt > 5 * 60_000) { userTurns++; lastUserAt = userTimes[userIndex]!; }
      userIndex++;
    }
    // 每次主动之后、下一次主动之前若对方有回信，算一次被接住的主动。
    const allInbound = this.db.prepare("SELECT created_at FROM life_events WHERE kind IN ('user','user_wechat','user_sms') AND created_at>? AND created_at<=? ORDER BY created_at")
      .all(dayStart, dayEnd + 12 * 3_600_000) as Array<{ created_at: number }>;
    const inboundTimes = allInbound.map((row) => row.created_at);
    let cursor = 0;
    for (let i = 0; i < initiativeTimes.length; i++) {
      const at = initiativeTimes[i]!;
      const nextAt = initiativeTimes[i + 1] ?? Number.POSITIVE_INFINITY;
      while (cursor < inboundTimes.length && inboundTimes[cursor]! <= at) cursor++;
      if (cursor < inboundTimes.length && inboundTimes[cursor]! < nextAt) answeredInitiatives++;
    }
    return { userTurns, reciprocalTurns, herInitiatives, answeredInitiatives };
  }

  /** 为 outbox 气泡补记状态查询：同一 intent 已发出的微信文本集合。 */
  deliveriesByIntent(intentId: string): DeliveryRecord[] {
    return (this.db.prepare('SELECT * FROM deliveries WHERE intent_id=? ORDER BY created_at').all(intentId) as unknown as DeliveryRow[]).map((row) => this.deliveryFromRow(row));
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

  setSetting(key: string, value: unknown): void {
    this.setSettings({ [key]: value });
  }

  setSettings(values: Record<string, unknown>, state?: SelfState): void {
    const entries = Object.entries(values).map(([key, value]) => {
      const encoded = JSON.stringify(value);
      if (encoded === undefined || encoded.length > 4 * 1024 * 1024) throw new Error('设置内容无效或过大');
      return [key.slice(0, 200), encoded] as const;
    });
    const payload = state ? JSON.stringify(state) : undefined;
    if (payload) parseState(payload);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const statement = this.db.prepare(`
        INSERT INTO app_settings(key,value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `);
      for (const [key, encoded] of entries) statement.run(key, encoded);
      if (payload) this.db.prepare(`INSERT INTO self_state(id,payload) VALUES(1,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`).run(payload);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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

  /** 进程在发送中途退出时留下的 sending 行永远无法完成；启动时统一转 unknown 供人工核对（绝不自动重发）。 */
  recoverInterruptedDeliveries(at = this.now()): number {
    const rows = this.db.prepare("SELECT id,channel,text FROM deliveries WHERE status='sending'").all() as Array<{ id: string; channel: string; text: string }>;
    if (!rows.length) return 0;
    this.db.prepare("UPDATE deliveries SET status='unknown',detail='进程中断时正在投递，结果未确认',updated_at=? WHERE status='sending'").run(at);
    for (const row of rows) {
      this.appendEvent('delivery_unknown', JSON.stringify({ id: row.id, channel: row.channel, text: row.text, reason: '进程中断时正在投递，结果未确认' }), at);
    }
    return rows.length;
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
      `SELECT * FROM deliveries ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit) as unknown as DeliveryRow[];
    return rows.map((row) => this.deliveryFromRow(row));
  }

  unresolvedDeliveries(limit = 100): DeliveryRecord[] {
    const rows = this.db.prepare("SELECT * FROM deliveries WHERE status IN ('unknown','failed') ORDER BY created_at DESC LIMIT ?")
      .all(safeLimitValue(limit, 100, 500)) as unknown as DeliveryRow[];
    return rows.map((row) => this.deliveryFromRow(row));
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

  recordModelCall(call: ModelCallRecord): void {
    this.db.prepare(`INSERT INTO model_calls(channel,purpose,model,ok,latency_ms,input_tokens,output_tokens,total_tokens,cached_tokens,finish_reason,truncated,detail,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(call.channel, call.purpose.slice(0, 60), call.model.slice(0, 200), call.ok ? 1 : 0,
      Math.max(0, Math.floor(call.latencyMs)), safeTokenCount(call.inputTokens), safeTokenCount(call.outputTokens), safeTokenCount(call.totalTokens),
      safeTokenCount(call.cachedTokens ?? 0), call.finishReason?.slice(0, 60) ?? null, call.truncated ? 1 : 0, call.detail?.slice(0, 240) ?? null, call.at);
  }

  modelCalls(limit = 100): Array<ModelCallRecord & { id: number }> {
    const rows = this.db.prepare('SELECT * FROM model_calls ORDER BY id DESC LIMIT ?').all(safeLimitValue(limit, 100, 500)) as unknown as Array<{
      id: number; channel: 'primary' | 'fallback'; purpose: string; model: string; ok: number; latency_ms: number;
      input_tokens: number; output_tokens: number; total_tokens: number; cached_tokens?: number; finish_reason: string | null; truncated: number; detail: string | null; created_at: number;
    }>;
    return rows.map((row) => ({ id: row.id, channel: row.channel, purpose: row.purpose, model: row.model, ok: Boolean(row.ok), latencyMs: row.latency_ms,
      inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens, ...(row.cached_tokens ? { cachedTokens: row.cached_tokens } : {}),
      ...(row.finish_reason ? { finishReason: row.finish_reason } : {}),
      truncated: Boolean(row.truncated), ...(row.detail ? { detail: row.detail } : {}), at: row.created_at }));
  }

  modelUsageDaily(since: number, timeZone = 'UTC'): Array<{ day: string; calls: number; inputTokens: number; outputTokens: number; totalTokens: number }> {
    // 与 /api/state 的 usage24h/usageAll 同源（model_usage），避免同一页“24 小时调用量”和“7 天柱状图”口径不一致。
    const rows = this.db.prepare('SELECT created_at,input_tokens,output_tokens,total_tokens FROM model_usage WHERE created_at>=? ORDER BY created_at')
      .all(since) as Array<{ created_at: number; input_tokens: number; output_tokens: number; total_tokens: number }>;
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const grouped = new Map<string, { day: string; calls: number; inputTokens: number; outputTokens: number; totalTokens: number }>();
    for (const row of rows) {
      const day = formatter.format(new Date(row.created_at));
      const bucket = grouped.get(day) ?? { day, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      bucket.calls++;
      bucket.inputTokens += row.input_tokens;
      bucket.outputTokens += row.output_tokens;
      bucket.totalTokens += row.total_tokens;
      grouped.set(day, bucket);
    }
    return [...grouped.values()].sort((a, b) => a.day.localeCompare(b.day));
  }

  backup(): string {
    const file = join(dirname(this.filePath), `backup-${randomUUID()}.sqlite`);
    try { this.db.prepare('VACUUM INTO ?').run(file); return file; }
    catch (error) { try { unlinkSync(file); } catch { /* 未生成临时快照 */ } throw error; }
  }

  removeBackup(file: string): void {
    const path = resolve(file);
    if (dirname(path) !== dirname(this.filePath) || !/^backup-[a-f0-9-]{36}\.sqlite$/i.test(basename(path))) throw new Error('备份路径无效');
    try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  /** 清理某条入站关联的磁盘图片（仅在持久待办也已删除、无恢复/人工重试需求后调用）。 */
  removeInboundMedia(refs: readonly string[]): void {
    for (const ref of refs) {
      if (!/^media\/\d+-[a-z0-9]+\.(png|jpeg|jpg|gif|webp)$/i.test(ref)) continue;
      try { unlinkSync(join(this.mediaDir(), basename(ref))); } catch { /* 已删或不存在 */ }
    }
  }

  close(): void {
    this.db.close();
  }
}
