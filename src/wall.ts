import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import type { Store } from './store.js';
import { sniffMediaMime } from './body/wechat/media.js';

export type WallWho = 'her' | 'him';
export interface WallComment { id: string; from: WallWho; text: string; at: number }
export interface WallNote { id: string; from: WallWho; text: string; image?: string; imageExpired?: boolean; at: number; likes: WallWho[]; comments: WallComment[] }
interface NoteRow { id: string; author: WallWho; text: string; image: string | null; image_expired: number; created_at: number }
const IMAGE_MAX = 5 * 1024 * 1024;

export class Wall {
  readonly imageDir: string;
  constructor(private readonly store: Store, dataDir: string, private readonly now: () => number = Date.now, private readonly imageQuota = 20 * 1024 * 1024) {
    this.imageDir = join(dataDir, 'wall');
    mkdirSync(this.imageDir, { recursive: true });
  }

  list(limit = 200): WallNote[] {
    const rows = this.store.db.prepare('SELECT * FROM wall_notes ORDER BY created_at DESC,rowid DESC LIMIT ?').all(Math.min(200, Math.max(1, Math.floor(limit)))) as unknown as NoteRow[];
    return this.decorate(rows);
  }

  notes(options: { from?: WallWho; limit?: number; since?: number } = {}): WallNote[] {
    const from = options.from === 'her' || options.from === 'him' ? options.from : null;
    const limit = Math.min(20, Math.max(1, Math.floor(options.limit ?? 10)));
    const rows = this.store.db.prepare('SELECT * FROM wall_notes WHERE created_at>=? AND (? IS NULL OR author=?) ORDER BY created_at DESC,rowid DESC LIMIT ?')
      .all(Math.max(0, options.since ?? 0), from, from, limit) as unknown as NoteRow[];
    return this.decorate(rows);
  }

  note(id: string): WallNote | undefined {
    if (!/^[a-f0-9-]{36}$/i.test(id)) return undefined;
    const row = this.store.db.prepare('SELECT * FROM wall_notes WHERE id=?').get(id) as unknown as NoteRow | undefined;
    return row ? this.decorate([row])[0] : undefined;
  }

  findByIdOrPrefix(raw: string): WallNote | undefined {
    const id = raw.trim();
    const exact = this.note(id);
    if (exact || !/^[a-f0-9-]{4,35}$/i.test(id)) return exact;
    const rows = this.store.db.prepare('SELECT id FROM wall_notes WHERE id LIKE ? LIMIT 2').all(`${id}%`) as Array<{ id: string }>;
    return rows.length === 1 ? this.note(rows[0]!.id) : undefined;
  }

