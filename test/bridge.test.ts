import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import type { Runtime } from '../src/runtime/runtime.js';
import { WechatBridge } from '../src/wechat/bridge.js';
import { WechatClient, type WechatSession } from '../src/wechat/client.js';
import { Sandbox } from '../src/sandbox.js';
import type { Stickers } from '../src/stickers.js';

const session: WechatSession = {
  token: 't',
  baseUrl: 'https://ilinkai.weixin.qq.com',
  account: 'acc',
};

test('微信的门：额度用尽被拒即关，关门后一个请求都不发，他开口才重开', async () => {
  // 线上实录：他每说一句话她有十条回复额度，第十一条起全部被拒（17/17），
  // 此前每一拍都照发不误——一上午撞了一拍又一拍。
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  journal.setSetting('wechat:contacts:acc', [{ address: 'him', context: 'ctx', approved: true }]);
  let calls = 0;
  let reject = false;
  let deliver = true;
  const fetcher: typeof fetch = async (input) => {
    calls++;
    const url = String(input);
    const body = url.endsWith('/sendmessage')
      ? reject
        ? { ret: -14 }
        : { ret: 0 }
      : url.endsWith('/getupdates') && deliver
        ? ((deliver = false),
          {
            ret: 0,
            msgs: [
              {
                message_type: 1,
                from_user_id: 'him',
                context_token: 'ctx2',
                message_id: 'm1',
                item_list: [{ type: 1, text_item: { text: '早' } }],
              },
            ],
            get_updates_buf: 'c1',
          })
        : { ret: 0 };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const deps = {
    stickers: {} as Stickers,
    dataDir: '.',
    newClient: (s: WechatSession) => new WechatClient(s, fetcher),
  };
  const bridge = new WechatBridge(journal, () => {}, deps);
  const peer = bridge.peer('him');
  try {
    assert.equal(await bridge.send(peer, { type: 'text', text: '一' }), 'sent');
    reject = true;
    const refused = await bridge.send(peer, { type: 'text', text: '二' });
    assert.ok(Array.isArray(refused));
    assert.equal(refused[0], 'failed');
    assert.match(refused[1], /ret -14/);
    assert.equal(bridge.doorClosed, true);
    const before = calls;
    const held = await bridge.send(peer, { type: 'text', text: '三' });
    assert.ok(Array.isArray(held));
    assert.equal(held[0], 'failed');
    assert.match(held[1], /发不过去/);
    await bridge.composing(peer, true);
    assert.equal(calls, before, '关门后发送与「输入中」都不再发请求');
    // 落库：重启不会把关着的门当成开着的，再白撞一次。
    assert.equal(new WechatBridge(journal, () => {}, deps).doorClosed, true);
    // 他开口：门重新开。
    const got: string[] = [];
    bridge.start({
      receive: (_peer: string, _key: string, content: string) => {
        got.push(content);
        return true;
      },
    } as unknown as Runtime);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !got.length) await delay(5);
    assert.deepEqual(got, ['早']);
    assert.equal(bridge.doorClosed, false);
    reject = false;
    assert.equal(await bridge.send(peer, { type: 'text', text: '嗯' }), 'sent');
  } finally {
    await bridge.stop();
    journal.close();
  }
});

