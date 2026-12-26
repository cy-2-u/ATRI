import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Sandbox, dockerSpec, nestHomeOf, nestIsStale, type NestState } from '../src/sandbox.js';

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

test('窝的启动参数：锁真身（名字、自拉起、以 node 跑、三限、工作目录与家的挂载）', () => {
  const spec = dockerSpec('atri-sandbox', false, '/works', '/home', 'Asia/Shanghai', 2048);
  assert.equal(spec[spec.indexOf('--name') + 1], 'atri-sandbox');
  assert.ok(spec.includes('--restart') && spec.includes('unless-stopped'));
  // 以 node 跑：工作目录与家的属主就是她本人（uid 1000），窝里写得进去。
  assert.equal(spec[spec.indexOf('--user') + 1], 'node');
  assert.ok(spec.includes('--cap-drop=ALL'));
  assert.ok(spec.includes('--security-opt=no-new-privileges'));
  assert.ok(spec.includes('--init'), 'PID 1 是 init 收割僵尸');
  assert.ok(spec.includes('--pids-limit=256'));
  // 内存限随设置：她配置的 memoryLimitMb 进容器，0 = 不限。
  assert.equal(spec[spec.indexOf('--memory') + 1], '2048m');
  assert.ok(spec.includes('--cpus=1'));
  assert.equal(spec[spec.indexOf('--network') + 1], 'none');
  assert.ok(spec.includes('--workdir=/work'), '命令落在她的工作目录里');
  // 两样东西挂在容器外面：工作目录与家——重建窝也跟着走。
  assert.deepEqual(
    spec.filter((item) => item.startsWith('type=bind')),
    ['type=bind,src=/works,dst=/work', 'type=bind,src=/home,dst=/home/node'],
  );
  const unlimited = dockerSpec('atri-sandbox', false, '/works', '/home', 'Asia/Shanghai', 0);
  assert.ok(!unlimited.includes('--memory'), 'memoryLimitMb=0 时不限内存');
  assert.equal(
    dockerSpec('n', true, '/w', '/h', 'UTC', 1)[spec.indexOf('--network') + 1],
    'bridge',
  );
});

test('她的家在工作目录旁边：备份、恢复、挂载认的是同一份推导', () => {
  const root = join(resolve(tmpdir()), 'atri-nest-home-probe');
  assert.equal(nestHomeOf(join(root, 'sandbox')), join(root, 'nest-home'));
  assert.equal(nestHomeOf(`${join(root, 'sandbox')}/`), join(root, 'nest-home'));
});

