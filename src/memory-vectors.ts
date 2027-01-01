import { createHash } from 'node:crypto';
import { ipv4Fetch } from './net.js';
import { readBoundedText } from './llm.js';
import { scoreMemory, terms, type Memory } from './domain.js';
import type { Store } from './store.js';

export interface EmbeddingConfig {
  /** 为空时纯本地哈希向量；配置后启用远端真语义向量并后台滴灌回填。 */
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
}

export interface MemoryVectorStatus {
  mode: 'local' | 'remote';
  model: string;
  vectorized: number;
  activeMemories: number;
  pending: number;
  lastError?: string;
}

const LOCAL_MODEL = 'local:hash-ngram-512';
const LOCAL_DIM = 512;

function normalize(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let index = 0; index < vec.length; index++) norm += vec[index]! * vec[index]!;
  if (norm <= 1e-12) return vec;
  const inv = 1 / Math.sqrt(norm);
  for (let index = 0; index < vec.length; index++) vec[index] = vec[index]! * inv;
  return vec;
}

/** 确定性本地 n-gram 哈希向量：无外部服务也能召回字面不完全重合的相近表达。 */
export function localVector(text: string): Float32Array {
  const vector = new Float32Array(LOCAL_DIM);
  const features = [...terms(text)];
  const chinese = text.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of chinese) {
    for (let index = 0; index < run.length - 2; index++) features.push(run.slice(index, index + 3));
  }
  for (const feature of features.slice(0, 512)) {
    const digest = createHash('sha1').update(feature).digest();
    const bucket = digest.readUInt32LE(0) % LOCAL_DIM;
    const sign = digest[4]! & 1 ? 1 : -1;
    vector[bucket] = vector[bucket]! + sign * 1;
  }
  return normalize(vector);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0;
  for (let index = 0; index < a.length; index++) dot += a[index]! * b[index]!;
  return dot;
}

export class EmbeddingClient {
  constructor(
    private readonly config: () => EmbeddingConfig,
    private readonly fetcher: typeof fetch = ipv4Fetch,
  ) {}

  get activeModel(): string {
    const cfg = this.config();
    if (cfg.baseUrl && cfg.model && cfg.apiKey) return `remote:${cfg.baseUrl.replace(/\/+$/, '')}:${cfg.model}`;
    return LOCAL_MODEL;
  }

