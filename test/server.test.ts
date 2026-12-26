import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from '../src/storage/journal.js';
import { Settings } from '../src/settings.js';
import { ModelRouter } from '../src/model/router.js';
import { Mind } from '../src/domain/mind.js';
import { Runtime } from '../src/runtime/runtime.js';
import { createServer } from '../src/server.js';
import { Wall } from '../src/wall.js';
import { Sandbox } from '../src/sandbox.js';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

async function fixture(
  stickersOverride?: {
    list: () => unknown[];
    add?: (input: unknown) => void;
  },
  modelFetch?: typeof fetch,
  sandbox?: Sandbox,
  mediaDir?: string,
) {
  const journal = new Journal(':memory:');
  const wallDir = mkdtempSync(join(tmpdir(), 'atri-server-wall-'));
  const settings = new Settings(journal, { LLM_API_KEY: 'primary-secret' });
  const router = new ModelRouter(
    () => settings.routes(),
    async () => {
      throw new Error('not called');
    },
  );
  const runtime = new Runtime(journal, new Mind(router, journal), {
    persona: () => '',
    material: () => ({}),
    send: async () => 'failed',
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: false,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  const bridge = { status: () => ({ status: '未登录' }), contacts: () => [] } as never;
  const stickers = (stickersOverride ?? { list: () => [] }) as never;
  const app = createServer({
    password: 'test-password-123',
    settings,
    journal,
    router,
    runtime,
    bridge,
    stickers,
    channelProbe: async () => ({
      ok: true,
      latencyMs: 1,
      model: 'm',
      format: 'openai',
      persona: { ok: true, reply: 'SYSTEMOK' },
    }),
    embeddingProbe: async () => ({ ok: true, latencyMs: 1, dims: 3, model: 'm' }),
    staticRoot: '.',
    assetsRoot: '.',
    customStickersRoot: '.',
    wall: new Wall(journal.db, wallDir),
    ...(modelFetch ? { modelFetch } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(mediaDir ? { mediaDir } : {}),
  });
  await app.ready();
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password-123' },
  });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const wall = new Wall(journal.db, wallDir);
  return {
    app,
    cookie,
    journal,
    wallDir,
    wall,
    async close() {
      await app.close();
      await runtime.stop();
      journal.close();
      rmSync(wallDir, { recursive: true, force: true });
    },
  };
}

test('管理 API 鉴权、同源保护和主备密钥脱敏', async () => {
  const env = await fixture();
  try {
    assert.equal((await env.app.inject('/api/status')).statusCode, 401);
    const rejected = await env.app.inject({
      method: 'PUT',
      url: '/api/config',
      headers: { cookie: env.cookie, origin: 'https://untrusted.example' },
      payload: { closeness: 80 },
    });
    assert.equal(rejected.statusCode, 403);
    const saved = await env.app.inject({
      method: 'PUT',
      url: '/api/config',
      headers: { cookie: env.cookie },
      payload: { fallback: { model: 'backup', apiKey: 'backup-secret' } },
    });
    assert.equal(saved.statusCode, 200);
    assert.ok(!saved.body.includes('primary-secret'));
    assert.ok(!saved.body.includes('backup-secret'));
    assert.equal(saved.json().fallback.hasApiKey, true);
    const invalid = await env.app.inject({
      method: 'PUT',
      url: '/api/config',
      headers: { cookie: env.cookie },
      payload: { concurrency: 0 },
    });
    assert.equal(invalid.statusCode, 400);
  } finally {
    await env.close();
  }
});

test('朋友圈：只有登录才看得到，看与写一个门；登录后能发、点赞、评论', async () => {
  const env = await fixture();
  const signed = { headers: { cookie: env.cookie } };
  try {
    // 游客：页面只剩一把登录框——列表、灯箱、发布框都不渲染；数据一律 401。
    const page = await env.app.inject('/wall');
    assert.equal(page.statusCode, 200);
    assert.ok(page.body.includes('wall.css'));
    assert.ok(page.body.includes('id="signin"'), '未登录页渲染登录框');
    assert.ok(!page.body.includes('id="post"'), '未登录页不渲染发布表单');
    assert.ok(!page.body.includes('id="notes"'), '未登录页不渲染便签列表');
    assert.ok(!page.body.includes('id="lightbox"'), '未登录页不渲染灯箱');
    for (const request of [
      { method: 'GET', url: '/api/wall' },
      { method: 'POST', url: '/api/wall', payload: { text: '冒充他的留言' } },
      { method: 'POST', url: '/api/wall/x/like', payload: {} },
      { method: 'GET', url: '/api/wall/images/nope.png' },
    ])
      assert.equal(
        (await env.app.inject(request)).statusCode,
        401,
        `${request.method} ${request.url} 要登录`,
      );
    // 管理 API 依然要登录（朋友圈没有放行任何前缀）。
    assert.equal((await env.app.inject('/api/status')).statusCode, 401);
    assert.equal((await env.app.inject('/api/wall-admin')).statusCode, 401);
    assert.equal((await env.app.inject('/api/wallx')).statusCode, 401);
    // 登录：错密码 401，对密码发 cookie。
    const wrong = await env.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'nope' },
    });
    assert.equal(wrong.statusCode, 401);
    const fresh = await env.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'test-password-123' },
    });
    assert.equal(fresh.statusCode, 200);
    assert.match(String(fresh.headers['set-cookie']), /atri_session=/);

    // 登录后：页面有便签列表、发布框与灯箱；她发过一条（直接落库），他发一条、点赞、评论。
    const signedPage = await env.app.inject({ url: '/wall', ...signed });
    assert.ok(signedPage.body.includes('id="notes"'));
    assert.ok(signedPage.body.includes('id="lightbox"'));
    assert.ok(signedPage.body.includes('id="post"'), '登录页渲染发布表单');
    assert.ok(!signedPage.body.includes('id="signin"'));
    await env.wall.post('her', '她晒的画');
    const posted = await env.app.inject({
      method: 'POST',
      url: '/api/wall',
      ...signed,
      payload: { text: '验收官第一条留言' },
    });
    assert.equal(posted.statusCode, 200);
    assert.equal(posted.json().from, 'him');
    assert.deepEqual(posted.json().likes, []);
    assert.deepEqual(posted.json().comments, []);
    const list = (await env.app.inject({ url: '/api/wall', ...signed })).json() as Array<{
      id: string;
      from: string;
      likes: string[];
      comments: { from: string; text: string }[];
    }>;
    assert.deepEqual(
      list.map((note) => note.from),
      ['him', 'her'],
    );
    const hers = list.find((note) => note.from === 'her')!;
    const his = list.find((note) => note.from === 'him')!;
    // 他给她的点赞、评论；给自己的便签点赞是另一回事，不收。
    const liked = await env.app.inject({
      method: 'POST',
      url: `/api/wall/${hers.id}/like`,
      ...signed,
      payload: { on: true },
    });
    assert.deepEqual(liked.json().likes, ['him']);
    const commented = await env.app.inject({
      method: 'POST',
      url: `/api/wall/${hers.id}/comment`,
      ...signed,
      payload: { text: '这张我喜欢' },
    });
    assert.deepEqual(
      commented
        .json()
        .comments.map((item: { from: string; text: string }) => [item.from, item.text]),
      [['him', '这张我喜欢']],
    );
    assert.equal(
      (
        await env.app.inject({
          method: 'POST',
          url: `/api/wall/${his.id}/like`,
          ...signed,
          payload: {},
        })
      ).statusCode,
      400,
    );
    assert.ok(env.wall.hisSeenAt() > 0, '登录后每次浏览都算他看过朋友圈');
    // 写的限速：额度打满后 429（读按 0.2 计权，不挤占写额度）。
    assert.equal(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/wall',
          ...signed,
          payload: { text: '灌水' },
        })
      ).statusCode,
      429,
    );
    // 图片：登录才看得到；no-cache + ETag：原位替换后浏览器立即见新字节（长 max-age
    // 曾让换图后用户端冻结 24h——真机实锤）。命中 ETag 返回 304 空 body。
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
      'hex',
    );
    writeFileSync(join(env.wallDir, 'fake.png'), png);
    const withImage = await env.wall.post('him', '带图留言', 'fake.png', {
      readFile: () => Promise.resolve({ bytes: png }),
    } as never);
    const imageUrl = `/api/wall/images/${withImage.image}`;
    const image = await env.app.inject({ url: imageUrl, ...signed });
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['cache-control'], 'no-cache');
    const etag = image.headers.etag;
    assert.ok(etag, '应下发 ETag');
    const revalidated = await env.app.inject({
      method: 'GET',
      url: imageUrl,
      headers: { ...signed.headers, 'if-none-match': etag },
    });
    assert.equal(revalidated.statusCode, 304);
    assert.equal(revalidated.body.length, 0);
    // 不存在的图片名：登录后才是 404。
    assert.equal(
      (await env.app.inject({ url: '/api/wall/images/nope.png', ...signed })).statusCode,
      404,
    );
    assert.equal(
      (await env.app.inject({ url: '/api/wall/images/..%2Fsecret', ...signed })).statusCode,
      404,
    );
  } finally {
    await env.close();
  }
});

