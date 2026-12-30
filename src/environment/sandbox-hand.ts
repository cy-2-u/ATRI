import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  openSync,
  closeSync,
  fstatSync,
  constants as fsConstants,
} from 'node:fs';
import { join, resolve, dirname, isAbsolute, relative, sep } from 'node:path';

/** 她的手：一个常驻容器（她的窝）。她写的文件与跑的命令是同一份——窝的
 *  /work 就是她的工作目录本身，write_file 写下的 run_command 读得到，
 *  脚本产出的图 list_files 看得见。窝崩溃自拉起；工作目录与家目录都挂在
 *  外面，镜像更新时窝整个重建，她攒的东西照样跟着走。cap 全卸 +
 *  no-new-privileges + pids/内存/CPU 三限，数据库与密钥不可见。
 *  没配镜像就没有手：跑命令会被拒绝——退化为宿主 shell 不是"降级隔离"，
 *  是带着数据库与全部密钥的任意代码执行。 */

/** 单流输出上限：跑飞的 yes 不能把 API 进程堆吃穿。 */
const SANDBOX_OUTPUT_LIMIT = 256 * 1024;
const SANDBOX_READ_LIMIT = 2 * 1024 * 1024;
/** 目录清单最多列这么多项（超出在回执里说明，不静默截断）。 */
const LIST_LIMIT = 200;

/** 她的家（窝里的 /home/node）在磁盘上的位置：工作目录旁边的 nest-home。
 *  挂在容器外面——换镜像重建窝时她放在家里的东西、pip 装进用户目录的包
 *  都跟着走。备份与恢复认的也是它。 */
export const nestHomeOf = (sandboxDir: string): string =>
  join(dirname(resolve(sandboxDir)), 'nest-home');

export interface SandboxResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  /** 是否因超时限被终止；已有部分输出仍会返回。 */
  timedOut: boolean;
}

export interface SandboxOptions {
  /** 运维开关，每次调用现读：UI 里拨动后下一轮模型即生效。 */
  enabled: () => boolean;
  /** 沙箱目录总字节数上限；0 不限制。 */
  sizeLimitBytes: () => number;
  outputLimit?: number;
  /** 单条命令硬时限（毫秒）；0 不限制。 */
  timeoutMs?: () => number;
  /** 地址空间上限（MB）；0 不限制。 */
  memoryLimitMb?: () => number;
  /** 命令拿到的时区，与人格的时钟一致。 */
  timeZone?: () => string;
  /** 窝里的命令是否可联网。 */
  network: () => boolean;
  /** 她的窝的镜像（如 node:24-slim）：配置了才有手。 */
  dockerImage?: () => string | undefined;
  /** 工作目录在宿主上的真实路径：compose 部署时 bind 挂载发生在宿主引擎，
   *  容器内的路径它看不见。缺省用沙箱根（宿主直跑时两者是同一个）。 */
  dockerWorks?: () => string | undefined;
  /** 窝建不起来时把引擎的原话交给日志——她看到的只是一句人话。 */
  onError?(error: unknown): void;
  /** 仅供测试替换 Docker 控制面；生产环境不设置，仍走宿主 docker。 */
  dockerCapture?(args: string[]): Promise<string>;
  /** 超时/中断杀掉进程组后，等待本地管道自然关闭的宽限毫秒数（默认 5000，0 用默认）。 */
  killSettleMs?: number;
  /** Docker inspect/run/start/stop 控制命令的独立上限；控制面不能无限卡住服务启停。 */
  controlTimeoutMs?: number;
}

/** 撞了边界：目录配额满了，或要读的文件超过读取上限。调用方据此区分
 *  「文件是在的，只是太大」与真正的读失败。 */
export class SandboxLimitError extends Error {}

/** 窝的启动参数：单独导出为纯函数——测试锁真身而不是手抄副本。
 *  works 与 home 是两者在宿主上的真实路径；memoryMb 随设置
 *  （sandbox.memoryLimitMb，0 = 不限）。 */
