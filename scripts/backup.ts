import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nestHomeOf } from '../src/external/sandbox.js';
import { isRegenerable } from '../src/life/backup.js';

/** 冷备份：只读连接执行 VACUUM INTO 导出在线一致性快照（服务正在写库也不会撕裂），
 *  加 custom/wall/media/sandbox/nest-home 五棵树（media 是聊天历史图片原件，必须随库备份；
 *  跳过符号链接与可再生环境），默认目录只留最近 10 份。 */
const KEEP = 10;
const dataDir = resolve(process.env.ATRI_DATA_DIR || join(process.cwd(), 'data'));
const customOut = process.argv[2];
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = resolve(customOut || join(dataDir, 'backups', stamp));

const source = join(dataDir, 'atri.db');
if (!existsSync(source)) {
  console.error(`未找到数据库：${source}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

const ro = new DatabaseSync(source, { readOnly: true });
try {
  const target = join(outDir, 'atri.db').replace(/'/g, "''");
  ro.exec(`VACUUM INTO '${target}'`);
} finally {
  ro.close();
}

const sandboxDir = resolve(process.env.ATRI_SANDBOX_DIR || join(dataDir, 'sandbox'));
for (const [name, dir] of [
  ['custom', join(dataDir, 'custom')],
  ['wall', join(dataDir, 'wall')],
  ['media', join(dataDir, 'media')],
  ['sandbox', sandboxDir],
  ['nest-home', nestHomeOf(sandboxDir)],
] as const) {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) copyDir(dir, join(outDir, name));
}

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
    if (entry.isSymbolicLink()) continue;
    const full = join(from, entry.name);
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isRegenerable(childRel)) continue;
      copyDir(full, join(to, entry.name), childRel);
    } else if (entry.isFile()) {
      copyFileSync(full, join(to, entry.name));
    }
  }
}
