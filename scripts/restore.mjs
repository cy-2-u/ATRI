import { existsSync, statSync, mkdirSync, copyFileSync, renameSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';

function parseArgs(argv) {
  const out = { file: '', dataDir: process.env.DATA_DIR || './data', yes: false, force: false, port: Number(process.env.PORT || 3000) };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') out.dataDir = argv[++i] || '';
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
    else out.file = arg;
  }
  return out;
}

function probeLocalHealth(port) {
  if (!port || !Number.isInteger(port)) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1_500 }, (res) => {
      res.resume();
      resolvePromise(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolvePromise(false); });
    req.on('error', () => resolvePromise(false));
  });
}

export async function runRestore(options) {
  if (!options.file) throw new Error('请指定要恢复的备份文件路径');
  const backupFile = resolve(options.file);
  if (!existsSync(backupFile) || !statSync(backupFile).isFile()) throw new Error(`备份文件不存在：${backupFile}`);

  // 1. 先校验源备份文件完整性，绝不拿坏文件覆盖现有生活。
  const check = new DatabaseSync(backupFile, { readOnly: true });
  try {
    const integrity = String(check.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '');
    if (integrity !== 'ok') throw new Error(`源备份 integrity_check 未通过：${integrity}`);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
    if (!tables.includes('self_state') && !tables.includes('life_events')) throw new Error('该 SQLite 文件不是小栖生活数据库');
  } finally {
    check.close();
  }

  const dataDir = resolve(options.dataDir || './data');
  const target = join(dataDir, 'life.sqlite');
  const running = await probeLocalHealth(options.port);
  if (running && !options.force) {
    throw new Error(`检测到 127.0.0.1:${options.port} 上小栖服务仍在运行，恢复前请先停止服务（docker compose stop / 停止进程），或在确认明白风险时加 --force`);
  }
  if (!options.yes && !options.force) {
    throw new Error('恢复会覆盖当前 life.sqlite（覆盖前会自动留安全回滚点），确认执行请加 --yes');
  }

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let safetyBackup = null;
  if (existsSync(target)) {
    safetyBackup = join(dataDir, 'backups', `pre-restore-${stamp}.sqlite`);
    const currentDb = new DatabaseSync(target);
    try { currentDb.exec(`VACUUM INTO '${safetyBackup.replace(/'/g, "''")}'`); } finally { currentDb.close(); }
  }

  // 2. 先复制到同目录临时文件，再原子替换并清理旧 WAL/SHM，避免半截文件。
  const tempTarget = join(dataDir, `.restore-tmp-${process.pid}.sqlite`);
  try {
    copyFileSync(backupFile, tempTarget);
    renameSync(tempTarget, target);
    for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
  } finally {
    rmSync(tempTarget, { force: true });
  }
  return { ok: true, restored: target, bytes: statSync(target).size, safetyBackup, serviceWasRunning: running };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('用法：node scripts/restore.mjs <备份.sqlite> [--data-dir ./data] [--yes] [--port 3000]');
      console.log('流程：校验备份完整性 → 检查服务未运行 → 备份当前库为 backups/pre-restore-*.sqlite → 原子替换并清理 WAL。');
      process.exit(0);
    }
    const result = await runRestore(options);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`恢复失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
