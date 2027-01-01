import {
  closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync,
  statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BubblewrapRunner } from './bubblewrap.js';

const OUTPUT_LIMIT = 256 * 1024;
const READ_LIMIT = 2 * 1024 * 1024;
const LIST_LIMIT = 200;

export const nestHomeOf = (workspace: string): string => join(dirname(resolve(workspace)), 'nest-home');

export interface SandboxResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface SandboxOptions {
  /** 文件工作区开关；与命令生命周期分开。 */
  enabled: () => boolean;
  sizeLimitBytes: () => number;
  outputLimit?: number;
  timeoutMs?: () => number;
  timeZone?: () => string;
  network: () => boolean;
  onError?(error: unknown): void;
}

export interface SandboxStatus {
  state: 'stopped' | 'ready' | 'error' | 'unsupported';
  isolation: 'bubblewrap' | 'none';
  detail: string;
  network: boolean;
}

export class SandboxLimitError extends Error {}

/** 文件始终有同一套路径、符号链接和配额边界；命令只能进入 bwrap，绝不回退宿主 shell。 */
export class SandboxHand {
  readonly root: string;
  private readonly runner: BubblewrapRunner;
  private readonly outputLimit: number;
  private commandState: SandboxStatus['state'] = 'stopped';
  private lastError = '';
  private starting?: Promise<void>;
  private usageCache?: { at: number; value: { files: number; bytes: number } };

  constructor(rootDir: string, private readonly options: SandboxOptions) {
    this.root = resolve(rootDir);
    mkdirSync(this.root, { recursive: true });
    mkdirSync(nestHomeOf(this.root), { recursive: true });
    this.outputLimit = Math.max(0, options.outputLimit ?? OUTPUT_LIMIT);
    this.runner = new BubblewrapRunner({
      root: this.root,
      home: nestHomeOf(this.root),
      network: options.network,
      timeoutMs: () => this.commandTimeoutMs,
      timeZone: () => options.timeZone?.() ?? 'Asia/Shanghai',
      outputLimit: this.outputLimit,
    });
  }

  get enabled(): boolean { return this.options.enabled(); }
  get sizeLimit(): number { return Math.max(0, this.options.sizeLimitBytes()); }
  private get commandTimeoutMs(): number { return Math.max(1_000, this.options.timeoutMs?.() ?? 600_000); }

  status(): SandboxStatus {
    const unsupported = this.runner.detail && /不支持|不可用/.test(this.runner.detail);
    return {
      state: unsupported ? 'unsupported' : this.commandState,
      isolation: this.commandState === 'ready' ? 'bubblewrap' : 'none',
      detail: this.lastError || (this.commandState === 'ready'
        ? '镜像内置 bubblewrap 命名空间；数据库、密钥和宿主文件未挂载。'
        : '工作区保留；点击启动或首次运行命令时检查隔离环境。'),
      network: this.options.network(),
    };
  }

  async ready(): Promise<void> { await this.start(); }

