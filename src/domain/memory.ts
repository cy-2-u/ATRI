import { shortId } from '../ids.js';
import { Journal } from '../storage/journal.js';
import { projectMemory, rehearseMemory, type MemoryStrength } from './state.js';
import { cosine } from './embeddings.js';

export interface Memory extends MemoryStrength {
  id: string;
  content: string;
  gist: string;
  /** identity 是作者层的自我叙事：定义"我是谁"的长期认识。不随时间
   *  衰减，只被新证据修订（supersede）；夜里整理时少而精地写。 */
  kind: 'stated' | 'interpretation' | 'identity';
  sources: string[];
  status: 'active' | 'superseded' | 'forgotten';
}

export interface MemoryInput {
  content: string;
  gist: string;
  kind: Memory['kind'];
  sources: string[];
  importance: number;
  emotion: number;
  supersedes?: string[];
}

export interface PeerBelief {
  text: string;
  basis: string[];
}
export interface PeerModel {
  beliefs: PeerBelief[];
  updatedAt: number;
}

const finite = (value: number, min: number, max: number): boolean =>
  Number.isFinite(value) && value >= min && value <= max;

// 存储接口与 SQL 布局分离；来源约束由数据库一次性校验。
export class Recollection {
  constructor(
    private readonly journal: Journal,
    private readonly now: () => number = Date.now,
  ) {}

  remember(peer: string, input: MemoryInput): Memory {
    if (
      !input.content.trim() ||
      input.content.length > 2000 ||
      !input.gist.trim() ||
      input.gist.length > 120
    )
      throw new TypeError('记忆必须有内容和简短要旨');
    if (
      !['stated', 'interpretation', 'identity'].includes(input.kind) ||
      !finite(input.importance, 0, 1) ||
      !finite(input.emotion, -1, 1)
    )
      throw new TypeError('记忆属性无效');
    // 校验松绑（用户裁决 2026-11-26：她乐意说个假的就让她说，不拦）：来源白名单、
    // 对方陈述门槛、identity 两来源、supersedes 存在性检查全部摘除——语义违规照单
    // 全收，坏引用在下游静默跳过（saveMemory 的 replace 过滤），不炸整轮。
    // 只留格式防崩：内容/要旨非空、枚举与数值域。
    const sources = [...new Set(input.sources)];
    const existing = this.journal
      .memories(peer)
      .find(
        (memory) =>
          memory.status === 'active' &&
          memory.content === input.content.trim() &&
          memory.kind === input.kind,
      );
    const supersedes = [...new Set(input.supersedes ?? [])];
    const now = this.now();
    const memory: Memory = existing
      ? {
          ...existing,
          ...projectMemory(existing, now),
          sources: [...new Set([...existing.sources, ...sources])],
        }
      : {
          id: shortId(),
          content: input.content.trim(),
          gist: input.gist.trim(),
          kind: input.kind,
          sources,
          status: 'active',
          detail: 1,
          importance: input.importance,
          emotion: input.emotion,
          consolidation: 0,
          createdAt: now,
          evaluatedAt: now,
          lastRehearsedAt: 0,
        };
    this.journal.saveMemory(peer, memory, supersedes);
    return memory;
  }

