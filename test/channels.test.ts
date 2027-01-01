import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelHub } from '../src/body/channels.js';
import { DeliveryLedger } from '../src/body/delivery.js';
import { WechatBody } from '../src/body/wechat-body.js';
import { WechatChannel } from '../src/body/wechat.js';
import { WechatError } from '../src/body/wechat/client.js';
import type { ChannelAdapter, ChannelMessage, DeliveryResult } from '../src/core/ports.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';
import { LifeEngine, InboundUncertain } from '../src/life.js';
import type { Model } from '../src/llm.js';

class RecordingChannel implements ChannelAdapter {
  readonly sent: ChannelMessage[] = [];

  constructor(
    readonly channel: 'wechat' | 'sms',
    private readonly result: DeliveryResult = { status: 'sent' },
  ) {}

  async send(message: ChannelMessage): Promise<DeliveryResult> {
    this.sent.push(message);
    return this.result;
  }
}

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-channels-'));
  const store = new Store(join(dir, 'life.sqlite'));
  const wechat = new RecordingChannel('wechat');
  const sms = new RecordingChannel('sms');
  const hub = new ChannelHub([wechat, sms]);
  const tools = new ToolHost(
    store,
    { workDir: join(dir, 'artworks') },
    Date.now,
    hub,
  );
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, tools, wechat, sms, hub };
}

test('多通道动作：明确同时发送时两边各自落账，共享 groupId 但不合并消息', async (t) => {
  const env = setup(t);
  const result = await env.tools.execute('send_to_channels', JSON.stringify({
    messages: [
      { channel: 'wechat', text: '微信这边想和你说一句' },
      { channel: 'sms', text: '短信这边也想告诉你' },
    ],
  }));
  assert.match(result.text, /微信已经发出去了/);
  assert.match(result.text, /短信已经发出去了/);
  assert.equal(env.wechat.sent.length, 1);
  assert.equal(env.sms.sent.length, 1);
  assert.notEqual(env.wechat.sent[0]?.text, env.sms.sent[0]?.text);
  assert.equal(env.wechat.sent[0]?.groupId, env.sms.sent[0]?.groupId);
  const rows = env.store.deliveries({ limit: 10 });
  assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map((row) => row.channel)), new Set(['wechat', 'sms']));
  assert.equal(new Set(rows.map((row) => row.groupId)).size, 1);
});

test('同一通道重复出现在多通道动作中时拒绝，避免把双发误变成重复轰炸', async (t) => {
  const env = setup(t);
  const result = await env.tools.execute('send_to_channels', JSON.stringify({
    messages: [
      { channel: 'wechat', text: '第一句' },
      { channel: 'wechat', text: '第二句' },
    ],
  }));
  assert.match(result.text, /重复选择了同一个通道/);
  assert.equal(env.wechat.sent.length, 0);
  assert.equal(env.sms.sent.length, 0);
  assert.equal(env.store.deliveries({ limit: 10 }).length, 0);
});

test('失败不改道：微信失败不会偷偷发短信；unknown 也不会自动补发另一个通道', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-channels-fail-'));
  const store = new Store(join(dir, 'life.sqlite'));
  const wechat = new RecordingChannel('wechat', { status: 'failed', detail: '微信门关闭' });
  const sms = new RecordingChannel('sms');
  const tools = new ToolHost(
    store,
    { workDir: join(dir, 'artworks') },
    Date.now,
    new ChannelHub([wechat, sms]),
  );
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const one = await tools.execute('send_wechat', JSON.stringify({ text: '只想发微信' }));
  assert.match(one.text, /微信没有发出去/);
  assert.equal(wechat.sent.length, 1);
  assert.equal(sms.sent.length, 0);

  const unknownWechat = new RecordingChannel('wechat', { status: 'unknown', detail: '发送结果未知' });
  const unknownTools = new ToolHost(
    store,
    { workDir: join(dir, 'artworks') },
    Date.now,
    new ChannelHub([unknownWechat, sms]),
  );
  const two = await unknownTools.execute('send_wechat', JSON.stringify({ text: '结果未知也不改道' }));
  assert.match(two.text, /结果未知/);
  assert.equal(sms.sent.length, 0);
});

