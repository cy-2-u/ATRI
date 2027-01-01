import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { Stickers } from '../src/stickers.js';
import { Wall } from '../src/wall.js';
import { SandboxHand } from '../src/environment/sandbox-hand.js';
import { ToolHost, type ToolExecutionContext } from '../src/tools.js';
import { LifeEngine } from '../src/life.js';
import { ChannelHub } from '../src/body/channels.js';
import type { ChannelAdapter, ChannelMessage, DeliveryResult } from '../src/core/ports.js';

const PNG_1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PNG_2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function tempDir(t: { after(fn: () => void | Promise<void>): void }, close?: () => void | Promise<void>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sticker-loop-'));
  t.after(async () => {
    try { await close?.(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
  return dir;
}

class FakeWechatSender implements ChannelAdapter {
  readonly channel = 'wechat' as const;
  texts: string[] = [];
  images: Buffer[] = [];
  async send(message: ChannelMessage): Promise<DeliveryResult> {
    this.texts.push(message.text);
    return { status: 'sent' };
  }
  async sendImage(bytes: Buffer): Promise<DeliveryResult> {
    this.images.push(Buffer.from(bytes));
    return { status: 'sent' };
  }
}

test('闭环一锤定音：draw 作品可直接 save_sticker 收进专属表情并用 [表情：代号] 发给微信，描述入库且能按描述搜到旧作', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;
  const dataDir = join(dir, 'data');
  const artworkDir = join(dataDir, 'artworks');
  mkdirSync(artworkDir, { recursive: true });
  // 预置一个有效 PNG 供假画笔使用；再用不同内容第二个字节变体验证同内容去重 vs 不同图入库。
  const stickers = new Stickers(join(process.cwd(), 'assets'), dataDir, store);
  const wall = new Wall(store, dataDir);
  const wechat = new FakeWechatSender();
  const channels = new ChannelHub([wechat]);

  const painter = {
    configured: true,
    engine: 'gpt' as const,
    async paint() { return { bytes: PNG_1, mime: 'image/png', ext: 'png' }; },
  };
  const host = new ToolHost(store, { workDir: artworkDir, stickers, wall, painter, wechatImage: wechat, timeZone: () => 'Asia/Shanghai' }, () => 1_700_000_000_000, channels);
  const ctx: ToolExecutionContext = {};

  // 1) 画一张图，回执明确告知可收藏/发朋友圈/复用，且 description 存入作品库。
  const drawn = await host.execute('draw', JSON.stringify({ title: '得意猫耳', description: '歪嘴坏笑摇尾巴的小猫，适合得意炫耀时发' }), ctx);
  assert.equal(drawn.ok, undefined);
  assert.ok(drawn.artworkId);
  assert.match(drawn.text, /save_sticker/);
  assert.match(drawn.text, /artwork_id=/);
  assert.equal(store.artwork(drawn.artworkId!)?.description, '歪嘴坏笑摇尾巴的小猫，适合得意炫耀时发');

  // 2) 按描述关键词（而非标题）能搜到这幅旧作；view=true 回传画面供亲眼确认。
  const found = await host.execute('list_artworks', JSON.stringify({ query: '得意炫耀', view: true }), ctx);
  assert.match(found.text, new RegExp(drawn.artworkId!));
  assert.equal(found.images?.length, 1);

  // 3) 直接拿 artwork_id 收进表情库，再写 [表情：代号] 微信真实发出该图片。
  const saved = await host.execute('save_sticker', JSON.stringify({ artwork_id: drawn.artworkId, description: '得意坏笑炫耀', tags: ['得意', '炫耀'] }), ctx);
  assert.match(saved.text, /现在就可以用/, saved.text);
  const codeMatch = saved.text.match(/已收藏为表情「([^」]+)」/);
  assert.ok(codeMatch, saved.text);

  const engine = new LifeEngine(store, {
    async complete() { return { text: `嘿嘿赢啦 [表情：${codeMatch[1]}]`, toolCalls: [] }; },
  }, host, { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => 1_700_000_000_100, channels);
  const chat = await engine.chat('夸我厉害！', 'wechat');
  assert.equal(wechat.images.length, 1, '内联表情真实作为图片发出');
  assert.deepEqual(wechat.images[0], PNG_1);
  assert.ok(wechat.texts.some((text) => text.includes('嘿嘿赢啦')), '正文照常发出');
  assert.ok(!wechat.texts.some((text) => text.includes('[表情')), '微信文本里不残留标签原文');
  assert.ok(chat.deliveries.length >= 2);

  // 4) artwork_id 直接发朋友圈。
  const published = await host.execute('publish', JSON.stringify({ text: '今天画得意了', artwork_id: drawn.artworkId }), ctx);
  assert.match(published.text, /已发布真实朋友圈便签/);
  assert.ok(wall.notes({ limit: 5 }).some((note) => note.text === '今天画得意了' && note.image));

  // 5) 磁盘文件被删掉的旧作品不再出现在 list_artworks 推荐里。
  rmSync(join(artworkDir, store.artwork(drawn.artworkId!)!.fileName));
  const afterDelete = await host.execute('list_artworks', JSON.stringify({ query: '得意炫耀' }), ctx);
  assert.match(afterDelete.text, /没有找到与/);
});

test('闭环：对方刚发来的梗图用 save_sticker(inbound_image=true) 收藏；同一图片重复收藏去重不炸', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, () => holder.store?.close());
  const store = new Store(join(dir, 'life.sqlite'));
  holder.store = store;
  const stickers = new Stickers(join(process.cwd(), 'assets'), join(dir, 'data'), store);
  const host = new ToolHost(store, { workDir: join(dir, 'art'), stickers, timeZone: () => 'Asia/Shanghai' });
  const ctx: ToolExecutionContext = {
    inboundImages: [{ mime: 'image/png', dataUri: `data:image/png;base64,${PNG_2.toString('base64')}` }],
  };
  const first = await host.execute('save_sticker', JSON.stringify({ inbound_image: true, description: '捂脸偷笑', tags: ['偷笑'] }), ctx);
  assert.match(first.text, /已收藏为表情/);
  // 另一轮不带 inboundImages 时应如实说明本轮没有入站图片。
  const noInbound = await host.execute('save_sticker', JSON.stringify({ inbound_image: true, description: '捂脸偷笑' }), {});
  assert.match(noInbound.text, /没有对方刚发来的图片/);
  // 相同内容再次收藏：返回 duplicate 沿用原 slug，不产生重复副本也不报错。
  const dup = await host.execute('save_sticker', JSON.stringify({ inbound_image: true, description: '捂脸偷笑' }), ctx);
  assert.match(dup.text, /以前已经收藏过/);
});

test('沙箱文件复用：write_file + keep_work 登记说明后 list_files 按 query 搜到，覆盖写更新、删除后名册不推死链', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, () => holder.store?.close());
  const store = holder.store = new Store(join(dir, 'life.sqlite'));
  const wsRoot = join(dir, 'workspace');
  const hand = new SandboxHand(wsRoot, {
    enabled: () => true, sizeLimitBytes: () => 4 * 1024 * 1024, timeoutMs: () => 10_000, network: () => false,
  });
  t.after(() => hand.stop());
  const host = new ToolHost(store, { workDir: join(dir, 'art'), sandbox: hand }, () => 1_700_000_000_000);

  await host.execute('write_file', JSON.stringify({ path: 'tools/make-meme.sh', content: '#!/bin/sh\necho meme' }));
  await host.execute('keep_work', JSON.stringify({ path: 'tools/make-meme.sh', description: '批量给图片加梗字水印的小脚本' }));
  // 文件名完全不含“水印”二字，靠名册说明也能搜到。
  const byDesc = await host.execute('list_files', JSON.stringify({ query: '水印' }));
  assert.match(byDesc.text, /tools\/make-meme\.sh/);
  assert.match(byDesc.text, /批量给图片加梗字水印的小脚本/);
  // 按文件名模糊搜也能搜到。
  const byName = await host.execute('list_files', JSON.stringify({ query: 'make-meme' }));
  assert.match(byName.text, /tools\/make-meme\.sh/);
  // 删除文件后同步清理名册与说明，不再推荐已不存在的文件。
  await host.execute('delete_file', JSON.stringify({ path: 'tools' , recursive: true }));
  const afterDel = await host.execute('list_files', JSON.stringify({ query: '水印' }));
  assert.match(afterDel.text, /没搜到/);
});

