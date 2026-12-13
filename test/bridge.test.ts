import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Journal } from '../src/storage/journal.js';
import type { Runtime } from '../src/runtime/runtime.js';
import { WechatBridge } from '../src/wechat/bridge.js';
import { WechatClient, type WechatSession } from '../src/wechat/client.js';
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
