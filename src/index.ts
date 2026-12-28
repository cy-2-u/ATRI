import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './db/store.js';
import { Settings } from './settings.js';
import { ModelGateway } from './llm/gateway.js';
import { httpTransport } from './llm/http.js';
import { Sandbox } from './external/sandbox.js';
import { Tieba } from './external/tieba.js';
import { TavilyWeb } from './external/web.js';
import { WechatBridge } from './external/wechat/bridge.js';
import { ImagePainter } from './media/image.js';
import { Wall } from './media/wall.js';
import { Stickers } from './media/stickers.js';
import { WorldSim } from './life/world.js';
import { Recollection } from './life/memory.js';
import { EmbeddingClient } from './life/embeddings.js';
import { People } from './life/people.js';
import { PromptBuilder } from './life/prompt.js';
import { ToolBox } from './life/tools.js';
import { WorkIndex } from './life/works.js';
import { WebDavBackup } from './life/backup.js';
import { LifeRuntime } from './life/runtime.js';
import { createServer } from './server/index.js';

export interface AppContext {
  root: string;
  dataDir: string;
  store: Store;
  settings: Settings;
  gateway: ModelGateway;
  bridge: WechatBridge;
  runtime: LifeRuntime;
  server: ReturnType<typeof createServer>;
  sandbox: Sandbox;
  close(): Promise<void>;
}

function resolveRoot(): string {
  let here = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    if (existsSync(join(here, 'assets', 'stickers')) || existsSync(join(here, 'shared', 'prompts')))
      return here;
    here = dirname(here);
  }
  return process.cwd();
}

function adminPassword(dataDir: string): string {
  const env = process.env.ADMIN_PASSWORD;
  if (env && env.length >= 12) return env;
  const file = join(dataDir, 'admin-secret.txt');
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 12) return saved;
  }
  const secret = randomBytes(18).toString('base64url');
  writeFileSync(file, secret, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* windows */
  }
  return secret;
}