  post(from: WallWho, text: string, bytes?: Buffer, operationKey?: string): WallNote {
    const body = text.trim().slice(0, 500);
    if (!body && !bytes) throw new TypeError('留言不能全空');
    if (bytes && bytes.length > IMAGE_MAX) throw new TypeError('图片不能超过 5 MB');
    if (operationKey) {
      const previous = this.store.effect(operationKey);
      if (previous?.status === 'succeeded') {
        const note = this.note(previous.payload);
        if (note) return note;
      }
      if (previous) throw new Error('这次朋友圈操作曾经中断，请核对便签后再决定，未自动重复发布');
      this.store.reserveEffect(operationKey, 'wall:post', '', this.now());
    }
    let image: string | undefined;
    try {
      if (bytes) {
        const mime = sniffMediaMime(bytes);
        const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[mime ?? ''];
        if (!ext) throw new TypeError('只收 PNG、JPEG、GIF、WebP 图片');
        this.makeRoom(bytes.length);
        image = `${randomUUID()}.${ext}`;
        writeFileSync(join(this.imageDir, image), bytes, { flag: 'wx' });
      }
      const id = randomUUID();
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        this.store.db.prepare('INSERT INTO wall_notes(id,author,text,image,created_at) VALUES(?,?,?,?,?)').run(id, from, body, image ?? null, this.now());
        if (operationKey) {
          this.store.db.prepare('UPDATE effect_runs SET payload=? WHERE operation_key=?').run(id, operationKey);
          this.store.finishEffect(operationKey, 'succeeded', '朋友圈便签已发布', this.now());
        }
        this.store.db.exec('COMMIT');
      } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
      return this.note(id)!;
    } catch (error) {
      if (image) { try { unlinkSync(join(this.imageDir, image)); } catch { /* 文件未写入 */ } }
      if (operationKey) this.store.finishEffect(operationKey, 'failed', error instanceof Error ? error.message : '发布失败', this.now());
      throw error;
    }
  }

  like(id: string, who: WallWho, on = true): WallNote {
    const note = this.findByIdOrPrefix(id);
    if (!note) throw new TypeError('墙上没有这张便签');
    if (note.from === who) throw new TypeError('不能给自己的便签点赞');
    if (on) this.store.db.prepare('INSERT INTO wall_likes(note_id,author,created_at) VALUES(?,?,?) ON CONFLICT(note_id,author) DO NOTHING').run(note.id, who, this.now());
    else this.store.db.prepare('DELETE FROM wall_likes WHERE note_id=? AND author=?').run(note.id, who);
    return this.note(note.id)!;
  }

  comment(id: string, who: WallWho, raw: string, operationKey?: string): WallNote {
    const note = this.findByIdOrPrefix(id);
    if (!note) throw new TypeError('墙上没有这张便签');
    const text = raw.trim().slice(0, 300);
    if (!text) throw new TypeError('评论不能为空');
    const commentId = randomUUID();
    if (operationKey) {
      const previous = this.store.effect(operationKey);
      if (previous?.status === 'succeeded') return this.note(note.id)!;
      if (previous) throw new Error('这条评论的处理结果未确认，未自动重复提交');
      this.store.reserveEffect(operationKey, 'wall:comment', note.id, this.now());
    }
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.prepare('INSERT INTO wall_comments(id,note_id,author,text,created_at) VALUES(?,?,?,?,?)').run(commentId, note.id, who, text, this.now());
      if (operationKey) this.store.finishEffect(operationKey, 'succeeded', '评论已发布', this.now());
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      if (operationKey) this.store.finishEffect(operationKey, 'failed', error instanceof Error ? error.message : '评论发布失败', this.now());
      throw error;
    }
    return this.note(note.id)!;
  }

  unseenByHer(): { count: number; latest?: { text: string; at: number } } {
    const seen = this.store.setting('wall:seen', 0);
    const count = (this.store.db.prepare("SELECT COUNT(*) AS n FROM wall_notes WHERE author='him' AND created_at>?").get(seen) as { n: number }).n;
    const latest = this.store.db.prepare("SELECT text,created_at AS at FROM wall_notes WHERE author='him' AND created_at>? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(seen) as { text: string; at: number } | undefined;
    return { count, ...(latest ? { latest } : {}) };
  }

  reactionsForHer(): Array<{ kind: 'like' | 'comment'; text?: string; note: string; at: number }> {
    // 只由互动游标推进：用 Math.min 和便签游标取小会在只读便签后把游标拉回去，导致重复提醒。
    const since = this.store.setting('wall:reactions-seen', 0);
    const rows = this.store.db.prepare(`SELECT 'like' AS kind,'' AS text,n.text AS note,l.created_at AS at FROM wall_likes l JOIN wall_notes n ON n.id=l.note_id
      WHERE n.author='her' AND l.author='him' AND l.created_at>? UNION ALL
      SELECT 'comment',c.text,n.text,c.created_at FROM wall_comments c JOIN wall_notes n ON n.id=c.note_id
      WHERE n.author='her' AND c.author='him' AND c.created_at>? ORDER BY at LIMIT 10`).all(since, since) as Array<{ kind: 'like' | 'comment'; text: string; note: string; at: number }>;
    return rows.map((row) => ({ ...row, note: row.note.slice(0, 30), ...(row.kind === 'like' ? { text: undefined } : {}) }));
  }

  markSeen(options: { notes?: boolean; reactions?: boolean } = {}): void {
    // 游标只推进到“库里当前已有的最新一条”的时间戳，不用墙钟 now()：避免读取与标记之间刚到的便签/评论被误标为已读。
    const maxNote = this.store.db.prepare("SELECT COALESCE(MAX(created_at),0) AS m FROM wall_notes WHERE author='him'").get() as { m: number };
    const maxReaction = this.store.db.prepare(`SELECT COALESCE(MAX(created_at),0) AS m FROM (
      SELECT l.created_at AS created_at FROM wall_likes l JOIN wall_notes n ON n.id=l.note_id WHERE n.author='her' AND l.author='him'
      UNION ALL
      SELECT c.created_at FROM wall_comments c JOIN wall_notes n ON n.id=c.note_id WHERE n.author='her' AND c.author='him'
    )`).get() as { m: number };
    if (options.notes !== false) this.store.setSetting('wall:seen', Math.max(this.store.setting('wall:seen', 0), maxNote.m));
    if (options.reactions !== false) this.store.setSetting('wall:reactions-seen', Math.max(this.store.setting('wall:reactions-seen', 0), maxReaction.m));
  }

  imageBytes(name: string): Buffer | undefined {
    if (!/^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/i.test(name) || basename(name) !== name) return undefined;
    try {
      const file = join(this.imageDir, name);
      if (!statSync(file).isFile()) return undefined;
      const bytes = readFileSync(file);
      const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[sniffMediaMime(bytes) ?? ''];
      return ext && name.endsWith(`.${ext}`) && bytes.length <= IMAGE_MAX ? bytes : undefined;
    } catch { return undefined; }
  }

  private hasImageFile(name: string): boolean {
    if (!/^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/i.test(name) || basename(name) !== name) return false;
    try { return statSync(join(this.imageDir, name)).isFile(); } catch { return false; }
  }

  private decorate(rows: NoteRow[]): WallNote[] {
    return rows.map((row) => {
      const comments = this.store.db.prepare('SELECT * FROM wall_comments WHERE note_id=? ORDER BY created_at,rowid').all(row.id) as unknown as Array<{ id: string; author: WallWho; text: string; created_at: number }>;
      const likes = this.store.db.prepare('SELECT author FROM wall_likes WHERE note_id=? ORDER BY created_at').all(row.id) as Array<{ author: WallWho }>;
      // 列表轮询只查文件存在性，不每条便签整读两次最大 5MB 的图片字节。
      const available = Boolean(row.image && !row.image_expired && this.hasImageFile(row.image!));
      return { id: row.id, from: row.author, text: row.text, at: row.created_at,
        ...(available ? { image: row.image! } : {}),
        ...(row.image && !available ? { imageExpired: true } : {}),
        likes: likes.map((like) => like.author), comments: comments.map((comment) => ({ id: comment.id, from: comment.author, text: comment.text, at: comment.created_at })) };
    });
  }

  private makeRoom(incoming: number): void {
    if (incoming > this.imageQuota) throw new Error('这张图太大了，朋友圈放不下');
    const files = readdirSync(this.imageDir).filter((name) => /^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/i.test(name));
    let used = files.reduce((sum, name) => { try { return sum + statSync(join(this.imageDir, name)).size; } catch { return sum; } }, 0);
    if (used + incoming <= this.imageQuota) return;
    const old = this.store.db.prepare('SELECT id,image FROM wall_notes WHERE image IS NOT NULL AND image_expired=0 ORDER BY created_at,rowid').all() as Array<{ id: string; image: string }>;
    for (const item of old) {
      if (used + incoming <= this.imageQuota) break;
      try { used -= statSync(join(this.imageDir, item.image)).size; unlinkSync(join(this.imageDir, item.image)); } catch { /* 已不存在 */ }
      this.store.db.prepare('UPDATE wall_notes SET image_expired=1 WHERE id=?').run(item.id);
    }
  }
}


