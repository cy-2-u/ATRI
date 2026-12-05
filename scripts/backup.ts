import { mkdirSync, copyFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isRegenerable } from '../src/backup.js';
import { nestHomeOf } from '../src/sandbox.js';

/** 冷备份数据目录：数据库快照 + custom/wall/sandbox/nest-home 四棵树。用途：
 *  换机、升级前留后路、每日例行。恢复见 restore.ts。
 *
 *  WAL 模式下直接 copyFileSync 主文件，可能拿到与 wal 对不上的不一致
 *  快照。先在独立连接上做 checkpoint(TRUNCATE)：把 wal 全部并回主库并
 *  截断 wal 文件，随后的主库拷贝自然是某一时刻的完整状态；checkpoint
 *  被并发读阻塞失败时仍照抄 wal/shm，副本靠 wal 恢复，两头都不吃亏。
 *  默认目录内自动轮换，只保留最近 10 份——磁盘不跟着备份次数无限涨。 */

const KEEP = 10;
const dataDir = resolve(
  process.env.ATRI_DATA_DIR || join(resolve(dirname(fileURLToPath(import.meta.url))), '..', 'data'),
);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const customOut = process.argv[2];
const outDir = resolve(customOut || join(dataDir, 'backups', stamp));

mkdirSync(outDir, { recursive: true });
const source = join(dataDir, 'atri.db');
if (!statSync(source, { throwIfNoEntry: false })) {
  console.error(`未找到数据库：${source}`);
  process.exit(1);
}
try {
  const db = new DatabaseSync(source);
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  db.close();
  copyFileSync(source, join(outDir, 'atri.db'));
} catch {
  // checkpoint 失败（并发繁忙等）：退回整套文件拷贝，副本带 wal 自恢复。
  copyFileSync(source, join(outDir, 'atri.db'));
  for (const extra of ['atri.db-wal', 'atri.db-shm'] as const) {
    try {
      copyFileSync(join(dataDir, extra), join(outDir, extra));
    } catch {
      /* 检查点后可能不存在 */
    }
  }
}
const custom = join(dataDir, 'custom');
if (statSync(custom, { throwIfNoEntry: false })?.isDirectory())
  copyDir(custom, join(outDir, 'custom'));
// 与 restore.ts 的恢复清单一一对应：数据库之外她不可再生的东西——墙图、
// 她的工作目录（画、她写的文件、脚本的产出都在这一棵里）与她的家（窝的
// /home/node）一并冷备。可再生的环境与符号链接跳过，语义与 src/backup.ts
// 的云备份一致：环境可再生，链接指向不受控。
const sandboxDir = resolve(process.env.ATRI_SANDBOX_DIR || join(dataDir, 'sandbox'));
for (const [name, root] of [
  ['wall', join(dataDir, 'wall')],
  ['sandbox', sandboxDir],
  ['nest-home', nestHomeOf(sandboxDir)],
] as const) {
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
  copyDir(root, join(outDir, name));
}
// 轮换只管默认目录：自定义输出位置是调用者自己的地盘，不动。
if (!customOut) {
  const backupsRoot = join(dataDir, 'backups');
  const stamps = readdirSync(backupsRoot).sort();
  for (const old of stamps.slice(0, Math.max(0, stamps.length - KEEP)))
    rmSync(join(backupsRoot, old), { recursive: true, force: true });
}
console.log(`backup ok: ${outDir}`);

function copyDir(from: string, to: string, rel = ''): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    // 符号链接一律跳过：copyFileSync 顺着链接走，会把沙箱外的东西（数据
    // 库、密钥）原样拷进备份。
    if (entry.isSymbolicLink()) continue;
    const full = join(from, entry.name);
    if (entry.isDirectory()) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isRegenerable(childRel)) continue;
      copyDir(full, join(to, entry.name), childRel);
    } else if (entry.isFile()) copyFileSync(full, join(to, entry.name));
  }
}
