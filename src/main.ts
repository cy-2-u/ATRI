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
import { OpenAIModel } from './llm.js';
import { createApp } from './server.js';
import { initialRuntimeConfig, RuntimeSettings } from './settings.js';
import { Store } from './store.js';
import { ToolHost } from './tools.js';

const config = loadConfig();
const store = new Store(
  join(config.dataDir, 'life.sqlite'),
  Date.now,
  config.personaName,
  config.relationshipName,
);
store.recoverThoughtClaims();
store.markInboundWorkUncertain();
const settings = new RuntimeSettings(
  store,
  initialRuntimeConfig(config),
  () => config.settingsKey ?? config.adminPassword ?? '',
);
const model = new OpenAIModel(() => settings.modelConfig());
const painter = new ImagePainter(() => {
  const current = settings.get();
  return {
    engine: current.imageEngine,
    ...(current.imageBaseUrl ? { baseUrl: current.imageBaseUrl } : {}),
    ...(current.imageApiKey ? { apiKey: current.imageApiKey } : {}),
    ...(current.imageModel ? { model: current.imageModel } : {}),
    ...(current.naiBaseUrl && current.naiApiKey && current.naiModel
      ? { nai: { baseUrl: current.naiBaseUrl, apiKey: current.naiApiKey, model: current.naiModel, steps: current.naiSteps } }
      : {}),
  };
});
const sandbox = new SandboxHand(config.workDir, {
  enabled: () => settings.get().sandboxEnabled,
  sizeLimitBytes: () => settings.get().sandboxSizeLimitBytes,
  timeoutMs: () => settings.get().sandboxTimeoutMs,
  timeZone: () => settings.get().timeZone,
  network: () => settings.get().sandboxNetwork,
  onError: () => {},
});
const web = new WebSense(() => settings.get().webSearchApiKey ?? '');
const tieba = new TiebaSense({
  enabled: () => settings.get().tiebaEnabled,
  setEnabled: (enabled) => settings.update({ tiebaEnabled: enabled }),
  store,
  credentialKey: () => config.settingsKey ?? config.adminPassword ?? '',
  web,
});
const world = new WorldSim(store, () => settings.get().timeZone, Date.now);
const wechat = new WechatBody(store, {
  dataDir: config.dataDir,
  credentialKey: () => config.settingsKey ?? config.adminPassword ?? '',
  onError: () => {},
});
const channels = new ChannelHub([
  wechat,
  new SmsChannel(() => {
    const current = settings.get();
    return {
      ...(current.smsEndpoint ? { endpoint: current.smsEndpoint } : {}),
      ...(current.smsToken ? { token: current.smsToken } : {}),
    };
  }),
]);
const tools = new ToolHost(store, {
  workDir: config.artworkDir,
  timeZone: () => settings.get().timeZone,
  rhythm: () => { const current = settings.get(); return { wakeTime: current.wakeTime, sleepTime: current.sleepTime }; },
  wechatImage: wechat,
  painter,
  sandbox,
  web,
  tieba,
  world,
}, Date.now, channels);
const engine = new LifeEngine(store, model, tools, () => {
  const current = settings.get();
  return {
    timeZone: current.timeZone,
    maxTokens: current.maxTokens,
    maxToolRounds: current.maxToolRounds,
    autonomousIntervalMs: current.autonomousIntervalMs,
    autonomousEnabled: current.autonomousEnabled,
    wakeTime: current.wakeTime,
    sleepTime: current.sleepTime,
    diaryTime: current.diaryTime,
  };
}, Date.now, channels, world);
wechat.setReceiver(async (incoming) => {
  store.saveInboundWork({ eventKey: `wechat:${incoming.eventKey}`, source: 'wechat', text: incoming.text, media: (incoming.media ?? []).map((item) => item.path) });
  await processWechat(incoming.text, incoming.eventKey, incoming.media ?? []);
});
async function processWechat(text: string, eventKey: string, media: Array<{ path: string; mime: string }>): Promise<void> {
  const attachments = [] as Array<{ mime: string; dataUri: string }>;
  for (const item of media) {
    if (!/^media\/[A-Za-z0-9._-]+$/.test(item.path) || !/^image\/(?:png|jpeg|gif|webp)$/i.test(item.mime)) continue;
    try {
      const bytes = await readFile(join(config.dataDir, item.path));
      if (bytes.length > 5 * 1024 * 1024) continue;
      attachments.push({ mime: item.mime, dataUri: `data:${item.mime};base64,${bytes.toString('base64')}` });
    } catch {
      // 附件不可读时保留正文，不把未看见的图片说成看见。
    }
  }
  await engine.chat(text, 'wechat', attachments, eventKey);
}
const server = createApp(config, engine, store, { wechat, sandbox, tieba, tools, settings });
// 单条模型、绘画和沙箱工具已有自己的硬超时，HTTP 不再用更短的 60 秒静默截断。
server.requestTimeout = 0;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

let stopped = false;
let timer: NodeJS.Timeout | undefined;

function scheduleHeartbeat(delay = 15_000): void {
  if (stopped) return;
  if (timer) clearTimeout(timer);
  const current = settings.get();
  const jitter = Math.floor(Math.random() * Math.min(300_000, current.autonomousIntervalMs / 5));
  const interval = current.autonomousEnabled
    ? Math.max(60_000, current.autonomousIntervalMs / 4) + jitter
    : 60_000;
  timer = setTimeout(() => void heartbeat(), delay || interval);
}

function restoredMedia(path: string): { path: string; mime: string } | undefined {
  const mime = path.endsWith('.png') ? 'image/png'
    : path.endsWith('.gif') ? 'image/gif'
      : path.endsWith('.webp') ? 'image/webp'
        : path.endsWith('.jpg') || path.endsWith('.jpeg') ? 'image/jpeg' : undefined;
  return mime ? { path, mime } : undefined;
}

async function heartbeat(): Promise<void> {
  if (stopped) return;
  try {
    // 已完成收据保留 90 天；处理中记录由领取逻辑单独判断过期，不在这里自动重放。
    store.pruneInbound(Date.now() - 90 * 24 * 60 * 60_000);
    store.pruneOperationalData(Date.now() - 90 * 24 * 60 * 60_000);
    for (const item of store.recoverableInboundWork()) {
      if (stopped) break;
      if (item.source === 'wechat') {
        const media = item.media.map(restoredMedia).filter((item): item is { path: string; mime: string } => item !== undefined);
        await processWechat(item.text, item.eventKey.slice('wechat:'.length), media);
      } else if (item.source === 'sms') {
        await engine.chat(item.text, 'sms', [], item.eventKey.slice('sms:'.length));
      }
    }
    await engine.heartbeat();
  } catch {
    console.error('后台生活循环暂时失败；下个周期会再试。');
  }
  scheduleHeartbeat();
}

settings.onChange(() => scheduleHeartbeat());

server.on('error', () => {
  console.error('HTTP 服务发生错误。');
});

void (async () => {
  server.listen(config.port, config.host, () => {
    console.info(`小栖生活服务已启动：${config.host}:${config.port}`);
    wechat.start();
    scheduleHeartbeat();
  });
})();

async function shutdown(): Promise<void> {
  if (stopped) return;
  stopped = true;
  if (timer) clearTimeout(timer);
  await Promise.race([
    (async () => {
      await Promise.allSettled([wechat.stop(), sandbox.stop(), engine.stop()]);
      await new Promise<void>((resolve) => {
        if (!server.listening) resolve();
        else server.close(() => resolve());
      });
      store.close();
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 15_000).unref()),
  ]);
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