export function createApp(): AppContext {
  const root = resolveRoot();
  const dataDir = resolve(process.env.ATRI_DATA_DIR || join(root, 'data'));
  mkdirSync(dataDir, { recursive: true });
  const sandboxDir = resolve(process.env.ATRI_SANDBOX_DIR || join(dataDir, 'sandbox'));
  const onError = (error: unknown) => {
    console.error('[atri]', error instanceof Error ? error.message : error);
  };

  const store = new Store(join(dataDir, 'atri.db'));
  const personaDefault = (() => {
    try {
      return readFileSync(join(root, 'shared', 'prompts', 'persona.md'), 'utf8');
    } catch {
      return '你叫亚托莉，生活在虚拟世界中，有自己的兴趣、记忆和选择。';
    }
  })();
  const settings = new Settings(store, personaDefault);
  const config = () => settings.get();

  const gateway = new ModelGateway(
    () => settings.routes(),
    httpTransport,
    {
      onUsage: (purpose, model, input, output, cached) =>
        store.recordUsage(purpose, model, input, output, cached),
      onCall: (info) => store.recordLlmCall(info),
    },
    { now: () => Date.now() },
  );

  const stickers = new Stickers(root, dataDir, store);
  const sandbox = new Sandbox(sandboxDir, {
    enabled: () => config().sandbox.enabled,
    sizeLimitBytes: () => config().sandbox.sizeLimitMb * 1024 * 1024,
    timeoutMs: () => config().sandbox.timeoutMs,
    memoryLimitMb: () => config().sandbox.memoryLimitMb,
    timeZone: () => config().timezone,
    network: () => config().sandbox.network,
    dockerImage: () => process.env.ATRI_SANDBOX_IMAGE || undefined,
    dockerWorks: () => process.env.ATRI_SANDBOX_WORKS || undefined,
    onError,
  });
  const tieba = new Tieba({
    cookie: () => config().tieba.bduss,
    enabled: () => config().tieba.enabled,
    replyEnabled: () => config().tieba.replyEnabled,
    blockedUntilLoad: () => store.setting<number>('tieba:blocked-until', 0),
    onBlocked: (until) => store.setSetting('tieba:blocked-until', until),
  });
  const web = new TavilyWeb(() => config().webSearchKey);
  const painter = new ImagePainter(() => {
    const img = config().image;
    return {
      engine: img?.engine ?? 'gpt',
      baseUrl: img?.baseUrl ?? '',
      apiKey: img?.apiKey ?? '',
      model: img?.model ?? '',
      nai: img?.nai,
    };
  });
  const wall = new Wall(store.db, dataDir);
  const world = new WorldSim(join(root, 'shared', 'world', 'world.json'), store);
  const embeddings = new EmbeddingClient(() => {
    const em = config().embedding;
    return { baseUrl: em?.baseUrl ?? '', apiKey: em?.apiKey ?? '', model: em?.model ?? '' };
  });
  const memory = new Recollection(store, Date.now, embeddings);
  const people = new People(
    store,
    world,
    {
      complete: (messages, tools, options) =>
        gateway.complete(messages, tools ?? [], {
          purpose: options?.purpose ?? 'people',
          turnId: options?.turnId,
          deadlineAt: options?.deadlineAt ?? Date.now() + 30_000,
          maxTokens: options?.maxTokens,
          temperature: options?.temperature,
          signal: options?.signal,
        }),
    },
    {
      now: () => Date.now(),
      timeZone: () => config().timezone,
      random: () => Math.random(),
    },
  );

  const bridge = new WechatBridge(store, onError, {
    stickers,
    sandbox,
    dataDir,
    newClient: undefined,
  });
  const works = new WorkIndex(store);
  const prompt = new PromptBuilder({
    store,
    settings,
    world,
    people,
    memory,
    stickers,
    wall,
    tieba,
    works,
    sandboxRoot: sandboxDir,
    doorClosed: () => bridge.doorClosed,
    now: () => Date.now(),
    recallMemories: (peer, query, limit) => memory.recallSemantic(peer, query, limit),
  });
  const tools = new ToolBox({
    store,
    memory,
    world,
    people,
    stickers,
    wall,
    sandbox,
    tieba,
    web,
    painter,
    settings,
    works,
    onError,
  });
  const backup = new WebDavBackup(
    dataDir,
    () => config().webdav,
    () => config().timezone,
    (line) => console.log(`[atri:backup] ${line}`),
    sandboxDir,
  );
  const runtime = new LifeRuntime({
    store,
    settings,
    gateway,
    prompt,
    tools,
    memory,
    world,
    people,
    stickers,
    wall,
    bridge,
    tieba,
    embeddings,
    backup,
    dataDir,
    onError,
    log: (m) => console.log(`[atri] ${m}`),
  });

  const server = createServer({
    store,
    settings,
    gateway,
    bridge,
    stickers,
    sandbox,
    wall,
    world,
    runtime,
    works,
    backup,
    password: adminPassword(dataDir),
    root,
    dataDir,
    staticRoot: join(root, 'public'),
    secureCookie: process.env.COOKIE_SECURE === '1' || process.env.COOKIE_SECURE === 'true',
    onError,
  });

  let closed = false;
  return {
    root,
    dataDir,
    store,
    settings,
    gateway,
    bridge,
    runtime,
    server,
    sandbox,
    async close() {
      if (closed) return;
      closed = true;
      await runtime.stop();
      await server.close();
      store.close();
    },
  };
}

async function main(): Promise<void> {
  const app = createApp();
  app.runtime.start();
  // 后台预检沙箱窝（失败只记日志，不阻塞监听端口）
  app.sandbox
    .ready()
    .catch((e: unknown) => console.warn('[atri] 沙箱窝预检失败：', (e as Error).message));
  const port = Number(process.env.ATRI_PORT || 3000);
  const host = process.env.ATRI_BIND || '127.0.0.1';
  await app.server.listen({ port, host });
  console.log(`[atri] listening on http://${host}:${port} (data: ${app.dataDir})`);

  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[atri] ${sig} received, shutting down`);
    const timer = setTimeout(() => process.exit(1), 15_000);
    timer.unref();
    try {
      await app.close();
      process.exit(0);
    } catch (e) {
      console.error('[atri] shutdown error', e instanceof Error ? e.message : e);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('[atri] fatal', err);
    process.exit(1);
  });
}
