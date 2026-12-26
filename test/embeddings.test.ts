import test from 'node:test';
import assert from 'node:assert/strict';
import { cosine, EmbeddingClient } from '../src/domain/embeddings.js';

// 语义召回的数学底座：cosine 相似度与向量解码。向量只影响召回排序，
// 但排序错了她记起的「相关回忆」就是错的——边界值得锁。

test('EmbeddingClient：cosine 同向/反向/正交与零向量边界', () => {
  const a = new Float32Array([1, 0, 2]);
  assert.ok(Math.abs(cosine(a, new Float32Array([2, 0, 4])) - 1) < 1e-9); // 同向 = 1
  assert.ok(Math.abs(cosine(a, new Float32Array([-1, 0, -2])) + 1) < 1e-9); // 反向 = -1
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([0, 1])), 0); // 正交 = 0
  // 零向量、长度不符、空数组一律 0（降级词面的哨兵值），不抛 NaN。
  assert.equal(cosine(new Float32Array([0, 0]), new Float32Array([1, 2])), 0);
  assert.equal(cosine(new Float32Array([1]), new Float32Array([1, 2])), 0);
  assert.equal(cosine(new Float32Array([]), new Float32Array([])), 0);
});

test('EmbeddingClient.decodeEmbedding：float 数组解码', async () => {
  // decodeEmbedding 未导出：通过 inject fetcher 走完整 embed 链路验证。
  const okFetcher = (async (_url: string) =>
    new Response(JSON.stringify({ data: [{ embedding: [1, 2, 3] }] }), {
      status: 200,
    })) as typeof fetch;
  const c1 = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' }),
    okFetcher,
  );
  const vecs = await c1.embed(['你好']);
  assert.equal(vecs.length, 1);
  assert.deepEqual([...vecs[0]!], [1, 2, 3]);
});

test('EmbeddingClient：未配置直接抛错、端点拼接带 /v1 与 /embeddings 归一', async () => {
  const unconfigured = new EmbeddingClient(() => ({}));
  await assert.rejects(() => unconfigured.embed(['x']), /尚未配置/);
  const seen: string[] = [];
  const spy = (async (url: string) => {
    seen.push(url);
    return new Response(JSON.stringify({ data: [{ embedding: [0.5] }] }), { status: 200 });
  }) as typeof fetch;
  const base1 = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' }),
    spy,
  );
  await base1.embed(['x']);
  const base2 = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' }),
    spy,
  );
  await base2.embed(['x']);
  const base3 = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com/v1/embeddings/', apiKey: 'k', model: 'm' }),
    spy,
  );
  await base3.embed(['x']);
  assert.ok(seen.every((url) => url.endsWith('/embeddings')));
  assert.ok(!seen.some((url) => url.includes('/v1/v1')));
});

test('EmbeddingClient：向量服务故障指数退避（5m→15m→1h），冷却期秒级失败零请求，恢复后清零', async () => {
  let now = 1_000_000;
  let calls = 0;
  let ok = false;
  const fetcher = (async () => {
    calls++;
    return ok
      ? new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 })
      : new Response('upstream down', { status: 503 });
  }) as typeof fetch;
  const client = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' }),
    fetcher,
    () => now,
  );
  await assert.rejects(() => client.embed(['a']), /503/);
  assert.equal(calls, 3);
  await assert.rejects(() => client.embed(['a']), /退避中/);
  assert.equal(calls, 3);
  now += 5 * 60_000 + 1;
  await assert.rejects(() => client.embed(['a']), /503/);
  assert.equal(calls, 6);
  now += 14 * 60_000;
  await assert.rejects(() => client.embed(['a']), /退避中/);
  now += 60_000 + 1;
  await assert.rejects(() => client.embed(['a']), /503/);
  now += 60 * 60_000 + 1;
  ok = true;
  const vecs = await client.embed(['a']);
  assert.equal(vecs.length, 1);
  assert.deepEqual([...vecs[0]!], [1, 0]);
});

test('EmbeddingClient：空输入零请求、无效向量拒绝、非 2xx 报错', async () => {
  let calls = 0;
  const counting = (async () => {
    calls++;
    return new Response(JSON.stringify({ data: [{ embedding: [1] }] }), { status: 200 });
  }) as typeof fetch;
  const client = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' }),
    counting,
  );
  assert.deepEqual(await client.embed([]), []);
  assert.equal(calls, 0);
  const badFetcher = (async () =>
    new Response(JSON.stringify({ data: [{ embedding: ['not-a-number'] }] }), {
      status: 200,
    })) as typeof fetch;
  const bad = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm' }),
    badFetcher,
  );
  await assert.rejects(() => bad.embed(['x']), /无效向量/);
  const errFetcher = (async () => new Response('boom', { status: 500 })) as typeof fetch;
  const failing = new EmbeddingClient(
    () => ({ baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm', timeoutMs: 500 }),
    errFetcher,
  );
  await assert.rejects(() => failing.embed(['x']));
});
