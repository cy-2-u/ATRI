import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerSpec, SandboxHand, type SandboxOptions } from '../src/environment/sandbox-hand.js';

function options(overrides: Partial<SandboxOptions> = {}): SandboxOptions {
  return {
    enabled: () => true,
    sizeLimitBytes: () => 1_024,
    network: () => false,
    ...overrides,
  };
}

test('沙箱手：文件操作只留在工作目录，跑命令没有镜像时明确拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hand = new SandboxHand(root, options());

  assert.deepEqual(await hand.write('notes/today.txt', '雨停了'), { bytes: 9, path: 'notes/today.txt' });
  assert.deepEqual(await hand.read('notes/today.txt'), { content: '雨停了', path: 'notes/today.txt' });
  assert.equal((await hand.list('notes')).entries[0]?.name, 'today.txt');
  assert.throws(() => hand.safePath('../outside.txt'), /超出了你的工作目录/);
  assert.equal(hand.safePath('/outside.txt'), join(root, 'outside.txt'));
  await assert.rejects(hand.run('node -e "process.exit(0)"'), /没有能跑命令的电脑/);
});

test('沙箱手：关闭时不写入，配额超限时不扩大目录', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hand = new SandboxHand(root, options({ enabled: () => false }));
  await assert.rejects(hand.write('blocked.txt', '不能写'), /没有手/);

  const limited = new SandboxHand(root, options({ sizeLimitBytes: () => 4 }));
  await assert.rejects(limited.write('too-large.txt', '12345'), /工作目录满了/);
  assert.equal(limited.usage().bytes, 0);
});

test('docker 启动规格保留隔离边界', () => {
  const spec = dockerSpec('little-life-sandbox', false, '/tmp/work', '/tmp/home', 'Asia/Shanghai', 256);
  assert.ok(spec.includes('--user') && spec.includes('node'));
  assert.ok(spec.includes('--cap-drop=ALL'));
  assert.ok(spec.includes('--security-opt=no-new-privileges'));
  assert.ok(spec.includes('--label') && spec.includes('little-life.owner=little-life'));
  assert.ok(spec.includes('--init'));
  assert.ok(spec.includes('--pids-limit=256'));
  assert.ok(spec.includes('--network') && spec.includes('none'));
  assert.ok(spec.includes('--memory') && spec.includes('256m'));
});

test('沙箱生命周期：fake Docker 只创建并删除自己的带标签窝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-docker-'));
  const calls: string[][] = [];
  let firstInspect = true;
  const capture = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === 'inspect' && args[1] === 'little-life-sandbox') {
      if (firstInspect) {
        firstInspect = false;
        throw new Error('容器不存在');
      }
      return JSON.stringify([{
        State: { Running: true },
        Image: 'sha256:image-id',
        HostConfig: { NetworkMode: 'none', Memory: 268_435_456, Init: true, PidsLimit: 256 },
        Config: { Env: ['TZ=Asia/Shanghai'], Labels: { 'little-life.owner': 'little-life' } },
        Mounts: [
          { Destination: '/work', Source: root },
          { Destination: '/home/node', Source: join(root, '..', 'nest-home') },
        ],
      }]);
    }
    if (args[0] === 'image' && args[1] === 'inspect') return JSON.stringify([{ Id: 'sha256:image-id' }]);
    return '';
  };
  const hand = new SandboxHand(root, options({
    dockerImage: () => 'little-life:test',
    memoryLimitMb: () => 256,
    timeZone: () => 'Asia/Shanghai',
    dockerCapture: capture,
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await hand.ready();
  const run = calls.find((args) => args[0] === 'run');
  assert.ok(run?.includes('--label') && run.includes('little-life.owner=little-life'));
  await hand.stop();
  assert.equal(calls.filter((args) => args[0] === 'rm' && args[1] === '-f').length, 1);
});

test('沙箱控制面有界：Docker inspect/run 永远不返回时 ready 和 stop 仍会结束', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-timeout-'));
  const capture = async (): Promise<string> => new Promise(() => {});
  const hand = new SandboxHand(root, options({
    dockerImage: () => 'little-life:test',
    dockerCapture: capture,
    controlTimeoutMs: 50,
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const started = Date.now();
  await hand.ready();
  await hand.stop();
  assert.ok(Date.now() - started < 1_000);
});

test('沙箱生命周期：同名但非 little-life 的容器拒绝接管和删除', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'little-life-sandbox-owner-'));
  const calls: string[][] = [];
  const errors: unknown[] = [];
  const capture = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === 'inspect') {
      return JSON.stringify([{ Config: { Labels: { 'little-life.owner': 'someone-else' } } }]);
    }
    return '';
  };
  const hand = new SandboxHand(root, options({
    dockerImage: () => 'little-life:test',
    dockerCapture: capture,
    onError: (error) => errors.push(error),
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await hand.ready();
  await hand.stop();
  assert.equal(errors.length, 1);
  assert.equal(calls.some((args) => args[0] === 'rm'), false);
});
