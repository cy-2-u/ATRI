import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nestHomeOf } from '../src/external/sandbox.js';

/** 从冷备份目录恢复：目标已有 atri.db 或目标作品目录非空时，先全量预检、
 *  再动第一个字节，绝不留下半新半旧的混合数据。兼容 atri.db.gz 与 wal 残片。 */
export function restore(fromDir: string, dataDir: string, sandboxDir?: string): void {
  const sourceDb = join(dataDir, 'atri.db');
  if (statSync(sourceDb, { throwIfNoEntry: false }))
    throw new Error('拒绝恢复：目标数据目录已有 atri.db（请先确认放弃现有数据并移走它）');

  const plan: { label: string; from: string; to: string }[] = [];
  for (const [label, from, to] of [
    ['自定义表情', join(fromDir, 'custom'), join(dataDir, 'custom')],
    ['墙图', join(fromDir, 'wall'), join(dataDir, 'wall')],
    ['聊天图片', join(fromDir, 'media'), join(dataDir, 'media')],
    ['她的工作目录', join(fromDir, 'sandbox'), sandboxDir || join(dataDir, 'sandbox')],
    ['她的家', join(fromDir, 'nest-home'), nestHomeOf(sandboxDir || join(dataDir, 'sandbox'))],
  ] as const) {
    if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
    const existing = statSync(to, { throwIfNoEntry: false });
    if (existing?.isDirectory() && readdirSync(to).length > 0)
      throw new Error(`拒绝恢复：${label}目录已有内容（${to}）`);
    plan.push({ label, from, to });
  }

  if (
    !['atri.db', 'atri.db.gz'].some((name) =>
      statSync(join(fromDir, name), { throwIfNoEntry: false })?.isFile(),
    )
  )
    throw new Error('备份里没有 atri.db（找了 atri.db 与 atri.db.gz）');

  mkdirSync(dataDir, { recursive: true });
  restoreDbFile(fromDir, dataDir);
  for (const stale of ['atri.db-wal', 'atri.db-shm']) rmSync(join(dataDir, stale), { force: true });
  const wal = readMaybeGzip(fromDir, 'atri.db-wal');
  if (wal && wal.length > 0) writeFileSync(join(dataDir, 'atri.db-wal'), wal);
  for (const item of plan) copyDir(item.from, item.to);
}

function readMaybeGzip(fromDir: string, name: string): Buffer | undefined {
  const plain = join(fromDir, name);
  if (statSync(plain, { throwIfNoEntry: false })?.isFile()) return readFileSync(plain);
  const gz = plain + '.gz';
  if (statSync(gz, { throwIfNoEntry: false })?.isFile()) {
    // 0 字节占位或损坏的 wal.gz：主库快照本身已一致，空/坏 wal 宁可不附带也不能让整库恢复失败或回放脏帧
    const raw = readFileSync(gz);
    if (!raw.length) return undefined;
    try {
      return gunzipSync(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function restoreDbFile(fromDir: string, dataDir: string): void {
  const plain = join(fromDir, 'atri.db');
  if (statSync(plain, { throwIfNoEntry: false })?.isFile())
    copyFileSync(plain, join(dataDir, 'atri.db'));
  else
    writeFileSync(join(dataDir, 'atri.db'), gunzipSync(readFileSync(join(fromDir, 'atri.db.gz'))));
}

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else if (entry.isFile()) copyFileSync(src, dst);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const fromDir = process.argv[2];
  if (!fromDir || !existsSync(fromDir)) {
    console.error('用法：npm run restore -- <备份目录>');
    process.exit(1);
  }
  const dataDir = resolve(process.env.ATRI_DATA_DIR || join(process.cwd(), 'data'));
  try {
    restore(
      resolve(fromDir),
      dataDir,
      process.env.ATRI_SANDBOX_DIR ? resolve(process.env.ATRI_SANDBOX_DIR) : undefined,
    );
    console.log('restore ok');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