test('CDN 上传 5xx 重试一次能吃掉瞬时抖动；4xx 是确定性失败不重试', async () => {
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  // uploadBytes 先打 getuploadurl，然后 POST 到 CDN，最后 sendmessage。
  const makeFetcher =
    (upload: () => Response) =>
    (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      const url = String(input);
      if (url.includes('getuploadurl'))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ret: 0,
              upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1',
            }),
            { status: 200 },
          ),
        );
      if (url.includes('/upload')) return Promise.resolve(upload());
      return Promise.resolve(new Response(JSON.stringify({ ret: 0 }), { status: 200 }));
    };
  const sendImage = (fetcher: typeof fetch) =>
    new WechatClient(session, fetcher, undefined, 10).sendImage(
      'him',
      'ctx',
      Buffer.from('fake-png-bytes'),
    );
  try {
    // 5xx → 重试 → 200：吃掉抖动。
    let cdnCalls = 0;
    await sendImage(
      makeFetcher(() => {
        cdnCalls++;
        return cdnCalls === 1
          ? new Response('upstream hiccup', { status: 500 })
          : new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl' } });
      }),
    );
    assert.equal(cdnCalls, 2, '第一次 500，30 秒后（测试里 10ms）重试第二次成功');
    // 连续 5xx：只重试一次，第二回照旧失败。
    cdnCalls = 0;
    await assert.rejects(
      () =>
        sendImage(
          makeFetcher(() => {
            cdnCalls++;
            return new Response('still down', { status: 500 });
          }),
        ),
      /HTTP 500/,
    );
    assert.equal(cdnCalls, 2, '5xx 重试一次即止');
    // 4xx：确定性失败，不重试。
    cdnCalls = 0;
    await assert.rejects(
      () =>
        sendImage(
          makeFetcher(() => {
            cdnCalls++;
            return new Response('forbidden', { status: 403 });
          }),
        ),
      /HTTP 403/,
    );
    assert.equal(cdnCalls, 1, '4xx 不重试');
  } finally {
    journal.close();
  }
});

test('CDN 上传 5xx 重试使用新的单次超时窗口：不会等完重试间隔就被旧信号掐死', async () => {
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  let cdnCalls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('getuploadurl'))
      return new Response(
        JSON.stringify({
          ret: 0,
          upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1',
        }),
        { status: 200 },
      );
    if (url.includes('/upload')) {
      cdnCalls++;
      const signal = init?.signal;
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      return cdnCalls === 1
        ? new Response('upstream hiccup', { status: 500 })
        : new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
  };
  try {
    // 单次超时 5ms、重试间隔 10ms：旧实现复用同一个 5ms 信号，重试必然已被
    // 超时掐死；修复后第二次请求拿新的 5ms 窗口。
    await new WechatClient(session, fetcher, undefined, 10, 5).sendImage(
      'him',
      'ctx',
      Buffer.from('fake-png-bytes'),
    );
    assert.equal(cdnCalls, 2);
  } finally {
    journal.close();
  }
});

test('CDN 上传超时/断连也重试一次：新超时窗口，两次都败才确定性失败', async () => {
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  let uploads = 0;
  let mode: 'timeout-once' | 'always-timeout' | 'reset-once' | 'abort-params' = 'timeout-once';
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('getuploadurl'))
      return new Response(
        JSON.stringify({
          ret: 0,
          upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1',
        }),
        { status: 200 },
      );
    if (url.includes('/upload')) {
      uploads++;
      if (mode === 'timeout-once' && uploads === 1) {
        // 模拟单次上传超时：等注入的信号 abort 后像 fetch 一样抛错。
        await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason ?? new Error('aborted')),
          );
        });
      }
      if (mode === 'always-timeout') {
        await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason ?? new Error('aborted')),
          );
        });
      }
      if (mode === 'reset-once' && uploads === 1) throw new Error('socket reset');
      return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
  };
  // 单次超时 5ms、重试间隔 10ms。
  const sendImage = (signal?: AbortSignal) =>
    new WechatClient(session, fetcher, undefined, 10, 5).sendImage(
      'him',
      'ctx',
      Buffer.from('fake-png-bytes'),
      signal,
    );
  try {
    await sendImage();
    assert.equal(uploads, 2, '第一次超时，重试第二次成功');
    uploads = 0;
    mode = 'always-timeout';
    await assert.rejects(() => sendImage(), /CDN 上传超时/);
    assert.equal(uploads, 2, '超时只重试一次');
    uploads = 0;
    mode = 'reset-once';
    await sendImage();
    assert.equal(uploads, 2, '第一次断连，重试第二次成功');
    // 外部取消不重试：取消信号是调用方的意志，不是网络抖动。
    uploads = 0;
    mode = 'abort-params';
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await assert.rejects(() => sendImage(controller.signal), /stop/);
    assert.equal(uploads, 0);
  } finally {
    journal.close();
  }
});

