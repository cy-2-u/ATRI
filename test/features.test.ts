import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.js';
import { SmsChannel } from '../src/body/sms.js';
import { RoutedModel } from '../src/model-router.js';
import { ModelError, type ChatMessage, type ModelCallRecord, type ToolDefinition } from '../src/llm.js';
import { Stickers } from '../src/stickers.js';
import { Wall } from '../src/wall.js';
import { ToolHost } from '../src/tools.js';
import { WebDavBackup } from '../src/webdav.js';
import { RuntimeSettings, initialRuntimeConfig } from '../src/settings.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-features-'));
  const store = new Store(join(dir, 'life.sqlite'), () => 1_000);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}
const messages: ChatMessage[] = [{ role: 'user', content: '测试' }];
const tools: ToolDefinition[] = [];
const callableTools: ToolDefinition[] = [{ type: 'function', function: { name: 'send_wechat', description: '测试', parameters: { type: 'object', properties: {}, additionalProperties: false } } }];

test('人格、主备模型、timelynotify 和 WebDAV 密钥均可持久化且公开配置只给存在性', (t) => {
  const { dir, store } = setup(t);
  const config = loadConfig({ DATA_DIR: dir });
  const settings = new RuntimeSettings(store, initialRuntimeConfig(config), () => 'local-protection');
  settings.update({ personaPrompt: '有自己的兴趣，不假装发送消息。', fallbackBaseUrl: 'https://fallback.example/v1', fallbackApiKey: 'fallback-local-key', fallbackModelName: 'reserve', smsProvider: 'timelynotify', notifyUrl: 'https://notify.example/push', notifyDeviceKey: 'notify-local-key', notifyTitle: '她', webdavUrl: 'https://dav.example/root', webdavUser: 'local-user', webdavPassword: 'dav-local-key' });
  assert.equal(settings.get().personaPrompt, '有自己的兴趣，不假装发送消息。');
  assert.equal(settings.fallbackModelConfig()?.model, 'reserve');
  assert.match(settings.public().secretProtection, /AES-\u0032\u0035\u0036-GCM/);
  const exposed = JSON.stringify(settings.public());
  for (const key of ['fallbackApiKey', 'notifyDeviceKey', 'webdavPassword']) { assert.equal(Object.hasOwn(JSON.parse(exposed), key), false); assert.equal(exposed.includes(`${key}":`), false); }
  assert.equal(settings.public().hasFallbackApiKey, true);
  assert.equal(settings.public().hasNotifyDeviceKey, true);
  assert.match(settings.public().secretProtection, /AES-\u0032\u0035\u0036-GCM/);
  const model = new RoutedModel(() => ({ primary: settings.modelConfig() }), fetch);
  assert.equal(model.status().configured, false);
  settings.update({ modelName: 'local-model', modelApiKey: 'local-key' });
  assert.equal(model.status().configured, true);
  settings.update({ clearModelApiKey: true, clearNotifyDeviceKey: true, clearWebdavPassword: true });
  assert.equal(settings.public().hasModelApiKey, false);
  assert.equal(settings.public().hasNotifyDeviceKey, false);
  assert.equal(settings.public().hasWebdavPassword, false);
  assert.equal(JSON.stringify(settings.public()).includes('local-key'), false);
});

test('未配置模型时登录后的全部首屏接口仍可用，秘密可清除并跨重载保持', async (t) => {
  const { dir, store } = setup(t);
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'local-login-test' });
  const settings = new RuntimeSettings(store, initialRuntimeConfig(config), () => 'local-protection');
  const model = new RoutedModel(() => ({ primary: settings.modelConfig() }), fetch);
  const server = createApp(config, {} as never, store, { settings, model });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ password: 'local-login-test' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  for (const path of ['/api/state', '/api/events', '/api/memories', '/api/settings', '/api/usage?days=7', '/api/llm-calls', '/api/webdav/status', '/api/tieba/status', '/wall']) {
    const response = await fetch(origin + path, { headers: { cookie } });
    assert.equal(response.status, 200, path);
    await response.body?.cancel();
  }
  const calls = await (await fetch(`${origin}/api/llm-calls`, { headers: { cookie } })).json() as { health: { configured: boolean } };
  assert.equal(calls.health.configured, false);
  settings.update({ modelName: 'local-model', modelApiKey: 'local-key', notifyDeviceKey: 'local-device' });
  const cleared = await fetch(`${origin}/api/settings`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json', 'x-life-request': '1' }, body: JSON.stringify({ clearModelApiKey: true, clearNotifyDeviceKey: true }) });
  assert.equal(cleared.status, 200);
  const reopened = new RuntimeSettings(store, initialRuntimeConfig(config), () => 'local-protection');
  assert.equal(reopened.public().hasModelApiKey, false);
  assert.equal(reopened.public().hasNotifyDeviceKey, false);
});