export function dockerSpec(
  name: string,
  network: boolean,
  works: string,
  home: string,
  tz: string,
  memoryMb: number,
): string[] {
  return [
    '--name',
    name,
    '--restart',
    'unless-stopped',
    // 以 node 跑（与主进程同一个 uid）：她的工作目录与家的属主就是她本人。
    // 窝的镜像须自带这个用户（uid 1000）——与应用镜像同构。
    '--user',
    'node',
    '--label',
    'little-life.owner=little-life',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    // tini/podman-init 作为 PID 1 收割所有孤儿与僵尸（sleep infinity 不会 wait）。
    '--init',
    '--pids-limit=256',
    ...(memoryMb > 0 ? ['--memory', `${memoryMb}m`] : []),
    '--cpus=1',
    '--network',
    network ? 'bridge' : 'none',
    '--mount',
    `type=bind,src=${works},dst=/work`,
    '--mount',
    `type=bind,src=${home},dst=/home/node`,
    '--workdir=/work',
    '--env',
    `TZ=${tz}`,
    // 显式把 HOME 钉在挂载的家目录：部分镜像 /etc/passwd 指向 /home/node 但
    // pip 等工具以 HOME 为准，显式传入保证换镜像后 pip --user 也落进持久卷。
    '--env',
    'HOME=/home/node',
    // pip --user 默认按 HOME 落盘：包与可执行文件落在 /home/node/.local（即持久化的 nest-home）。
    // 对没有 pip 的镜像这两个变量完全无副作用。
    '--env',
    'PIP_USER=1',
    '--env',
    'PIP_BREAK_SYSTEM_PACKAGES=1',
  ];
}

const NEST = 'little-life-sandbox';

/** 容器内按 LITTLE_LIFE_RUN_ID 找本次命令的全部进程并杀整个 PGID（PID 1 init 负责收尸）。 */
const KILL_GROUP_SCRIPT = `for p in /proc/[0-9]*; do
  pid=\${p#/proc/}
  [ "$pid" = "$$" ] && continue
  cmd=$(tr '\\000' ' ' < "$p/cmdline" 2>/dev/null) || continue
  case "$cmd" in
    *"$LITTLE_LIFE_RUN_ID"*)
      pgid=$(awk '{print $5}' "$p/stat" 2>/dev/null)
      [ -n "$pgid" ] && [ "$pgid" != "1" ] && kill -9 -"$pgid" 2>/dev/null
      kill -9 "$pid" 2>/dev/null
      ;;
  esac
done`;

const deadlineSignalAborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

/** 窝的现成状态（容器引擎眼里的）：启动时核对一次，对不上才重建。 */
export interface NestState {
  running: boolean;
  /** 建窝时用的镜像（引擎给的镜像 ID）。 */
  image: string;
  network: string;
  works: string;
  home: string;
  memoryBytes: number;
  tz: string;
  /** PID 1 是否有 init 收割僵尸（旧窝没有这一项，视作无）。 */
  init?: boolean;
  pidsLimit?: number;
  owner?: string;
}

/** 镜像 ID 两个来源写法不一（带不带 sha256: 前缀）：比指纹本身。 */
const imageId = (value: string): string => value.replace(/^sha256:/, '');

/** 窝还对不对得上此刻：镜像换了（部署了新版本），或网络、工作目录、
 *  家目录、内存、时区任一改了，它就是旧窝。want.image 为空表示镜像还没
 *  到本地（刚拉失败）——重建也会失败，不判旧窝过期，留着它住到下次核对。 */
export function nestIsStale(
  state: NestState,
  want: {
    image: string;
    network: string;
    works: string;
    home: string;
    memoryBytes: number;
    tz: string;
    pidsLimit?: number;
  },
): boolean {
  return (
    (want.image !== '' && imageId(state.image) !== imageId(want.image)) ||
    state.network !== want.network ||
    stripSlash(state.works) !== stripSlash(want.works) ||
    stripSlash(state.home) !== stripSlash(want.home) ||
    state.memoryBytes !== want.memoryBytes ||
    state.tz !== want.tz ||
    state.init !== true ||
    (state.pidsLimit ?? 0) < (want.pidsLimit ?? 256)
  );
}

export class SandboxHand {
  readonly root: string;
  private readonly outputLimit: number;
  /** 窝已核对过（在跑、配置对得上）：进程活着期间不再每条命令 inspect。 */
  private nestReady = false;
  /** 建窝/核对单飞：并发两条命令同时发现窝没好时不重复 rm/run 撞同名容器。 */
  private nestInflight: Promise<void> | undefined;
  /** 用量缓存：全树同步遍历在大目录下会卡住事件循环，不能每次写文件都扫一遍。
   *  本实例的写/删/跑完命令会主动失效；外部在容器里改的文件最多 5 秒后反映。 */
  private usageCache?: { at: number; value: { files: number; bytes: number } };

  constructor(
    rootDir: string,
    private readonly options: SandboxOptions,
  ) {
    this.root = resolve(rootDir);
    mkdirSync(this.root, { recursive: true });
    this.outputLimit = Math.max(0, options.outputLimit ?? SANDBOX_OUTPUT_LIMIT);
  }