test('沙箱图片当表情发：sticker 带 path 读沙箱字节，坏图与未开沙箱确定性失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-bridge-'));
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  journal.setSetting('wechat:contacts:acc', [{ address: 'him', context: 'ctx', approved: true }]);
  const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082',
    'hex',
  );
  let enabled = true;
  const sandbox = new Sandbox(join(root, 'sandbox'), {
    enabled: () => enabled,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
  });
  let uploads = 0;
  let sentImages = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('getuploadurl'))
      return Response.json({
        ret: 0,
        upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1',
      });
    if (url.includes('/upload')) {
      uploads++;
      return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    }
    if (
      url.endsWith('/sendmessage') &&
      typeof init?.body === 'string' &&
      init.body.includes('image_item')
    )
      sentImages++;
    return Response.json({ ret: 0 });
  };
  const bridge = new WechatBridge(journal, () => {}, {
    stickers: {} as Stickers,
    sandbox,
    dataDir: root,
    newClient: (s: WechatSession) => new WechatClient(s, fetcher),
  });
  const peer = bridge.peer('him');
  try {
    await sandbox.writeBytes('pictures/meme.png', PNG);
    await sandbox.write('pictures/note.txt', 'not an image');
    assert.equal(await bridge.send(peer, { type: 'sticker', path: 'pictures/meme.png' }), 'sent');
    assert.equal(uploads, 1);
    assert.equal(sentImages, 1);
    // 非图片：确定性失败，不重试。
    const notImage = await bridge.send(peer, { type: 'sticker', path: 'pictures/note.txt' });
    assert.ok(Array.isArray(notImage));
    assert.equal(notImage[0], 'failed');
    assert.match(notImage[1], /不是图片文件/);
    // 沙箱关着：发不出去。
    enabled = false;
    const disabled = await bridge.send(peer, { type: 'sticker', path: 'pictures/meme.png' });
    assert.ok(Array.isArray(disabled));
    assert.equal(disabled[0], 'failed');
    assert.match(disabled[1], /沙箱未启用/);
  } finally {
    await bridge.stop();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('长文带图入站：先截文字再序列化，media JSON 不被 12000 字硬切坏', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-bridge-media-'));
  const journal = new Journal(':memory:');
  journal.setSetting('wechat:session', session);
  journal.setSetting('wechat:contacts:acc', [{ address: 'him', context: 'ctx', approved: true }]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('fake-image-payload'),
  ]);
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/getupdates'))
      return new Response(
        JSON.stringify({
          ret: 0,
          msgs: [
            {
              message_type: 1,
              from_user_id: 'him',
              message_id: 'long-with-img',
              item_list: [
                { type: 1, text_item: { text: '长'.repeat(11950) } },
                {
                  type: 2,
                  image_item: { media: { full_url: 'https://ilinkai.weixin.qq.com/pic/1' } },
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    if (url.includes('ilinkai.weixin.qq.com/pic/'))
      return new Response(new Uint8Array(png), { status: 200 });
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
  };
  const bridge = new WechatBridge(journal, () => {}, {
    stickers: {} as Stickers,
    dataDir: root,
    newClient: (s: WechatSession) => new WechatClient(s, fetcher),
  });
  const got: string[] = [];
  try {
    bridge.start({
      receive: (_peer: string, _key: string, content: string) => {
        got.push(content);
        return true;
      },
    } as unknown as Runtime);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !got.length) await delay(5);
    assert.equal(got.length, 1);
    const parsed = JSON.parse(got[0]!) as { text: string; media: { path: string; mime: string }[] };
    assert.equal(parsed.text.length, 11500);
    assert.equal(parsed.media.length, 1);
    assert.equal(parsed.media[0]!.mime, 'image/png');
    assert.ok(existsSync(join(root, parsed.media[0]!.path)));
    assert.ok(readFileSync(join(root, parsed.media[0]!.path)).equals(png));
  } finally {
    await bridge.stop();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});
