import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialRuntimeConfig, RuntimeSettings } from '../src/settings.js';
import { loadConfig } from '../src/config.js';
import { OpenAIModel } from '../src/llm.js';
import { listModels, probeModel } from '../src/model-probe.js';
import { Store } from '../src/store.js';

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-settings-'));
  const file = join(dir, 'life.sqlite');
  let store = new Store(file);
  const config = loadConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'local-test-admin', MODEL_API_KEY: '', MODEL_NAME: '' });
  const settings = new RuntimeSettings(store, initialRuntimeConfig(config), () => config.settingsKey ?? config.adminPassword ?? '');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, file, config, settings, get store() { return store; }, set store(value: Store) { store = value; } };
}

test('运行时配置：密钥加密落盘、留空保留、显式清除、人格和热更新重启后一致', async (t) => {
  const env = setup(t);
  const secret = `local-model-${Date.now()}-secret`;
  env.settings.update({ modelName: 'local-test-model', modelApiKey: secret, personaName: '小栖', relationshipName: '朋友', autonomousEnabled: false, maxTokens: 456 });
  assert.equal(env.settings.get().modelApiKey, secret);
  assert.equal(env.store.readState().relationshipName, '朋友');
  assert.equal(JSON.stringify(env.store.setting('runtime:config', {})).includes(secret), false);
  assert.equal(JSON.stringify(env.store.setting('runtime:secret:modelApiKey', {})).includes(secret), false);
  const publicConfig = JSON.stringify(env.settings.public());
  assert.equal(publicConfig.includes(secret), false);
  assert.equal(publicConfig.includes('modelApiKey":'), false);
  assert.equal(env.settings.public().hasModelApiKey, true);
  env.settings.update({ maxTokens: 789, modelApiKey: '' });
  assert.equal(env.settings.get().modelApiKey, secret);
  assert.equal(env.settings.get().maxTokens, 789);
  env.store.close();
  const reopened = new Store(env.file);
  const restored = new RuntimeSettings(reopened, initialRuntimeConfig(env.config), () => env.config.adminPassword ?? '');
  assert.equal(restored.get().modelApiKey, secret);
  assert.equal(restored.get().autonomousEnabled, false);
  restored.update({ clearModelApiKey: true });
  assert.equal(restored.get().modelApiKey, undefined);
  assert.throws(() => env.settings.modelConfig({ baseUrl: 'https://new-model.example/v1' }), /模型名称和 API 密钥/);
  reopened.close();
  env.store = new Store(env.file);
});

test('默认档位兼顾推理模型工具调用与省 Token：1024 输出预算、low 推理、60s 超时、2 轮工具、90 分钟独处', () => {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-defaults-'));
  try {
    const config = loadConfig({ DATA_DIR: dir });
    assert.equal(config.modelTimeoutMs, 60_000);
    assert.equal(config.maxTokens, 1_024);
    assert.equal(config.maxToolRounds, 2);
    assert.equal(config.autonomousIntervalMs, 90 * 60_000);
    const runtime = initialRuntimeConfig(config);
    assert.equal(runtime.maxTokens, 1_024);
    assert.equal(runtime.reasoningEffort, 'low');
    assert.equal(runtime.modelTimeoutMs, 60_000);
    assert.equal(runtime.fallbackTimeoutMs, 60_000);
    assert.equal(runtime.maxToolRounds, 2);
    assert.equal(runtime.autonomousIntervalMs, 90 * 60_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配置校验拒绝未知字段、无效时区、非整数和不安全 URL；无保护密钥时不写秘密', (t) => {
  const env = setup(t);
  assert.throws(() => env.settings.update({ unexpected: true }), /未知配置字段/);
  assert.throws(() => env.settings.update({ timeZone: 'Mars/Olympus' }), /时区无效/);
  assert.throws(() => env.settings.update({ maxTokens: 700.5 }), /整数/);
  assert.throws(() => env.settings.update({ modelBaseUrl: 'https://user:password@model.example/v1' }), /无嵌入凭据/);
  const unprotected = new RuntimeSettings(env.store, initialRuntimeConfig(loadConfig({ DATA_DIR: env.dir })), () => '');
  assert.throws(() => unprotected.update({ modelApiKey: 'local-secret' }), /SETTINGS_KEY/);
  assert.equal(unprotected.get().modelApiKey, undefined);
});

test('模型门面每次调用现读配置；真实探测要求工具调用和参数，不只接受 models 列表', async (t) => {
  const env = setup(t);
  let modelName = 'first-local-model';
  env.settings.update({ modelApiKey: 'local-test-key', modelName });
  const seen: string[] = [];
  const fetcher = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { model: string; tools?: unknown[]; messages?: Array<{ content?: string }> };
    seen.push(body.model);
    if (body.messages?.some((m) => m.content?.includes('SYSTEMOK')))
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'SYSTEMOK 收到' } }] }));
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'probe', function: { name: 'connection_check', arguments: '{"ok":true}' } }] } }] }));
  };
  const model = new OpenAIModel(() => env.settings.modelConfig(), fetcher as typeof fetch);
  await model.complete([], [], 128);
  modelName = 'second-local-model';
  env.settings.update({ modelName });
  await model.complete([], [], 128);
  assert.deepEqual(seen, ['first-local-model', 'second-local-model']);
  const probe = await probeModel(env.settings.modelConfig(), fetcher as typeof fetch);
  assert.equal(probe.toolCalls, 1);
  assert.equal(probe.systemOk, true);
  const listed = await listModels(env.settings.modelConfig(), (async () => new Response(JSON.stringify({ data: [{ id: 'one' }, { id: 'one' }, { id: 'two' }] }))) as typeof fetch);
  assert.deepEqual(listed, ['one', 'two']);
  await assert.rejects(probeModel(env.settings.modelConfig(), (async () => new Response(JSON.stringify({ choices: [{ message: { content: '不会工具' } }] }))) as typeof fetch), /没有按要求调用工具/);
});

