import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import type { Store } from '../db/store.js';
import { sniffMediaMime, isVisionMime } from '../external/wechat/media.js';

/** 表情目录：内置素材 + 自定义/她自制的表情（存 kernel_settings 与 data/custom）。
 *  表达代号（code）是给模型看的短语义名（如「委屈」「哄我」），slug 是内部稳定主键
 *  （历史气泡、停用名单、文件路径都用它，改代号零迁移）。
 *  启用预算 32 个进稳定前缀；自定义/自制最多占 16 个，满了优先停内置腾位（只停目录不删文件）。 */
export const MAX_ENABLED_STICKERS = 32;
export const MAX_CUSTOM_ENABLED = 16;
const MAX_CATALOG_CHARS = 12_000;

export interface Sticker {
  slug: string;
  /** 给模型看的短代号：中文短语（内置为 2–3 字）；未设时回退 slug（兼容旧自定义数据）。 */
  code?: string;
  /** 场景分组名（仅内置目录用于稳定前缀分区）。 */
  scene?: string;
  description: string;
  tags: string[];
  /** 适配的情绪 kind（用于动态心情推荐，不参与稳定前缀渲染）。 */
  moods?: string[];
  file: string;
}

export const stickerCode = (item: Pick<Sticker, 'code' | 'slug'>): string =>
  (item.code ?? '').trim() || item.slug;

const SCENE_ORDER = [
  '撒娇贴贴',
  '想念要哄',
  '委屈示弱',
  '生气闹别扭',
  '认错捧场',
  '开心得意',
  '吐槽摸鱼',
];

/** 解析查询时按这些分隔符拆多词（模型常写「委屈，想哭」或「委屈/撒娇」）。 */
function splitQuery(raw: string): string[] {
  return raw
    .toLowerCase()
    .split(/[\s,，、;；/|+]+/)
    .map((s) => s.replace(/[啊呀呢吧嘛啦哦~～！!。.？?]+$/g, '').trim())
    .filter((s) => s.length > 0);
}

function deriveCode(description: string, fallbackSlug: string): string {
  const phrase = description
    .trim()
    .replace(/[，。！？,!?（(].*$/g, '')
    .split(/[地的着了在]/)[0]!;
  return phrase.slice(0, 4) || fallbackSlug;
}

function hanBigrams(s: string): Set<string> {
  const clean = s.toLowerCase().replace(/[^\p{Script=Han}a-z0-9]/gu, '');
  const out = new Set<string>();
  if (/^[a-z0-9]+$/.test(clean) || clean.length < 2) {
    if (clean) out.add(clean);
    return out;
  }
  for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2));
  return out;
}