  async start(): Promise<void> {
    if (!this.enabled) throw new Error('工作区已关闭，不能启动命令沙箱');
    if (this.starting) return this.starting;
    this.starting = this.runner.ready().then(() => {
      this.commandState = 'ready';
      this.lastError = '';
    }).catch((error) => {
      this.commandState = 'error';
      this.lastError = error instanceof Error ? error.message : '沙箱启动失败';
      this.options.onError?.(error);
      throw error;
    }).finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async stop(): Promise<void> {
    await this.runner.stop();
    this.commandState = 'stopped';
    this.lastError = '';
  }

  usage(): { files: number; bytes: number } {
    if (this.usageCache && Date.now() - this.usageCache.at < 5_000) return this.usageCache.value;
    let files = 0, bytes = 0;
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          files++;
          try { bytes += lstatSync(full).size; } catch { /* concurrent delete */ }
        }
      }
    };
    if (existsSync(this.root)) walk(this.root);
    const value = { files, bytes };
    this.usageCache = { at: Date.now(), value };
    return value;
  }

  safePath(input: string): string {
    const raw = (input || '.').trim().replace(/\\/g, '/');
    if (raw.length > 200) throw new Error('路径过长');
    const target = resolve(this.root, isAbsolute(raw) ? raw.replace(/^([/\\])+/, '') : raw);
    const rel = relative(this.root, target);
    if (rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..'))
      throw new Error('路径超出了你的工作目录');
    this.assertResolvedInsideRoot(target);
    return target;
  }

  /** existsSync 对悬空软链/junction 返回 false；必须用 lstatSync 探测链接本身，并解析到最终真实父路径核对。 */
  private assertResolvedInsideRoot(target: string): void {
    const realRoot = realpathSync(this.root);
    let probe = target;
    while (!lstatSync(probe, { throwIfNoEntry: false })) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    let realParent: string;
    try { realParent = realpathSync(probe); } catch { throw new Error('路径包含无法解析的悬空链接，不能操作'); }
    const realRel = relative(realRoot, realParent);
    if (realRel.startsWith('..') || isAbsolute(realRel)) throw new Error('路径超出了你的工作目录');
  }

  private assertInsideRootAfterCreate(target: string): void {
    const realRel = relative(realpathSync(this.root), realpathSync(dirname(target)));
    if (realRel.startsWith('..') || isAbsolute(realRel)) throw new Error('路径超出了你的工作目录');
  }

  private assertWithinQuota(extraBytes = 0, overwritePath?: string): void {
    const limit = this.sizeLimit;
    if (!limit) return;
    const { bytes } = this.usage();
    let replaced = 0;
    if (overwritePath) {
      try {
        const stat = lstatSync(this.safePath(overwritePath), { throwIfNoEntry: false });
        if (stat?.isFile()) replaced = stat.size;
      } catch { /* new file */ }
    }
    if (bytes - replaced + extraBytes > limit)
      throw new SandboxLimitError(`工作目录已满（${(bytes / 1024 / 1024).toFixed(1)} MB / ${(limit / 1024 / 1024).toFixed(1)} MB）`);
  }

  private openForWrite(path: string, append = false): { fd: number; target: string } {
    const target = this.safePath(path);
    mkdirSync(dirname(target), { recursive: true });
    // mkdir 之后复验真实父目录：即使路径在并发/预检窗口被换链，也不能在工作区外建目录或写文件。
    this.assertInsideRootAfterCreate(target);
    if (lstatSync(target, { throwIfNoEntry: false }) && !lstatSync(target).isFile()) throw new Error('只能写入普通文件');
    const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT |
      (append ? fsConstants.O_APPEND : fsConstants.O_TRUNC) |
      (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0), 0o600);
    try { if (!fstatSync(fd).isFile()) throw new Error('只能写入普通文件'); }
    catch (error) { closeSync(fd); throw error; }
    return { fd, target };
  }

  async write(path: string, content: string, append = false): Promise<{ bytes: number; path: string }> {
    if (!this.enabled) throw new Error('工作区已关闭，文件未写入');
    this.assertWithinQuota(Buffer.byteLength(content), append ? undefined : path);
    this.usageCache = undefined;
    const { fd, target } = this.openForWrite(path, append);
    try { writeFileSync(fd, content, 'utf8'); } finally { closeSync(fd); }
    return { path: relative(this.root, target).split(sep).join('/') || '.', bytes: Buffer.byteLength(content) };
  }

  async writeBytes(path: string, bytes: Buffer): Promise<{ bytes: number; path: string }> {
    if (!this.enabled) throw new Error('工作区已关闭，文件未写入');
    this.assertWithinQuota(bytes.length, path);
    this.usageCache = undefined;
    const { fd, target } = this.openForWrite(path);
    try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    return { path: relative(this.root, target).split(sep).join('/') || '.', bytes: bytes.length };
  }

  async read(path: string): Promise<{ content: string; path: string }> {
    const result = await this.readFile(path, READ_LIMIT);
    return { path: result.path, content: result.bytes.toString('utf8') };
  }

  async readFile(path: string, maxBytes: number): Promise<{ bytes: Buffer; path: string }> {
    if (!this.enabled) throw new Error('工作区已关闭，文件未读取');
    const target = this.safePath(path);
    if (!existsSync(target)) throw new Error('文件不存在');
    if (!lstatSync(target).isFile()) throw new Error('只能读取普通文件');
    const fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('只能读取普通文件');
      if (stat.size > maxBytes) throw new SandboxLimitError(`文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
      return { path: relative(this.root, target).split(sep).join('/') || '.', bytes: readFileSync(fd) };
    } finally { closeSync(fd); }
  }

  has(path: string): boolean {
    if (!this.enabled) return false;
    try { return lstatSync(this.safePath(path)).isFile(); } catch { return false; }
  }

  async list(path: string): Promise<{ path: string; entries: { name: string; kind: string; size: number }[]; truncated: boolean }> {
    if (!this.enabled) throw new Error('工作区已关闭，目录未读取');
    const target = this.safePath(path);
    if (!existsSync(target)) throw new Error('目录不存在');
    const all = readdirSync(target, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return {
      path: relative(this.root, target).split(sep).join('/') || '.', truncated: all.length > LIST_LIMIT,
      entries: all.slice(0, LIST_LIMIT).map((entry) => ({
        name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        size: entry.isFile() ? statSync(join(target, entry.name)).size : 0,
      })),
    };
  }

  search(query = '', path = '.'): { path: string; entries: { name: string; kind: string; size: number; path: string }[]; truncated: boolean } {
    if (!this.enabled) throw new Error('工作区已关闭，目录未读取');
    const target = this.safePath(path);
    if (!existsSync(target) || !lstatSync(target).isDirectory()) throw new Error('目录不存在');
    const needle = query.trim().toLocaleLowerCase().slice(0, 100);
    const entries: { name: string; kind: string; size: number; path: string }[] = [];
    let truncated = false;
    const walk = (dir: string, depth: number): void => {
      if (depth > 32 || truncated) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (truncated) return;
        const full = join(dir, entry.name);
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) continue;
        const kind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
        const relativePath = relative(this.root, full).split(sep).join('/');
        if (!needle || entry.name.toLocaleLowerCase().includes(needle)) {
          if (entries.length >= 500) { truncated = true; return; }
          entries.push({ name: entry.name, kind, size: stat.isFile() ? stat.size : 0, path: relativePath });
        }
        if (stat.isDirectory()) walk(full, depth + 1);
      }
    };
    walk(target, 0);
    return { path: relative(this.root, target).split(sep).join('/') || '.', entries, truncated };
  }

  mkdir(path: string): { path: string } {
    if (!this.enabled) throw new Error('工作区已关闭，目录未创建');
    const target = this.safePath(path);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) throw new Error('同名文件已存在');
    mkdirSync(target, { recursive: true });
    this.assertInsideRootAfterCreate(join(target, '.keep'));
    return { path: relative(this.root, target).split(sep).join('/') || '.' };
  }

  async delete(path: string, recursive = false): Promise<{ deleted: number; path: string }> {
    if (!this.enabled) throw new Error('工作区已关闭，文件未删除');
    this.usageCache = undefined;
    const target = this.safePath(path);
    if (target === resolve(this.root)) throw new Error('工作目录本身不能删');
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) throw new Error('文件不存在');
    if (stat.isDirectory()) {
      if (!recursive && readdirSync(target).length) throw new Error('目录非空；确认后使用 recursive 删除');
      if (recursive) rmSync(target, { recursive: true, force: false }); else rmdirSync(target);
    } else rmSync(target, { force: false });
    return { deleted: 1, path: relative(this.root, target).split(sep).join('/') || '.' };
  }

  async run(command: string, signal?: AbortSignal, timeoutMs?: number): Promise<SandboxResult> {
    if (!this.enabled) throw new Error('工作区已关闭，命令未执行');
    await this.start();
    this.assertWithinQuota();
    const result = await this.runner.run(command, signal, timeoutMs);
    this.usageCache = undefined;
    const usage = this.usage();
    if (this.sizeLimit && usage.bytes > this.sizeLimit)
      throw new SandboxLimitError(`命令已结束，但工作区超过容量上限（${usage.bytes} / ${this.sizeLimit} 字节）；请删除多余文件，未宣称有磁盘硬配额`);
    return result;
  }

  isolationInfo(): { level: 'bubblewrap-workspace' | 'files-only' | 'none'; note: string; network: string } {
    const status = this.status();
    return {
      level: status.isolation === 'bubblewrap' ? 'bubblewrap-workspace' : this.enabled ? 'files-only' : 'none',
      note: status.detail,
      network: status.network ? '已启用（明确选择共享网络）' : '已禁用（独立网络命名空间）',
    };
  }
}
