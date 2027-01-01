import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { ipv4Fetch } from './net.js';
import { readBoundedText } from './llm.js';
import type { Store } from './store.js';
import type { RuntimeConfig } from './settings.js';

export interface BackupState { configured: boolean; running: boolean; lastSuccessDay?: string; lastSuccessAt?: number; lastAttemptAt?: number; lastError?: string; pruneError?: string }
const ROOT = 'little-life';
const KEEP = 30;
const MAX_FILES = 2000;
const SKIPPED = new Set(['node_modules', '__pycache__', '.cache', '.npm', '.local']);
const encodePath = (value: string): string => value.split('/').map((part) => encodeURIComponent(part)).join('/');
const localDay = (at: number, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}T${value('hour')}`;
};

export class WebDavBackup {
  private running = false;
  private lastError?: string;
  private pruneError?: string;
  constructor(private readonly store: Store, private readonly dataDir: string, private readonly config: () => Pick<RuntimeConfig, 'webdavUrl' | 'webdavUser' | 'webdavPassword' | 'timeZone'>, private readonly fetcher: typeof fetch = ipv4Fetch) {}
  get configured(): boolean { const value = this.config(); return Boolean(value.webdavUrl && value.webdavUser && value.webdavPassword); }
  status(): BackupState {
    const lastSuccessAt = this.store.setting<number | undefined>('webdav:last-success-at', undefined);
    return { configured: this.configured, running: this.running, ...(this.store.setting<string | undefined>('webdav:last-day', undefined) ? { lastSuccessDay: this.store.setting<string>('webdav:last-day', '') } : {}),
      ...(lastSuccessAt ? { lastSuccessAt } : {}), ...(this.store.setting<number | undefined>('webdav:last-attempt-at', undefined) ? { lastAttemptAt: this.store.setting<number>('webdav:last-attempt-at', 0) } : {}),
      ...(this.lastError ?? this.store.setting<string | undefined>('webdav:last-error', undefined) ? { lastError: this.lastError ?? this.store.setting<string>('webdav:last-error', '') } : {}),
      ...(this.pruneError ?? this.store.setting<string | undefined>('webdav:prune-error', undefined) ? { pruneError: this.pruneError ?? this.store.setting<string>('webdav:prune-error', '') } : {}) };
  }
  async tick(now = Date.now()): Promise<void> {
    if (!this.configured || this.running) return;
    const day = localDay(now, this.config().timeZone);
    if (Number(day.slice(11)) < 4 || this.store.setting('webdav:last-day', '') === day.slice(0, 10)) return;
    const lastAttemptAt = this.store.setting<number>('webdav:last-attempt-at', 0);
    if (this.store.setting('webdav:last-error', '') && lastAttemptAt && now - lastAttemptAt < 3_600_000) return;
    try { await this.run(now); } catch { /* 状态已保存，下一轮按冷却再试 */ }
  }
  async run(now = Date.now()): Promise<BackupState> {
    if (this.running) throw new Error('备份正在进行中，请稍候');
    if (!this.configured) throw new Error('WebDAV 地址、用户名和密码还没有配置');
    this.running = true; this.lastError = undefined; this.pruneError = undefined;
    this.store.setSettings({ 'webdav:last-attempt-at': now, 'webdav:last-error': null, 'webdav:prune-error': null });
    const day = localDay(now, this.config().timeZone).slice(0, 10);
    const temp = mkdtempSync(join(tmpdir(), 'little-life-webdav-'));
    try {
      const cfg = this.config();
      const base = cfg.webdavUrl!.replace(/\/+$/, '');
      const auth = `Basic ${Buffer.from(`${cfg.webdavUser ?? ''}:${cfg.webdavPassword!}`).toString('base64')}`;
      const root = `${base}/${ROOT}/`;
      await this.mkcol(root, auth);
      const target = `${root}${day}/`;
      await this.mkcol(target, auth);
      const snapshot = join(temp, 'life.sqlite');
      this.store.db.prepare('VACUUM INTO ?').run(snapshot);
      await this.request('PUT', `${target}life.sqlite.gz`, auth, gzipSync(readFileSync(snapshot)));
      let total = 0;
      const trees: Array<{ name: string; files: Array<{ relative: string; absolute: string }> }> = [];
      for (const name of ['custom', 'wall', 'artworks', 'media', 'workspace', 'nest-home']) {
        const files = this.files(join(this.dataDir, name), MAX_FILES + 1 - total);
        total += files.length;
        if (total > MAX_FILES) throw new Error(`备份文件总数超过 ${MAX_FILES}，没有上传文件`);
        trees.push({ name, files });
      }
      for (const tree of trees) await this.uploadTree(target, tree.name, tree.files, auth);
      this.store.setSettings({ 'webdav:last-day': day, 'webdav:last-success-at': now, 'webdav:last-error': null, 'webdav:prune-error': null });
      try { await this.prune(base, auth); } catch (error) { this.pruneError = error instanceof Error ? error.message.slice(0, 200) : '旧备份清理失败'; this.store.setSetting('webdav:prune-error', this.pruneError); }
      return this.status();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 240) : 'WebDAV 备份失败';
      this.store.setSetting('webdav:last-error', this.lastError);
      throw error;
    } finally { this.running = false; rmSync(temp, { recursive: true, force: true }); }
  }
  private files(root: string, maxCount = MAX_FILES + 1): Array<{ relative: string; absolute: string }> {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    const result: Array<{ relative: string; absolute: string }> = [];
    const walk = (directory: string, relative: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (result.length >= maxCount) return;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink() || SKIPPED.has(entry.name)) continue;
        const absolute = join(directory, entry.name);
        if (entry.isDirectory()) walk(absolute, child);
        else if (entry.isFile()) result.push({ relative: child, absolute });
      }
    };
    walk(root, '');
    return result;
  }
  private async uploadTree(target: string, name: string, files: Array<{ relative: string; absolute: string }>, auth: string): Promise<void> {
    if (!files.length) return;
    const base = `${target}${name}/`;
    await this.mkcol(base, auth);
    const made = new Set<string>();
    for (const file of files) {
      const segments = file.relative.split('/'); segments.pop();
      let path = '';
      for (const segment of segments) { path = path ? `${path}/${segment}` : segment; if (!made.has(path)) { await this.mkcol(`${base}${encodePath(path)}/`, auth); made.add(path); } }
      await this.request('PUT', `${base}${encodePath(file.relative)}`, auth, readFileSync(file.absolute));
    }
  }
  private async mkcol(url: string, auth: string): Promise<void> { try { await this.request('MKCOL', url, auth); } catch (error) { if (!(error instanceof Error && error.message.includes('HTTP 405'))) throw error; } }
  private async request(method: string, url: string, auth: string, body?: Buffer): Promise<Response> {
    const response = await this.fetcher(url, { method, headers: { authorization: auth }, ...(body ? { body: new Uint8Array(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`${method} ${new URL(url).pathname} 返回 HTTP ${response.status}`); }
    // MKCOL/PUT/DELETE 的响应体不会被读取；主动取消流释放底层 socket，避免批量上传时连接耗尽。
    if (method !== 'PROPFIND') await response.body?.cancel().catch(() => undefined);
    return response;
  }
  private async prune(base: string, auth: string): Promise<void> {
    const response = await this.request('PROPFIND', `${base}/${ROOT}/`, auth);
    const text = await readBoundedText(response, 2_000_000);
    const days = [...text.matchAll(/little-life\/(\d{4}-\d{2}-\d{2})/g)].map((match) => match[1]!).filter((day, index, all) => all.indexOf(day) === index).sort();
    for (const day of days.slice(0, Math.max(0, days.length - KEEP))) await this.request('DELETE', `${base}/${ROOT}/${day}/`, auth);
  }
}