test('人工确认未知送达走统一提交路径，重复确认返回冲突', async () => {
  const env = await fixture();
  try {
    env.journal.receive('peer', 'one', 'hello');
    const turn = env.journal.begin('peer', 'chat');
    env.journal.draft(turn, [{ type: 'text', text: 'hi' }]);
    const envelope = env.journal.pending('peer')[0]!;
    env.journal.startDelivery(envelope.id);
    env.journal.delivery(envelope.id, 'unknown');
    const request = {
      method: 'POST' as const,
      url: `/api/deliveries/${envelope.id}/resolve`,
      headers: { cookie: env.cookie },
      payload: { status: 'sent' },
    };
    assert.equal((await env.app.inject(request)).statusCode, 200);
    assert.equal(env.journal.events('peer').at(-1)!.kind, 'said');
    assert.equal((await env.app.inject(request)).statusCode, 409);
  } finally {
    await env.close();
  }
});

test('渠道体检端点需要登录，命中注入的探针（一键双测含角色结果）', async () => {
  const env = await fixture();
  try {
    assert.equal((await env.app.inject({ method: 'POST', url: '/api/test-llm' })).statusCode, 401);
    const llm = await env.app.inject({
      method: 'POST',
      url: '/api/test-llm',
      headers: { cookie: env.cookie },
    });
    assert.equal(llm.statusCode, 200);
    assert.deepEqual(llm.json(), {
      ok: true,
      latencyMs: 1,
      model: 'm',
      format: 'openai',
      persona: { ok: true, reply: 'SYSTEMOK' },
    });
    // /api/test-system 已并入 test-llm 的双测：端点退役（404 由 fastify 默认给）。
    assert.equal(
      (
        await env.app.inject({
          method: 'POST',
          url: '/api/test-system',
          headers: { cookie: env.cookie },
        })
      ).statusCode,
      404,
    );
    const embedding = await env.app.inject({
      method: 'POST',
      url: '/api/test-embedding',
      headers: { cookie: env.cookie },
    });
    assert.deepEqual(embedding.json(), { ok: true, latencyMs: 1, dims: 3, model: 'm' });
    // 渠道参数：合法值透传，非法值 400。
    const fallback = await env.app.inject({
      method: 'POST',
      url: '/api/test-llm',
      headers: { cookie: env.cookie },
      payload: { channel: 'fallback' },
    });
    assert.equal(fallback.statusCode, 200);
    const bad = await env.app.inject({
      method: 'POST',
      url: '/api/test-llm',
      headers: { cookie: env.cookie },
      payload: { channel: 'side' },
    });
    assert.equal(bad.statusCode, 400);
    // /api/models：渠道参数校验；备用渠道未配置时报人话。
    assert.equal(
      (
        await env.app.inject({
          method: 'GET',
          url: '/api/models?channel=side',
          headers: { cookie: env.cookie },
        })
      ).statusCode,
      400,
    );
    const noFallback = await env.app.inject({
      method: 'GET',
      url: '/api/models?channel=fallback',
      headers: { cookie: env.cookie },
    });
    assert.equal(noFallback.statusCode, 400); // TypeError → 400 + error 字段
    assert.match(noFallback.json().error, /请先启用并保存备用渠道/);
  } finally {
    await env.close();
  }
});

