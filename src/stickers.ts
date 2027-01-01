import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Store } from './store.js';
import { isVisionMime, sniffMediaMime } from './body/wechat/media.js';

export interface Sticker { slug: string; code: string; scene?: string; description: string; tags: string[]; file: string }
const ENABLED_MAX = 32;
const CUSTOM_ENABLED_MAX = 16;
const CATALOG_MAX = 12_000;

export class Stickers {
  private builtins?: Sticker[];
  constructor(readonly root: string, readonly dataDir: string, private readonly store: Store) {}

  list(includeDisabled = false): Array<Sticker & { disabled: boolean; custom: boolean }> {
    const disabled = new Set(this.store.setting<string[]>('stickers:disabled', []));
    const custom = this.store.setting<Sticker[]>('stickers:custom', []).filter((item) => item && /^[a-z0-9_-]{1,40}$/.test(item.slug) && /^custom\/[a-f0-9-]{36}\.(png|jpg|jpeg|gif|webp)$/.test(item.file));
    return [...this.catalog(), ...custom].map((item) => ({ ...item, custom: item.file.startsWith('custom/'), disabled: disabled.has(item.slug) })).filter((item) => includeDisabled || !item.disabled);
  }

  catalogPrompt(): string {
    const header = '你可以使用的真实表情目录（只有这里列出的代号能发；没合适的就不发）：';
    const lines: string[] = [];
    let total = header.length + 1;
    for (const item of this.list()) {
      if (!this.hasFile(item)) continue;
      const line = `${item.code}：${item.description.slice(0, 80)}`;
      if (total + line.length + 1 > CATALOG_MAX) break;
      lines.push(line);
      total += line.length + 1;
    }
    return lines.length ? `${header}\n${lines.join('\n')}` : '';
  }

  resolve(raw: string): string | undefined {
    const query = raw.trim().toLowerCase();
    if (!query) return undefined;
    const list = this.list().filter((item) => this.hasFile(item));
    const exact = list.find((item) => item.code.toLowerCase() === query || item.slug.toLowerCase() === query);
    if (exact) return exact.slug;
    const terms = query.split(/[\s,，、;；/|+]+/).filter(Boolean);
    let best: { slug: string; score: number } | undefined;
    for (const item of list) {
      let score = 0;
      for (const term of terms) {
        if (item.code.toLowerCase().includes(term) || term.includes(item.code.toLowerCase())) score += 6;
        if (item.slug.includes(term)) score += 3;
        for (const tag of item.tags) if (tag === term) score += 5; else if (tag.includes(term) || term.includes(tag)) score += 2;
        if (term.length > 1 && item.description.toLowerCase().includes(term)) score += 2;
      }
      if (item.custom) score += 0.2;
      if (!best || score > best.score) best = { slug: item.slug, score };
    }
    return best && best.score >= 3 ? best.slug : undefined;
  }

  codeOf(slug: string): string { return this.list(true).find((item) => item.slug === slug)?.code ?? slug; }

