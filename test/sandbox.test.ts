import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bubblewrapSpec, BubblewrapRunner } from '../src/environment/bubblewrap.js';
import { nestHomeOf, SandboxHand, type SandboxOptions } from '../src/environment/sandbox-hand.js';

function options(overrides: Partial<SandboxOptions> = {}): SandboxOptions {
  return { enabled: () => true, sizeLimitBytes: () => 1_024, network: () => false, ...overrides };
}

test('文件工作区独立保留；命令未启动时不冒充隔离沙箱', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hand = new SandboxHand(join(root, 'workspace'), options());
  assert.equal(existsSync(nestHomeOf(hand.root)), true);
  assert.deepEqual(await hand.write('notes/today.txt', '雨停了'), { bytes: 9, path: 'notes/today.txt' });
  assert.deepEqual(await hand.read('notes/today.txt'), { content: '雨停了', path: 'notes/today.txt' });
  assert.equal((await hand.list('notes')).entries[0]?.name, 'today.txt');
  await hand.write('notes/deeper/second.txt', '另一页');
  assert.deepEqual(hand.search('today').entries.map((entry) => entry.path), ['notes/today.txt']);
  assert.deepEqual(hand.search('', 'notes').entries.map((entry) => entry.path), ['notes/deeper', 'notes/deeper/second.txt', 'notes/today.txt']);
  assert.throws(() => hand.search('', '../outside'), /超出了你的工作目录/);
  assert.throws(() => hand.safePath('../outside.txt'), /超出了你的工作目录/);
  assert.equal(hand.isolationInfo().level, 'files-only');
  await hand.stop();
  assert.deepEqual(await hand.read('notes/today.txt'), { content: '雨停了', path: 'notes/today.txt' });
});

test('工作区关闭时不写文件，配额超限不会留下部分内容', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hand = new SandboxHand(root, options({ enabled: () => false }));
  await assert.rejects(hand.write('blocked.txt', '不能写'), /工作区已关闭/);
  const limited = new SandboxHand(root, options({ sizeLimitBytes: () => 4 }));
  await assert.rejects(limited.write('too-large.txt', '12345'), /工作目录已满/);
  assert.equal(limited.usage().bytes, 0);
});

test('bubblewrap 规格默认无网络，只开放工作区和独立家目录', () => {
  const spec = bubblewrapSpec('/data/workspace', '/data/nest-home', false, 'Asia/Shanghai');
  for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--die-with-parent', '--clearenv']) assert.ok(spec.includes(flag), flag);
  assert.equal(spec.includes('--share-net'), false);
  assert.equal(spec.includes('--ro-bind'), true);
  assert.ok(spec.includes('/data/workspace') && spec.includes('/data/nest-home'));
  assert.equal(spec.includes('/data/life.sqlite'), false);
  const procIndex = spec.indexOf('/proc');
  assert.equal(spec.includes('--proc'), false);
  assert.deepEqual(spec.slice(procIndex - 1, procIndex + 1), ['--tmpfs', '/proc']);
  assert.deepEqual(spec.slice(-3), ['--', '/bin/sh', '-c']);
  assert.equal(bubblewrapSpec('/data/workspace', '/data/nest-home', true, 'Asia/Shanghai').includes('--share-net'), true);
});

test('假执行器显式通过预检，生产预检仍要求真实 ready', async () => {
  const runner = new BubblewrapRunner({ root: '.', home: '.', timeZone: () => 'UTC', network: () => false, timeoutMs: () => 1000, skipProbe: true });
  assert.equal(runner.available, true);
  const checked = new BubblewrapRunner({ root: '.', home: '.', timeZone: () => 'UTC', network: () => false, timeoutMs: () => 1000 });
  assert.equal(checked.available, false);
});

test('执行器控制逻辑：只传最小环境，限制输出并取消活动命令', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let observedOutput!: () => void;
  const hasOutput = new Promise<void>((resolve) => { observedOutput = resolve; });
  const fakeSpawn = ((_command: string, _args: string[], options: { env: Record<string, string> }) => {
    assert.deepEqual(Object.keys(options.env), ['PATH']);
    const child = spawn(process.execPath, ['-e', "process.stdout.write('1234567890');setTimeout(()=>{},10000)"], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.once('data', observedOutput);
    return child;
  }) as typeof spawn;
  const controlled = new BubblewrapRunner({ root, home: join(root, 'home'), timeZone: () => 'Asia/Shanghai', network: () => false, timeoutMs: () => 5_000, outputLimit: 8, spawnCommand: fakeSpawn, skipProbe: true });
  const controller = new AbortController();
  const running = controlled.run('not-a-real-command', controller.signal);
  await controlled.ready();
  assert.equal(controlled.available, true);
  await hasOutput;
  controller.abort();
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.stdout) <= 8);
  await controlled.stop();
  const stopped = controlled.run('still-running');
  await controlled.stop();
  assert.equal((await stopped).ok, false);
});

test('非 Linux 明确拒绝命令，不降级宿主 shell', async (t) => {
  if (process.platform === 'linux') return t.skip('需要非 Linux 环境验证拒绝路径');
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-unsupported-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hand = new SandboxHand(root, options());
  await assert.rejects(hand.run('printf should-not-run'), /不支持 Linux 命名空间/);
  assert.equal(hand.status().state, 'unsupported');
  assert.equal(hand.isolationInfo().level, 'files-only');
});