test('/api/models POST：未保存的表单地址/密钥可直接拉取，留空密钥回退已存值', async () => {
  const calls: { url: string; auth: string | null }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), auth: headers.get('authorization') });
    return Response.json({ data: [{ id: 'm-b' }, { id: 'm-a' }, { id: 'm-a' }] });
  };
  const env = await fixture(undefined, fakeFetch);
  const signed = { cookie: env.cookie };
  try {
    // 表单里新填的地址 + 新密钥（未保存）：直接用新值拉。
    const fresh = await env.app.inject({
      method: 'POST',
      url: '/api/models',
      headers: signed,
      payload: {
        channel: 'primary',
        format: 'openai',
        baseUrl: 'https://new.example/v1/',
        apiKey: 'new-secret',
      },
    });
    assert.equal(fresh.statusCode, 200, fresh.body);
    assert.deepEqual(fresh.json(), { models: ['m-a', 'm-b'] });
    assert.equal(calls.at(-1)!.url, 'https://new.example/v1/models');
    assert.equal(calls.at(-1)!.auth, 'Bearer new-secret');
    // 密钥留空：回退已保存的密钥；地址只填根路径时自动补 /v1/models。
    const fallbackKey = await env.app.inject({
      method: 'POST',
      url: '/api/models',
      headers: signed,
      payload: { format: 'openai', baseUrl: 'https://saved.example' },
    });
    assert.equal(fallbackKey.statusCode, 200, fallbackKey.body);
    assert.equal(calls.at(-1)!.url, 'https://saved.example/v1/models');
    assert.equal(calls.at(-1)!.auth, 'Bearer primary-secret');
    // 备用渠道未保存：表单填全就允许直接拉；没填地址仍报原来的话。
    const fallbackFresh = await env.app.inject({
      method: 'POST',
      url: '/api/models',
      headers: signed,
      payload: {
        channel: 'fallback',
        format: 'responses',
        baseUrl: 'https://backup.example/v2',
        apiKey: 'backup-secret',
      },
    });
    assert.equal(fallbackFresh.statusCode, 200, fallbackFresh.body);
    assert.equal(calls.at(-1)!.url, 'https://backup.example/v2/models');
    assert.equal(calls.at(-1)!.auth, 'Bearer backup-secret');
    const noFallback = await env.app.inject({
      method: 'POST',
      url: '/api/models',
      headers: signed,
      payload: { channel: 'fallback', format: 'openai' },
    });
    assert.equal(noFallback.statusCode, 400);
    assert.match(noFallback.json().error, /请先启用并保存备用渠道/);
    // 地址带凭据 / 非法协议：400，不发请求。
    const before = calls.length;
    const badUrl = await env.app.inject({
      method: 'POST',
      url: '/api/models',
      headers: signed,
      payload: { baseUrl: 'ftp://new.example', apiKey: 'x' },
    });
    assert.equal(badUrl.statusCode, 400);
    assert.equal(calls.length, before);
    // GET 旧语义保持：只用已保存配置。
    const legacy = await env.app.inject({
      method: 'GET',
      url: '/api/models?channel=side',
      headers: signed,
    });
    assert.equal(legacy.statusCode, 400);
  } finally {
    await env.close();
  }
});

