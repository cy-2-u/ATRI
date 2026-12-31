import { spawn } from 'node:child_process';
import { dirname } from 'node:path';

export interface IsolatedCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface BubblewrapOptions {
  root: string;
  home: string;
  timeZone: () => string;
  network: () => boolean;
  timeoutMs: () => number;
  outputLimit?: number;
  spawnCommand?: typeof spawn;
  /** 仅供进程控制单测跳过真实隔离预检，生产 runner 不注入。 */
  skipProbe?: boolean;
}

/** bwrap 是执行边界，不是工作区路径边界；父进程永不把宿主 shell 当降级后端。 */
export function bubblewrapSpec(root: string, home: string, network: boolean, timeZone: string): string[] {
  return [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    ...(network ? ['--share-net'] : ['--unshare-net']),
    '--die-with-parent', '--new-session', '--clearenv',
    '--setenv', 'HOME', '/home/life', '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
    '--setenv', 'TZ', timeZone, '--setenv', 'TMPDIR', '/tmp',
    // 外层容器的 procfs 遮蔽会让嵌套 proc 挂载被内核拒绝；空白 tmpfs 不继承外层进程环境。
    '--tmpfs', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', '/usr', '/usr',
    ...(network ? ['--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf', '--ro-bind', '/etc/ssl/certs', '/etc/ssl/certs'] : []),
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--bind', root, '/work', '--bind', home, '/home/life',
    '--chdir', '/work', '--', '/bin/sh', '-c',
  ];
}

export class BubblewrapRunner {
  private readonly active = new Set<{ child: ReturnType<typeof spawn>; kill: () => void }>();
  private checked = false;
  private checking?: Promise<void>;
  private unavailable?: string;

  constructor(private readonly options: BubblewrapOptions) {
    this.checked = options.skipProbe === true;
  }

  get available(): boolean { return this.checked && !this.unavailable; }
  get detail(): string | undefined { return this.unavailable; }

  async ready(): Promise<void> {
    if (this.checked) {
      if (this.unavailable) throw new Error(this.unavailable);
      return;
    }
    if (this.checking) return this.checking;
    this.checking = this.probe().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async probe(): Promise<void> {
    if (process.platform !== 'linux') {
      this.unavailable = '当前系统不支持 Linux 命名空间，命令未执行；请使用随附 Linux 镜像';
      this.checked = true;
      throw new Error(this.unavailable);
    }
    const result = await this.execute('printf ready', 5_000, undefined, true);
    this.checked = true;
    if (!result.ok || result.stdout !== 'ready') {
      const detail = result.stderr.trim().replace(/[\r\n]+/g, ' ').slice(0, 500);
      this.unavailable = `镜像内的命名空间沙箱不可用，命令未执行；不会回退宿主 shell${detail ? `：${detail}` : ''}`;
      throw new Error(this.unavailable);
    }
  }

  async stop(): Promise<void> {
    for (const item of [...this.active]) item.kill();
  }

  async run(command: string, signal?: AbortSignal, timeoutMs?: number): Promise<IsolatedCommandResult> {
    await this.ready();
    if (!command.trim() || command.length > 4_000) throw new Error('命令为空或过长');
    return this.execute(command, timeoutMs ?? this.options.timeoutMs(), signal, false);
  }

  private execute(command: string, timeoutMs: number, signal: AbortSignal | undefined, probe: boolean): Promise<IsolatedCommandResult> {
    const started = Date.now();
    const limit = this.options.outputLimit ?? 256 * 1024;
    const args = [...bubblewrapSpec(this.options.root, this.options.home, this.options.network(), this.options.timeZone()), command];
    const spawnCommand = this.options.spawnCommand ?? spawn;
    return new Promise((resolve) => {
      let stdout = '', stderr = '', timedOut = false, stopped = false, settled = false, truncated = false;
      let stdoutBytes = 0, stderrBytes = 0;
      const child = spawnCommand('bwrap', args, {
        cwd: dirname(this.options.root), env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true,
      });
      let timer: NodeJS.Timeout | undefined;
      let settle: NodeJS.Timeout | undefined;
      const clip = (current: string, used: number, chunk: Buffer): string => {
        if (used >= limit) { truncated = true; return current; }
        if (chunk.length > limit - used) truncated = true;
        return current + chunk.subarray(0, Math.max(0, limit - used)).toString('utf8');
      };
      const kill = () => {
        try { process.kill(-(child.pid ?? 0), 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } }
      };
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (settle) clearTimeout(settle);
        signal?.removeEventListener('abort', abort);
        if (activeItem) this.active.delete(activeItem);
        resolve({ ok: code === 0 && !timedOut && !signal?.aborted && !stopped, code, stdout, stderr,
          truncated, durationMs: Date.now() - started, timedOut });
      };
      const interrupt = (timeout: boolean) => {
        if (settled || settle) return;
        timedOut = timeout;
        stopped = !timeout;
        stderr = `${stderr}\n${timeout ? '命令超时，已终止。' : '命令已停止。'}`.slice(0, limit);
        kill();
        settle = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(null); }, 2_000);
        settle.unref?.();
      };
      const abort = () => interrupt(false);
      const activeItem = { child, kill };
      this.active.add(activeItem);
      if (timeoutMs > 0) timer = setTimeout(() => interrupt(true), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.stdout?.on('data', (chunk: Buffer) => { stdout = clip(stdout, stdoutBytes, chunk); stdoutBytes += chunk.length; });
      child.stderr?.on('data', (chunk: Buffer) => { stderr = clip(stderr, stderrBytes, chunk); stderrBytes += chunk.length; });
      child.on('error', (error) => {
        if (probe) this.unavailable = `隔离执行器不可用：${error.message}`;
        stderr = clip(stderr, stderrBytes, Buffer.from(`\n隔离执行器没有启动：${error.message}`));
        finish(null);
      });
      child.on('close', finish);
    });
  }
}