test('窝的重建判定：镜像换了、家没挂、任一配置改了都算旧窝；镜像没到本地不判', () => {
  const want = {
    image: 'sha256:abc',
    network: 'bridge',
    works: '/srv/data/sandbox/',
    home: '/srv/data/nest-home',
    memoryBytes: 2048 * 1024 * 1024,
    tz: 'Asia/Shanghai',
  };
  const fresh: NestState = {
    running: true,
    image: 'abc',
    network: 'bridge',
    works: '/srv/data/sandbox',
    home: '/srv/data/nest-home',
    memoryBytes: 2048 * 1024 * 1024,
    tz: 'Asia/Shanghai',
    init: true,
    pidsLimit: 256,
  };
  assert.equal(
    nestIsStale(fresh, want),
    false,
    '镜像 ID 带不带 sha256: 前缀、路径带不带尾斜杠，都是同一个',
  );
  assert.equal(nestIsStale({ ...fresh, image: 'sha256:def' }, want), true, '部署了新版本');
  assert.equal(nestIsStale({ ...fresh, home: '' }, want), true, '上线前的旧窝没有挂家目录');
  for (const changed of [
    { network: 'none' },
    { works: '/elsewhere' },
    { home: '/elsewhere/nest-home' },
    { memoryBytes: 0 },
    { tz: 'UTC' },
    { init: false },
    { pidsLimit: 64 },
  ])
    assert.equal(nestIsStale({ ...fresh, ...changed }, want), true, JSON.stringify(changed));
  // 镜像刚拉失败、还没到本地：重建也会失败，旧窝先住着。
  assert.equal(nestIsStale({ ...fresh, image: 'sha256:old' }, { ...want, image: '' }), false);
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

test('覆盖写不占额外配额：大文件原位重写不误报目录满，配额写删后即时反映', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-workshop-'));
  let limit = 100;
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => limit,
  });
  try {
    await sandbox.write('big.txt', 'x'.repeat(60));
    // 旧代码按 60+60 > 100 拒绝覆盖写；扣除旧文件大小后 60 <= 100 应放行。
    await sandbox.write('big.txt', 'y'.repeat(80));
    assert.equal((await sandbox.read('big.txt')).content.length, 80);
    // 追加是净新增：80 + 30 > 100 必须拒。
    await assert.rejects(() => sandbox.write('big.txt', 'z'.repeat(30), true), /工作目录满了/);
    await sandbox.write('big.txt', 'z'.repeat(15), true);
    assert.equal((await sandbox.read('big.txt')).content.length, 95);
    // 删除释放空间后立刻可写（usage 缓存已被主动失效，不等 TTL）。
    await sandbox.delete('big.txt');
    await sandbox.write('fresh.txt', 'q'.repeat(90));
    assert.equal(sandbox.usage().bytes, 90);
    limit = 50;
    await assert.rejects(() => sandbox.write('small.txt', '1'), /工作目录满了/);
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
  // 她的家：工作目录的兄弟目录，窝的 /home/node 挂的就是它。
  const home = nestHomeOf(workdir);
  let memoryMb = 256;
  const errors: unknown[] = [];
  const sandbox = new Sandbox(workdir, {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
    timeoutMs: () => 60_000,
    timeZone: () => 'Asia/Shanghai',
    memoryLimitMb: () => memoryMb,
    dockerImage: () => 'node:24-slim',
    // 窝的 /work 就是工作目录本身——线上的手眼分裂正是这两处指了不同的地方。
    dockerWorks: () => workdir,
    onError: (error) => errors.push(error),
  });
  /** 窝容器的某个字段（经引擎现查）。 */
  const nestField = (format: string): Promise<string> =>
    new Promise((resolvePromise, reject) => {
      const child = realSpawn('docker', ['inspect', '-f', format, 'atri-sandbox'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0
          ? resolvePromise(out.trim())
          : reject(new Error(`docker inspect 退出码 ${code}`)),
      );
    });
  try {
    // 跑测试的机器 uid 多半不是 1000（窝里以 node 跑）：目录与文件得让它进得去、
    // 读得了。线上的工作目录与家属主就是窝的 uid，不存在这道坎。
    chmodSync(workdir, 0o777);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o777);
    await sandbox.ready();
    const firstStart = await nestField('{{.State.StartedAt}}');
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
    // 她的家挂在容器外面：窝里的家就是宿主上的 nest-home，写到家的东西落在那儿。
    assert.equal((await sandbox.run('echo $HOME')).stdout.trim(), '/home/node');
    const wrote = await sandbox.run('echo my-notes > $HOME/notes.txt');
    assert.equal(wrote.ok, true, `窝里要能写自己的家（stderr: ${wrote.stderr.trim()}）`);
    assert.equal(readFileSync(join(home, 'notes.txt'), 'utf8').trim(), 'my-notes');
    assert.deepEqual(
      (await nestField('{{range .Mounts}}{{.Destination}} {{end}}')).trim().split(/\s+/).sort(),
      ['/home/node', '/work'],
    );
    // 镜像与配置都没变：再核对一次也不重建（她攒的环境不白丢）。
    await sandbox.ready();
    assert.equal(await nestField('{{.State.StartedAt}}'), firstStart, '没变化不该重建');
    // 配置变了（管理页调了内存上限）：旧窝拆了重建——家还挂着，里面的东西还在。
    memoryMb = 128;
    await sandbox.ready();
    assert.notEqual(await nestField('{{.State.StartedAt}}'), firstStart, '配置变了该重建');
    assert.equal(await nestField('{{.HostConfig.Memory}}'), String(128 * 1024 * 1024));
    assert.equal(readFileSync(join(home, 'notes.txt'), 'utf8').trim(), 'my-notes');
    assert.deepEqual(errors, []);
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