test('管理页/路由配对：备用渠道按钮在 HTML 与 app.js 两端成对出现', () => {
  // 静态文件配对测试：单测前端做不到（无浏览器），这里锁「HTML 有按钮、
  // JS 有绑定」的一致性——历史上 v5 回归就是按钮在 HTML 里丢了 id。
  const html = readFileSync('public/index.html', 'utf8');
  const js = readFileSync('public/app.js', 'utf8');
  // 备用渠道面板的完整绑定面：拉取/体检按钮 + 全字段输入。
  const ids = [
    'fetch-models-fallback',
    'test-llm-fallback',
    'fallback-vision',
    'fallback-temp',
    'fallback-timeout',
    'fallback-max-tokens',
    'fallback-retries',
    'fallback-model',
    'fallback-url',
    'fallback-key',
    'fallback-format',
    'fallback-on',
    'fallback-fields',
  ];
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}（按钮/字段丢失）`);
    assert.ok(js.includes(`'${id}'`) || js.includes(`"${id}"`), `app.js 未绑定 #${id}`);
  }
  // 一键双测后 test-system 退役：HTML 不得再有测试角色按钮，JS 不得再调旧端点。
  assert.ok(!html.includes('test-system'), 'test-system 按钮应已随双测合并移除');
  assert.ok(!js.includes('/api/test-system'), '/api/test-system 端点应已退役');
  // 主渠道的按钮仍要与端点成对：防把端点参数改了忘了 JS。
  for (const endpoint of ['/api/models', '/api/test-llm']) {
    assert.ok(js.includes(endpoint), `app.js 未调用 ${endpoint}`);
  }
  // 备用渠道的拉取/体检必须带 channel 参数——不带就是拿主渠道凭据。
  assert.ok(js.includes("fetchModels('fallback')"), '备用拉取模型缺 channel 参数');
  assert.ok(js.includes('/api/models'), 'app.js 未调用 /api/models');
  assert.ok(js.includes("channel: 'fallback'"), '备用体检缺 channel 参数');
  // 画笔双引擎：两套字段组与切换下拉在 HTML/JS 两端成对。
  for (const id of [
    'image-engine',
    'image-gpt-fields',
    'image-nai-fields',
    'image-nai-model',
    'image-nai-steps',
    'image-nai-url',
    'image-nai-key',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}（画笔字段丢失）`);
    assert.ok(js.includes(`'${id}'`) || js.includes(`"${id}"`), `app.js 未绑定 #${id}`);
  }
  // 通知设置：方式下拉 + 字段组在 HTML/JS 两端成对。
  for (const id of [
    'notify-channel',
    'notify-fields',
    'notify-key',
    'notify-key-state',
    'notify-url',
    'notify-title',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}（通知字段丢失）`);
    assert.ok(js.includes(`'${id}'`) || js.includes(`"${id}"`), `app.js 未绑定 #${id}`);
  }
  // 界面职责分离：她的内心只剩日记/记忆/心事，侧栏不渲染渠道成功率与思考轮；
  // 运行状态只留失败记录（删掉工具成功/失败统计与列表/多列切换）；
  // 沙箱是可展开/收起的目录树 + 右侧预览编辑器。
  assert.ok(!html.includes('data-journal="footprint"'), '内心页不应再出现运行足迹页签');
  for (const id of [
    'sandbox-search',
    'sandbox-collapse-all',
    'sandbox-new-folder',
    'sandbox-new-file',
    'sandbox-upload-btn',
    'channel-health',
    'footprint-panel',
    'primary-channel-pill',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}`);
    assert.ok(js.includes(`'${id}'`) || js.includes(`"${id}"`), `app.js 未绑定 #${id}`);
  }
  for (const dead of [
    'sandbox-mode-list',
    'sandbox-mode-grid',
    'sandboxViewMode',
    'tool-stats',
    'system-search',
  ]) {
    assert.ok(!html.includes(dead) && !js.includes(dead), `不应再保留已删除的 ${dead}`);
  }
  assert.ok(js.includes('renderFootprint()'), '失败记录应由系统页状态区触发');
  assert.ok(js.includes('toggleSandboxDir'), '沙箱目录折叠逻辑缺失');
  assert.ok(!html.includes('id="save-system"') && !html.includes('system-topbar-save'));
  assert.ok(html.includes('id="save-system-float"') && html.includes('id="system-savebar"'));
  assert.ok(js.includes('saveSystemConfig') && js.includes('discard-system'));
  assert.ok(!js.includes('Object.defineProperty(dd'), '不应再用 defineProperty 包下拉 onchange');
  assert.ok(js.includes('/api/chat-media/'), '对话应渲染收到的原图');
  assert.ok(
    js.includes("'/api/sandbox/delete'") && js.includes("'/api/sandbox/mkdir'"),
    '文件管理器缺少删除/新建目录接口绑定',
  );
  // 锁定侧栏渲染函数体内不出现渠道/思考轮运维文案。
  const sideFn = js.slice(
    js.indexOf('function renderSelfChips('),
    js.indexOf('async function refreshChat('),
  );
  for (const jargon of ['成功率', '渠道', '思考轮', '贴吧', 'channel', 'health'])
    assert.ok(!sideFn.includes(jargon), `她的侧栏不应出现「${jargon}」`);
});