test('测试连接对齐生产推理参数、预算 512 并显式拒绝截断工具参数', async () => {
  const bodies: Array<{ max_tokens: number; reasoning_effort?: string }> = [];
  const okJson = JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'p1', function: { name: 'connection_check', arguments: '{"ok":true}' } }] } }] });
  const sysJson = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '“SYSTEMOK”，天气不错' } }] });
  const capture: typeof fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { max_tokens: number; reasoning_effort?: string; messages?: Array<{ role: string; content?: string }> };
    bodies.push(body);
    return new Response(body.messages?.some((m) => m.role === 'system' && m.content?.includes('SYSTEMOK')) ? sysJson : okJson);
  }) as typeof fetch;
  await probeModel({ baseUrl: 'https://probe.local/v1', apiKey: 'k', model: 'm', timeoutMs: 10_000, reasoningEffort: 'low' }, capture);
  assert.equal(bodies[0]?.max_tokens, 512);
  assert.equal(bodies[0]?.reasoning_effort, 'low');
  assert.equal(bodies[1]?.max_tokens, 256);

  // 坏中转丢弃 system 角色：工具调用照样成功，但哨兵回复不含 SYSTEMOK，必须被测试连接明确拦下。
  const dropsSystem: typeof fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages?: Array<{ role: string }> };
    const hasSystem = body.messages?.some((m) => m.role === 'system');
    const toolBody = JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'p1', function: { name: 'connection_check', arguments: '{"ok":true}' } }] } }] });
    return new Response(hasSystem && !String(init?.body).includes('connection_check') ? JSON.stringify({ choices: [{ message: { content: '今天阳光很好呀！' } }] }) : toolBody);
  }) as typeof fetch;
  await assert.rejects(
    probeModel({ baseUrl: 'https://probe.local/v1', apiKey: 'k', model: 'm', timeoutMs: 10_000 }, dropsSystem),
    /未遵循 system 提示词.*丢弃了 system 角色.*今天阳光很好呀/,
  );

  // 推理模型把预算撑满导致 finish_reason=length、参数截成半截：必须明确报截断而不是含糊的 JSON 错误。
  const truncated = JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '', tool_calls: [{ id: 'p2', function: { name: 'connection_check', arguments: '{"ok":' } }] } }] });
  await assert.rejects(
    probeModel({ baseUrl: 'https://probe.local/v1', apiKey: 'k', model: 'm', timeoutMs: 10_000 }, (async () => new Response(truncated)) as typeof fetch),
    /截断.*工具参数不完整/,
  );
});
