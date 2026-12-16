import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nestHomeOf } from '../src/sandbox.js';

/** 从 backup.ts 产物恢复数据目录：目标必须是空库（避免覆盖更活的现在）。
 *  云端备份是 gzip（atri.db.gz）：给 .gz 就地解压，下载下来不必再手动
 *  gunzip；checkpoint 失败时备份会带 atri.db-wal(.gz)，恢复一并带回，
 *  由 SQLite 打开时自恢复（shm 由它重建，不恢复）；目标残留的旧
 *  atri.db-wal/shm 先清掉，别让旧日志盖到新库上。
 *  她的作品与数据库同权重：墙图、她的工作目录与她的家一并恢复
 *  （工作目录根优先取 ATRI_SANDBOX_DIR——独立卷与数据卷同构恢复；
 *  家在它旁边，与备份端同一份推导）。 */

export function restore(fromDir: string, dataDir: string, sandboxDir?: string): void {
  // 预检全部目标，通过后才动第一个字节：拒绝发生在任何拷贝之前——
  // 恢复一半再炸，留下的是半新半旧的混合时代。
  if (statSync(join(dataDir, 'atri.db'), { throwIfNoEntry: false }))
    throw new Error('拒绝恢复：数据目录里已有 atri.db。确认放弃现有数据后先删除它。');
  const plan: { from: string; to: string }[] = [];
  for (const [label, from, to] of [
    ['自定义表情', join(fromDir, 'custom'), join(dataDir, 'custom')],
    ['墙图', join(fromDir, 'wall'), join(dataDir, 'wall')],
    ['她的工作目录', join(fromDir, 'sandbox'), sandboxDir || join(dataDir, 'sandbox')],
    // 与备份端的树清单一一对应：备份里存了她的家就得能恢复。此前的备份
    // 没有这个目录，自动跳过。
    ['她的家', join(fromDir, 'nest-home'), nestHomeOf(sandboxDir || join(dataDir, 'sandbox'))],
  ] as const) {
    if (statSync(from, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    const existing = statSync(to, { throwIfNoEntry: false });
    if (existing?.isDirectory() && readdirSync(to).length)
      throw new Error(`拒绝恢复：${label}目录已有内容（${to}）。先清空它再恢复。`);
    plan.push({ from, to });
  }
  // 预检备份里的数据库：不在目标目录留下半套恢复前就报错。
  if (
    !['atri.db.gz', 'atri.db'].some((name) =>
      statSync(join(fromDir, name), { throwIfNoEntry: false })?.isFile(),
    )
  )
    throw new Error('备份里没有 atri.db（找了 atri.db.gz 和 atri.db）');
  mkdirSync(dataDir, { recursive: true });
  restoreFile(fromDir, dataDir, 'atri.db');
  for (const stale of ['atri.db-wal', 'atri.db-shm']) rmSync(join(dataDir, stale), { force: true });
  const wal = readBackup(fromDir, 'atri.db-wal');
  if (wal) writeFileSync(join(dataDir, 'atri.db-wal'), wal);
  for (const item of plan) copyDir(item.from, item.to);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dataDir = resolve(
    process.env.ATRI_DATA_DIR ||
      join(resolve(dirname(fileURLToPath(import.meta.url))), '..', 'data'),
  );
  const sandboxDir = process.env.ATRI_SANDBOX_DIR
    ? resolve(process.env.ATRI_SANDBOX_DIR)
    : undefined;
  if (!process.argv[2]) {
    console.error('用法：node restore.mjs <备份目录>');
    process.exit(1);
  }
  const fromDir = resolve(process.argv[2]);
  if (statSync(fromDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    console.error('用法：node restore.mjs <备份目录>');
    process.exit(1);
  }
  try {
    restore(fromDir, dataDir, sandboxDir);
    console.log(`restore ok: ${fromDir} → ${dataDir}${sandboxDir ? ` + ${sandboxDir}` : ''}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

/** 优先 .gz（自动解压，gzip 魔数 1f 8b 防误命名），退回同名裸文件。 */
function readBackup(fromDir: string, name: string): Buffer | undefined {
  const gzPath = join(fromDir, `${name}.gz`);
  if (statSync(gzPath, { throwIfNoEntry: false })?.isFile()) {
    const raw = readFileSync(gzPath);
    return raw.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])) ? gunzipSync(raw) : raw;
  }
  const plainPath = join(fromDir, name);
  if (statSync(plainPath, { throwIfNoEntry: false })?.isFile()) return readFileSync(plainPath);
  return undefined;
}
function restoreFile(fromDir: string, dataDir: string, name: string): void {
  const bytes = readBackup(fromDir, name);
  if (!bytes) throw new Error(`备份里没有 ${name}（找了 ${name}.gz 和 ${name}）`);
  writeFileSync(join(dataDir, name), bytes);
}

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDir(join(from, entry.name), join(to, entry.name));
    else copyFileSync(join(from, entry.name), join(to, entry.name));
  }
}