test('微信适配器：-14 关闭微信门；不确定响应只记 unknown，不触发短信', async () => {
  const session = {
    token: 'test',
    account: 'local-test-account',
    baseUrl: 'https://ilinkai.weixin.qq.com',
  };
  let doorClosed = false;
  const errorClient = {
    sendText: async () => {
      throw new WechatError('回复额度用尽', false, true, -14);
    },
  };
  const channel = new WechatChannel({
    session,
    contact: { address: 'local-test-contact', context: 'local-test-context' },
    doorClosed: () => doorClosed,
    setDoorClosed: (value) => {
      doorClosed = value;
    },
    newClient: () => errorClient as never,
  });
  const failed = await channel.send({
    id: 'wechat-door-1',
    intentId: 'intent-door-1',
    channel: 'wechat',
    text: '这句会触发门关闭',
    createdAt: Date.now(),
  });
  assert.deepEqual(failed, { status: 'failed', detail: 'DOOR_CLOSED' });
  assert.equal(doorClosed, true);

  const unknownClient = {
    sendText: async () => {
      throw new WechatError('发送阶段断线', true);
    },
  };
  const unknown = new WechatChannel({
    session,
    contact: { address: 'local-test-contact', context: 'local-test-context' },
    newClient: () => unknownClient as never,
  });
  const result = await unknown.send({
    id: 'wechat-unknown-1',
    intentId: 'intent-unknown-1',
    channel: 'wechat',
    text: '这句结果未知',
    createdAt: Date.now(),
  });
  assert.equal(result.status, 'unknown');
});

test('微信身体：登录态、联系人上下文和游标都加密保存，错误管理密码不能恢复会话', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-session-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'life.sqlite'));
  const fakeClient = {
    async qr() {
      return { qrcode: 'qr-code' };
    },
    async qrStatus() {
      return {
        status: 'confirmed',
        bot_token: ['wechat', 'token', 'test'].join('-'),
        account_id: 'wechat-account-test-value',
        baseurl: 'https://ilinkai.weixin.qq.com',
      };
    },
  };
  const body = new WechatBody(store, {
    dataDir: dir,
    credentialKey: () => 'test-admin-key',
    newClient: () => fakeClient as never,
  });
  body.login();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const raw = JSON.stringify(store.setting('wechat:session', null));
  assert.equal(body.status().status, '已连接');
  assert.equal(raw.includes(['wechat', 'token', 'test'].join('-')), false);
  assert.equal(raw.includes('wechat-account-test-value'), false);
  await body.stop();
  store.close();

  const reopened = new Store(join(dir, 'life.sqlite'));
  const restored = new WechatBody(reopened, {
    dataDir: dir,
    credentialKey: () => 'test-admin-key',
    newClient: () => fakeClient as never,
  });
  assert.equal(restored.status().status, '已连接');
  const wrongKey = new WechatBody(reopened, {
    dataDir: dir,
    credentialKey: () => 'wrong-test-key',
    newClient: () => fakeClient as never,
  });
  assert.equal(wrongKey.status().status, '未登录');
  await restored.stop();
  await wrongKey.stop();
  reopened.close();
});

