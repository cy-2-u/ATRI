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