  get enabled(): boolean {
    return this.options.enabled();
  }

  /** 进程跑在容器里时，bind 挂载由宿主引擎解析路径，不能拿容器内路径直接挂。 */
  private get hostWorksReady(): boolean {
    if (this.options.dockerWorks?.()) return true;
    return !existsSync('/.dockerenv') && !existsSync('/run/.containerenv');
  }

  private assertHostWorks(): void {
    if (!this.hostWorksReady)
      throw new Error(
        '沙箱未就绪：当前运行在容器内，需配置 LITTLE_LIFE_SANDBOX_WORKS 为宿主机工作目录的绝对路径（且与容器内 /data/sandbox 指向同一宿主目录）',
      );
  }
  /** 单条命令硬时限，默认 10 分钟，0 不限制；每次现读，改设置即时生效。 */
  private get commandTimeoutMs(): number {
    return Math.max(0, this.options.timeoutMs?.() ?? 600000);
  }
  private get controlTimeoutMs(): number {
    return Math.max(50, Math.min(this.options.controlTimeoutMs ?? 30_000, 120_000));
  }
  get sizeLimit(): number {
    return Math.max(0, this.options.sizeLimitBytes());
  }

  /** 目录用量：每个字节都算——豁免 node_modules/.git 会让配额读零时
   *  磁盘已被填满。符号链接按链接本身计，不按它指向的外部文件。 */
  usage(): { files: number; bytes: number } {
    const now = Date.now();
    if (this.usageCache && now - this.usageCache.at < 5000) return this.usageCache.value;
    let files = 0,
      bytes = 0;
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          files++;
          try {
            bytes += lstatSync(full).size;
          } catch {
            // 走查中被删掉的文件不值得让整个计数失败。
          }
        }
      }
    };
    if (existsSync(this.root)) walk(this.root);
    const value = { files, bytes };
    this.usageCache = { at: now, value };
    return value;
  }

  /** 清空沙箱内容但保留根目录本身：根目录可能是个挂载点（删挂载点要么
   *  EACCES 要么 EBUSY），根目录必须活着，清它的子项即可。 */
  clear(): void {
    this.usageCache = undefined;
    if (!existsSync(this.root)) {
      mkdirSync(this.root, { recursive: true });
      return;
    }
    for (const entry of readdirSync(this.root, { withFileTypes: true }))
      rmSync(join(this.root, entry.name), { recursive: true, force: true });
  }

  /** 明显会爆配额的写入提前拒绝，模型立刻得到反馈。
   *  overwritePath 传入时扣除该文件已有字节：覆盖写不是净新增，不能把旧文件也算进去误拒。 */
  private assertWithinQuota(extraBytes = 0, overwritePath?: string): void {
    const limit = this.sizeLimit;
    if (!limit) return;
    const { bytes } = this.usage();
    let replaced = 0;
    if (overwritePath) {
      try {
        const stat = lstatSync(this.safePath(overwritePath), { throwIfNoEntry: false });
        if (stat?.isFile()) replaced = stat.size;
      } catch {
        // 路径不存在或不可读按净新增处理。
      }
    }
    if (bytes - replaced + extraBytes > limit)
      throw new SandboxLimitError(
        `你的工作目录满了（${(bytes / 1024 / 1024).toFixed(1)} MB / ${(limit / 1024 / 1024).toFixed(1)} MB）：删掉些不要的文件再写`,
      );
  }

  /** 解析模型给的沙箱内路径：绝对路径按沙箱相对处理，.. 逃不出去；
   *  realpathSync 封住字符串检查漏掉的符号链接洞。 */
  safePath(input: string): string {
    // 统一正反斜杠：Windows 分隔符在 Linux 沙箱里也按目录边界处理，
    // 同时让 ..\ 形式的逃逸检查在 POSIX 下同样生效。
    const raw = (input || '.').trim().replace(/\\/g, '/');
    if (raw.length > 200) throw new Error('路径过长');
    const target = resolve(this.root, isAbsolute(raw) ? raw.replace(/^([/\\])+/, '') : raw);
    const rel = relative(this.root, target);
    if (rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..'))
      throw new Error('路径超出了你的工作目录');
    // 路径（或最近的现存父级）是符号链接时查它真正指向哪。
    let probe = target;
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    if (existsSync(probe)) {
      const real = realpathSync(probe);
      const realRel = relative(realpathSync(this.root), real);
      if (realRel.startsWith('..') || isAbsolute(realRel))
        throw new Error('路径超出了你的工作目录');
    }
    return target;
  }

  /** 文本与二进制共用的开柄：路径守卫 + 配额外的叶子竞速防护
   *  （沙箱命令可以把叶子换成 FIFO：O_NOFOLLOW/O_NONBLOCK + fstat 封掉
   *  检查与打开之间被换叶子的窗口）。调用方负责 close(fd)。 */
  private openForWrite(path: string, append = false): { fd: number; target: string } {
    const target = this.safePath(path);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target) && !lstatSync(target).isFile()) throw new Error('只能写入普通文件');
    const fd = openSync(
      target,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        (append ? fsConstants.O_APPEND : fsConstants.O_TRUNC) |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0),
      0o600,
    );
    try {
      if (!fstatSync(fd).isFile()) throw new Error('只能写入普通文件');
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return { fd, target };
  }

  async write(
    path: string,
    content: string,
    append = false,
  ): Promise<{ bytes: number; path: string }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    // 内容不限长：配额才是真边界。
    this.assertWithinQuota(Buffer.byteLength(content), append ? undefined : path);
    this.usageCache = undefined;
    const { fd, target } = this.openForWrite(path, append);
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    // 与 writeBytes/readFile 同一契约：路径用正斜杠（不随宿主分隔符漂移）。
    return {
      path: relative(this.root, target).split(sep).join('/') || '.',
      bytes: Buffer.byteLength(content),
    };
  }

  /** 写二进制（画笔产物的落盘）：与 write 同一套守卫，只是不做文本解码。 */
  async writeBytes(path: string, bytes: Buffer): Promise<{ bytes: number; path: string }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    this.assertWithinQuota(bytes.length, path);
    this.usageCache = undefined;
    const { fd, target } = this.openForWrite(path);
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    return { path: relative(this.root, target).split(sep).join('/') || '.', bytes: bytes.length };
  }

  async read(path: string): Promise<{ content: string; path: string }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    const target = this.safePath(path);
    if (!existsSync(target)) throw new Error('文件不存在');
    if (!lstatSync(target).isFile()) throw new Error('只能读取普通文件');
    const fd = openSync(
      target,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('只能读取普通文件');
      if (stat.size > SANDBOX_READ_LIMIT)
        throw new Error(`文件过大（上限 ${SANDBOX_READ_LIMIT / 1024 / 1024} MB）`);
      return {
        path: relative(this.root, target).split(sep).join('/') || '.',
        content: readFileSync(fd, 'utf8'),
      };
    } finally {
      closeSync(fd);
    }
  }

  /** 轻量判断沙箱内普通文件是否存在（走同一套路径守卫，不读内容字节）。 */
  has(path: string): boolean {
    if (!this.enabled) return false;
    try {
      return lstatSync(this.safePath(path)).isFile();
    } catch {
      return false;
    }
  }

  /** 读出沙箱文件的原始字节（发图片用）：与 read 同一套路径守卫和检查-
   *  打开竞速防护，但不做文本解码；大小上限由调用方按通道能力传入。
   *  返回路径按模型契约用正斜杠（不随宿主系统分隔符漂移）。 */
  async readFile(path: string, maxBytes: number): Promise<{ bytes: Buffer; path: string }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    const target = this.safePath(path);
    if (!existsSync(target)) throw new Error(`图片文件不存在：${path}`);
    if (!lstatSync(target).isFile()) throw new Error('只能读取普通文件');
    const fd = openSync(
      target,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('只能读取普通文件');
      if (stat.size > maxBytes)
        throw new SandboxLimitError(`图片超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
      return {
        path: relative(this.root, target).split(sep).join('/') || '.',
        bytes: readFileSync(fd),
      };
    } finally {
      closeSync(fd);
    }
  }

  async list(path: string): Promise<{
    path: string;
    entries: { name: string; kind: string; size: number }[];
    truncated: boolean;
  }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    const target = this.safePath(path);
    if (!existsSync(target)) throw new Error('目录不存在');
    // 目录在前、各自按名字排：她每次看到的清单是同一份，不会时隐时现。
    const all = readdirSync(target, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return {
      path: relative(this.root, target).split(sep).join('/') || '.',
      truncated: all.length > LIST_LIMIT,
      entries: all.slice(0, LIST_LIMIT).map((entry) => {
        const full = join(target, entry.name);
        let size = 0;
        try {
          size = entry.isFile() ? statSync(full).size : 0;
        } catch {
          // 与并发命令竞速：报 0 好过失败。
        }
        return {
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
          size,
        };
      }),
    };
  }

  /** 建目录（管理页文件管理器新建文件夹用）：与 write 同一套路径守卫。 */
  mkdir(path: string): { path: string } {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    const target = this.safePath(path);
    if (existsSync(target) && !lstatSync(target).isDirectory())
      throw new Error('同名文件已存在，建不了目录');
    mkdirSync(target, { recursive: true });
    return { path: relative(this.root, target).split(sep).join('/') || '.' };
  }

  /** 删除沙箱内的文件或目录。这是纯文件系统操作，不经过窝——没配镜像
   *  的主机也有这条路。目录默认必须为空，显式 recursive 才递归删除；
   *  沙箱根本身不可删。 */
  async delete(path: string, recursive = false): Promise<{ deleted: number; path: string }> {
    if (!this.enabled) throw new Error('你现在没有手：动不了文件');
    this.usageCache = undefined;
    const target = this.safePath(path);
    if (target === resolve(this.root)) throw new Error('工作目录本身不能删');
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) throw new Error('文件不存在');
    // lstat 保证删的是链接本身而非其目标；safePath 的 realpath 检查已把
    // 指向沙箱外的符号链接挡在前面。目录分两路：空目录 rmdirSync 即可
    // （Windows 上 rmSync 不带 recursive 删目录会 EISDIR），recursive 才
    // 用递归删除。
    if (stat.isDirectory()) {
      if (!recursive && readdirSync(target).length)
        throw new Error('目录非空；确认后用 recursive 递归删除');
      if (recursive) rmSync(target, { recursive: true, force: false });
      else rmdirSync(target);
    } else rmSync(target, { force: false });
    return { deleted: 1, path: relative(this.root, target).split(sep).join('/') || '.' };
  }

  async run(command: string, signal?: AbortSignal, timeoutMs?: number): Promise<SandboxResult> {
    const started = Date.now();
    if (!this.enabled) throw new Error('你现在没有能跑命令的电脑，做不了这件事');
    const trimmed = command.trim();
    if (!trimmed) throw new Error('命令不能为空');
    if (trimmed.length > 4000) throw new Error('命令过长');
    this.assertWithinQuota();
    this.assertHostWorks();
    const image = this.options.dockerImage?.();
    if (!image) throw new Error('你现在没有能跑命令的电脑，做不了这件事');
    // 一条命令能一口气建很多文件：跑完再查，超了就让下一次调用被拦。
    const result = await this.dockerRun(image, trimmed, started, signal, timeoutMs);
    this.usageCache = undefined;
    if (result.ok) this.assertWithinQuota();
    return result;
  }

  /** 启动时与管理页改了沙箱设置后核对一次窝：不在就建，停了就拉起，对不上
   *  现在的配置或镜像就拆了重建。她的东西都在挂载里（工作目录与家目录），
   *  重建丢的只有容器里她动过的系统部分——那本就不该是她放东西的地方。
   *  失败只记日志——她第一次用的时候还会再试。 */
  async ready(): Promise<void> {
    const image = this.options.dockerImage?.();
    this.nestReady = false;
    if (this.enabled && image && this.hostWorksReady) await this.ensureNest(image);
  }

  /** 只清理本实例带 owner label 的容器；同名外部容器绝不接管。 */
  async stop(): Promise<void> {
    this.nestReady = false;
    await Promise.allSettled(this.nestInflight ? [this.nestInflight] : []);
    try {
      const output = await this.capture('docker', ['inspect', NEST]);
      const info = JSON.parse(output) as Array<{ Config?: { Labels?: Record<string, unknown> } }>;
      const labels = info[0]?.Config?.Labels;
      if (labels?.['little-life.owner'] !== 'little-life') return;
      await this.capture('docker', ['rm', '-f', NEST]).catch(() => {});
    } catch {
      // Docker 不存在或容器已被移除，停止动作视为完成。
    }
  }

  /** 窝的现成状态对一遍（nestIsStale 说了什么算旧窝）：旧窝 rm -f 重建；
   *  没在跑就 start。forceRebuild 用于引擎层 fork 失败（如 PID 耗尽）自愈。 */
  private ensureNest(image: string, forceRebuild = false): Promise<void> {
    if (this.nestInflight) return this.nestInflight;
    const p = this.ensureNestOnce(image, forceRebuild).finally(() => {
      if (this.nestInflight === p) this.nestInflight = undefined;
    });
    this.nestInflight = p;
    return p;
  }

  private async ensureNestOnce(image: string, forceRebuild = false): Promise<void> {
    const network = this.options.network();
    const works = this.options.dockerWorks?.() ?? this.root;
    const tz = this.options.timeZone?.() || process.env.TZ || 'UTC';
    const memoryMb = this.options.memoryLimitMb?.() ?? 0;
    let existing: NestState | undefined;
    try {
      const info = JSON.parse(await this.capture('docker', ['inspect', NEST])) as {
        State?: { Running?: unknown };
        Image?: unknown;
        HostConfig?: {
          NetworkMode?: unknown;
          Memory?: unknown;
          Init?: unknown;
          PidsLimit?: unknown;
        };
        Config?: { Env?: unknown; Labels?: unknown };
        Mounts?: { Destination?: unknown; Source?: unknown }[];
      }[];
      const node = info[0] ?? {};
      const env = Array.isArray(node.Config?.Env) ? node.Config.Env : [];
      const sourceOf = (destination: string): string =>
        String(node.Mounts?.find((mount) => mount.Destination === destination)?.Source ?? '');
        const labels = node.Config?.Labels && typeof node.Config.Labels === 'object'
          ? node.Config.Labels as Record<string, unknown>
          : {};
        existing = {
          running: Boolean(node.State?.Running),
          image: String(node.Image ?? ''),
          network: String(node.HostConfig?.NetworkMode ?? ''),
          works: sourceOf('/work'),
          home: sourceOf('/home/node'),
          memoryBytes: Number(node.HostConfig?.Memory ?? 0),
          tz: String(env.find((item) => String(item).startsWith('TZ=')) ?? '').slice(3),
          init: Boolean(node.HostConfig?.Init),
          pidsLimit: Number(node.HostConfig?.PidsLimit ?? 0),
          owner: typeof labels['little-life.owner'] === 'string' ? labels['little-life.owner'] : undefined,
        };

    } catch {
      existing = undefined; // 容器不存在 / 引擎不可用：走新建
    }
    if (existing && existing.owner !== 'little-life') {
      this.options.onError?.(new Error(`容器 ${NEST} 已存在但不是 little-life 创建的，拒绝接管或删除`));
      return;
    }
    // 本地此刻的这个镜像：部署拉了新版本，它的 ID 就变了，旧窝随之重建。
    let current = '';
    try {
      const [latest] = JSON.parse(await this.capture('docker', ['image', 'inspect', image])) as {
        Id?: unknown;
      }[];
      current = String(latest?.Id ?? '');
    } catch {
      /* 镜像还没到本地：旧窝先住着，重建也会失败 */
    }
    const want = {
      image: current,
      network: network ? 'bridge' : 'none',
      works,
      home: nestHomeOf(works),
      memoryBytes: memoryMb > 0 ? memoryMb * 1024 * 1024 : 0,
      tz,
      pidsLimit: 256,
    };
    try {
      if (forceRebuild || !existing || nestIsStale(existing, want)) {
        if (existing || forceRebuild)
          await this.capture('docker', ['rm', '-f', NEST]).catch(() => '');
        await this.runNest(image).catch(async (error) => {
          // 与外部手动启动/上一轮残留竞争同名容器：确认现在已在跑就不再视为失败
          await this.capture('docker', ['start', NEST]).catch(() => {
            throw error;
          });
        });
      } else if (!existing.running) await this.capture('docker', ['start', NEST]);
      this.nestReady = true;
    } catch (error) {
      // 建/拉起失败：不假装窝已就绪，下一次 run 会再试（并再次上报错误）。
      this.options.onError?.(error);
    }
  }

  private runNest(image: string): Promise<string> {
    const works = this.options.dockerWorks?.() ?? this.root;
    // 家目录先在数据目录里建出来：进程以她的 uid 跑，建出来的目录属主就是
    // 她，窝里写得进去。它是工作目录的兄弟目录——挂进窝的是它在宿主上的路径。
    mkdirSync(nestHomeOf(this.root), { recursive: true });
    const spec = dockerSpec(
      NEST,
      this.options.network(),
      works,
      nestHomeOf(works),
      this.options.timeZone?.() || process.env.TZ || 'UTC',
      this.options.memoryLimitMb?.() ?? 0,
    );
    return this.capture('docker', ['run', '-d', ...spec, image, 'sleep', 'infinity']);
  }

  /** 在窝里跑一条命令：setsid 起独立进程组并打上唯一 token，超时/取消时按
   *  token 精确杀掉容器内整个进程组（不再只杀宿主 docker CLI 留下孤儿僵尸）。
   *  引擎层启动失败（125 / OCI fork 失败 255，命令根本没执行）自动重建窝并重试一次。 */
  private async dockerRun(
    image: string,
    command: string,
    started: number,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    const budgetMs = timeoutMs !== undefined ? Math.max(0, timeoutMs) : this.commandTimeoutMs;
    const budgetLeft = () => budgetMs - (Date.now() - started);
    if (!this.nestReady) await this.ensureNest(image);
    if (!this.nestReady) throw new Error('隔离沙箱窝还没有就绪，命令没有执行');
    if (signal?.aborted || (budgetMs > 0 && budgetLeft() <= 0))
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: signal?.aborted ? '\n命令被中断。' : '\n命令超时，已被终止。',
        truncated: false,
        durationMs: Date.now() - started,
        timedOut: budgetMs > 0 && budgetLeft() <= 0 && !signal?.aborted,
      };
    const first = await this.execOnce(command, started, signal, budgetLeft);
    if (
      !first.engineBroken ||
      signal?.aborted ||
      (budgetMs > 0 && Date.now() - started >= budgetMs)
    )
      return first.result;
    this.nestReady = false;
    this.options.onError?.(
      new Error(`沙箱窝引擎启动失败（code=${first.result.code}），重建窝后重试`),
    );
    await this.ensureNest(image, true);
    if (signal?.aborted || (budgetMs > 0 && budgetLeft() <= 0)) return first.result;
    return (await this.execOnce(command, started, signal, budgetLeft)).result;
  }

  private execOnce(
    command: string,
    started: number,
    signal?: AbortSignal,
    remainingMs?: () => number,
  ): Promise<{ result: SandboxResult; engineBroken: boolean }> {
    const limitMs = remainingMs ? Math.floor(remainingMs()) : this.commandTimeoutMs;
    const token = `littlelife${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let stdout = '',
      stderr = '',
      timedOut = false,
      settled = false;
    const cap = (chunk: Buffer, current: string): string =>
      current.length >= this.outputLimit
        ? current
        : (current + chunk.toString('utf8')).slice(0, this.outputLimit);
    return new Promise((resolvePromise) => {
      const child = spawn(
        'docker',
        [
          'exec',
          '--env',
          `LITTLE_LIFE_RUN_ID=${token}`,
          '--env',
          'HOME=/home/node',
          '--env',
          'PIP_USER=1',
          '--env',
          'PIP_BREAK_SYSTEM_PACKAGES=1',
          NEST,
          'setsid',
          'sh',
          '-c',
          command,
          token,
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      let timer: NodeJS.Timeout | undefined;
      let settleTimer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const cleanupProcessGroup = () => {
        // 用容器内 sh 扫 /proc 找带本次 token 的进程，按 PGID 整组 SIGKILL，
        // 再顺手杀掉 token 本身。清理命令失败不影响宿主侧收尾。
        const cleaner = spawn(
          'docker',
          ['exec', '--env', `LITTLE_LIFE_RUN_ID=${token}`, NEST, 'sh', '-c', KILL_GROUP_SCRIPT],
          { stdio: 'ignore', windowsHide: true },
        );
        cleaner.on('error', () => {});
      };
      const finish = (code: number | null, spawnFailed = false) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (settleTimer) clearTimeout(settleTimer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        // 125 是引擎保留码；podman/crun fork 不出进程（PID 耗尽）时返回 255
        // 并在 stderr 带 OCI runtime error。仅这类「命令根本没跑」才安全重跑。
        const engineBroken =
          !spawnFailed &&
          !deadlineSignalAborted(signal) &&
          (code === 125 ||
            ((code === 126 || code === 255) &&
              stdout === '' &&
              /OCI runtime|crun:|runc:|Resource temporarily unavailable|no such container|is not running/i.test(
                stderr,
              )));
        // 业务命令非 0 退出（grep 未命中、测试红）是正常执行结果，不代表窝坏了；
        // 只有引擎层根本没跑起来才重建窝，否则下一条命令白白 docker inspect。
        if (engineBroken) this.nestReady = false;
        resolvePromise({
          result: {
            ok: code === 0 && !timedOut && !signal?.aborted && !spawnFailed,
            code,
            stdout,
            stderr,
            truncated: stdout.length >= this.outputLimit || stderr.length >= this.outputLimit,
            durationMs: Date.now() - started,
            timedOut,
          },
          engineBroken,
        });
      };
      const interrupt = (isTimeout: boolean) => {
        if (settled || settleTimer) return;
        timedOut = isTimeout;
        stderr = cap(Buffer.from(isTimeout ? '\n命令超时，已被终止。' : '\n命令被中断。'), stderr);
        this.kill(child.pid);
        cleanupProcessGroup();
        // 兜底硬收尾：若逃逸 PGID 的孤儿进程仍持有管道或 docker CLI 卡死不 close，
        // 最多再等 5 秒即销毁句柄结算，绝不让外层 turn / runLoop 永久卡死。
        const graceMs = Math.max(50, this.options.killSettleMs || 5_000);
        settleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish(null);
        }, graceMs);
        settleTimer.unref?.();
      };
      const onTimeout = () => interrupt(true);
      onAbort = () => interrupt(false);
      if (limitMs > 0) timer = setTimeout(onTimeout, limitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stdout?.on('data', (b: Buffer) => (stdout = cap(b, stdout)));
      child.stderr?.on('data', (b: Buffer) => (stderr = cap(b, stderr)));
      child.on('error', (error) => {
        this.options.onError?.(error);
        stderr += '\n电脑这会儿开不了机，跑不了命令——过一会儿再试';
        finish(null, true);
      });
      child.on('close', (code) => {
        // 超时/取消后孤儿进程可能逃逸 PGID 并继续持有 stdout 管道：已杀完进程组，
        // 立刻销毁本地流句柄，不再傻等永远不来的 EOF。
        if (timedOut || signal?.aborted) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
        }
        finish(code);
      });
    });
  }

  /** 跑一个 docker 命令并收 stdout（inspect / rm / run / start 都用它）：
   *  非零退出或引擎缺席都抛错，由调用方决定怎么处置。 */
  private capture(bin: string, args: string[]): Promise<string> {
    const timeoutMs = this.controlTimeoutMs;
    if (bin === 'docker' && this.options.dockerCapture) {
      return new Promise((resolvePromise, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('docker 控制命令超时'));
        }, timeoutMs);
        timer.unref?.();
        this.options.dockerCapture!(args).then(
          (output) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolvePromise(output);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    }
    return new Promise((resolvePromise, reject) => {
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const outputLimit = 1 * 1024 * 1024;
      let out = '',
        err = '',
        settled = false,
        timer: NodeJS.Timeout | undefined;
      const kill = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程已经退出。
        }
      };
      const finish = (error?: Error, timedOut = false) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) {
          if (timedOut) kill();
          reject(error);
        } else {
          resolvePromise(out);
        }
      };
      timer = setTimeout(() => finish(new Error('docker 控制命令超时'), true), timeoutMs);
      timer.unref?.();
      const append = (current: string, chunk: Buffer): string =>
        (current + chunk.toString('utf8')).slice(0, outputLimit);
      child.stdout.on('data', (c: Buffer) => {
        out = append(out, c);
        if (out.length >= outputLimit) finish(new Error('docker 控制命令输出过大'), true);
      });
      child.stderr.on('data', (c: Buffer) => {
        err = append(err, c);
        if (err.length >= outputLimit) finish(new Error('docker 控制命令输出过大'), true);
      });
      child.on('error', (error) => finish(new Error(`docker 不可用：${error.message}`)));
      child.on('close', (code) => {
        if (code === 0) finish();
        else finish(new Error(err.trim() || `docker ${args[0]} 退出码 ${code}`));
      });
    });
  }

  private kill(pid?: number): void {
    if (!pid) return;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已经退出。
    }
  }

  /** 设置页展示的隔离真相。 */
  isolationInfo(): { level: 'persistent-workshop' | 'none'; note: string; network: string } {
    const image = this.options.dockerImage?.();
    return {
      level: image && this.hostWorksReady ? 'persistent-workshop' : 'none',
      note:
        image && !this.hostWorksReady
          ? '已配置沙箱镜像，但当前运行在容器内且未设置 LITTLE_LIFE_SANDBOX_WORKS（宿主工作目录绝对路径）：为避免把容器路径错传给宿主引擎，已暂停跑命令（读写文件不受影响）。'
          : image
            ? `她的窝：固定名常驻容器（${image}），restart unless-stopped 崩溃自拉起；工作目录与家目录都挂在外面，镜像更新时窝整个重建，她攒的东西照样跟着走。cap 全卸、no-new-privileges、pids/内存/CPU 三限，数据库与密钥不可见。`
            : '未配置 LITTLE_LIFE_SANDBOX_IMAGE：她的窝没建，她跑不了命令（读写文件不受影响）。',
      network: this.options.network() ? '已启用（窝里能上网）' : '已禁用（窝里没有网）',
    };
  }
}

const stripSlash = (value: string): string => value.replace(/\/+$/, '') || '/';