test('微信入站：模型失败可重试且不重复记录，完成后同一消息不重复进入生活', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-retry-test-'));
  const store = new Store(join(dir, 'life.sqlite'));
  const client = {
    async qr() { return { qrcode: 'local-qr' }; },
    async qrStatus() { return { status: 'confirmed', bot_token: 'local-session-token', account_id: 'local-account' }; },
  };
  const body = new WechatBody(store, {
    dataDir: dir,
    credentialKey: () => 'local-protection-key',
    newClient: () => client as never,
  });
  body.login();
  for (let index = 0; index < 50 && body.status().status !== '已连接'; index++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(body.status().status, '已连接');
  await body.receiveOne({ message_type: 1, from_user_id: 'local-contact', context_token: 'local-context', item_list: [] }, '', 0, client as never);
  body.approve('local-contact');
  let calls = 0;
  const model: Model = { async complete() { calls++; if (calls === 1) throw new Error('local model failure'); return { text: '收到了', toolCalls: [] }; } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'artworks') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  });
  body.setReceiver(async (incoming) => { await life.chat(incoming.text, 'wechat', [], incoming.eventKey); });
  const incoming = { message_type: 1, from_user_id: 'local-contact', message_id: 'stable-local-message', item_list: [{ type: 1 as const, text_item: { text: '请重试' } }] };
  await assert.rejects(body.receiveOne(incoming, '', 0, client as never), /local model failure/);
  assert.equal(store.inboundStatus('wechat:id:stable-local-message'), undefined);
  await body.receiveOne(incoming, '', 0, client as never);
  await body.receiveOne(incoming, '', 0, client as never);
  assert.equal(calls, 2);
  assert.equal(store.inboundStatus('wechat:id:stable-local-message'), 'complete');
  await body.stop(); store.close(); rmSync(dir, { recursive: true, force: true });
});

test('微信图片工具：只发送作品集里的受支持图片，并保留独立投递记录', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-wechat-image-'));
  const workDir = join(dir, 'artworks');
  const store = new Store(join(dir, 'life.sqlite'));
  const artworkId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const sent: Buffer[] = [];
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, `${artworkId}.png`), bytes);
  store.saveArtwork({
    id: artworkId,
    title: '窗边的光',
    fileName: `${artworkId}.png`,
    mime: 'image/png',
    createdAt: Date.now(),
  });
  const tools = new ToolHost(store, {
    workDir,
    wechatImage: {
      async sendImage(image) {
        sent.push(image);
        return { status: 'sent' };
      },
    },
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const result = await tools.execute('send_wechat_image', JSON.stringify({ artwork_id: artworkId }));
  assert.match(result.text, /微信已经发出去了/);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], bytes);
  const delivery = store.deliveries({ limit: 1 })[0];
  assert.equal(delivery?.status, 'sent');
  assert.match(delivery?.text ?? '', /^\[图片\]/);
});