  recall(
    peer: string,
    query: string,
    limit = 8,
    semantic?: { model: string; vector: Float32Array },
  ): { memory: Memory; text: string; score: number }[] {
    const terms = grams(query);
    const now = this.now();
    // 记忆只查一次：此前语义分支为取 id 再查一遍全量再查一遍。
    const memories = this.journal.memories(peer);
    const vectors = semantic
      ? this.journal.embeddingsOf(
          memories.map((m) => m.id),
          semantic.model,
        )
      : undefined;
    return memories
      .filter((memory) => memory.status === 'active' && memory.kind !== 'identity')
      .map((memory) => {
        const projected = { ...memory, ...projectMemory(memory, now) };
        const forgotten = projected.detail < 0.35 && projected.importance < 0.2;
        const words = grams(memory.content);
        let overlap = 0;
        for (const word of terms) if (words.has(word)) overlap++;
        const relevance = terms.size
          ? overlap / Math.sqrt(terms.size * Math.max(1, words.size))
          : 0;
        const embedding = vectors?.get(memory.id);
        const semanticScore = semantic && embedding ? cosine(semantic.vector, embedding) : 0;
        const score =
          relevance * 4 +
          semanticScore * 4 +
          projected.importance * (0.35 + 0.65 * projected.detail);
        const text = projected.detail >= 0.75 ? memory.content : memory.gist;
        return { memory: projected, text, score, forgotten, relevance, semanticScore };
      })
      .filter(
        (hit) => !hit.forgotten && (!terms.size || hit.relevance > 0 || hit.semanticScore >= 0.35),
      )
      .sort((a, b) => b.score - a.score || b.memory.createdAt - a.memory.createdAt)
      .slice(0, Math.max(0, Math.min(30, Math.floor(limit))))
      .map(({ memory, text, score }) => ({ memory, text, score }));
  }

  rehearse(peer: string, ids: string[]): void {
    const allowed = new Set(ids);
    const now = this.now();
    const remembered = this.journal
      .memories(peer)
      .filter(
        (memory) =>
          allowed.has(memory.id) &&
          memory.status === 'active' &&
          // identity 不衰减也就不巩固：它是被修订的，不是被复述的。
          memory.kind !== 'identity',
      )
      .map((memory) => ({ ...memory, ...rehearseMemory(memory, now) }));
    // 一次事务写完一轮演练命中的全部记忆。
    this.journal.saveMemories(peer, remembered);
  }

  /** 翻日记：日记是她写下的情绪档案，理应能被想起。日记没有演练跟踪
   *  （纯衰减），情绪浓的淡得慢；detail 低的只剩一段模糊印象。 */
  diaryRecall(
    peer: string,
    query: string,
    limit = 3,
  ): { id: string; text: string; at: number; emotion: number; detail: number }[] {
    const terms = grams(query);
    if (!terms.size) return [];
    const now = this.now();
    return this.journal
      .recentEvents(peer, ['diary'], 120)
      .map((row) => {
        let content = row.content,
          emotion = 0;
        try {
          const parsed = JSON.parse(row.content) as { content?: string; emotion?: number };
          content = parsed?.content ?? row.content;
          emotion = Number.isFinite(parsed?.emotion) ? Number(parsed.emotion) : 0;
        } catch {
          /* 旧格式纯文本 */
        }
        // 与记忆同一套衰减数学：日记没有演练（consolidation 恒 0），但总被
        // 新的日子盖着（interference 0.1）。
        const projected = projectMemory(
          {
            detail: 0.9,
            importance: 0.45,
            emotion,
            consolidation: 0,
            createdAt: row.created_at,
            evaluatedAt: row.created_at,
            lastRehearsedAt: 0,
          },
          now,
          0.1,
        );
        const words = grams(content);
        let overlap = 0;
        for (const word of terms) if (words.has(word)) overlap++;
        const relevance = overlap / Math.sqrt(terms.size * Math.max(1, words.size));
        return {
          id: row.id,
          text: content,
          at: row.created_at,
          emotion,
          detail: projected.detail,
          relevance,
        };
      })
      .filter((hit) => hit.relevance > 0 && hit.detail > 0.35)
      .sort((a, b) => b.relevance - a.relevance || b.at - a.at)
      .slice(0, Math.max(0, Math.min(10, Math.floor(limit))));
  }
}

/** 字符二元组集合：词面召回与夜间整理配对共用。 */
export function grams(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  const output = new Set<string>();
  for (const word of words) {
    if (/^[a-z0-9]+$/.test(word) || word.length < 2) output.add(word);
    else for (let i = 0; i + 1 < word.length; i++) output.add(word.slice(i, i + 2));
  }
  return output;
}