  add(input: { slug: string; code?: string; description: string; tags: string[]; base64: string }): { slug: string; code: string; duplicate: boolean; autoDisabled: string[]; enabled: boolean } {
    if (!/^[a-z0-9_-]{1,40}$/.test(input.slug)) throw new TypeError('表情 slug 仅限 1–40 位小写字母、数字、_、-');
    if (!input.description.trim() || input.description.length > 200) throw new TypeError('请填写不超过 200 字的表情含义');
    if (!Array.isArray(input.tags) || input.tags.some((tag) => typeof tag !== 'string')) throw new TypeError('tags 必须是字符串数组');
    if (this.list(true).some((item) => item.slug === input.slug)) throw new TypeError('表情 slug 已经存在');
    const bytes = Buffer.from(input.base64, 'base64');
    const mime = sniffMediaMime(bytes);
    if (!bytes.length || bytes.length > 3 * 1024 * 1024 || !isVisionMime(mime)) throw new TypeError('支持 3 MB 以内的 PNG、JPEG、GIF、WebP');
    const hash = createHash('sha256').update(bytes).digest('hex');
    for (const item of this.list(true).filter((item) => item.custom)) {
      let same = false;
      try { same = createHash('sha256').update(this.bytes(item.slug)).digest('hex') === hash; }
      catch { continue; } // 仅文件缺失/损坏的孤儿记录不参与去重；启用失败必须如实抛出，不能继续写入重复副本。
      if (!same) continue;
      const snapshot = this.snapshotDisabled();
      try {
        const autoDisabled = item.disabled ? this.makeRoom() : [];
        this.enable(item.slug);
        return { slug: item.slug, code: item.code, duplicate: true, autoDisabled, enabled: true };
      } catch (error) {
        this.restoreDisabled(snapshot);
        throw error;
      }
    }
    const snapshot = this.snapshotDisabled();
    const autoDisabled = this.makeRoom();
    const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[mime!]!;
    const file = `custom/${randomUUID()}.${ext}`;
    const description = input.description.trim();
    const baseCode = (input.code?.trim().slice(0, 12) || description.split(/[，。！？,!?（(]/)[0]!.slice(0, 6) || input.slug);
    let code = baseCode;
    for (let n = 2; this.list(true).some((item) => item.code === code); n++) code = `${baseCode}${n}`;
    const record: Sticker = { slug: input.slug, code, description, tags: input.tags.slice(0, 8).map((tag) => tag.trim().slice(0, 40)).filter(Boolean), file };
    mkdirSync(join(this.dataDir, 'custom'), { recursive: true });
    writeFileSync(join(this.dataDir, file), bytes, { flag: 'wx' });
    try {
      this.store.setSetting('stickers:custom', [...this.store.setting<Sticker[]>('stickers:custom', []), record]);
      this.store.setSetting('stickers:disabled', this.store.setting<string[]>('stickers:disabled', []).filter((slug) => slug !== input.slug));
    } catch (error) {
      rmSync(join(this.dataDir, file), { force: true });
      this.restoreDisabled(snapshot);
      throw error;
    }
    // 与 enable 共用同一套启用标准（数量上限 + 目录长度上限），失败时回滚腾位并保留已存文件为停用状态。
    if (!this.checkEnableAllowed(input.slug)) {
      return { slug: input.slug, code, duplicate: false, autoDisabled, enabled: true };
    }
    this.disable(input.slug);
    this.restoreDisabled(snapshot);
    return { slug: input.slug, code, duplicate: false, autoDisabled: [], enabled: false };
  }

  disable(slug: string): void {
    if (!this.list(true).some((item) => item.slug === slug)) throw new TypeError('表情不存在');
    this.store.setSetting('stickers:disabled', [...new Set([...this.store.setting<string[]>('stickers:disabled', []), slug])]);
  }

  enable(slug: string): void {
    const item = this.list(true).find((item) => item.slug === slug);
    if (!item) throw new TypeError('表情不存在');
    if (!item.disabled) return;
    if (!this.hasFile(item)) throw new TypeError('表情图片文件已不存在，不能启用');
    const reason = this.checkEnableAllowed(slug);
    if (reason) throw new Error(reason);
    this.store.setSetting('stickers:disabled', this.store.setting<string[]>('stickers:disabled', []).filter((slugValue) => slugValue !== slug));
  }

  private checkEnableAllowed(slug: string): string | undefined {
    const enabled = this.list().filter((item) => item.slug !== slug && this.hasFile(item));
    const target = this.list(true).find((item) => item.slug === slug)!;
    if (target.custom && enabled.filter((item) => item.custom).length >= CUSTOM_ENABLED_MAX) return '自定义表情最多同时启用 16 个';
    if (enabled.length >= ENABLED_MAX) return '启用位已满 32 个，请先停用不常用的素材';
    const nextLinesLen = enabled.reduce((sum, item) => sum + item.code.length + item.description.slice(0, 80).length + 2, 0);
    if (nextLinesLen + target.code.length + target.description.slice(0, 80).length + 2 + 40 > CATALOG_MAX) return '启用表情目录长度已达上限，请先停用部分表情';
    return undefined;
  }

  private snapshotDisabled(): string[] {
    return [...this.store.setting<string[]>('stickers:disabled', [])];
  }

  private restoreDisabled(snapshot: readonly string[]): void {
    this.store.setSetting('stickers:disabled', [...snapshot]);
  }

  private hasFile(item: Sticker): boolean {
    try { return statSync(this.filePath(item.file)).isFile(); } catch { return false; }
  }

  remove(slug: string): void {
    const custom = this.store.setting<Sticker[]>('stickers:custom', []);
    const item = custom.find((item) => item.slug === slug);
    if (!item) throw new TypeError('内置表情不能删除，只能停用');
    this.store.setSetting('stickers:custom', custom.filter((item) => item.slug !== slug));
    this.store.setSetting('stickers:disabled', this.store.setting<string[]>('stickers:disabled', []).filter((value) => value !== slug));
    try { rmSync(this.filePath(item.file), { force: true }); } catch { /* 元数据是权威 */ }
  }

  bytes(slug: string): Buffer {
    const item = this.list(true).find((item) => item.slug === slug);
    if (!item) throw new Error('表情不存在');
    const bytes = readFileSync(this.filePath(item.file));
    if (bytes.length > 5 * 1024 * 1024 || !isVisionMime(sniffMediaMime(bytes))) throw new Error('表情文件无效');
    return bytes;
  }

  private catalog(): Sticker[] {
    if (!this.builtins) {
      const raw: unknown = JSON.parse(readFileSync(join(this.root, 'stickers', 'catalog.json'), 'utf8'));
      if (!Array.isArray(raw)) throw new Error('内置表情目录无效');
      this.builtins = raw.filter((item): item is Sticker => Boolean(item) && typeof item.slug === 'string' && typeof item.code === 'string' && typeof item.description === 'string' && typeof item.file === 'string' && Array.isArray(item.tags));
    }
    return this.builtins;
  }

  private filePath(file: string): string {
    const base = file.startsWith('custom/') ? join(this.dataDir, 'custom') : join(this.root, 'stickers');
    const path = resolve(base, file.startsWith('custom/') ? file.slice(7) : file);
    if (!path.startsWith(resolve(base) + sep)) throw new Error('表情路径无效');
    return path;
  }

  private makeRoom(): string[] {
    const autoDisabled: string[] = [];
    const disable = (slug: string) => { autoDisabled.push(slug); this.store.setSetting('stickers:disabled', [...this.store.setting<string[]>('stickers:disabled', []), slug]); };
    while (this.list().filter((item) => item.custom).length >= CUSTOM_ENABLED_MAX) {
      const victim = this.list().find((item) => item.custom);
      if (!victim) break;
      disable(victim.slug);
    }
    while (this.list().length >= ENABLED_MAX) {
      const victim = this.list().find((item) => !item.custom) ?? this.list()[0];
      if (!victim) break;
      disable(victim.slug);
    }
    return autoDisabled;
  }
}