test('自然回复已发出后本地结算失败：收据转待核对，不因重试再次发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-post-delivery-failure-'));
  const store = new Store(join(dir, 'life.sqlite'));
  let calls = 0;
  const model: Model = { async complete() { calls++; return { text: '这句已经抵达', toolCalls: [] }; } };
  const channel = new RecordingChannel('wechat');
  const hub = new ChannelHub([channel]);
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'artworks') }, Date.now, hub), {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  }, Date.now, hub);
  const originalSave = store.saveState.bind(store);
  let inboundSeen = false;
  store.saveState = (state) => {
    const needsConnection = state.needs.connection;
    if (inboundSeen && needsConnection < 0.08) throw new Error('local finalization failure');
    if (!inboundSeen && needsConnection < 0.08) inboundSeen = true;
    originalSave(state);
  };
  try {
    await assert.rejects(life.chat('听得到吗', 'wechat', [], 'settlement-failure'), InboundUncertain);
    assert.equal(channel.sent.length, 1);
    assert.equal(store.inboundStatus('wechat:settlement-failure'), 'uncertain');
    await assert.rejects(life.chat('听得到吗', 'wechat', [], 'settlement-failure'), InboundUncertain);
    assert.equal(channel.sent.length, 1);
    assert.equal(calls, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('提醒只有执行前失败才重排；已有工具副作用和重启遗留认领都转待核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-reminder-recovery-'));
  const file = join(dir, 'life.sqlite');
  let store = new Store(file, () => 10_000);
  const schedule = (id: string) => store.scheduleThought({ id, thought: '处理一个约定', dueAt: 10_000, createdAt: 9_000 });
  schedule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  let calls = 0;
  const failingModel: Model = { async complete() { calls++; throw new Error('model unavailable'); } };
  const failingLife = new LifeEngine(store, failingModel, new ToolHost(store, { workDir: join(dir, 'artworks') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  }, () => 10_000);
  try {
    // 单条提醒失败只释放它自己，不让整个心跳 reject（避免饿死同批提醒与本轮自主思考）。
    await failingLife.heartbeat();
    assert.equal(store.dueThoughts(10_000).length, 1);
    const lastError = (store.db.prepare('SELECT last_error FROM scheduled_thoughts WHERE id=?').get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') as { last_error: string }).last_error;
    assert.match(lastError, /model unavailable/);
    await failingLife.heartbeat();
    assert.equal(calls, 2);
    const reminder = store.dueThoughts(10_000)[0]!;
    assert.equal(store.claimThought(reminder.id, 'old-owner', 10_000), true);
    assert.equal(store.claimThought(reminder.id, 'new-owner', 40 * 60_000 + 10_000), false);
    assert.equal(store.unresolvedThoughts().length, 1);
    store.close();
    store = new Store(file, () => 11_000);
    const id = 'bbbbbbbb-bbbb-4bbb-4bbb-bbbbbbbbbbbb';
    store.scheduleThought({ id, thought: '已经动过现实工具', dueAt: 10_000, createdAt: 9_000 });
    assert.equal(store.claimThought(id, 'before-restart', 10_000), true);
    assert.equal(store.recoverThoughtClaims(11_000), 1);
    assert.equal(store.dueThoughts(11_000).length, 0);
    assert.equal(store.unresolvedThoughts().some((item) => item.id === id), true);
    store.cancelThought(id, 12_000);
    assert.equal(store.unresolvedThoughts().length, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('工具参数拒绝且尚未产生现实副作用后，模型失败仍允许同消息重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-no-effect-'));
  const store = new Store(join(dir, 'life.sqlite'));
  let calls = 0;
  const model: Model = { async complete() {
    calls++;
    if (calls === 1) return { text: '', toolCalls: [{ id: 'bad', name: 'send_wechat', arguments: '{}' }] };
    throw new Error('model stopped before real action');
  } };
  const life = new LifeEngine(store, model, new ToolHost(store, { workDir: join(dir, 'artworks') }), {
    timeZone: 'Asia/Shanghai', maxTokens: 300, maxToolRounds: 2, autonomousIntervalMs: 3_600_000,
  });
  try {
    await assert.rejects(life.chat('你好', 'wechat', [], 'no-effect'), /model stopped/);
    assert.notEqual(store.inboundStatus('wechat:no-effect'), 'uncertain');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('持久入站：只恢复未开始任务，已完成和已中断任务均不借重启重放', () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-persistent-inbound-'));
  const store = new Store(join(dir, 'life.sqlite'), () => 1_000);
  try {
    store.saveInboundWork({ eventKey: 'wechat:fresh', source: 'wechat', text: '尚未开始', media: ['media/local.png'] });
    store.saveInboundWork({ eventKey: 'wechat:complete', source: 'wechat', text: '已经完成', media: [] });
    store.claimInbound('wechat:complete', 'owner', 1_000);
    store.completeInbound('wechat:complete', 'owner', 1_001);
    store.saveInboundWork({ eventKey: 'wechat:crash', source: 'wechat', text: '不能猜', media: [] });
    store.claimInbound('wechat:crash', 'owner', 1_000);
    assert.equal(store.markInboundWorkUncertain(), 1);
    assert.deepEqual(store.recoverableInboundWork().map((item) => item.eventKey), ['wechat:fresh']);
    store.removeInboundWork('wechat:fresh');
    assert.equal(store.recoverableInboundWork().length, 0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('短信与微信都能持久恢复；待核对必须人工确认或显式重处理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-manual-inbound-'));
  const store = new Store(join(dir, 'life.sqlite'), () => 1_000);
  try {
    store.saveInboundWork({ eventKey: 'sms:fresh', source: 'sms', text: '尚未处理的短信', media: [] });
    store.saveInboundWork({ eventKey: 'sms:uncertain', source: 'sms', text: '需要人工核对的短信', media: [] });
    store.claimInbound('sms:uncertain', 'owner', 1_000);
    store.uncertainInbound('sms:uncertain', 'owner', '发送结果待核对', 1_000);
    assert.equal(store.markInboundWorkUncertain(), 1);
    assert.deepEqual(store.recoverableInboundWork().map((item) => item.eventKey), ['sms:fresh']);
    assert.deepEqual(store.uncertainInboundWork().map((item) => item.eventKey), ['sms:uncertain']);
    assert.equal(store.retryInbound('sms:uncertain', 1_001), true);
    assert.deepEqual(store.recoverableInboundWork().map((item) => item.eventKey), ['sms:fresh', 'sms:uncertain']);
    store.claimInbound('sms:uncertain', 'second-owner', 1_002);
    store.uncertainInbound('sms:uncertain', 'second-owner', '仍然需要核对', 1_003);
    assert.equal(store.acknowledgeInbound('sms:uncertain', '人工确认不再处理', 1_004), true);
    assert.equal(store.inboundStatus('sms:uncertain'), 'complete');
    assert.equal(store.recoverableInboundWork().some((item) => item.eventKey === 'sms:uncertain'), false);
    assert.equal(store.uncertainInboundWork().length, 0);
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    store.scheduleThought({ id, thought: '核对提醒', dueAt: 1_000, createdAt: 900 });
    store.claimThought(id, 'owner', 1_000);
    store.releaseThought(id, 'owner', '中断', 1_001, true);
    assert.equal(store.resolveThought(id, 'retry', 1_002), true);
    assert.equal(store.claimThought(id, 'next', 1_003), true);
    store.releaseThought(id, 'next', '中断', 1_004, true);
    assert.equal(store.resolveThought(id, 'done', 1_005), true);
    assert.equal(store.unresolvedThoughts().length, 0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('投递账本：sending 残留只转 unknown，不因重启盲目重放副作用', async (t) => {
  const env = setup(t);
  const ledger = new DeliveryLedger(env.store, env.hub);
  const message = {
    id: 'delivery-crash-1',
    intentId: 'intent-crash-1',
    channel: 'wechat' as const,
    text: '进程在发送中断了',
    createdAt: Date.now(),
  };
  env.store.reserveDelivery(message);
  const recovered = await ledger.deliver(message);
  assert.equal(recovered.status, 'unknown');
  assert.match(recovered.detail ?? '', /中断/);
  assert.equal(env.wechat.sent.length, 0);
});

test('send_wechat 按换行拆成多条气泡依次发出；send_to_channels 保持每通道单条承诺且短信不拆', async (t) => {
  const env = setup(t);
  const r1 = await env.tools.execute('send_wechat', JSON.stringify({ text: '想看哪个？提前说清楚，我挑给你，免得又说我糊弄。\n\n就一个，多了不给 🤓' }));
  assert.match(r1.text, /微信已经发出去了/);
  assert.deepEqual(env.wechat.sent.map((m) => m.text), [
    '想看哪个？提前说清楚，我挑给你，免得又说我糊弄。',
    '就一个，多了不给 🤓',
  ]);

  const r2 = await env.tools.execute('send_to_channels', JSON.stringify({
    messages: [
      { channel: 'wechat', text: '看表情包？行啊，先给你看这个\n新年第一句还没答呢' },
      { channel: 'sms', text: '短信第一行\n短信第二行也不拆' },
    ],
  }));
  assert.match(r2.text, /微信已经发出去了/);
  // send_to_channels 的 schema 明确承诺“每个通道最多一条”，不能拆成多条。
  assert.equal(env.wechat.sent.length, 3);
  assert.equal(env.wechat.sent.at(-1)?.text, '看表情包？行啊，先给你看这个\n新年第一句还没答呢');
  assert.equal(env.wechat.sent.at(-1)?.groupId, env.sms.sent[0]?.groupId);
  assert.equal(env.sms.sent.length, 1);
  assert.equal(env.sms.sent[0]?.text, '短信第一行\n短信第二行也不拆');
});