export class Stickers {
  private builtins?: Sticker[];
  constructor(
    readonly root: string,
    readonly dataDir: string,
    private readonly journal: Store,
  ) {}
  private catalog(): Sticker[] {
    this.builtins ??= JSON.parse(
      readFileSync(join(this.root, 'assets', 'stickers', 'catalog.json'), 'utf8'),
    ) as Sticker[];
    return this.builtins;
  }
  list(includeDisabled = false): (Sticker & { disabled: boolean })[] {
    const rawDisabled = this.journal.setting<unknown>('stickers:disabled', []);
    const disabled = new Set(Array.isArray(rawDisabled) ? rawDisabled : []);
    const rawCustom = this.journal.setting<unknown>('stickers:custom', []);
    const custom = (Array.isArray(rawCustom) ? rawCustom : []).filter(
      (s): s is Sticker =>
        Boolean(s) &&
        typeof s === 'object' &&
        typeof s.slug === 'string' &&
        /^[a-z0-9_-]{1,40}$/.test(s.slug) &&
        typeof s.file === 'string' &&
        s.file.startsWith('custom/') &&
        typeof s.description === 'string',
    );
    return [...this.catalog(), ...custom]
      .map((s) => ({
        ...s,
        tags: Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === 'string') : [],
        code:
          (typeof s.code === 'string' ? s.code.trim() : '') || deriveCode(s.description, s.slug),
        disabled: disabled.has(s.slug),
      }))
      .filter((s) => includeDisabled || !s.disabled);
  }

  /** 稳定前缀里的静态目录：按场景分组（固定顺序、不随机、不看心情），保证字节恒定吃满缓存。
   *  只给中文代号，不把 cat002/meme_xxx 这种机器串塞给模型去背。 */
  catalogPrompt(): string {
    const list = this.list();
    if (!list.length) return '';
    const lines: string[] = [
      '你的表情包（想用就在正文对应那句话后面直接写 [表情：代号]，或调 send_sticker 传代号；写场景/情绪词也能匹配到）：',
      '挑法：先看当下是什么场合（想撒娇、委屈、赌气、道个歉、捧场、得意、吐槽），再从对应组里挑最贴那句画面的代号。一句最多一个表情，没合适的就不发，别硬凑。',
    ];
    const groups = new Map<string, string[]>();
    for (const item of list) {
      const g = item.scene && item.file.startsWith('memes/') ? item.scene : '她自己的收藏';
      const arr = groups.get(g) ?? [];
      arr.push(`${stickerCode(item)}（${item.description.slice(0, 34)}）`);
      groups.set(g, arr);
    }
    const orderedKeys = [
      ...SCENE_ORDER.filter((k) => groups.has(k)),
      ...[...groups.keys()].filter((k) => !SCENE_ORDER.includes(k)),
    ];
    for (const k of orderedKeys) {
      lines.push(`【${k}】${groups.get(k)!.join('；')}`);
    }
    return lines.join('\n');
  }

  /** 动态资料区的心情小贴士：此刻主情绪最搭的几个代号（放 user 资料不进稳定前缀）。 */
  moodHints(moodKind?: string, limit = 5): string[] {
    if (!moodKind) return [];
    return this.list()
      .filter((s) => (s.moods ?? []).includes(moodKind))
      .slice(0, limit)
      .map((s) => `${stickerCode(s)}（${s.description.slice(0, 20)}）`);
  }

  /** 按「中文代号 → slug → 多信号打分（标签精确/部分、中文二元组、画面描述、自定义优先）」解析。
   *  支持模型直接写含义（「委屈想哭」「快点哄我」「得意」）或组合词（「委屈，想哭」）。 */
  resolve(query: string): string | undefined {
    const segments = splitQuery(query);
    if (!segments.length) return undefined;
    const catalog = this.list();
    // 先扫一遍精确代号/slug（含组合词中的某一段精确命中代号），确保写中文代号一击即中。
    const exactMatches = segments
      .map((seg) => ({ seg, exact: this.pickBestExactFirst(catalog, seg) }))
      .filter((x): x is { seg: string; exact: { slug: string; score: number } } =>
        Boolean(x.exact),
      );
    if (exactMatches.length) return exactMatches[0]!.exact.slug;
    let best: { slug: string; score: number } | undefined;
    for (const seg of segments) {
      const hit = this.pickBest(catalog, seg, false);
      if (hit && (!best || hit.score > best.score)) best = hit;
    }
    return best && best.score >= 26 ? best.slug : undefined;
  }

  /** 结果按代号返回（给工具回执/界面看，模型不需要记 slug）。 */
  codeOf(slug: string): string {
    const item = this.list(true).find((s) => s.slug === slug);
    return item ? stickerCode(item) : slug;
  }

  /** 精确代号/slug 命中：自定义代号优先于内置代号（她自己存的梗不该被同名内置挡住），其余按目录序。 */
  private pickBestExactFirst(
    catalog: (Sticker & { disabled: boolean })[],
    seg: string,
  ): { slug: string; score: number } | undefined {
    const custom = catalog.filter((s) => s.file.startsWith('custom/'));
    const builtins = catalog.filter((s) => !s.file.startsWith('custom/'));
    for (const group of [custom, builtins]) {
      const hit = this.pickBest(group, seg, true);
      if (hit && hit.score >= 100) return hit;
    }
    return undefined;
  }

  private pickBest(
    catalog: (Sticker & { disabled: boolean })[],
    seg: string,
    exactOnly: boolean,
  ): { slug: string; score: number } | undefined {
    const grams = hanBigrams(seg);
    let best: { slug: string; score: number } | undefined;
    for (const item of catalog) {
      const code = stickerCode(item).toLowerCase();
      const slug = item.slug.toLowerCase();
      const isCustom = item.file.startsWith('custom/');
      const tags = (item.tags ?? []).map((t) => t.toLowerCase());
      let score = 0;
      if (code === seg || slug === seg) score = 100;
      else if (exactOnly) {
        // 精确阶段只接受完整相等（或 code 带括号修饰如「委屈（撒娇）」被拆前精确命中）
        continue;
      } else {
        if (seg.length >= 2 && code.includes(seg)) score += 55;
        else if (code.length >= 2 && seg.includes(code)) score += 48;
        if (slug.includes(seg)) score += 35;
        for (const t of tags) {
          if (t === seg) score += 42;
          else if (seg.includes(t) && t.length >= 2) score += 32;
          else if (seg.length >= 2 && t.includes(seg)) score += 22;
        }
        if (seg.length >= 2 && item.description.toLowerCase().includes(seg)) score += 30;
        // 二元组模糊匹配：处理「委屈想哭」→「委屈」、「开心死了」→「开心」这类口语组合
        if (grams.size) {
          let hits = 0;
          for (const g of grams) {
            if (tags.some((t) => t.includes(g)) || code.includes(g)) hits++;
            else if (item.description.toLowerCase().includes(g)) hits += 0.5;
          }
          score += Math.min(40, (hits / grams.size) * 36);
        }
      }
      // 同分时她自己的表情优先（个人化权重只在分数接近时体现，不破坏精确代号命中）
      if (isCustom && score >= 26) score += 6;
      if (score > (best?.score ?? 0)) best = { slug: item.slug, score };
    }
    return best;
  }

  private resolveFile(file: string): { base: string; path: string } {
    const base = file.startsWith('custom/')
      ? join(this.dataDir, 'custom')
      : join(this.root, 'assets', 'stickers');
    const path = resolve(base, file.startsWith('custom/') ? file.slice('custom/'.length) : file);
    if (path === resolve(base) || !path.startsWith(resolve(base) + sep))
      throw new Error('表情路径无效');
    return { base, path };
  }
  bytes(slug: string): Buffer {
    const item = this.list(true).find((s) => s.slug === slug);
    if (!item) throw new Error('表情不存在');
    const { path } = this.resolveFile(item.file);
    const bytes = readFileSync(path);
    if (bytes.length > 5 * 1024 * 1024) throw new Error('表情文件过大');
    return bytes;
  }
  add(input: {
    slug: string;
    code?: string;
    description: string;
    tags: string[];
    base64: string;
  }): { slug: string; code: string; duplicate: boolean; autoDisabled: string[] } {
    if (!input || typeof input !== 'object') throw new TypeError('参数无效');
    if (typeof input.slug !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(input.slug))
      throw new TypeError('表情 slug 无效（仅限 1–40 位小写字母、数字、_、-）');
    if (typeof input.description !== 'string' || !input.description.trim())
      throw new TypeError('请填写不超过 200 字的表情含义');
    if (input.description.length > 200) throw new TypeError('请填写不超过 200 字的表情含义');
    if (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== 'string'))
      throw new TypeError('tags 必须是字符串数组');
    if (input.code !== undefined && typeof input.code !== 'string')
      throw new TypeError('code 必须是字符串');
    if (typeof input.base64 !== 'string' || !input.base64.trim())
      throw new TypeError('缺少图片内容');
    const bytes = Buffer.from(input.base64, 'base64');
    const mime = sniffMediaMime(bytes);
    if (!bytes.length || bytes.length > 3 * 1024 * 1024 || !isVisionMime(mime))
      throw new TypeError('支持 3 MB 以内的 PNG、JPEG、GIF、WebP');
    if (this.list(true).some((s) => s.slug === input.slug))
      throw new TypeError('表情 slug 无效或已经存在');

    const hash = createHash('sha256').update(bytes).digest('hex');
    const rawExisting = this.journal.setting<unknown>('stickers:custom', []);
    const existing: Sticker[] = Array.isArray(rawExisting)
      ? rawExisting.filter(
          (s): s is Sticker => Boolean(s) && typeof s === 'object' && typeof s.slug === 'string',
        )
      : [];
    for (const item of existing) {
      try {
        const old = readFileSync(this.resolveFile(item.file).path);
        if (createHash('sha256').update(old).digest('hex') === hash) {
          if (this.list().some((s) => s.slug === item.slug))
            return {
              slug: item.slug,
              code: stickerCode(item),
              duplicate: true,
              autoDisabled: [],
            };
          const autoDisabled: string[] = [];
          this.makeRoom(autoDisabled);
          this.journal.setSetting(
            'stickers:disabled',
            this.journal.setting<string[]>('stickers:disabled', []).filter((s) => s !== item.slug),
          );
          return {
            slug: item.slug,
            code: stickerCode(item),
            duplicate: true,
            autoDisabled,
          };
        }
      } catch {
        // 孤儿记录跳过
      }
    }

    const autoDisabled: string[] = [];
    this.makeRoom(autoDisabled);

    // 自定义表情的中文代号：默认取说明前几个字（去掉画面动词修饰，简短好记），保证与已有代号不重名。
    const rawCode = (input.code ?? '').trim().slice(0, 12);
    const baseCode = rawCode || deriveCode(input.description, input.slug);
    const usedCodes = new Set(this.list(true).map((s) => stickerCode(s).toLowerCase()));
    let code = baseCode;
    for (let n = 2; usedCodes.has(code.toLowerCase()); n++) code = `${baseCode}${n}`;

    const file = `custom/${randomUUID()}.${mime!.split('/')[1]}`;
    mkdirSync(join(this.dataDir, 'custom'), { recursive: true });
    writeFileSync(join(this.dataDir, file), bytes);
    existing.push({
      slug: input.slug,
      code,
      description: input.description.trim(),
      tags: input.tags
        .slice(0, 8)
        .map((tag) => tag.trim().slice(0, 40))
        .filter(Boolean),
      file,
    });
    this.journal.setSetting('stickers:custom', existing);
    if (this.catalogPrompt().length > MAX_CATALOG_CHARS) {
      this.journal.setSetting('stickers:disabled', [
        ...this.journal.setting<string[]>('stickers:disabled', []),
        input.slug,
      ]);
    }
    return { slug: input.slug, code, duplicate: false, autoDisabled };
  }
  disable(slug: string) {
    if (!this.list(true).some((s) => s.slug === slug)) throw new TypeError('表情不存在');
    this.journal.setSetting('stickers:disabled', [
      ...new Set([...this.journal.setting<string[]>('stickers:disabled', []), slug]),
    ]);
  }
  remove(slug: string) {
    const custom = this.journal.setting<Sticker[]>('stickers:custom', []);
    const item = custom.find((s) => s.slug === slug);
    if (!item) throw new TypeError('内置表情不能删除，只能停用');
    this.journal.setSetting(
      'stickers:custom',
      custom.filter((s) => s.slug !== slug),
    );
    this.journal.setSetting(
      'stickers:disabled',
      this.journal.setting<string[]>('stickers:disabled', []).filter((s) => s !== slug),
    );
    try {
      rmSync(this.resolveFile(item.file).path, { force: true });
    } catch {
      // 文件已不在：settings 才是权威。
    }
  }
  private makeRoom(autoDisabled: string[]): void {
    const disableOne = (target: string) => {
      autoDisabled.push(target);
      this.journal.setSetting('stickers:disabled', [
        ...this.journal.setting<string[]>('stickers:disabled', []),
        target,
      ]);
    };
    const enabledCustom = () => this.list().filter((s) => s.file.startsWith('custom/'));
    while (enabledCustom().length >= MAX_CUSTOM_ENABLED) {
      const victim = enabledCustom()[0];
      if (!victim) break;
      disableOne(victim.slug);
    }
    while (this.list().length >= MAX_ENABLED_STICKERS) {
      const all = this.list();
      const victim = all.find((s) => !s.file.startsWith('custom/')) ?? all[0];
      if (!victim) break;
      disableOne(victim.slug);
    }
  }

  enable(slug: string) {
    const item = this.list(true).find((s) => s.slug === slug);
    if (!item) throw new TypeError('表情不存在');
    if (!item.disabled) return;
    if (
      item.file.startsWith('custom/') &&
      this.list().filter((s) => s.file.startsWith('custom/')).length >= MAX_CUSTOM_ENABLED
    )
      throw new Error(`自定义/自制表情最多同时启用 ${MAX_CUSTOM_ENABLED} 个，请先停用不常用的`);
    if (this.list().length >= MAX_ENABLED_STICKERS)
      throw new Error('启用位已满 32 个，请先停用不常用的素材');
    this.journal.setSetting(
      'stickers:disabled',
      this.journal.setting<string[]>('stickers:disabled', []).filter((s) => s !== slug),
    );
  }
}
