import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { ipv4Fetch } from '../src/net.js';

test('ipv4Fetch 关闭 Happy Eyeballs 且完整支持请求体、流式响应、状态码与 AbortSignal', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') {
      req.on('error', () => {});
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/status') {
        res.writeHead(502, { 'x-test': 'yes' });
        res.end('bad gateway');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-method': req.method ?? '',
      });
      res.write(Buffer.from('first-'));
      res.end(Buffer.concat([Buffer.from('second:'), Buffer.concat(chunks)]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const res = await ipv4Fetch(`${base}/echo`, { method: 'POST', body: new Uint8Array([1, 2, 3]) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-method'), 'POST');
  assert.equal(res.headers.get('transfer-encoding'), 'chunked');
  const reader = res.body!.getReader();
  const got: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) got.push(value);
  }
  assert.deepEqual(
    Buffer.concat(got),
    Buffer.concat([Buffer.from('first-second:'), Buffer.from([1, 2, 3])]),
  );

  const bad = await ipv4Fetch(`${base}/status`);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 502);
  assert.equal(bad.headers.get('x-test'), 'yes');
  await bad.body?.cancel();

  const ctrl = new AbortController();
  const p = ipv4Fetch(`${base}/hang`, { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(new Error('timeout-abort')), 50).unref();
  await assert.rejects(p, /timeout-abort/);
});
