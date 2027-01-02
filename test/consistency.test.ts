import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Completion, Model, ChatMessage } from '../src/llm.js';
import type { AppConfig } from '../src/config.js';
import type { ChannelMessage } from '../src/core/ports.js';
import { ChannelHub } from '../src/body/channels.js';
import { SmsChannel } from '../src/body/sms.js';
import { LifeEngine } from '../src/life.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';
import { Stickers } from '../src/stickers.js';
import { Wall } from '../src/wall.js';
import { SandboxHand } from '../src/environment/sandbox-hand.js';
import { ImagePainter } from '../src/environment/painter.js';
import { WechatBody } from '../src/body/wechat-body.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function tempDir(t: { after(fn: () => void | Promise<void>): void }, prefix: string, close?: () => void | Promise<void>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    try { await close?.(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return dir;
}

function scriptedModel(steps: Completion[]): Model {
  return {
    async complete(): Promise<Completion> {
      const next = steps.shift();
      if (!next) throw new Error('测试模型响应已耗尽');
      return next;
    },
  };
}

test('说出口的话才进 assistant 历史：工具发过消息时不拿未发的正文顶替，也不把工具前碎语拼进正文；工具主动消息计入主动互动', async (t) => {
  let now = Date.UTC(2026, 0, 1, 4);
  const dir = tempDir(t, 'consistency-speech-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const sentText: string[] = [];
  const sentImages: string[] = [];
  const hub = new ChannelHub([
    {
      channel: 'wechat',
      async send(message: ChannelMessage) { sentText.push(message.text); return { status: 'sent' }; },
    },
  ]);
  const workDir = join(dir, 'art');
  mkdirSync(workDir, { recursive: true });
  const artworkId = '11111111-1111-4111-8111-111111111111';
  writeFileSync(join(workDir, `${artworkId}.png`), PNG);
  store.saveArtwork({ id: artworkId, title: '小猫', fileName: `${artworkId}.png`, mime: 'image/png', createdAt: now });
  const tools = new ToolHost(store, {
    workDir,
    wechatImage: { async sendImage(image: Buffer) { sentImages.push(image.toString('hex')); return { status: 'sent' }; } },
  }, () => now, hub);

  // 场景 1：先发图片工具，模型又补了一句“图片发你了”——旧逻辑会写 assistant 历史却吞掉不发；新逻辑历史只记真实发出的内容。
  const s1 = new LifeEngine(store, scriptedModel([
    { text: '先发你一张图，[表情：开心]', toolCalls: [{ id: 'i1', name: 'send_wechat_image', arguments: JSON.stringify({ artwork_id: artworkId }) }] },
    { text: '图已经发你啦', toolCalls: [] },
  ]), tools, { timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => now, hub);
  await s1.chat('发张猫图', 'wechat', [], 'ev1');
  const assistant1 = store.events(50).filter((e) => e.kind === 'assistant').map((e) => e.content);
  assert.deepEqual(assistant1, ['[图片] 小猫'], `历史只应记录真实送达的内容，实际 ${JSON.stringify(assistant1)}`);
  assert.equal(sentText.length, 0, '旧的自然正文已被工具发送抑制，不应凭空发出去');
  assert.equal(sentImages.length, 1);

  // 场景 2：工具前自言自语“我先看看”不应拼进最终自然回复发给微信。
  now += 10 * 60_000;
  sentText.length = 0;
  const s2 = new LifeEngine(store, scriptedModel([
    { text: '内心过渡句不该发给对方', toolCalls: [{ id: 'm1', name: 'remember', arguments: JSON.stringify({ fact: '对方喜欢猫', kind: 'preference' }) }] },
    { text: '第一句给你\n\n第二句接着', toolCalls: [] },
  ]), tools, { timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => now, hub);
  await s2.chat('猫可爱吗', 'wechat', [], 'ev2');
  assert.deepEqual(sentText, ['第一句给你', '第二句接着']);
  assert.equal(store.events(50).filter((e) => e.kind === 'assistant').at(-1)?.content, '第一句给你\n第二句接着');

  // 场景 3：门关闭导致自然回复 unsaid（未说出口）时，不能写进 assistant 历史伪装成已经说过。
  now += 10 * 60_000;
  const closedHub = new ChannelHub([{ channel: 'wechat', async send() { return { status: 'failed', detail: 'DOOR_CLOSED' }; } }]);
  const closedTools = new ToolHost(store, { workDir }, () => now, closedHub);
  const s3 = new LifeEngine(store, scriptedModel([{ text: '这句被门关在外面', toolCalls: [] }]), closedTools, { timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => now, closedHub);
  await s3.chat('在吗', 'wechat', [], 'ev3');
  assert.equal(store.events(50).filter((e) => e.kind === 'assistant').at(-1)?.content, '第一句给你\n第二句接着');
  assert.equal(store.deliveries({ status: 'unsaid' }).length, 1);

  // 场景 4：亲密度日结——工具主动发微信且对方回应，算她的主动且被接住；多气泡同组不算多次主动。
  const dayStart = now + 3_600_000;
  store.db.prepare("DELETE FROM life_events WHERE kind IN ('user','user_wechat','user_sms','assistant')").run();
  store.db.prepare("DELETE FROM deliveries").run();
  // 她的主动通过工具发出（无 assistant 事件）
  store.reserveDelivery({ id: 'd-init-1', intentId: 't1', channel: 'wechat', text: '早呀', createdAt: dayStart + 1000 });
  store.finishDelivery('d-init-1', 'sent', undefined, dayStart + 1000);
  store.appendEvent('user_wechat', '早', dayStart + 60_000);
  // 一次回复拆 3 个气泡（同 created_at / 相近）+ 一个 assistant 事件，只算 1 次互答，不能误算成 3 次主动。
  store.appendEvent('assistant', '气泡1\n气泡2\n气泡3', dayStart + 70_000);
  for (const [i, text] of ['气泡1', '气泡2', '气泡3'].entries()) {
    store.reserveDelivery({ id: `d-bub-${i}`, intentId: 't2', channel: 'wechat', text, createdAt: dayStart + 70_000 + i });
    store.finishDelivery(`d-bub-${i}`, 'sent', undefined, dayStart + 70_000 + i);
  }
  const facts = store.dailyRelationFacts(dayStart, dayStart + 86_400_000);
  assert.equal(facts.herInitiatives, 1, `工具主动发出必须计入主动回合，实际 ${JSON.stringify(facts)}`);
  assert.equal(facts.reciprocalTurns, 1, `同组多气泡只能算一次回应，实际 ${JSON.stringify(facts)}`);
  assert.equal(facts.answeredInitiatives, 1);
});

test('入站合并去重/满批保护：complete 收据重投清理 inbound_work；认领中提醒不可被取消', async (t) => {
  const now = Date.UTC(2026, 0, 1, 4);
  const dir = tempDir(t, 'consistency-inbound-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  mkdirSync(join(dir, 'media'), { recursive: true });
  writeFileSync(join(dir, 'media', '1700000000000-abc123.png'), PNG);
  store.saveInboundWork({ eventKey: 'wechat:done1', source: 'wechat', text: '已处理过', media: ['media/1700000000000-abc123.png'] }, now);
  store.completeUnclaimedInbound('wechat:done1', now);
  // 轮询重投同一条已 complete 消息：直接清理残留 inbound_work 并释放 media，不进入模型。
  const engine = new LifeEngine(store, scriptedModel([]), new ToolHost(store, { workDir: join(dir, 'art') }), { timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 2, autonomousIntervalMs: 3_600_000 }, () => now);
  const result = await engine.chat('已处理过', 'wechat', [], 'done1');
  assert.equal(result.duplicate, true);
  assert.equal(store.recoverableInboundWork().length, 0);
  assert.equal(existsSync(join(dir, 'media', '1700000000000-abc123.png')), false);

  // 正在执行（已认领）的提醒：工具取消与 pendingThoughts/dueThoughts 都不可见/不可取消。
  store.scheduleThought({ id: '22222222-2222-4222-8222-222222222222', thought: '正在执行的事', dueAt: now - 1000, createdAt: now - 2000 });
  assert.equal(store.claimThought('22222222-2222-4222-8222-222222222222', 'owner-1', now), true);
  assert.equal(store.pendingThoughts().length, 0);
  assert.equal(store.dueThoughts(now).length, 0);
  const tools = new ToolHost(store, { workDir: join(dir, 'art') }, () => now);
  const cancelled = await tools.execute('cancel_schedule', JSON.stringify({ id: '22222222-2222-4222-8222-222222222222' }));
  assert.match(cancelled.text, /没有取消/);
  assert.equal(store.cancelThought('22222222-2222-4222-8222-222222222222', now), false);
  assert.equal(store.completeThought('22222222-2222-4222-8222-222222222222', now, 'owner-1'), true);
});

test('崩溃遗留 sending 投递恢复为 unknown 供人工核对；prompt 投递异常不阻断同批微信轮询游标推进', async (t) => {
  const dir = tempDir(t, 'consistency-cursor-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'));
  store.reserveDelivery({ id: '11111111-1111-4111-8111-111111111199', intentId: 'i-crash', channel: 'wechat', text: '发到一半崩了', createdAt: 1000 }, 1000);
  assert.equal(store.unresolvedDeliveries().length, 0);
  assert.equal(store.recoverInterruptedDeliveries(2000), 1);
  assert.equal(store.recoverInterruptedDeliveries(2001), 0, '幂等：只恢复一次');
  assert.equal(store.unresolvedDeliveries()[0]?.status, 'unknown');

  // 微信轮询：receiver 第一条抛错（模拟旧版满批直发抛 InboundUncertain），第二条正常；游标仍必须推进且两条只尝试一次。
  let updatesCalls = 0;
  const seen: string[] = [];
  const client = {
    async updates() {
      updatesCalls++;
      if (updatesCalls === 1) {
        return {
          msgs: [
            { message_type: 1, from_user_id: 'wx-friend', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '第一条' } }], message_id: 101 },
            { message_type: 1, from_user_id: 'wx-friend', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '第二条' } }], message_id: 102 },
          ],
          get_updates_buf: 'cursor-next-1',
        };
      }
      await new Promise((r) => setTimeout(r, 30));
      return { msgs: [], get_updates_buf: 'cursor-next-1' };
    },
  };
  const fakeBody = new WechatBody(store, {
    dataDir: dir,
    credentialKey: () => 'test-credential-key',
    newClient: () => client as never,
  });
  // 预置登录态与已批准联系人（走受控 protected 存储，不碰明文凭证读取）。
  (fakeBody as unknown as { writeProtected(k: string, v: unknown): void }).writeProtected('wechat:session', { token: 'tok', account: 'acct-1', baseUrl: 'https://ilinkai.weixin.qq.com' });
  const internal = fakeBody as unknown as { session?: { token: string; account: string; baseUrl: string }; start(): void; writeProtected(k: string, v: unknown): void; setReceiver(fn: (m: { text: string; eventKey: string }) => Promise<void>): void };
  internal.session = { token: 'tok', account: 'acct-1', baseUrl: 'https://ilinkai.weixin.qq.com' };
  (fakeBody as unknown as { saveContacts(list: unknown[]): void }).saveContacts([{ address: 'wx-friend', context: 'ctx-1', approved: true }]);
  (fakeBody as unknown as { syncChannel(): void }).syncChannel();
  fakeBody.setReceiver(async (incoming) => {
    seen.push(incoming.text);
    if (incoming.text === '第一条') throw new Error('模拟入站处理未确认');
  });
  internal.start();
  await new Promise((r) => setTimeout(r, 180));
  await fakeBody.stop();
  assert.deepEqual(seen, ['第一条', '第二条']);
  assert.ok(updatesCalls >= 2, '游标已推进，不应反复重拉同一批消息');
});

