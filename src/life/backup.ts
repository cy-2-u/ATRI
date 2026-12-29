import { statSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { WebDavConfig } from '../settings.js';
import { dayKeyOf, hourOf } from '../time.js';
import { ipv4Fetch } from '../net.js';

/** WebDAV 客户端可注入 fetch（测试走桩），生产默认走关闭 Happy Eyeballs 的 ipv4Fetch。 */
import { nestHomeOf } from '../external/sandbox.js';

/** 远端 URL 路径分段编码（保留斜杠结构，中文/空格/#/? 文件名不会被 WebDAV 截断或误解码）。 */
export const encodeRemotePath = (rel: string): string =>
  rel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

/** WebDAV 每日备份：数据库快照（gzip）+ 自定义表情 + 她的作品（墙图、
 *  她的工作目录与她的家），PUT 到远端 atri-backup/<日期戳>/，保留最近 KEEP 份。
 *  客户端手写（fetch + Basic auth）：WebDAV 只有五个动词，不为此引依赖。
 *  失败不静默：状态与错误存进 state，管理页可见、可手动重试。 */

const KEEP = 30;
const RETRIES = 2;
const RETRY_DELAY_MS = 5000;
const TIMEOUT_MS = 60_000;
/** 失败后的重试冷却：地址填错时 10 分钟一查会变成 144 次失败/天。 */
const FAIL_COOLDOWN_MS = 3_600_000;

/** 可再生的环境，不算作品、不进备份（云备份与冷备份同一条规矩）：
 *  npm/pip 装的包与各级缓存动辄上万个文件，一个最小的 Python 包就 15 个，
 *  几小时就能把作品上限（2000 个文件）撞满。她的文件、画的图、写的代码
 *  都在这些目录之外。名字在任意层级都算（node_modules、__pycache__、
 *  .cache、.npm）；.local/lib 只认树根那一份——那是她家目录里 pip 装的包。 */
const REGENERABLE = new Set(['node_modules', '__pycache__', '.cache', '.npm', '.local/lib']);
export const isRegenerable = (rel: string): boolean => {
  const path = rel.replace(/\\/g, '/');
  return REGENERABLE.has(path) || REGENERABLE.has(path.slice(path.lastIndexOf('/') + 1));
};

export interface BackupState {
  /** 上次成功备份的日期戳；从未成功为 undefined。 */
  at?: string;
  /** 上次失败的原因与日期；成功后清空。 */
  error?: string;
  failedAt?: string;
}

export class WebDavBackup {
  /** 作品文件数上限：超过就明确报错中止，绝不静默截断——ok:true 的
   *  时候备份必须是完整的。 */
  static MAX_FILES = 2000;
  #state: BackupState = {};
  #lastDay: string | undefined;
  #lastFailAt = 0;
  #running = false;

  constructor(
    private readonly dataDir: string,
    private readonly config: () => WebDavConfig | undefined,
    private readonly timeZone: () => string,
    private readonly log: (line: string) => void = console.log,
    /** 她的工作目录（compose 部署里窝的 /work 就是它）：作品所在。她的家
     *  在它旁边（nest-home），备份认同一份推导。 */
    private readonly sandboxDir?: string,
    private readonly fetcher: typeof fetch = ipv4Fetch,
  ) {}

  get state(): BackupState {
    return { ...this.#state };
  }

  get configured(): boolean {
    const cfg = this.config();
    return Boolean(cfg?.url && cfg.password);
  }

  /** 每日闸门：凌晨 4 点后、同一本地日期只备一次。进程重启后首拍会补上
   *  当天缺的备份；失败进入冷却（一小时后下一个 tick 再试）。 */
  async tick(now: number): Promise<BackupState> {
    if (!this.configured) return this.#state;
    // 撞上手动备份正在跑：让它完成，不算失败——"上次失败：备份正在
    // 进行中"是误导，成功方会自己更新状态。
    if (this.#running) return this.#state;
    const day = dayKeyOf(now, this.timeZone());
    if (day === this.#lastDay) return this.#state;
    if (hourOf(now, this.timeZone()) < 4) return this.#state;
    if (now - this.#lastFailAt < FAIL_COOLDOWN_MS) return this.#state;
    try {
      await this.run(now, day);
      this.#lastDay = day;
      this.#state = { at: day };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 失败保留旧的 at（历史备份还在远端），错误单独记账。
      this.#lastFailAt = now;
      this.#state = { at: this.#state.at, error: message, failedAt: day };
      this.log(`[atri] backup failed: ${message}`);
    }
    return this.#state;
  }

  /** 立即备份：管理页按钮调用，绕过每日闸门；成功即记当日已备。
   *  重入拒绝：定时 tick 与手动按钮可能撞车，第二个人明确收到
   *  "备份正在进行中"，而不是两路交错上传。 */
  async run(now: number, day = dayKeyOf(now, this.timeZone())): Promise<void> {
    if (this.#running) throw new Error('备份正在进行中，稍等它跑完');
    this.#running = true;
    try {
      await this.runOnce(day);
    } finally {
      this.#running = false;
    }
  }

  private async runOnce(day: string): Promise<void> {
    const cfg = this.config();
    if (!cfg?.url || !cfg.password) throw new Error('WebDAV 未配置');
    const auth = `Basic ${Buffer.from(`${cfg.user}:${cfg.password}`).toString('base64')}`;
    const base = `${cfg.url.replace(/\/+$/, '')}/atri-backup/${day}/`;
    // MKCOL 405 = 目录已存在，幂等不算失败。
    for (const dir of [`${cfg.url.replace(/\/+$/, '')}/atri-backup/`, base])
      await this.mkcol(dir, auth);
    // 数据库：只读连接 VACUUM INTO 导出在线一致性快照到临时文件（与冷备份一致），
    // 既不撕裂也不上传实时变动的 wal（实时 wal 与导出的主库拼在一起反而会回放错帧）。
    const snapshot = join(tmpdir(), `atri-webdav-snap-${randomUUID()}.db`);
    let ro: DatabaseSync | undefined;
    try {
      ro = new DatabaseSync(join(this.dataDir, 'atri.db'), { readOnly: true });
      ro.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
      ro.close();
      ro = undefined;
      await this.request('PUT', `${base}atri.db.gz`, auth, gzipSync(readFileSync(snapshot)));
    } finally {
      try {
        ro?.close();
      } catch {
        /* ignore */
      }
      rmSync(snapshot, { force: true });
    }

    // 自定义表情：逐文件上传（Node 无内置 zip，不为此引依赖）。
    // 子目录先 MKCOL（405=已存在，幂等）：网盘对未建目录的 PUT 回 409。
    const custom = join(this.dataDir, 'custom');
    if (statSync(custom, { throwIfNoEntry: false })?.isDirectory()) {
      await this.mkcol(`${base}custom/`, auth);
      for (const name of readdirSync(custom)) {
        const file = join(custom, name);
        if (statSync(file).isFile())
          await this.request(
            'PUT',
            `${base}${encodeRemotePath(`custom/${name}`)}`,
            auth,
            readFileSync(file),
          );
      }
    }

    // 不可再生的文件逐文件上传：墙图、聊天图片原件（media，事件里持久引用）、
    // 工作目录与她的家。可再生的环境（isRegenerable）不进来。
    // 文件总数超上限明确报错：ok:true 的备份必须是完整的，绝不静默截断。
    const trees: { remote: string; files: { rel: string; full: string }[] }[] = [];
    let total = 0;
    const sandboxDir = this.sandboxDir ?? join(this.dataDir, 'sandbox');
    for (const [name, root] of [
      ['wall', join(this.dataDir, 'wall')],
      ['media', join(this.dataDir, 'media')],
      ['sandbox', sandboxDir],
      ['nest-home', nestHomeOf(sandboxDir)],
    ] as const) {
      if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
      const files = this.listFiles(root);
      total += files.length;
      trees.push({ remote: `${base}${name}/`, files });
    }
    if (total > WebDavBackup.MAX_FILES)
      throw new Error(
        `作品文件过多（${total} > ${WebDavBackup.MAX_FILES}），备份中止：请清理沙箱或调低作品量`,
      );
    for (const tree of trees) await this.putTree(tree.remote, tree.files, auth);

    // 清理失败不影响备份成败：内容已经安全上传。
    try {
      await this.prune(auth);
    } catch (error) {
      this.log(`[atri] backup prune skipped: ${error instanceof Error ? error.message : error}`);
    }
    // 手动备份也算当日已备：状态更新 + 闸门记账（前端"备份完成"直接读它）。
    this.#lastDay = day;
    this.#state = { at: day };
    this.log(`[atri] backup ok: ${day}`);
  }

  /** 收集一棵目录树的全部普通文件（无限深度，深层嵌套照样备份）。
   *  符号链接一律跳过：沙箱里的链接指向哪不受控，readFileSync 顺着走
   *  会把沙箱外的东西（数据库、密钥）原样传去网盘。可再生的环境整树
   *  跳过（isRegenerable）——她写的作品源码才是不再生的那部分。 */
  private listFiles(root: string): { rel: string; full: string }[] {
    const out: { rel: string; full: string }[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (isRegenerable(childRel)) continue;
          walk(full, childRel);
        } else if (entry.isFile()) out.push({ rel: childRel, full });
      }
    };
    walk(root, '');
    return out;
  }

  /** 镜像一棵文件清单：清单里的相对路径即远端路径。每个子目录先
   *  MKCOL：网盘对"父目录存在但子目录未建"的 PUT 回 409（RFC 4918
   *  标准语义），先建目录是客户端本分。405 = 目录已存在，幂等不算
   *  失败——每天重复建零成本。 */
  private async putTree(
    remote: string,
    files: { rel: string; full: string }[],
    auth: string,
  ): Promise<void> {
    await this.mkcol(remote, auth);
    const made = new Set<string>();
    for (const { rel, full } of files) {
      const cut = rel.lastIndexOf('/');
      if (cut > 0) {
        const parts = rel.slice(0, cut).split('/');
        for (let i = 1; i <= parts.length; i++) {
          const path = parts.slice(0, i).join('/');
          if (made.has(path)) continue;
          await this.mkcol(`${remote}${encodeRemotePath(path)}/`, auth);
          made.add(path);
        }
      }
      await this.request('PUT', `${remote}${encodeRemotePath(rel)}`, auth, readFileSync(full));
    }
  }

  /** MKCOL 包装：405 = 已存在（幂等），其余错误如实抛。 */
  private async mkcol(url: string, auth: string): Promise<void> {
    await this.request('MKCOL', url, auth).catch((error) => {
      if (!String(error.message).includes('HTTP 405')) throw error;
    });
  }

  /** WebDAV 只认 2xx：3xx 不能当成功——fetch 对 PUT 的 301/302 会转成
   *  GET 跟随，内容根本没上传却拿到 200；manual 模式把重定向如实交回
   *  来当错误。body 必须消费（cancel 也算），否则连接池被占住。 */
  private async request(method: string, url: string, auth: string, body?: Buffer): Promise<void> {
    let lastError: Error = new Error('未知错误');
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      try {
        const res = await this.fetcher(url, {
          method,
          headers: { authorization: auth },
          ...(body ? { body: new Uint8Array(body) } : {}),
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.status >= 200 && res.status < 300) return;
        lastError = new Error(`${method} ${new URL(url).pathname} → HTTP ${res.status}`);
        if (res.status < 500) break; // 4xx/3xx 重试无意义
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
      if (attempt < RETRIES) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
    throw lastError;
  }

  /** 轮转：列日期目录，超出 KEEP 的逐个 DELETE（404 = 本就不存在，无害）。
   *  列表走自家网盘的 GET JSON 端点（{"days":[...]}），标准 WebDAV 网盘
   *  降级 PROPFIND；两家都列不出来就静默跳过——备份比清理金贵。 */
  private async prune(auth: string): Promise<void> {
    const url = this.config()!.url.replace(/\/+$/, '');
    const days = await this.listBackupDays(url, auth);
    for (const old of days.slice(0, Math.max(0, days.length - KEEP)))
      // 单目录删除失败不中断轮转：有些网盘不删非空目录，逐个尽力而为。
      await this.request('DELETE', `${url}/atri-backup/${old}/`, auth).catch(() => undefined);
  }

  /** 远端现存的备份日期，排序去重。两路 fetch 都带凭据，一律
   *  redirect: 'manual'——跟随跨源跳转等于把密钥送给重定向目标。 */
  private async listBackupDays(url: string, auth: string): Promise<string[]> {
    // 自家网盘：GET 直接给 JSON 日期数组。
    try {
      const res = await this.fetcher(`${url}/atri-backup/`, {
        headers: { authorization: auth },
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) {
        const parsed = (await res.json().catch(() => null)) as { days?: unknown } | null;
        if (Array.isArray(parsed?.days))
          return [
            ...new Set(
              parsed.days.filter(
                (d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d),
              ),
            ),
          ].sort();
      }
    } catch {
      /* 降级 PROPFIND */
    }
    // 标准 WebDAV：PROPFIND 多状态，正则钉死 YYYY-MM-DD 目录。
    const res = await this.fetcher(`${url}/atri-backup/`, {
      method: 'PROPFIND',
      headers: { authorization: auth, depth: '1' },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return [...xml.matchAll(/atri-backup\/(\d{4}-\d{2}-\d{2})/g)]
      .map((m) => m[1]!)
      .filter((day, i, all) => all.indexOf(day) === i)
      .sort();
  }
}