test('表情上传：单路由放宽 body 上限，3MB 图 base64 不再被全局 256KB 拦成 413', async () => {
  const added: unknown[] = [];
  const env = await fixture({
    list: () => [],
    add: (input: unknown) => added.push(input),
  } as never);
  try {
    const payload = {
      slug: 'bigface',
      description: '测试大图',
      tags: ['测试'],
      // 400KB 原图 → base64 约 533KB，已超过旧的全局 256KB 上限。
      base64: 'A'.repeat(400 * 1024),
    };
    const response = await env.app.inject({
      method: 'POST',
      url: '/api/stickers',
      headers: { cookie: env.cookie },
      payload,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(added.length, 1);
  } finally {
    await env.close();
  }
});

test('静态表情路径：畸形百分号编码返回 400 而不是 500', async () => {
  const env = await fixture();
  try {
    const response = await env.app.inject({ url: '/assets/stickers/%E0%A4%A' });
    assert.equal(response.statusCode, 400);
  } finally {
    await env.close();
  }
});

test('通知配置经管理 API 保存：不回显明文，朋友圈页带时区', async () => {
  const env = await fixture();
  const headers = { cookie: env.cookie };
  try {
    const saved = await env.app.inject({
      method: 'PUT',
      url: '/api/config',
      headers,
      payload: { notify: { channel: 'timelynotify', deviceKey: 'notify-secret-xyz' } },
    });
    assert.equal(saved.statusCode, 200);
    assert.ok(!saved.body.includes('notify-secret-xyz'), '通知密钥不得回显');
    assert.equal(saved.json().notify.hasDeviceKey, true);
    assert.equal(saved.json().notify.configured, true);
    const page = await env.app.inject({ url: '/wall', headers });
    assert.ok(page.body.includes('data-tz="Asia/Shanghai"'), '朋友圈页时间按配置时区渲染');
  } finally {
    await env.close();
  }
});

test('运行足迹与状态总览：/api/status 带心绪/牵挂/贴吧额度/24h 健康，/api/sandbox/file 预览限长且防越界', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-server-sb-'));
  writeFileSync(join(root, 'note.txt'), 'N'.repeat(45_000), 'utf8');
  const sandbox = new Sandbox(root, {
    enabled: () => true,
    sizeLimitBytes: () => 0,
    network: () => false,
  });
  const env = await fixture(undefined, undefined, sandbox);
  const headers = { cookie: env.cookie };
  try {
    env.journal.receive('peer', 'm1', '晚上好');
    const turn = env.journal.begin('peer', 'chat');
    env.journal.recordUsage('primary', 'm', 10, 5, 0);
    env.journal.recordUsage('fallback', 'm2', 10, 5, 0);
    env.journal.recordUsage('primary:failed', 'm', 0, 0, 0);
    env.journal.receipt(turn, 'read_file', { path: 'note.txt', content: 'x' }, true);
    env.journal.receipt(turn, 'read_file', { error: 'boom' }, false);
    env.journal.fail(turn, '测试收口');

    const status = await env.app.inject({ url: '/api/status', headers });
    assert.equal(status.statusCode, 200);
    const body = status.json();
    assert.ok(Array.isArray(body.mood));
    assert.equal(typeof body.worriesSummary.total, 'number');
    assert.equal(typeof body.tieba.quota, 'number');
    assert.equal(body.health.channel.primaryOk, 1);
    assert.equal(body.health.channel.fallbackOk, 1);
    assert.equal(body.health.channel.primaryFailed, 1);
    const rf = body.health.tools.find((t: { tool: string }) => t.tool === 'read_file');
    assert.deepEqual(rf, { tool: 'read_file', ok: 1, failed: 1 });
    // 「她此刻」生活视图：有生活字段，绝不夹带渠道/用量/工具成功率等运维指标。
    assert.equal(typeof body.life.sleeping, 'boolean');
    assert.equal(typeof body.life.place, 'string');
    assert.ok(Array.isArray(body.life.recent));
    assert.ok(Array.isArray(body.life.unsaid));
    for (const forbidden of ['channel', 'usage', 'tools', 'turns', 'tieba'])
      assert.equal(forbidden in body.life, false, `life 视图不得包含 ${forbidden}`);

    const file = await env.app.inject({
      url: '/api/sandbox/file?path=note.txt',
      headers,
    });
    assert.equal(file.statusCode, 200);
    assert.equal(file.json().content.length, 45_000);
    assert.equal(file.json().truncated, false);

    const escape = await env.app.inject({
      url: '/api/sandbox/file?path=..%2F..%2Fpackage.json',
      headers,
    });
    assert.notEqual(escape.statusCode, 200, '越界路径不得读出工作区外文件');
    assert.ok(!escape.body.includes('"dependencies"'));

    // 管理页文件管理器：图片字节原样读回、文本可改、目录可建、文件可删、越界写被拒。
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    writeFileSync(join(root, 'pic.png'), png);
    const raw = await env.app.inject({
      url: '/api/sandbox/raw?path=pic.png',
      headers,
    });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers['content-type'], 'image/png');
    assert.ok(Buffer.from(raw.rawPayload).equals(png));

    const save = await env.app.inject({
      method: 'PUT',
      url: '/api/sandbox/file',
      headers,
      payload: { path: 'docs/hello.txt', content: '新的内容' },
    });
    assert.equal(save.statusCode, 200);
    assert.equal(readFileSync(join(root, 'docs', 'hello.txt'), 'utf8'), '新的内容');

    const mkdir = await env.app.inject({
      method: 'POST',
      url: '/api/sandbox/mkdir',
      headers,
      payload: { path: 'gallery/2026' },
    });
    assert.equal(mkdir.statusCode, 200);
    assert.ok(statSync(join(root, 'gallery', '2026')).isDirectory());

    const badWrite = await env.app.inject({
      method: 'PUT',
      url: '/api/sandbox/file',
      headers,
      payload: { path: '../outside.txt', content: 'x' },
    });
    assert.equal(badWrite.statusCode, 400);
    assert.ok(!existsSync(join(dirname(root), 'outside.txt')));

    const del = await env.app.inject({
      method: 'POST',
      url: '/api/sandbox/delete',
      headers,
      payload: { path: 'docs/hello.txt' },
    });
    assert.equal(del.statusCode, 200);
    assert.ok(!existsSync(join(root, 'docs', 'hello.txt')));
    const delRoot = await env.app.inject({
      method: 'POST',
      url: '/api/sandbox/delete',
      headers,
      payload: { path: '.' },
    });
    assert.equal(delRoot.statusCode, 400);
  } finally {
    await env.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('对话原图：/api/chat-media/:name 只发白名单位图，拒绝越界与未配置目录', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(), 'atri-chat-media-'));
  writeFileSync(join(mediaDir, '1700000000000-abcd.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(mediaDir, 'evil.svg'), '<svg/>');
  try {
    const plain = await fixture();
    try {
      const noDir = await plain.app.inject({
        method: 'GET',
        url: '/api/chat-media/1700000000000-abcd.png',
        headers: { cookie: plain.cookie },
      });
      assert.equal(noDir.statusCode, 404);
    } finally {
      await plain.close();
    }

    const env = await fixture(undefined, undefined, undefined, mediaDir);
    try {
      const headers = { cookie: env.cookie };
      const ok = await env.app.inject({
        method: 'GET',
        url: '/api/chat-media/1700000000000-abcd.png',
        headers,
      });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.headers['content-type'], 'image/png');
      assert.deepEqual(ok.rawPayload, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      for (const bad of ['evil.svg', '..%2Fpackage.json', 'missing.png']) {
        const res = await env.app.inject({
          method: 'GET',
          url: `/api/chat-media/${bad}`,
          headers,
        });
        assert.equal(res.statusCode, 404, bad);
      }
    } finally {
      await env.close();
    }
  } finally {
    rmSync(mediaDir, { recursive: true, force: true });
  }
});

test('静态资源 gzip 与 ETag 304 缓存、/api/events limit 收口、沙箱 HTML 响应 CSP 隔离', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atri-sbx-html-'));
  writeFileSync(join(root, 'evil.html'), '<script>fetch("/api/config")</script>');
  const sandbox = new Sandbox(root, {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 32 * 1024 * 1024,
  });
  const env = await fixture(undefined, undefined, sandbox);
  try {
    const headers = { cookie: env.cookie };
    const gz1 = await env.app.inject({
      url: '/package.json',
      headers: { ...headers, 'accept-encoding': 'gzip' },
    });
    assert.equal(gz1.statusCode, 200);
    assert.equal(gz1.headers['content-encoding'], 'gzip');
    const etag = String(gz1.headers.etag);
    assert.ok(etag);
    const revalidate = await env.app.inject({
      url: '/package.json',
      headers: { ...headers, 'accept-encoding': 'gzip', 'if-none-match': etag },
    });
    assert.equal(revalidate.statusCode, 304);
    assert.equal(revalidate.body.length, 0);
    const plain = await env.app.inject({
      url: '/package.json',
      headers: { ...headers, 'accept-encoding': 'identity' },
    });
    assert.equal(plain.statusCode, 200);
    assert.equal(plain.headers['content-encoding'], undefined);

    for (const rawLimit of ['-5', '99999999', 'abc']) {
      const ev = await env.app.inject({
        url: `/api/events?limit=${rawLimit}`,
        headers,
      });
      assert.equal(ev.statusCode, 200, rawLimit);
      assert.ok(Array.isArray(ev.json()));
    }

    const html = await env.app.inject({
      url: '/api/sandbox/raw?path=evil.html',
      headers,
    });
    assert.equal(html.statusCode, 200);
    const csp = String(html.headers['content-security-policy'] ?? '');
    assert.ok(csp.includes('sandbox') && csp.includes("default-src 'none'"), csp);
  } finally {
    await env.close();
    rmSync(root, { recursive: true, force: true });
  }
});