test('表情规则统一与回滚：启用规则与 add 一致，add 失败回滚腾位；孤儿文件不进提示词；BMP 画笔直接拒绝', async (t) => {
  const dir = tempDir(t, 'consistency-stickers-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'));
  const stickers = new Stickers(resolve(import.meta.dirname, '../assets'), dir, store);
  // 默认内置 32 个已占满 32 位；save_sticker/add 会自动停用一个最旧内置腾位，新收藏默认可用。
  const added = stickers.add({ slug: 'my_meme', description: '测试梗图', tags: [], base64: PNG.toString('base64') });
  assert.equal(added.enabled, true);
  assert.equal(stickers.list().some((s) => s.slug === 'my_meme'), true);
  // 重复内容在停用后再次添加：自动腾位后 enable 若因目录满失败，必须回滚所有被挤掉的位置。
  stickers.disable('my_meme');
  const beforeDisabled = store.setting<string[]>('stickers:disabled', []);
  // 把长度限制临时撑满（塞满启用目录到接近 12000 字符）较难，这里用 monkeypatch enable 模拟抛错验证快照回滚。
  const originalEnable = stickers.enable.bind(stickers);
  stickers.enable = (slug: string) => { if (slug === 'my_meme') throw new Error('模拟启用冲突'); originalEnable(slug); };
  assert.throws(() => stickers.add({ slug: 'other', description: '测试梗图', tags: [], base64: PNG.toString('base64') }), /模拟启用冲突/);
  stickers.enable = originalEnable;
  assert.deepEqual(store.setting<string[]>('stickers:disabled', []), beforeDisabled, '失败后 disabled 列表必须与操作前完全一致');

  // 孤儿自定义表情（磁盘文件被外部删除）不再进入 catalogPrompt 与启用候选。
  rmSync(join(dir, 'custom'), { recursive: true, force: true });
  assert.equal(stickers.resolve('my_meme'), undefined);

  // BMP 画笔：sniff 能识别 image/bmp，但下游全部不支持，必须在 paint 阶段拒绝。
  const bmp = Buffer.alloc(32);
  bmp.write('BM', 0, 'ascii');
  const painter = new ImagePainter(() => ({ baseUrl: 'https://paint.example/v1', apiKey: 'k', model: 'm' }), (async () =>
    new Response(JSON.stringify({ data: [{ b64_json: bmp.toString('base64') }] }), { status: 200 })) as typeof fetch);
  await assert.rejects(painter.paint('测试 BMP'), /不是图/);
});