test('纯文字通道绝不把 [表情：代号] 标签原文发给对方：send_sms / send_to_channels 自动剥离标签', async (t) => {
  const holder: { store?: Store } = {};
  const dir = tempDir(t, () => holder.store?.close());
  const store = holder.store = new Store(join(dir, 'life.sqlite'));
  let smsText = '';
  const sms: ChannelAdapter = {
    channel: 'sms',
    async send(message: ChannelMessage) { smsText = message.text; return { status: 'sent' as const }; },
  };
  const channels = new ChannelHub([sms]);
  const host = new ToolHost(store, { workDir: join(dir, 'art') }, () => 1_700_000_000_000, channels);

  await host.execute('send_sms', JSON.stringify({ text: '到家啦 [表情：开心]' }));
  assert.equal(smsText, '到家啦');
  await host.execute('send_to_channels', JSON.stringify({ messages: [{ channel: 'sms', text: '[表情：委屈] 别不理我' }] }));
  assert.equal(smsText, '别不理我');
});

test('artworks 旧数据库无损迁移：没有 description 列的旧表自动补齐且旧行保留', (t) => {
  let store: Store | undefined;
  const dir = tempDir(t, () => store?.close());
  const dbFile = join(dir, 'legacy.sqlite');
  const seed = new DatabaseSync(dbFile);
  seed.exec(`CREATE TABLE artworks (id TEXT PRIMARY KEY, title TEXT NOT NULL, file_name TEXT NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO artworks VALUES('11111111-1111-4111-8111-111111111111', '旧画', '11111111-1111-4111-8111-111111111111.png', 'image/png', 1);`);
  seed.close();
  store = new Store(dbFile);
  const found = store.artworks(10, '旧画');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.title, '旧画');
});