  get isRemote(): boolean { return this.activeModel !== LOCAL_MODEL; }

  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const cfg = this.config();
    if (!this.isRemote) return texts.map(localVector);
    const base = cfg.baseUrl!.replace(/\/+$/, '').replace(/\/embeddings$/, '');
    const response = await this.fetcher(`${base}/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, input: texts.map((text) => text.slice(0, 2_000)) }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(Math.min(cfg.timeoutMs ?? 20_000, 30_000))]) : AbortSignal.timeout(Math.min(cfg.timeoutMs ?? 20_000, 30_000)),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`向量服务返回 HTTP ${response.status}`);
    }
    let parsed: { data?: Array<{ index?: number; embedding?: unknown }> };
    try { parsed = JSON.parse(await readBoundedText(response, 16 * 1024 * 1024, signal)); }
    catch (error) { if (signal?.aborted) throw error; throw new Error('向量服务返回了无法解析的内容'); }
    const data = Array.isArray(parsed.data) ? parsed.data : [];
    const result: Float32Array[] = [];
    for (let index = 0; index < texts.length; index++) {
      const row = data.find((item, pos) => (typeof item.index === 'number' ? item.index === index : pos === index));
      const raw = row?.embedding;
      if (!Array.isArray(raw) || raw.length < 16 || raw.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('向量服务返回的向量格式无效');
      }
      result.push(normalize(Float32Array.from(raw as number[])));
    }
    return result;
  }
}

export class MemoryIndex {
  private backfilling = false;
  private lastError: string | undefined;
  private readonly queryCache = new Map<string, Float32Array>();

  constructor(
    private readonly store: Store,
    private readonly client: EmbeddingClient,
    private readonly now: () => number = Date.now,
  ) {}

  status(): MemoryVectorStatus {
    this.ensureLocalBackfill();
    const model = this.client.activeModel;
    const vectorized = this.store.vectorCount(model);
    const activeMemories = this.store.activeMemoryCount();
    return {
      mode: this.client.isRemote ? 'remote' : 'local',
      model: this.client.isRemote ? this.client.activeModel.slice(7, 80) : '本地哈希语义向量',
      vectorized,
      activeMemories,
      pending: Math.max(0, activeMemories - vectorized),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /** 新写入记忆时同步落本地向量（零网络延迟），远端向量由后台滴灌补齐。 */
  indexLocal(memory: Memory): void {
    try { this.store.saveMemoryVector(memory.id, localVector(`${memory.body} ${memory.tags.join(' ')}`), LOCAL_MODEL, this.now()); }
    catch { /* 向量缓存失败不影响记忆本体 */ }
  }

  ensureLocalBackfill(): void {
    const missing = this.store.missingVectorMemoryIds(LOCAL_MODEL, 200);
    for (const item of missing) {
      try { this.store.saveMemoryVector(item.id, localVector(item.text), LOCAL_MODEL, this.now()); } catch { break; }
    }
  }

  /** 远端 Embedding 后台滴灌：单次最多 24 条，单飞执行，失败只记状态不抛进主循环。 */
  async tickBackfill(signal?: AbortSignal): Promise<number> {
    this.ensureLocalBackfill();
    if (!this.client.isRemote || this.backfilling) return 0;
    this.backfilling = true;
    let done = 0;
    try {
      const model = this.client.activeModel;
      const missing = this.store.missingVectorMemoryIds(model, 24);
      for (let offset = 0; offset < missing.length; offset += 12) {
        const batch = missing.slice(offset, offset + 12);
        const vectors = await this.client.embed(batch.map((item) => item.text), signal);
        batch.forEach((item, index) => {
          if (vectors[index]) { this.store.saveMemoryVector(item.id, vectors[index]!, model, this.now()); done++; }
        });
      }
      this.lastError = undefined;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : '向量回填失败';
    } finally {
      this.backfilling = false;
    }
    return done;
  }

  /** 同步混合召回：本地向量立即可用；远端向量已预热的部分在独立空间融合打分，绝不跨维度混算。 */
  search(query: string, limit = 4, now = this.now()): Array<Memory & { score: number }> {
    this.ensureLocalBackfill();
    const clean = query.trim().slice(0, 400);
    if (!clean) return [];
    const active = this.store.allActiveMemories(6_000);
    if (!active.length) return [];
    const localVectors = this.store.readMemoryVectors(LOCAL_MODEL);
    const localQuery = localVector(clean);
    const remoteModel = this.client.isRemote ? this.client.activeModel : undefined;
    const remoteVectors = remoteModel ? this.store.readMemoryVectors(remoteModel) : undefined;
    const remoteQuery = remoteModel ? this.queryCache.get(`${remoteModel}|${clean}`) : undefined;

    const scored = active.map((memory) => {
      const lexical = scoreMemory(memory, clean, now);
      const localVec = localVectors.get(memory.id) ?? localVector(`${memory.body} ${memory.tags.join(' ')}`);
      const localSim = Math.max(0, cosine(localQuery, localVec));
      let vectorSim = localSim;
      if (remoteQuery && remoteVectors) {
        const rv = remoteVectors.get(memory.id);
        if (rv) vectorSim = localSim * 0.25 + Math.max(0, cosine(remoteQuery, rv)) * 0.75;
      }
      const score = lexical * 0.45 + vectorSim * (0.35 + memory.importance * 0.3);
      return { ...memory, score };
    }).filter((memory) => memory.score > 0.012)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, limit));

    if (this.client.isRemote && remoteModel && clean.length >= 2 && !remoteQuery) void this.warmQuery(remoteModel, clean);
    return scored;
  }

  private async warmQuery(model: string, query: string): Promise<void> {
    const key = `${model}|${query}`;
    if (this.queryCache.has(key)) return;
    try {
      const [vector] = await this.client.embed([query]);
      if (vector && model === this.client.activeModel) {
        this.queryCache.set(key, vector);
        if (this.queryCache.size > 64) this.queryCache.delete(this.queryCache.keys().next().value!);
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : '查询向量计算失败';
    }
  }
}