test('前端静态 DOM 合约覆盖所有固定引用，且不再暴露人工聊天、独处和贴吧操作台', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const root = resolve(import.meta.dirname, '../public');
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const settingsSource = await readFile(join(root, 'js/settings.js'), 'utf8');
  const dynamic = new Set([...settingsSource.matchAll(/node\.id = id;[\s\S]*?node\.append\(option\)/g)].flatMap(() => [...settingsSource.matchAll(/select\([^,]+, '([a-z-]+)'/g)].map((match) => match[1])));
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const id of dynamic) ids.add(id);
  const missing: string[] = [];
  for (const name of await readdir(join(root, 'js'))) {
    if (!name.endsWith('.js')) continue;
    const source = await readFile(join(root, 'js', name), 'utf8');
    for (const match of source.matchAll(/\$\(['"]([a-z][a-z0-9-]+)['"]\)/g)) {
      if (!ids.has(match[1]!)) missing.push(`${name}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, []);
  for (const id of ['think-now', 'chat-form', 'chat-input', 'chat-send', 'tieba-bar', 'tieba-floor', 'tieba-action']) assert.equal(ids.has(id), false, id);
  const tokens = html.match(/id="primary-max-tokens"[\s\S]*?step="(\d+)"/);
  assert.equal(tokens?.[1], '1', '合法的非 128 倍数 token 上限不能阻止整份配置保存');
  const wall = await readFile(join(root, 'wall.html'), 'utf8');
  const wallSource = await readFile(join(root, 'wall.js'), 'utf8');
  const wallIds = new Set([...wall.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const match of wallSource.matchAll(/\$\(['"]([a-z][a-z0-9-]+)['"]\)/g)) assert.equal(wallIds.has(match[1]!), true, `wall.js: ${match[1]}`);

  const css = await readFile(join(root, 'app.css'), 'utf8');
  const wallCss = await readFile(join(root, 'wall.css'), 'utf8');
  assert.match(css, /input,\s*\nselect,\s*\ntextarea\s*\{[^}]*-webkit-appearance:\s*none/s, '所有原生输入控件必须重置 appearance');
  assert.match(css, /select\s*\{[^}]*background-image:/s, 'select 必须带自定义下拉箭头');
  assert.match(css, /input\[type='file'\]::file-selector-button/, '文件选择按钮必须有定制样式');
  assert.match(css, /\.btn\s*\{[^}]*height:\s*var\(--control-h\)/s, '常规按钮必须固定高度');
  assert.doesNotMatch(wallCss, /(^|\n)[ \t]*button[ \t]*\{[^}]*padding/s, '朋友圈不允许用带 padding 的裸 button 选择器覆盖所有按钮尺寸');
  assert.equal(ids.has('sandbox-memory'), false, '后端不存在的内存上限假控件不能出现');
});
test('模型接管只覆盖单次请求；主备真实记录、鉴权冷却与配置指纹重置可核对', async () => {
  let now = 10_000;
  const seen: string[] = [];
  const records: Array<{ channel: string; ok: boolean }> = [];
  const primary = { baseUrl: 'https://primary.example/v1', apiKey: 'primary-key', model: 'main', timeoutMs: 5_000 };
  const fallback = { ...primary, baseUrl: 'https://fallback.example/v1', model: 'backup' };
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string; seen.push(model);
    if (model === 'main') return new Response('denied', { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '备用回答' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }));
  }) as typeof fetch;
  const model = new RoutedModel(() => ({ primary, fallback }), fetcher, () => now);
  const options = { purpose: 'test', deadlineAt: now + 60_000, onCall: (record: ModelCallRecord) => records.push(record) };
  assert.equal((await model.complete(messages, tools, 100, undefined, options)).text, '备用回答');
  await model.complete(messages, tools, 100, undefined, options);
  assert.deepEqual(seen, ['main', 'backup', 'backup']);
  assert.equal(model.status().cooling, true);
  assert.deepEqual(records.map(({ channel, ok }) => ({ channel, ok })), [{ channel: 'primary', ok: false }, { channel: 'fallback', ok: true }, { channel: 'fallback', ok: true }]);
  const changed = new RoutedModel(() => ({ primary: { ...primary, model: 'changed' }, fallback }), fetcher, () => now);
  assert.equal(changed.status().cooling, false);
});

test('截断、协议错误与外部取消不会通过备用模型重放', async () => {
  let calls = 0;
  const primary = { baseUrl: 'https://primary.example/v1', apiKey: 'key', model: 'main', timeoutMs: 5_000 };
  const fallback = { ...primary, model: 'backup' };
  const truncated = new RoutedModel(() => ({ primary, fallback }), (async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'partial', function: { name: 'send_wechat', arguments: '{"text":' } }] }, finish_reason: 'length' }] })); }) as typeof fetch);
  const result = await truncated.complete(messages, callableTools, 100);
  assert.equal(result.incompleteArgs, true);
  assert.equal(calls, 1);
  const aborted = new RoutedModel(() => ({ primary, fallback }), (async () => { calls++; throw new ModelError('本轮取消', 'aborted'); }) as typeof fetch);
  await assert.rejects(aborted.complete(messages, tools, 100), /本轮思考已中断/);
  assert.equal(calls, 2);
  const controller = new AbortController();
  const external = new RoutedModel(() => ({ primary, fallback }), (async () => { calls++; controller.abort(); throw new Error('socket interrupted'); }) as typeof fetch);
  await assert.rejects(external.complete(messages, tools, 100, controller.signal), /本轮思考已中断/);
  assert.equal(calls, 3);
  const malformed = new RoutedModel(() => ({ primary, fallback }), (async () => { calls++; throw new ModelError('非 JSON', 'protocol'); }) as typeof fetch);
  await assert.rejects(malformed.complete(messages, tools, 100), /主备模型均未完成/);
  assert.equal(calls, 5);
});

test('timelynotify 有界确认、明确拒绝和网络不确定都不会改道', async () => {
  let requestUrl = '';
  const message = { id: 'one', intentId: 'intent', channel: 'sms' as const, text: '只走短信', createdAt: 1 };
  const channel = new SmsChannel({ provider: 'timelynotify', notifyUrl: 'https://notify.example/push', notifyDeviceKey: 'local-device', notifyTitle: '她' }, (async (url: string | URL | Request) => { requestUrl = String(url); return new Response('ok'); }) as typeof fetch);
  assert.deepEqual(await channel.send(message), { status: 'sent' });
  const parsed = new URL(requestUrl);
  assert.equal(parsed.searchParams.get('key'), 'local-device'); assert.equal(parsed.searchParams.get('content'), '只走短信');
  const denied = new SmsChannel({ provider: 'timelynotify', notifyUrl: 'https://notify.example/push', notifyDeviceKey: 'key' }, (async () => new Response(JSON.stringify({ success: false, message: '拒绝' }))) as typeof fetch);
  assert.equal((await denied.send(message)).status, 'failed');
  const unknown = new SmsChannel({ provider: 'timelynotify', notifyUrl: 'https://notify.example/push', notifyDeviceKey: 'key' }, (async () => { throw new Error('local disconnect'); }) as typeof fetch);
  assert.equal((await unknown.send(message)).status, 'unknown');
});

test('表情内置目录、上传去重、启停和删除面对真实文件；非法互动不预留副作用', async (t) => {
  const { dir, store } = setup(t);
  const stickers = new Stickers(join(import.meta.dirname, '../assets'), dir, store);
  const builtin = stickers.list(true)[0]!;
  assert.ok(stickers.bytes(builtin.slug).length > 0);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const added = stickers.add({ slug: 'local', description: '本地测试', tags: ['测试'], base64: bytes.toString('base64') });
  const duplicate = stickers.add({ slug: 'another', description: '重复', tags: [], base64: bytes.toString('base64') });
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.slug, added.slug);
  stickers.disable(added.slug); assert.equal(stickers.resolve('local'), undefined);
  stickers.enable(added.slug); assert.equal(stickers.resolve('local'), added.slug);
  stickers.remove(added.slug); assert.throws(() => stickers.bytes(added.slug));
  assert.throws(() => stickers.remove(builtin.slug), /内置表情不能删除/);
  const wall = new Wall(store, dir, () => 1_000);
  const note = wall.post('her', '真实便签', undefined, 'post-once');
  assert.equal(wall.post('her', '真实便签', undefined, 'post-once').id, note.id);
  assert.equal(wall.list().length, 1);
  const host = new ToolHost(store, { workDir: join(dir, 'artworks'), wall }, () => 1_000);
  const rejected = await host.execute('react', JSON.stringify({ id: note.id, like: 'yes' }));
  assert.match(rejected.text, /必须是 true 或 false/);
  assert.equal(store.effects().length, 1);
  const him = wall.post('him', '给她的留言');
  const response = await host.execute('react', JSON.stringify({ id: him.id, like: true, text: '我来过' }));
  assert.match(response.text, /数据库已保存/);
  assert.deepEqual(wall.note(him.id)?.likes, ['her']);
  assert.equal(wall.note(him.id)?.comments.length, 1);
  assert.throws(() => wall.like(note.id, 'her'), /不能给自己的便签点赞/);
  store.db.exec("CREATE TRIGGER reject_test_comment BEFORE INSERT ON wall_comments BEGIN SELECT RAISE(ABORT, '本地评论故障'); END");
  const partial = await host.execute('react', JSON.stringify({ id: him.id, like: true, text: '这条评论不应重复' }), { groupId: 'partial-reaction' });
  assert.match(partial.text, /点赞已保存，但后续动作没有保存/);
  store.db.exec('DROP TRIGGER reject_test_comment');
  assert.equal(wall.note(him.id)?.comments.length, 1);
  assert.equal(store.effects().filter((effect) => effect.kind === 'wall:react').length, 2);
});

test('WebDAV 本地桩：上传成功但轮转失败仍保留成功状态，失败冷却与临时清理可重启恢复', async (t) => {
  const { dir, store } = setup(t);
  const requests: string[] = [];
  const backup = new WebDavBackup(store, dir, () => ({ webdavUrl: 'https://dav.example/root', webdavUser: 'local-user', webdavPassword: 'local-password', timeZone: 'Asia/Shanghai' }), (async (_url: string | URL | Request, init?: RequestInit) => { requests.push(`${init?.method} ${String(_url)}`); if (init?.method === 'PROPFIND') throw new Error('local prune outage'); return new Response('', { status: 201 }); }) as typeof fetch);
  const state = await backup.run(Date.UTC(2026, 0, 1, 4, 30));
  assert.ok(state.lastSuccessDay); assert.match(state.pruneError || '', /prune outage/); assert.equal(state.lastError, undefined);
  assert.ok(requests.some((line) => line.startsWith('PUT ') && line.endsWith('life.sqlite.gz')));
  const restored = new WebDavBackup(store, dir, () => ({ webdavUrl: 'https://dav.example/root', webdavUser: 'local-user', webdavPassword: 'local-password', timeZone: 'Asia/Shanghai' }), fetch);
  assert.equal(restored.status().lastSuccessDay, state.lastSuccessDay);
  assert.match(restored.status().pruneError || '', /prune outage/);
  assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith('little-life-webdav-') && statSync(join(tmpdir(), name)).isDirectory()).length, 0);
  const count = requests.length;
  await backup.tick(Date.UTC(2026, 0, 1, 5, 30)); assert.equal(requests.length, count);
  const failed = new WebDavBackup(store, dir, () => ({ webdavUrl: 'https://dav.example/root', webdavUser: 'local-user', webdavPassword: 'local-password', timeZone: 'Asia/Shanghai' }), (async () => new Response('no', { status: 500 })) as typeof fetch);
  await assert.rejects(failed.run(Date.UTC(2026, 0, 2, 4, 30)));
  assert.match(failed.status().lastError || '', /HTTP 500/);
  const before = requests.length;
  await failed.tick(Date.UTC(2026, 0, 2, 4, 40));
  assert.equal(failed.status().lastAttemptAt, Date.UTC(2026, 0, 2, 4, 30));
  assert.equal(before, requests.length);
  assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith('little-life-webdav-') && statSync(join(tmpdir(), name)).isDirectory()).length, 0);
});
