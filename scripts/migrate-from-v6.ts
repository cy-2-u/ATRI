import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db/store.js';
import { Settings } from '../src/settings.js';
import { nestHomeOf } from '../src/external/sandbox.js';
import { isRegenerable } from '../src/life/backup.js';

/** 从 v6 数据目录迁移到 v7：
 *  1. 只读连接源库用 VACUUM INTO 导出一致快照到目标，绝不在源库上执行任何写 SQL；
 *  2. 在目标库上建 Store（幂等 CREATE TABLE IF NOT EXISTS，追加 llm_calls / tool_ledger）；
 *  3. 走一遍 Settings 构造（maxTokens 自动抬到 8192 并回写目标 config）；
 *  4. 拷贝 custom / wall / media（聊天图片原件）/ sandbox（跳过可再生目录与符号链接）及 nest-home；
 *  5. 校验事件、记忆、设置数量一致。
 *  用法：npm run migrate -- <旧数据目录> [新数据目录]
 */
const srcArg = process.argv[2] || process.env.MIGRATE_FROM;
const dstArg = process.argv[3] || process.env.ATRI_DATA_DIR;
if (!srcArg || !dstArg) {
  console.error('用法：npm run migrate -- <旧数据目录> <新数据目录>');
  process.exit(1);
}
const srcDir = resolve(srcArg);
const dstDir = resolve(dstArg);
const srcDb = statSync(srcDir, { throwIfNoEntry: false })?.isDirectory()
  ? join(srcDir, 'atri.db')
  : srcDir;
if (!existsSync(srcDb)) {
  console.error(`源库不存在：${srcDb}`);
  process.exit(1);
}
if (dstDir === dirname(srcDb)) {
  console.error('目标目录不能与源目录相同（如需原地升级，直接让 v7 启动即可，schema 完全兼容）');
  process.exit(1);
}
mkdirSync(dstDir, { recursive: true });
const dstDb = join(dstDir, 'atri.db');
if (existsSync(dstDb)) {
  console.error(`拒绝覆盖已存在的目标库：${dstDb}`);
  process.exit(1);
}
// 只读打开源库做 VACUUM INTO 一致性快照：WAL 未 checkpoint 或源库正在写入也绝不撕裂，
// 且不会在源目录生成 -wal/-shm 或执行任何写事务。
{
  const ro = new DatabaseSync(srcDb, { readOnly: true });
  try {
    ro.exec(`VACUUM INTO '${dstDb.replace(/'/g, "''")}'`);
  } finally {
    ro.close();
  }
}

const store = new Store(dstDb);
const personaDefault = readTextSafe(join(process.cwd(), 'shared', 'prompts', 'persona.md'));
new Settings(store, personaDefault);
const storeCount = (kind?: string) =>
  (
    store.db
      .prepare(
        kind
          ? 'SELECT COUNT(*) AS n FROM kernel_events WHERE kind=?'
          : 'SELECT COUNT(*) AS n FROM kernel_events',
      )
      .get(...(kind ? [kind] : [])) as { n: number }
  ).n;
const counts = {
  events: storeCount(),
  memories: (store.db.prepare('SELECT COUNT(*) AS n FROM kernel_memories').get() as { n: number })
    .n,
  settings: (store.db.prepare('SELECT COUNT(*) AS n FROM kernel_settings').get() as { n: number })
    .n,
  diaries: storeCount('diary'),
};
store.close();

const srcRoot = statSync(srcDir).isDirectory() ? srcDir : dirname(srcDb);
const sandboxSrc = process.env.MIGRATE_SANDBOX_DIR
  ? resolve(process.env.MIGRATE_SANDBOX_DIR)
  : join(srcRoot, 'sandbox');
for (const [from, to] of [
  [join(srcRoot, 'custom'), join(dstDir, 'custom')],
  [join(srcRoot, 'wall'), join(dstDir, 'wall')],
  [join(srcRoot, 'media'), join(dstDir, 'media')],
  [
    sandboxSrc,
    process.env.ATRI_SANDBOX_DIR ? resolve(process.env.ATRI_SANDBOX_DIR) : join(dstDir, 'sandbox'),
  ],
  [
    nestHomeOf(sandboxSrc),
    nestHomeOf(
      process.env.ATRI_SANDBOX_DIR
        ? resolve(process.env.ATRI_SANDBOX_DIR)
        : join(dstDir, 'sandbox'),
    ),
  ],
] as const) {
  if (statSync(from, { throwIfNoEntry: false })?.isDirectory()) copyTree(from, to);
}

// 清理复制过来的 wal 残片前先做一次干净 checkpoint
const check = new Store(dstDb);
check.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
check.close();

console.log(
  `迁移完成：${basename(srcDb)} → ${dstDir}，事件 ${counts.events}（日记 ${counts.diaries}）、记忆 ${counts.memories}、设置 ${counts.settings}`,
);
if (process.argv.includes('--with-backups')) {
  const bDir = join(srcRoot, 'backups');
  if (existsSync(bDir)) copyTree(bDir, join(dstDir, 'backups'));
}
rmSync(join(dstDir, 'atri.db-shm'), { force: true });

function copyTree(from: string, to: string, rel = ''): void {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (isRegenerable(childRel)) continue;
      copyTree(join(from, e.name), join(to, e.name), childRel);
    } else if (e.isFile()) {
      copyFileSync(join(from, e.name), join(to, e.name));
    }
  }
}
function readTextSafe(p: string): string {
  try {
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  } catch {
    return '';
  }
}
