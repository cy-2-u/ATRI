import test from 'node:test';
import assert from 'node:assert/strict';
import { ImagePainter } from '../src/environment/painter.js';

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('NAI 画笔：使用独立配置、限制 steps、统一校验图片结果', async () => {
  let seenUrl = '';
  let seenBody: Record<string, unknown> | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(input);
    seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const painter = new ImagePainter(
    () => ({
      engine: 'nai',
      nai: {
        baseUrl: 'https://image.example/v1',
        apiKey: 'test',
        model: 'nai-test',
        steps: 99,
      },
    }),
    fetcher,
  );
  assert.equal(painter.configured, true);
  assert.equal(painter.engine, 'nai');
  const image = await painter.paint('一只在窗边看雨的猫');
  assert.equal(image.mime, 'image/png');
  assert.equal(image.ext, 'png');
  assert.equal(seenUrl, 'https://image.example/v1/images/generations');
  assert.equal(seenBody?.model, 'nai-test');
  assert.deepEqual(seenBody?.parameters, {
    steps: 28,
    cfg_scale: 6,
    sampler: 'k_dpmpp_2m_sde',
    noise_schedule: 'karras',
  });
});

test('画笔未配置或返回非图片时明确失败，不伪装成完成', async () => {
  const unavailable = new ImagePainter(() => ({ engine: 'nai' }));
  assert.equal(unavailable.configured, false);
  await assert.rejects(unavailable.paint('画一只猫'), /画笔现在用不了/);

  const bad = new ImagePainter(
    () => ({ engine: 'gpt', baseUrl: 'https://image.example/v1', apiKey: 'test', model: 'gpt-test' }),
    (async () => new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('not-image').toString('base64') }] }), { status: 200 })) as typeof fetch,
  );
  await assert.rejects(bad.paint('画一只猫'), /不是图/);
});
