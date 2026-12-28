import {
  existsSync,
  mkdirSync,
  writeFileSync,
  statSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { shortId } from '../util.js';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Sandbox } from '../external/sandbox.js';
import { sniffMediaMime } from '../external/wechat/media.js';

/** 朋友圈（她口里的「墙」）：只有他们俩，登录才看得到。她 publish、他直接
 *  发；两个人都能点赞、评论。图片从工作目录快照进 wall 目录（她删了原图
 *  墙上的不丢）；图库有上限，满了最老的图过期——像平台清旧图。 */
export type WallWho = 'her' | 'him';
export interface WallComment {
  id: string;
  from: WallWho;
  text: string;
  at: number;
}
export interface WallNote {
  id: string;
  from: WallWho;
  text: string;
  image?: string;
  /** 这张便签带过图，图库满了它作为最老的一张过期了（文件已清，便签留着）。 */
  imageExpired?: boolean;
  at: number;
  likes: WallWho[];
  comments: WallComment[];
}
/** 对方对她（或他）便签的一个反应：点赞或评论，带被反应那张的开头。 */
export interface WallReaction {
  kind: 'like' | 'comment';
  text?: string;
  note: string;
  at: number;
}
interface ReactionRow {
  id: string;
  noteId: string;
  from: WallWho;
  kind: 'like' | 'comment';
  text: string | null;
  at: number;
}
interface NoteRow extends Omit<WallNote, 'likes' | 'comments' | 'image'> {
  image: string | null;
}

const COMMENT_MAX = 300;
/** 图库上限：约一百来张画。满了自己会腾地方（最老的过期），不是闸。 */
const IMAGE_QUOTA = 20 * 1024 * 1024;

export class Wall {
  private readonly imageDir: string;
  private readonly insert: StatementSync;
  private readonly recent: StatementSync;
  private readonly query: StatementSync;
  private readonly unseen: StatementSync;
  private readonly latestHim: StatementSync;
  private readonly byId: StatementSync;
  private readonly latestMineStmt: StatementSync;
  private readonly allReactions: StatementSync;
  private readonly insertReaction: StatementSync;
  private readonly removeLike: StatementSync;
  private readonly hisReactions: StatementSync;
  private readonly getSeen: StatementSync;
  private readonly setSeen: StatementSync;
  private static readonly SEEN_KEY = 'wall:seen';
  private static readonly REACTION_SEEN_KEY = 'wall:reactions-seen';
  private static readonly HIS_SEEN_KEY = 'wall:his-seen';