test('HTTP 与工具一致性：网页删沙箱文件清作品名册、作品列表不列磁盘死链、timelynotify 超长短信不静默截尾、用量统计同源', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const dir = tempDir(t, 'consistency-http-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const config: AppConfig = {
    host: '127.0.0.1', port: 0, dataDir: dir, workDir: join(dir, 'workspace'), artworkDir: join(dir, 'artworks'),
    publicDir: resolve(import.meta.dirname, '../public'), adminPassword: 'test-pw', cookieSecure: false, timeZone: 'Asia/Shanghai',
    personaName: '小栖', relationshipName: '你', modelBaseUrl: '', modelApiKey: '', modelName: '', modelTimeoutMs: 5000,
    smsEndpoint: '', smsToken: '', smsInboundToken: '', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000,
  };
  const sandbox = new SandboxHand(config.workDir, { enabled: () => true, sizeLimitBytes: () => 10 * 1024 * 1024, network: () => false });
  const model: Model = { async complete(_m: ChatMessage[]) { return { text: '好', toolCalls: [] }; } };
  const engine = new LifeEngine(store, model, new ToolHost(store, { workDir: config.artworkDir }), { timeZone: 'Asia/Shanghai', maxTokens: 200, maxToolRounds: 1, autonomousIntervalMs: 3_600_000 }, () => now);
  const server = createApp(config, engine, store, { sandbox });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'test-pw' }) });
  const headers = { cookie: login.headers.get('set-cookie')!.split(';', 1)[0]!, 'content-type': 'application/json', 'x-life-request': '1' };

  await sandbox.write('memes/a.txt', 'hello');
  store.setSetting('works:index', [{ path: 'memes/a.txt', description: '旧梗图说明', at: now }]);
  store.setSetting('works:notes', { 'memes/a.txt': '旧梗图说明', 'other.txt': '保留' });
  const del = await fetch(`${origin}/api/sandbox/delete`, { method: 'POST', headers, body: JSON.stringify({ path: 'memes', recursive: true }) });
  assert.equal(del.status, 200);
  assert.deepEqual(store.setting('works:index', []), []);
  assert.deepEqual(store.setting('works:notes', {}), { 'other.txt': '保留' });

  const deadId = '33333333-3333-4333-8333-333333333333';
  mkdirSync(config.artworkDir, { recursive: true });
  store.saveArtwork({ id: deadId, title: '死链作品', fileName: `${deadId}.png`, mime: 'image/png', createdAt: now });
  const worksRes = await (await fetch(`${origin}/api/works`, { headers })).json() as { artworks: Array<{ id: string }> };
  assert.equal(worksRes.artworks.some((w) => w.id === deadId), false, '磁盘文件已不存在的作品不应出现在作品页');

  // timelynotify 短信超限：明确返回 failed 且不发请求，绝不 slice(0, 300) 截成半句话。
  let fetched = false;
  const sms = new SmsChannel({ provider: 'timelynotify', notifyUrl: 'https://notify.example/push', notifyDeviceKey: 'dk' }, (async () => { fetched = true; return new Response('ok'); }) as typeof fetch);
  const longText = '长'.repeat(320);
  const smsResult = await sms.send({ id: 's1', intentId: 's1', channel: 'sms', text: longText, createdAt: now });
  assert.equal(smsResult.status, 'failed');
  assert.equal(fetched, false);

  // 工具 send_sms 超长拒绝而非静默截尾。
  const tools = new ToolHost(store, { workDir: config.artworkDir });
  const tooLong = await tools.execute('send_sms', JSON.stringify({ text: '短'.repeat(200) }));
  assert.match(tooLong.text, /超过 180 字/);

  // 用量同源：recordUsage 后 usage24h 与 modelUsageDaily 合计一致（含时区当日分桶）。
  store.recordUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, now);
  store.recordModelCall({ channel: 'primary', purpose: 'conversation', model: 'm', ok: false, truncated: false, latencyMs: 1, inputTokens: 99, outputTokens: 99, totalTokens: 198, at: now });
  const daily = store.modelUsageDaily(now - 86_400_000, 'Asia/Shanghai');
  assert.equal(daily.reduce((sum, row) => sum + row.calls, 0), 1, '失败调用不应混入按日 token 用量柱状图');
  assert.equal(store.usageSince(now - 86_400_000).calls, 1);
});

