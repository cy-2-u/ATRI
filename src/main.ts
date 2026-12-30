import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { ChannelHub } from './body/channels.js';
import { SmsChannel } from './body/sms.js';
import { WechatBody } from './body/wechat-body.js';
import { ImagePainter } from './environment/painter.js';
import { SandboxHand } from './environment/sandbox-hand.js';
import { TiebaSense } from './environment/tieba.js';
import { WebSense } from './environment/web-sense.js';
import { WorldSim } from './environment/world.js';
import { LifeEngine } from './life.js';
import { OpenAIModel, UnavailableModel } from './llm.js';
import { createApp } from './server.js';
import { Store } from './store.js';
import { ToolHost } from './tools.js';

const config = loadConfig();
const store = new Store(
  join(config.dataDir, 'life.sqlite'),
  Date.now,
  config.personaName,
  config.relationshipName,
);
const model = config.modelApiKey && config.modelName
  ? new OpenAIModel({
      baseUrl: config.modelBaseUrl,
      apiKey: config.modelApiKey,
      model: config.modelName,
      timeoutMs: config.modelTimeoutMs,
    })
  : new UnavailableModel();
const painter = new ImagePainter(() => ({
  engine: config.imageEngine,
  ...(config.imageBaseUrl ? { baseUrl: config.imageBaseUrl } : {}),
  ...(config.imageApiKey ? { apiKey: config.imageApiKey } : {}),
  ...(config.imageModel ? { model: config.imageModel } : {}),
  ...(config.naiBaseUrl && config.naiApiKey && config.naiModel
    ? { nai: {
        baseUrl: config.naiBaseUrl,
        apiKey: config.naiApiKey,
        model: config.naiModel,
        steps: config.naiSteps ?? 28,
      } }
    : {}),
}));
const sandbox = new SandboxHand(config.workDir, {
  enabled: () => config.sandboxEnabled === true,
  sizeLimitBytes: () => config.sandboxSizeLimitBytes ?? 512 * 1024 * 1024,
  timeoutMs: () => config.sandboxTimeoutMs ?? 600_000,
  memoryLimitMb: () => config.sandboxMemoryLimitMb ?? 512,
  timeZone: () => config.timeZone,
  network: () => config.sandboxNetwork === true,
  ...(config.sandboxImage ? { dockerImage: () => config.sandboxImage } : {}),
  ...(config.sandboxWorks ? { dockerWorks: () => config.sandboxWorks } : {}),
  onError: () => {},
});
const web = new WebSense(() => config.webSearchApiKey ?? '');
const tieba = new TiebaSense({
  enabled: () => config.tiebaEnabled === true,
  store,
  credentialKey: () => config.adminPassword ?? '',
  web,
});
const world = new WorldSim(store, config.timeZone, Date.now);
const wechat = new WechatBody(store, {
  dataDir: config.dataDir,
  credentialKey: () => config.adminPassword ?? '',
  onError: () => {},
});
const channels = new ChannelHub([
  wechat,
  new SmsChannel({
    ...(config.smsEndpoint ? { endpoint: config.smsEndpoint } : {}),
    ...(config.smsToken ? { token: config.smsToken } : {}),
  }),
]);
const tools = new ToolHost(store, {
  workDir: config.workDir,
  wechatImage: wechat,
  painter,
  sandbox,
  web,
  tieba,
  world,
}, Date.now, channels);
const engine = new LifeEngine(store, model, tools, {
  timeZone: config.timeZone,
  maxTokens: config.maxTokens,
  maxToolRounds: config.maxToolRounds,
  autonomousIntervalMs: config.autonomousIntervalMs,
}, Date.now, channels, world);
wechat.setReceiver(async (incoming) => {
  const attachments = [] as Array<{ mime: string; dataUri: string }>;
  for (const media of incoming.media ?? []) {
    if (!/^media\/[A-Za-z0-9._-]+$/.test(media.path) || !/^image\/(?:png|jpeg|gif|webp)$/i.test(media.mime)) continue;
    try {
      const bytes = await readFile(join(config.dataDir, media.path));
      if (bytes.length > 5 * 1024 * 1024) continue;
      attachments.push({ mime: media.mime, dataUri: `data:${media.mime};base64,${bytes.toString('base64')}` });
    } catch {
      // 图片已经下载但读取失败时仍保留文字消息，不把附件错误伪装成已看见。
    }
  }
  await engine.chat(incoming.text, 'wechat', attachments);
});
const server = createApp(config, engine, store, { wechat, sandbox, tieba, tools });
server.requestTimeout = 60_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

let stopped = false;
let timer: NodeJS.Timeout | undefined;

async function heartbeat(): Promise<void> {
  if (stopped) return;
  try {
    await engine.heartbeat();
  } catch {
    console.error('后台生活循环暂时失败；下个周期会再试。');
  }
  if (!stopped) {
    const jitter = Math.floor(Math.random() * Math.min(300_000, config.autonomousIntervalMs / 5));
    timer = setTimeout(() => void heartbeat(), Math.max(60_000, config.autonomousIntervalMs / 4) + jitter);
  }
}

server.on('error', () => {
  console.error('HTTP 服务发生错误。');
});

void (async () => {
  await sandbox.ready();
  server.listen(config.port, config.host, () => {
    console.info(`小栖生活服务已启动：${config.host}:${config.port}`);
    wechat.start();
    timer = setTimeout(() => void heartbeat(), 15_000);
  });
})();

async function shutdown(): Promise<void> {
  if (stopped) return;
  stopped = true;
  if (timer) clearTimeout(timer);
  await wechat.stop();
  await sandbox.stop();
  await new Promise<void>((resolve) => {
    if (!server.listening) resolve();
    else server.close(() => resolve());
  });
  store.close();
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
