import { mkdirSync, existsSync, statSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const out = { dataDir: process.env.DATA_DIR || './data', out: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') out.dataDir = argv[++i] || '';
    else if (arg === '--out') out.out = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

export function runBackup(options) {
  const dataDir = resolve(options.dataDir || './data');
  const source = join(dataDir, 'life.sqlite');
  if (!existsSync(source)) throw new Error(`找不到数据库文件：${source}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = options.out
    ? (options.out.endsWith('.sqlite') || options.out.endsWith('.db') ? resolve(options.out) : resolve(join(options.out, `life-backup-${stamp}.sqlite`)))
    : join(dataDir, 'backups', `life-${stamp}.sqlite`);
  if (resolve(target) === source) throw new Error('备份目标不能覆盖当前正在使用的 life.sqlite');
  mkdirSync(dirname(target), { recursive: true });

  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  const check = new DatabaseSync(target, { readOnly: true });
  let integrity = 'unknown';
  try {
    integrity = String(check.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'unknown');
  } finally {
    check.close();
  }
  if (integrity !== 'ok') throw new Error(`备份文件完整性校验失败：${integrity}`);
  return { ok: true, file: target, bytes: statSync(target).size, integrity };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('用法：node scripts/backup.mjs [--data-dir ./data] [--out ./backups]');
      console.log('在线生成一致性快照（VACUUM INTO），不阻塞正在运行的服务，自带 integrity_check 校验。');
      process.exit(0);
    }
    const result = runBackup(options);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`备份失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
