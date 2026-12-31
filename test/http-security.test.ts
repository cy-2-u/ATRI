import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { AppConfig } from '../src/config.js';
import { createApp, requestAddress } from '../src/server.js';
import { Store } from '../src/store.js';

test('公网直连忽略转发头，只有回环代理可提供客户端地址', () => {
  const request = (remoteAddress: string, forwarded?: string) => ({
    socket: { remoteAddress },
    headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
  }) as never;
  assert.equal(requestAddress(request('203.0.113.20', '198.51.100.1')), '203.0.113.20');
  assert.equal(requestAddress(request('::ffff:127.0.0.1', '198.51.100.1, 10.0.0.1')), '198.51.100.1');
  assert.equal(requestAddress(request('::1', '198.51.100.2')), '198.51.100.2');
});

test('回环代理登录按转发地址限速，不因换头无限尝试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-login-limit-'));
  const store = new Store(join(dir, 'life.sqlite'));
  const config: AppConfig = {
    host: '127.0.0.1', port: 0, dataDir: dir, workDir: join(dir, 'workspace'), artworkDir: join(dir, 'artworks'),
    publicDir: resolve(import.meta.dirname, '../public'), adminPassword: `${Date.now()}-local-http-test-password`,
    cookieSecure: false, timeZone: 'Asia/Shanghai', personaName: '亚托莉', relationshipName: '你',
    modelBaseUrl: 'http://127.0.0.1:9999/v1', modelTimeoutMs: 5000, maxTokens: 200,
    maxToolRounds: 1, autonomousIntervalMs: 3600000,
  };
  const server = createApp(config, {} as never, store);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = (forwardedFor: string) => fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-life-request': '1', 'x-forwarded-for': forwardedFor },
    body: JSON.stringify({ password: `${Date.now()}-incorrect-password` }),
  });
  for (let index = 0; index < 8; index++) assert.equal((await login('198.51.100.1')).status, 401);
  assert.equal((await login('198.51.100.1')).status, 429);
  assert.equal((await login('198.51.100.2')).status, 401);
});
