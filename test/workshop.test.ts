import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox, dockerSpec } from '../src/sandbox.js';

// 她的窝（常驻容器）：不碰真 docker——真 docker 交互只在配置
// ATRI_SANDBOX_IMAGE 的生产冒烟（见最后一条）。

test('没配镜像：窝的汇报说清楚，跑命令被拒绝（没有手）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
  });
  try {
    const info = sandbox.isolationInfo();
    assert.equal(info.level, 'none');
    assert.ok(info.note.includes('ATRI_SANDBOX_IMAGE'));
    // 读写文件不经过窝，照常；跑命令没有落脚的地方，如实拒绝。
    await sandbox.write('note.txt', ' hi ');
    assert.equal((await sandbox.read('note.txt')).content, ' hi ');
    await assert.rejects(() => sandbox.run('true'), /没有能跑命令的电脑/);
    // 拒绝的话里不该有系统术语
    await assert.rejects(
      () => sandbox.run('true'),
      (error: Error) => !/nsjail|沙箱|沙盒|容器/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('关闭沙箱：动文件的话也是她听得懂的说法', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => false,
    network: () => false,
    sizeLimitBytes: () => 0,
  });
  try {
    await assert.rejects(() => sandbox.write('a.txt', 'x'), /你现在没有手/);
    await assert.rejects(() => sandbox.list('.'), /你现在没有手/);
    await assert.rejects(() => sandbox.run('ls'), /没有能跑命令的电脑/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('配了镜像：窝的汇报带镜像名与常驻语义', () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
    dockerImage: () => 'node:24-slim',
  });
  try {
    const info = sandbox.isolationInfo();
    assert.equal(info.level, 'persistent-workshop');
    assert.ok(info.note.includes('node:24-slim'));
    assert.ok(info.note.includes('常驻'), 'note 应说明常驻语义');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('窝的启动参数：锁真身（名字、自拉起、三限、工作目录挂载）', () => {
  const spec = dockerSpec('atri-sandbox', false, '/works', 'Asia/Shanghai', 2048);
  assert.equal(spec[spec.indexOf('--name') + 1], 'atri-sandbox');
  assert.ok(spec.includes('--restart') && spec.includes('unless-stopped'));
  assert.ok(spec.includes('--cap-drop=ALL'));
  assert.ok(spec.includes('--security-opt=no-new-privileges'));
  assert.ok(spec.includes('--pids-limit=64'));
  // 内存限随设置：她配置的 memoryLimitMb 进容器，0 = 不限。
  assert.equal(spec[spec.indexOf('--memory') + 1], '2048m');
  assert.ok(spec.includes('--cpus=1'));
  assert.equal(spec[spec.indexOf('--network') + 1], 'none');
  assert.ok(spec.includes('--workdir=/work'), '命令落在她的工作目录里');
  assert.ok(spec.some((item) => item.startsWith('type=bind')));
  const unlimited = dockerSpec('atri-sandbox', false, '/works', 'Asia/Shanghai', 0);
  assert.ok(!unlimited.includes('--memory'), 'memoryLimitMb=0 时不限内存');
  assert.equal(dockerSpec('n', true, '/w', 'UTC', 1)[spec.indexOf('--network') + 1], 'bridge');
});

test('目录清单：目录在前、按名字排，超出上限明说而不是静默截断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 0,
  });
  try {
    mkdirSync(join(root, 'sandbox', 'zdir'));
    for (let i = 0; i < 205; i++)
      writeFileSync(join(root, 'sandbox', `f${String(i).padStart(3, '0')}.txt`), 'x');
    const listed = await sandbox.list('.');
    assert.equal(listed.truncated, true);
    assert.equal(listed.entries.length, 200);
    assert.equal(listed.entries[0]!.name, 'zdir', '目录排在文件前面');
    assert.equal(listed.entries[1]!.name, 'f000.txt');
    assert.equal(listed.entries[199]!.name, 'f198.txt');
    const small = await sandbox.list('zdir');
    assert.equal(small.truncated, false);
    assert.deepEqual(small.entries, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('工作目录满了：拒绝写入，话里带占用量', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  let limit = 0;
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => limit,
  });
  try {
    await sandbox.write('a.txt', 'aaaa');
    limit = 5;
    await assert.rejects(
      () => sandbox.write('b.txt', 'bbbb'),
      /工作目录满了（0\.0 MB \/ 0\.0 MB）/,
    );
    // 不超的时候照常写
    await sandbox.write('b.txt', 'b');
    assert.equal((await sandbox.read('b.txt')).content, 'b');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('真 docker 在时跑一条 echo（冒烟，无 docker 则跳过）', async () => {
  const available = await new Promise<boolean>((resolve) => {
    const child = realSpawn('docker', ['version', '--format', 'ok'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  // 无 docker 环境（本地）：窝的不变式由上面几条锁住。
  if (!available) return;
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  const workdir = join(root, 'sandbox');
  const errors: unknown[] = [];
  const sandbox = new Sandbox(workdir, {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
    timeoutMs: () => 60_000,
    timeZone: () => 'Asia/Shanghai',
    memoryLimitMb: () => 256,
    dockerImage: () => 'node:24-slim',
    // 窝的 /work 就是工作目录本身——线上的手眼分裂正是这两处指了不同的地方。
    dockerWorks: () => workdir,
    onError: (error) => errors.push(error),
  });
  try {
    // 跑测试的机器 uid 多半不是 1000（窝里以 node 跑）：目录与文件得让它进得去、
    // 读得了。线上的工作目录属主就是窝的 uid，不存在这道坎。
    chmodSync(workdir, 0o777);
    await sandbox.ready();
    const result = await sandbox.run('echo hello-workshop');
    assert.equal(result.ok, true, `stderr: ${result.stderr}`);
    assert.ok(result.stdout.includes('hello-workshop'));
    assert.deepEqual(errors, []);
    // 手眼同体：文件工具写下的，窝里读得到；窝里写下的，文件工具看得见。
    await sandbox.write('from-hand.txt', 'written by write_file');
    chmodSync(join(workdir, 'from-hand.txt'), 0o644);
    const cat = await sandbox.run('cat from-hand.txt');
    assert.equal(
      cat.stdout.trim(),
      'written by write_file',
      `窝里要能读到 write_file 写下的文件（stderr: ${cat.stderr.trim()}）`,
    );
    await sandbox.run('echo from-nest > from-nest.txt');
    assert.equal((await sandbox.read('from-nest.txt')).content.trim(), 'from-nest');
    // 命令落在工作目录里，时区跟着她走。
    const where = await sandbox.run('pwd');
    assert.equal(where.stdout.trim(), '/work', `stderr: ${where.stderr.trim()}`);
    assert.equal((await sandbox.run('echo $TZ')).stdout.trim(), 'Asia/Shanghai');
  } finally {
    // 测试建的窝随测试走：不留一个常驻容器在跑测试的机器上。
    await new Promise<void>((resolve) =>
      realSpawn('docker', ['rm', '-f', 'atri-sandbox'], { stdio: 'ignore', windowsHide: true })
        .on('close', () => resolve())
        .on('error', () => resolve()),
    );
    rmSync(root, { recursive: true, force: true });
  }
});