test('朋友圈游标推进到实际最新记录而非墙钟 now：查询后新写入的便签不被误标已读', (t) => {
  let now = 10_000;
  const dir = tempDir(t, 'consistency-wall-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const wall = new Wall(store, dir, () => now);
  wall.post('him', '第一条便签');
  // 模拟 markSeen 执行前刚好有更新的便签在内存里、但游标推进应基于 DB 最大值；随后 now 推进后新写的便签必然未读。
  wall.markSeen({ notes: true, reactions: false });
  assert.equal(wall.unseenByHer().count, 0);
  now += 5_000;
  wall.post('him', '刚发的新便签');
  assert.equal(wall.unseenByHer().count, 1, '新便签不能被游标提前吞掉');
});

test('工具发表情+自然盘算正文时不把独白记为她说出口的话；真实发出的文字与表情进入历史和投递账本供聊天页渲染', async (t) => {
  let now = Date.UTC(2026, 0, 1, 20);
  const dir = tempDir(t, 'consistency-chatlog-', () => store.close());
  const store = new Store(join(dir, 'life.sqlite'), () => now);
  const hub = new ChannelHub([{ channel: 'wechat', async send() { return { status: 'sent' }; } }]);
  const stickers = new Stickers(resolve(import.meta.dirname, '../assets'), dir, store);
  const tools = new ToolHost(store, {
    workDir: dir,
    stickers,
    wechatImage: { async sendImage() { return { status: 'sent' }; } },
  }, () => now, hub);
  const sentTexts: string[] = [];
  const spyHub = new ChannelHub([{ channel: 'wechat', async send(m: ChannelMessage) { sentTexts.push(m.text); return { status: 'sent' }; } }]);
  const spyTools = new ToolHost(store, {
    workDir: dir,
    stickers,
    wechatImage: { async sendImage() { return { status: 'sent' }; } },
  }, () => now, spyHub);

  const model = scriptedModel([
    { text: '先发个表情', toolCalls: [{ id: 'sw', name: 'send_wechat', arguments: JSON.stringify({ text: '看表情包？行啊，先给你看这个 [表情：偷瞄]' }) }] },
    { text: '他这是想让我发表情包。用偷瞄吧，也可以直接正文里内联。\n\n就这一个，多了不给。', toolCalls: [] },
  ]);
  const life = new LifeEngine(store, model, spyTools, { timeZone: 'Asia/Shanghai', maxTokens: 500, maxToolRounds: 3, autonomousIntervalMs: 3_600_000 }, () => now, spyHub, undefined, { stickers });
  await life.chat('想看表情包🤓', 'wechat', [], 'chatlog-1');

  assert.deepEqual(sentTexts, ['看表情包？行啊，先给你看这个']);
  const assistants = store.events(50).filter((e) => e.kind === 'assistant').map((e) => e.content);
  assert.ok(!assistants.some((a) => a.includes('他这是想让我')), `独白绝不能写进 assistant 历史：${JSON.stringify(assistants)}`);
  assert.deepEqual(assistants, ['[表情：偷瞄]\n看表情包？行啊，先给你看这个'], '历史记录真实送达的表情与文字，而非未发出的盘算正文');

  // 模型主动发送（独处时调 send_wechat）只落投递账本：接口 /api/events 必须同时给出 deliveries 供网页对话页展示主动消息与表情。
  await tools.execute('send_wechat', JSON.stringify({ text: '主动找你说话 [表情：盯你]' }), {});
  const delivered = store.deliveries({ channel: 'wechat', limit: 20 });
  assert.ok(delivered.some((d) => d.text.includes('主动找你说话') && d.status === 'sent'), '主动消息必须落投递账本');
  assert.ok(delivered.some((d) => d.text.startsWith('[表情] ') && d.status === 'sent'), '表情投递必须以可识别的 [表情] 代号入账');
  void hub;
});
