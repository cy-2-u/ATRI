import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import {
  EncryptedTiebaAccount,
  TiebaSense,
  encodeAddFloor,
  mapAgreeMe,
  mapForum,
  mapReplyMe,
  mapThread,
  parseAddPost,
  pickNotices,
  tiebaSign,
} from '../src/environment/tieba.js';

function httpJson(value: unknown, status = '200'): Buffer {
  return Buffer.concat([Buffer.from(JSON.stringify(value)), Buffer.from(`\n--HTTP:${status}`)]);
}

test('贴吧协议：签名、帖子/楼层/通知映射和首拉水位稳定', () => {
  assert.equal(tiebaSign({ b: '2', a: '1' }), tiebaSign({ a: '1', b: '2' }));
  const threads = mapForum([{ id: '10001', title: '一条帖子', abstract: [{ text: '摘要' }], author: { name: '甲' }, reply_num: 7 }]);
  assert.deepEqual(threads[0], { tid: '10001', title: '一条帖子', excerpt: '摘要', author: '甲', replies: 7 });
  const floors = mapThread([{ id: 'p1', floor: 1, content: [{ text: '正文' }], author: { id: 9, name_show: '乙', portrait: 'portrait' } }]);
  assert.equal(floors[0]?.pid, 'p1');
  assert.equal(floors[0]?.uid, 9);
  const replies = mapReplyMe([{ post_id: 'p2', thread_id: '10001', time: 1, replyer: { name_show: '丙' }, content: '回你', quote_content: '原话' }]);
  const agrees = mapAgreeMe([{ id: 'a1', thread_id: '10001', time: 2, agreeer: { name: '丁' }, thread_info: { fname: '测试吧', title: '一条帖子' }, post_info: { content: [{ text: '正文' }] } }]);
  assert.equal(replies[0]?.kind, 'reply');
  assert.equal(agrees[0]?.kind, 'agree');
  assert.deepEqual(pickNotices([...replies, ...agrees], undefined, 10).notices, []);
  assert.equal(pickNotices([...replies, ...agrees], { at: 1, ids: [] }, 10).notices.length, 2);
  assert.ok(encodeAddFloor({ tid: '10001', fid: '9', kw: '测试吧', content: '你好', tbs: 'tbs', bduss: 'bduss' }).length > 20);
  assert.deepEqual(parseAddPost(Buffer.from([])), { errno: 0, errmsg: '', pid: '' });
});

test('贴吧账号：登录态加密持久化，公开状态不回显凭证', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-tieba-account-'));
  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const account = new EncryptedTiebaAccount(store, () => 'test-admin-password');
  account.setCookie('BDUSS=opaque-test-cookie; STOKEN=opaque-test-stoken');
  const status = account.status();
  assert.equal(status.configured, true);
  assert.equal(status.status, 'configured');
  const blob = JSON.stringify(store.setting('tieba:credential', {}));
  assert.equal(blob.includes('opaque-test-cookie'), false);
  assert.equal(blob.includes('opaque-test-stoken'), false);
  account.clear();
  assert.equal(account.status().configured, false);
});

test('贴吧公开浏览：结构化接口走受控传输，不要求登录态', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-tieba-read-'));
  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls: string[] = [];
  const tieba = new TiebaSense({
    enabled: () => true,
    store,
    credentialKey: () => 'test-admin-password',
    transport: async (args) => {
      calls.push(args.join(' '));
      return httpJson({
        error_code: 0,
        forum: { id: '9' },
        thread_list: [{ id: '10001', title: '公开主题', abstract: '摘要', author: { name: '甲' }, reply_num: 1 }],
      });
    },
  });
  const result = await tieba.browse('测试吧');
  assert.equal(result[0]?.tid, '10001');
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /c\.tieba\.baidu\.com/);
});
