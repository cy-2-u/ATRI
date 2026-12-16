import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { restore } from '../scripts/restore.js';

/** 备份→恢复闭环：备份能写出去（backup.test），恢复能把它们带回来——
 *  只测一半的备份链路等于没测：灾备的价值全在恢复那一端。 */

function restoreFixture() {
  const backupDir = mkdtempSync(join(tmpdir(), 'atri-restore-src-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'atri-restore-dst-'));
  // 工作目录在数据目录之外（独立卷的形状）；她的家按推导落在它旁边。
  const volume = mkdtempSync(join(tmpdir(), 'atri-restore-volume-'));
  const sandboxDir = join(volume, 'sandbox');
  return {
    backupDir,
    dataDir,
    sandboxDir,
    close() {
      rmSync(backupDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(volume, { recursive: true, force: true });
    },
  };
}

test('备份→恢复闭环：数据库、表情、墙图、工作目录与她的家全部回到位', () => {
  const env = restoreFixture();
  try {
    // 造一份 backup.ts 形状的产物：db.gz + custom/ + wall/ + sandbox/ + nest-home/。
    writeFileSync(join(env.backupDir, 'atri.db.gz'), gzipSync(Buffer.from('db-bytes')));
    mkdirSync(join(env.backupDir, 'custom'), { recursive: true });
    writeFileSync(join(env.backupDir, 'custom', 'meme.png'), 'png-bytes');
    mkdirSync(join(env.backupDir, 'wall'), { recursive: true });
    writeFileSync(join(env.backupDir, 'wall', 'note.png'), 'wall-bytes');
    mkdirSync(join(env.backupDir, 'sandbox', 'pictures', '2026'), { recursive: true });
    writeFileSync(join(env.backupDir, 'sandbox', 'pictures', '2026', 'jelly.png'), 'jelly-bytes');
    mkdirSync(join(env.backupDir, 'nest-home', 'notes'), { recursive: true });
    writeFileSync(join(env.backupDir, 'nest-home', 'notes', 'todo.md'), 'home-bytes');

    restore(env.backupDir, env.dataDir, env.sandboxDir);

    assert.equal(readFileSync(join(env.dataDir, 'atri.db'), 'utf8'), 'db-bytes');
    assert.equal(readFileSync(join(env.dataDir, 'custom', 'meme.png'), 'utf8'), 'png-bytes');
    assert.equal(readFileSync(join(env.dataDir, 'wall', 'note.png'), 'utf8'), 'wall-bytes');
    assert.equal(
      readFileSync(join(env.sandboxDir, 'pictures', '2026', 'jelly.png'), 'utf8'),
      'jelly-bytes',
    );
    // 她的家跟着工作目录走：恢复到工作目录旁边的 nest-home。
    assert.equal(
      readFileSync(join(env.sandboxDir, '..', 'nest-home', 'notes', 'todo.md'), 'utf8'),
      'home-bytes',
    );
    // 恢复后的目录不再是"空库"：二次恢复必须被拒（不覆盖更活的现在）。
    assert.throws(() => restore(env.backupDir, env.dataDir, env.sandboxDir), /已有 atri\.db/);
  } finally {
    env.close();
  }
});

test('此前的备份没有她的家：自动跳过，不因树清单演进而炸恢复', () => {
  const env = restoreFixture();
  try {
    writeFileSync(join(env.backupDir, 'atri.db.gz'), gzipSync(Buffer.from('db-bytes')));
    restore(env.backupDir, env.dataDir, env.sandboxDir);
    assert.equal(readFileSync(join(env.dataDir, 'atri.db'), 'utf8'), 'db-bytes');
    assert.ok(!existsSync(join(env.sandboxDir, '..', 'nest-home')));
  } finally {
    env.close();
  }
});

test('恢复带回 WAL 日志并清掉目标陈旧 shm/wal：checkpoint 失败回的副本也能一致性恢复', () => {
  const env = restoreFixture();
  try {
    writeFileSync(join(env.backupDir, 'atri.db'), 'db-bytes');
    writeFileSync(join(env.backupDir, 'atri.db-wal.gz'), gzipSync(Buffer.from('wal-bytes')));
    writeFileSync(join(env.dataDir, 'atri.db-wal'), 'stale-wal');
    writeFileSync(join(env.dataDir, 'atri.db-shm'), 'stale-shm');
    restore(env.backupDir, env.dataDir, env.sandboxDir);
    assert.equal(readFileSync(join(env.dataDir, 'atri.db'), 'utf8'), 'db-bytes');
    assert.equal(readFileSync(join(env.dataDir, 'atri.db-wal'), 'utf8'), 'wal-bytes');
    assert.ok(!existsSync(join(env.dataDir, 'atri.db-shm')), 'shm 由 SQLite 重建');
  } finally {
    env.close();
  }
});

test('恢复预检缺库时不改目标目录里任何旧文件', () => {
  const env = restoreFixture();
  try {
    writeFileSync(join(env.dataDir, 'atri.db-wal'), 'old-wal');
    writeFileSync(join(env.dataDir, 'atri.db-shm'), 'old-shm');
    assert.throws(() => restore(env.backupDir, env.dataDir, env.sandboxDir), /备份里没有 atri\.db/);
    assert.equal(readFileSync(join(env.dataDir, 'atri.db-wal'), 'utf8'), 'old-wal');
    assert.equal(readFileSync(join(env.dataDir, 'atri.db-shm'), 'utf8'), 'old-shm');
  } finally {
    env.close();
  }
});

test('恢复拒绝：目标目录已有内容时不合并两个时代', () => {
  const env = restoreFixture();
  try {
    writeFileSync(join(env.backupDir, 'atri.db.gz'), gzipSync(Buffer.from('db-bytes')));
    mkdirSync(join(env.backupDir, 'wall'), { recursive: true });
    writeFileSync(join(env.backupDir, 'wall', 'new.png'), 'new-bytes');
    mkdirSync(join(env.backupDir, 'sandbox', 'pictures'), { recursive: true });
    writeFileSync(join(env.backupDir, 'sandbox', 'pictures', 'old.png'), 'old-bytes');
    // 沙箱目标里已有她现在的东西：直接拷贝等于把两个时代搅在一起。
    mkdirSync(join(env.sandboxDir, 'pictures'), { recursive: true });
    writeFileSync(join(env.sandboxDir, 'pictures', 'current.png'), 'current-bytes');
    assert.throws(() => restore(env.backupDir, env.dataDir, env.sandboxDir), /已有内容/);
    // 拒绝发生在任何拷贝之前：wall 一个字节都没落地。
    assert.ok(!existsSync(join(env.dataDir, 'wall')));
  } finally {
    env.close();
  }
});

test('恢复拒绝：她的家里已有东西时同样不合并', () => {
  const env = restoreFixture();
  try {
    writeFileSync(join(env.backupDir, 'atri.db.gz'), gzipSync(Buffer.from('db-bytes')));
    mkdirSync(join(env.backupDir, 'nest-home'), { recursive: true });
    writeFileSync(join(env.backupDir, 'nest-home', 'then.md'), 'then-bytes');
    const home = join(env.sandboxDir, '..', 'nest-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'now.md'), 'now-bytes');
    assert.throws(() => restore(env.backupDir, env.dataDir, env.sandboxDir), /她的家目录已有内容/);
    assert.ok(!existsSync(join(env.dataDir, 'atri.db')), '拒绝发生在任何拷贝之前');
    assert.equal(readFileSync(join(home, 'now.md'), 'utf8'), 'now-bytes');
  } finally {
    env.close();
  }
});