  constructor(
    private readonly sql: DatabaseSync,
    dataDir: string,
    private readonly now: () => number = Date.now,
    private readonly imageQuota: number = IMAGE_QUOTA,
  ) {
    this.imageDir = join(dataDir, 'wall');
    mkdirSync(this.imageDir, { recursive: true });
    this.insert = sql.prepare(
      'INSERT INTO kernel_wall(id,author,text,image,created_at) VALUES(?,?,?,?,?)',
    );
    this.recent = sql.prepare(
      'SELECT id,author AS "from",text,image,created_at AS at FROM kernel_wall ORDER BY created_at DESC, rowid DESC LIMIT 200',
    );
    // 便签的按需翻阅：过滤与限量下推到 SQL——read_wall 每次调用只付
    // 它翻的那几条，墙再热也不拖累别处的查询。from 不带 = 双方都要。
    this.query = sql.prepare(
      `SELECT id,author AS "from",text,image,created_at AS at
       FROM kernel_wall
       WHERE created_at >= ? AND (? IS NULL OR author = ?)
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    );
    this.unseen = sql.prepare(
      "SELECT COUNT(*) AS n FROM kernel_wall WHERE author = 'him' AND created_at > ?",
    );
    this.latestHim = sql.prepare(
      // rowid DESC 破同毫秒平局：CI 机器快，两张 his 落同一 ms 时无此则 latest 摇摆
      "SELECT created_at AS at, text FROM kernel_wall WHERE author = 'him' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    );
    this.byId = sql.prepare(
      'SELECT id,author AS "from",text,image,created_at AS at FROM kernel_wall WHERE id = ?',
    );
    this.latestMineStmt = sql.prepare(
      // rowid DESC 破同毫秒平局：与 latestHim 同一竞速教训。
      "SELECT created_at AS at FROM kernel_wall WHERE author = 'her' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    );
    // 反应表很小（两个人的朋友圈）：整张读出来在内存里按便签归堆，比按 id 逐张查省事。
    this.allReactions = sql.prepare(
      'SELECT id,note_id AS noteId,author AS "from",kind,text,created_at AS at FROM kernel_wall_reactions ORDER BY created_at, rowid',
    );
    this.insertReaction = sql.prepare(
      'INSERT INTO kernel_wall_reactions(id,note_id,author,kind,text,created_at) VALUES(?,?,?,?,?,?)',
    );
    this.removeLike = sql.prepare(
      "DELETE FROM kernel_wall_reactions WHERE note_id=? AND author=? AND kind='like'",
    );
    this.hisReactions = sql.prepare(
      `SELECT r.kind, r.text, substr(w.text, 1, 20) AS note, r.created_at AS at
       FROM kernel_wall_reactions r JOIN kernel_wall w ON w.id = r.note_id
       WHERE w.author = ? AND r.author = ? AND r.created_at > ?
       ORDER BY r.created_at, r.rowid LIMIT 10`,
    );
    // 她上次"凑近看墙"的时刻（kernel_settings）：提示牌与 read_wall 共用。
    this.getSeen = sql.prepare('SELECT value FROM kernel_settings WHERE key = ?');
    this.setSeen = sql.prepare(
      'INSERT INTO kernel_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    );
  }

  /** 图库放不下新图时让最老的图过期：文件清掉、便签留着（翻到时标「图片已
   *  过期」，原图她的工作目录里还有）。此前是满了就拒绝新图，还叫她「先清理
   *  旧画」——可她没有任何办法清墙上的图，画到一百来张就永远发不出带图的
   *  朋友圈了。文件名以时间的 36 进制开头，按名字排即从旧到新。 */
  private makeRoom(incoming: number): void {
    const files = readdirSync(this.imageDir).sort();
    let used = this.imageDirBytes();
    while (used + incoming > this.imageQuota && files.length) {
      const file = join(this.imageDir, files.shift()!);
      try {
        used -= statSync(file).size;
      } catch {
        /* 刚被并发的另一次发布清掉 */
      }
      rmSync(file, { force: true });
    }
  }

  private imageDirBytes(): number {
    let total = 0;
    for (const name of readdirSync(this.imageDir)) {
      try {
        total += statSync(join(this.imageDir, name)).size;
      } catch {
        /* 竞态删除跳过 */
      }
    }
    return total;
  }

  /** 把反应按便签归到各张名下：赞是名单，评论按时间排。文件已经不在的图
   *  （过期清掉的）如实标出来，不端着一个破图。 */
  private decorate(rows: NoteRow[], reactions: ReactionRow[]): WallNote[] {
    return rows.map((row) => {
      const expired = Boolean(row.image) && !existsSync(join(this.imageDir, row.image!));
      return {
        id: row.id,
        from: row.from,
        text: row.text || '',
        at: row.at,
        ...(row.image && !expired ? { image: row.image } : {}),
        ...(expired ? { imageExpired: true } : {}),
        likes: reactions
          .filter((item) => item.noteId === row.id && item.kind === 'like')
          .map((item) => item.from),
        comments: reactions
          .filter((item) => item.noteId === row.id && item.kind === 'comment')
          .map((item) => ({ id: item.id, from: item.from, text: item.text ?? '', at: item.at })),
      };
    });
  }

  private reactions(): ReactionRow[] {
    return this.allReactions.all() as unknown as ReactionRow[];
  }

  list(): WallNote[] {
    return this.decorate(this.recent.all() as unknown as NoteRow[], this.reactions());
  }

  /** 按需翻阅（read_wall 的数据面）：作者过滤 + 时间下界 + 限量全在 SQL 里。 */
  notes(options: { from?: WallWho; since?: number; limit?: number }): WallNote[] {
    const from = options.from === 'her' || options.from === 'him' ? options.from : null;
    const since = typeof options.since === 'number' && options.since >= 0 ? options.since : 0;
    const limit =
      typeof options.limit === 'number' && Number.isInteger(options.limit)
        ? Math.min(Math.max(options.limit, 1), 20)
        : 10;
    return this.decorate(
      this.query.all(since, from, from, limit) as unknown as NoteRow[],
      this.reactions(),
    );
  }

  /** 单张便签全量（read_wall {id}）：不存在返回 undefined。 */
  note(id: string): WallNote | undefined {
    if (typeof id !== 'string' || !id) return undefined;
    const row = this.byId.get(id) as unknown as NoteRow | undefined;
    return row ? this.decorate([row], this.reactions())[0] : undefined;
  }

  /** 按完整 id 或唯一短前缀查便签（read_wall {id} 回执里给的是 6 位短编号）。 */
  findByIdOrPrefix(id: string): WallNote | undefined {
    if (typeof id !== 'string' || !id.trim()) return undefined;
    const q = id.trim();
    const exact = this.note(q);
    if (exact) return exact;
    if (q.length < 4 || /[%_]/.test(q)) return undefined;
    const rows = this.sql
      .prepare('SELECT id FROM kernel_wall WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2')
      .all(`${q}%`) as unknown as { id: string }[];
    return rows.length === 1 ? this.note(rows[0]!.id) : undefined;
  }

  /** 他贴的、她还没"凑近看过"的数量与最近一条预览（材料提示牌的数据面）。 */
  unseenByHer(): { count: number; latest?: { text: string; at: number } } {
    const n = (this.unseen.get(this.seenValue(Wall.SEEN_KEY)) as { n: number }).n;
    const latest = this.latestHim.get() as { at: number; text: string } | undefined;
    return {
      count: n,
      latest:
        latest && latest.at > this.seenValue(Wall.SEEN_KEY)
          ? { text: latest.text, at: latest.at }
          : undefined,
    };
  }

  /** 他对她便签的点赞与评论，自她上次看反应之后（兼容旧库：未设反应游标时沿用 wall:seen）。 */
  reactionsForHer(): WallReaction[] {
    // 取两者较小值：未设反应游标时自然等于 wall:seen；只看了他便签（只推 SEEN_KEY）不会误清未看反应；
    // 外部手动重置 wall:seen 回退时反应窗口也同步回退（宁可再看一次，不漏新反应）。
    const since = Math.min(
      this.seenValue(Wall.REACTION_SEEN_KEY, Number.POSITIVE_INFINITY),
      this.seenValue(Wall.SEEN_KEY, 0),
    );
    const rows = this.hisReactions.all('her', 'him', since) as unknown as {
      kind: 'like' | 'comment';
      text: string | null;
      note: string;
      at: number;
    }[];
    return rows.map((row) => ({
      kind: row.kind,
      ...(row.kind === 'comment' ? { text: row.text ?? '' } : {}),
      note: row.note,
      at: row.at,
    }));
  }

  /** 她最近一张便签的贴出时刻：与他的看墙时刻对表，材料里给"被看过"的回执。 */
  latestMine(): { at: number } | undefined {
    return this.latestMineStmt.get() as { at: number } | undefined;
  }

  /** 他上次看墙（登录后任意一次浏览即算）的时刻：作品的"被看过"回执。
   *  管理页每 4 秒轮询一次，空闲时没有新便签就不必每 4 秒写一次库：
   *  一分钟内且她没贴新东西时沿用上一次指针；有新便签或间隔够了立刻更新。 */
  markHisView(): void {
    const now = this.now();
    const last = this.hisSeenAt();
    const latest = this.latestMine()?.at ?? 0;
    if (last && now >= last && now - last < 60_000 && latest <= last) return;
    this.setSeen.run(Wall.HIS_SEEN_KEY, JSON.stringify(now));
  }
  hisSeenAt(): number {
    return this.seenValue(Wall.HIS_SEEN_KEY);
  }

  /** 墙图快照进沙箱（read_wall {id} 看图用）：图在 wall 目录，读字节即可。 */
  imageBytes(name: string): Uint8Array | undefined {
    const file = this.imageFile(name);
    return file ? readFileSync(file) : undefined;
  }

  /** 推进已看游标：notes=他新贴的便签已看，reactions=他对她便签的新反应已看（read_wall 按实际查看范围调用）。 */
  markSeen(opts: { notes?: boolean; reactions?: boolean } = {}): void {
    const markNotes = opts.notes ?? true;
    const markReactions = opts.reactions ?? true;
    const now = JSON.stringify(this.now());
    if (markNotes) this.setSeen.run(Wall.SEEN_KEY, now);
    if (markReactions) this.setSeen.run(Wall.REACTION_SEEN_KEY, now);
  }

  /** 指针值统一解析：缺/坏 JSON/非有限数归零，兼容旧测试写入的裸数字字符串。 */
  private seenValue(key: string, fallback = 0): number {
    const row = this.getSeen.get(key) as { value: string } | undefined;
    if (!row) return fallback;
    try {
      const parsed: unknown = JSON.parse(row.value);
      const at = typeof parsed === 'string' && parsed.trim() !== '' ? Number(parsed) : parsed;
      return typeof at === 'number' && Number.isFinite(at) && at >= 0 ? at : 0;
    } catch {
      return 0;
    }
  }

  /** 点赞或取消（同一张同一个人只留一个赞）。给自己的便签点赞是另一回事，不收。 */
  like(id: string, who: WallWho, on = true): WallNote {
    const note = this.note(id);
    if (!note) throw new TypeError('墙上没有这张便签');
    if (note.from === who) throw new TypeError('这是你自己贴的');
    if (on) {
      if (!note.likes.includes(who))
        this.insertReaction.run(shortId(), id, who, 'like', null, this.now());
    } else this.removeLike.run(id, who);
    return this.note(id)!;
  }

  /** 评论一句（自己的便签下也可以补一句话）。 */
  comment(id: string, who: WallWho, text: string): WallNote {
    if (!this.note(id)) throw new TypeError('墙上没有这张便签');
    const body = text.trim().slice(0, COMMENT_MAX);
    if (!body) throw new TypeError('评论不能为空');
    this.insertReaction.run(shortId(), id, who, 'comment', body, this.now());
    return this.note(id)!;
  }

  /** 发一条：图片必须是沙箱里的真实文件或表情包字节，快照进 wall 目录
   *  （随机名防碰撞）。图库放不下就让最老的图过期（文字永远可写）。 */
  async post(
    from: WallWho,
    text: string,
    sandboxPath?: string,
    sandbox?: Sandbox,
    stickerBytes?: Buffer,
  ): Promise<WallNote> {
    const trimmed = text.trim().slice(0, 500);
    if (!trimmed && !sandboxPath && !stickerBytes) throw new TypeError('留言不能全空');
    let image: string | undefined;
    if (sandboxPath) {
      if (!sandbox) throw new TypeError('这个文件发不到朋友圈');
      const file = await sandbox.readFile(sandboxPath, 5 * 1024 * 1024);
      stickerBytes = file.bytes;
    }
    if (stickerBytes) {
      // 魔数嗅探定类型与扩展名：表情包是 jpg/gif/webp，写死 PNG 会把
      // "用表情包回墙"这条路在存储层就堵死。GIF 放行=动画表情上墙能动。
      const mime = sniffMediaMime(stickerBytes);
      const ext = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
      }[mime ?? ''];
      if (!ext) throw new TypeError('只收 PNG、JPEG、GIF、WebP 图片');
      if (stickerBytes.length > this.imageQuota) throw new Error('这张图太大了，朋友圈放不下');
      this.makeRoom(stickerBytes.length);
      image = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.${ext}`;
      writeFileSync(join(this.imageDir, image), stickerBytes);
    }
    const note: WallNote = {
      id: shortId(),
      from,
      text: trimmed,
      likes: [],
      comments: [],
      ...(image ? { image } : {}),
      at: this.now(),
    };
    this.insert.run(note.id, note.from, note.text, note.image ?? null, note.at);
    return note;
  }

  imageFile(name: string): string | undefined {
    // 白名单字符 + 必须真实存在：防路径穿越与任意文件读。扩展名与
    // post 的嗅探落盘一致（png/jpg/gif/webp）。
    if (!/^[\w-]+\.(png|jpg|gif|webp)$/.test(name)) return undefined;
    const target = join(this.imageDir, name);
    try {
      return statSync(target).isFile() ? target : undefined;
    } catch {
      return undefined;
    }
  }
}
