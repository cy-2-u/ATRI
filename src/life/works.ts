import { statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import type { Store } from '../db/store.js';

/** 沙箱作品索引：draw_image 落盘自动登记，也可由 keep_work 主动收藏/改写说明。
 *  数据存 kernel_settings（随数据库快照与全部备份/迁移自动走），不新增表、不引依赖。
 *  图片文件仍在 sandbox/ 里，发送时照常经 sandbox.readFile 读取与校验。 */

export interface WorkItem {
  /** 沙箱内正斜杠相对路径，如 pictures/xxx.png */
  path: string;
  /** 她写的一句话说明：画的是什么 / 这个文件是干嘛的 */
  desc: string;
  tags: string[];
  at: number;
  kind: 'image' | 'file';
}

const KEY = 'works:index';
const MAX_ITEMS = 300;
/** 单次相关作品扫描读取上限（纯内存 JSON，无磁盘遍历）。 */
const norm = (p: string) => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

export function isImagePath(p: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(p);
}

export class WorkIndex {
  constructor(private readonly store: Store) {}

  list(): WorkItem[] {
    const raw = this.store.setting<WorkItem[]>(KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (w): w is WorkItem => Boolean(w) && typeof w.path === 'string' && typeof w.desc === 'string',
    );
  }

  /** 登记或更新作品；路径归一化并按 path 去重。返回写入后的相对路径。 */
  upsert(path: string, desc: string, tags: string[], at: number): WorkItem {
    const rel = norm(path);
    if (!rel || rel === '.' || rel.split('/').includes('..')) throw new TypeError('作品路径无效');
    const item: WorkItem = {
      path: rel,
      desc: (desc.trim() || rel.split('/').pop() || rel).slice(0, 120),
      tags: [...new Set(tags.map((t) => t.trim().slice(0, 30)).filter(Boolean))].slice(0, 8),
      at,
      kind: isImagePath(rel) ? 'image' : 'file',
    };
    const next = [...this.list().filter((w) => w.path !== rel), item].slice(-MAX_ITEMS);
    this.store.setSetting(KEY, next);
    return item;
  }

  /** 删除文件（或目录前缀）后同步清理索引，避免推荐了已不存在的作品。 */
  removeUnder(path: string): number {
    const rel = norm(path).replace(/\/+$/, '');
    if (!rel) return 0;
    const before = this.list();
    const rest = before.filter((w) => w.path !== rel && !w.path.startsWith(rel + '/'));
    if (rest.length !== before.length) this.store.setSetting(KEY, rest);
    return before.length - rest.length;
  }

  /** 校验作品仍在磁盘上（sandbox root 直接查 fs，绕过镜像未启动限制），顺手把确认失效的项从全量名册剔除。
   *  注意 items 往往只是 search 命中的子集：绝不能用子集的存活项覆盖全量名册。 */
  alive(worksRoot: string, items: WorkItem[]): WorkItem[] {
    const rootAbs = resolve(worksRoot);
    const kept: WorkItem[] = [];
    const deadPaths = new Set<string>();
    for (const w of items) {
      if (!w || typeof w.path !== 'string' || !w.path) continue;
      const abs = resolve(rootAbs, w.path);
      const inside = abs !== rootAbs && abs.startsWith(rootAbs + sep);
      let ok = false;
      if (inside) {
        try {
          const st = statSync(abs);
          // 与写入时的相对路径保持一致（防止外部改名留下错误条目）
          ok = st.isFile() && norm(relative(rootAbs, abs)) === w.path;
        } catch {
          ok = false;
        }
      }
      if (ok) kept.push(w);
      else deadPaths.add(w.path);
    }
    if (deadPaths.size) {
      const all = this.list();
      const rest = all.filter((w) => !deadPaths.has(w.path));
      if (rest.length !== all.length) this.store.setSetting(KEY, rest);
    }
    return kept;
  }

  /** 按关键词/标签/路径打分召回：命中词越多越靠前；空 query 返回最近的作品。 */
  search(query: string, limit = 8): WorkItem[] {
    const all = this.list();
    const terms = expandTerms(query);
    if (!terms.length)
      return [...all].sort((a, b) => b.at - a.at || a.path.localeCompare(b.path)).slice(0, limit);
    return all
      .map((w) => ({ w, score: scoreWork(w, terms) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.w.at - a.w.at)
      .slice(0, limit)
      .map((x) => x.w);
  }
}

const STOP_WORDS = new Set([
  '的',
  '了',
  '我',
  '你',
  '他',
  '她',
  '想',
  '要',
  '看',
  '画',
  '张',
  '一',
  '个',
  '那',
  '这',
  '把',
  '给',
  '之前',
  '以前',
  '上次',
  '还有',
  '一下',
  '帮我',
  '能不能',
  '图片',
  '图',
  '作品',
  '表情包',
]);

/** 中英混合查询拆词：拉丁/数字按词，中文提取整段与 2–4 字滑窗，兼顾精确短语与泛匹配。 */
export function expandTerms(query: string): string[] {
  const out = new Set<string>();
  const s = query.toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_-]{2,}/g)) {
    if (!STOP_WORDS.has(m[0])) out.add(m[0]);
  }
  for (const seg of s.match(/[一-鿿]+/g) ?? []) {
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        const gram = seg.slice(i, i + n);
        if (!/^[的了我想你他她是要看把给图张个那这一画]+$/.test(gram)) out.add(gram);
      }
    }
  }
  return [...out].slice(0, 60);
}

function scoreWork(w: WorkItem, terms: string[]): number {
  const desc = w.desc.toLowerCase();
  const path = w.path.toLowerCase();
  const tags = w.tags.map((t) => t.toLowerCase());
  let score = 0;
  for (const t of terms) {
    if (STOP_WORDS.has(t)) continue;
    const weight = Math.min(4, t.length - 1);
    if (path.includes(t)) score += weight * 1.2;
    if (desc.includes(t)) score += weight * 2;
    if (tags.some((tag) => tag.includes(t))) score += weight * 3;
  }
  return score;
}
