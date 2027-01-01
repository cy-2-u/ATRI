import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { ipv4Fetch } from './net.js';
import { ChannelHub } from './body/channels.js';
import { SmsChannel } from './body/sms.js';
import { WechatBody } from './body/wechat-body.js';
import { ImagePainter } from './environment/painter.js';
import { SandboxHand } from './environment/sandbox-hand.js';
import { TiebaSense } from './environment/tieba.js';
import { WebSense } from './environment/web-sense.js';
import { WorldSim } from './environment/world.js';
import { InboundUncertain, LifeEngine, type ChatResult } from './life.js';
import { EmbeddingClient, MemoryIndex } from './memory-vectors.js';
import { RoutedModel } from './model-router.js';
import { Stickers } from './stickers.js';
import { Wall } from './wall.js';
import { WebDavBackup } from './webdav.js';
import { tickSocialWorld } from './social.js';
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
store.recoverInterruptedDeliveries();
store.markInboundWorkUncertain();
const settings = new RuntimeSettings(
  store,
  initialRuntimeConfig(config),
  () => config.settingsKey ?? config.adminPassword ?? '',
);
const embeddingClient = new EmbeddingClient(() => {
  try { return settings.embeddingConfig() ?? {}; }
  catch { return {}; } // 配置填了一半时退回本地哈希向量，绝不让半填配置卡住记忆检索。
}, ipv4Fetch);
const vectors = new MemoryIndex(store, embeddingClient);
const model = new RoutedModel(() => {
  const fallback = settings.fallbackModelConfig();
  return { primary: settings.modelConfig(), ...(fallback ? { fallback } : {}) };
}, ipv4Fetch);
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
  dailyReplyLimit: () => settings.get().tiebaDailyReplyLimit,
  timeZone: () => settings.get().timeZone,
  setEnabled: (enabled) => settings.update({ tiebaEnabled: enabled }),
  store,
  credentialKey: () => config.settingsKey ?? config.adminPassword ?? '',
  web,
});
const world = new WorldSim(store, () => settings.get().timeZone, Date.now);
const stickers = new Stickers(config.assetDir ?? config.publicDir, config.dataDir, store);
const wall = new Wall(store, config.dataDir);
const webdav = new WebDavBackup(store, config.dataDir, () => settings.get());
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
      provider: current.smsProvider,
      ...(current.notifyUrl ? { notifyUrl: current.notifyUrl } : {}),
      ...(current.notifyDeviceKey ? { notifyDeviceKey: current.notifyDeviceKey } : {}),
      notifyTitle: current.notifyTitle,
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
  stickers,
  wall,
  onMemorySaved: (memory) => vectors.indexLocal(memory),
  memorySearch: (query, limit) => vectors.search(query, limit),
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
    tiebaEnabled: current.tiebaEnabled,
    webSearchEnabled: Boolean(current.webSearchApiKey),
  };
}, Date.now, channels, world, {
  identity: () => ({ personaPrompt: settings.get().personaPrompt }),
  stickers,
  wall,
  memorySearch: (query, limit, now) => vectors.search(query, limit, now),
});

// 微信连发尾随合并：持久化到 inbound_work 后才进内存缓冲；2.8 秒静默或 9 秒封顶触发一次思考，重启可从库里恢复未合并项。
interface PendingWechat {
  eventKey: string;
  text: string;
  media: Array<{ path: string; mime: string }>;
  firstAt: number;
  lastAt: number;
}
let pendingBatch: PendingWechat[] = [];
let flushTimer: NodeJS.Timeout | undefined;

function scheduleWechatFlush(): void {
  if (stopped || !pendingBatch.length) return;
  if (flushTimer) clearTimeout(flushTimer);
  const first = pendingBatch[0]!;
  const last = pendingBatch[pendingBatch.length - 1]!;
  const quietMs = 2_800;
  const maxMs = 9_000;
  const now = Date.now();
  const delay = Math.max(80, Math.min(quietMs - (now - last.lastAt), first.firstAt + maxMs - now));
  flushTimer = setTimeout(() => void flushWechatBatch(), delay);
  flushTimer.unref?.();
}

async function flushWechatBatch(): Promise<void> {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
  const batch = pendingBatch;
  pendingBatch = [];
  if (!batch.length || stopped) return;
  const text = batch.map((item) => item.text).filter(Boolean).join('\n');
  const media = batch.flatMap((item) => item.media).slice(0, 2);
  const primaryKey = batch[0]!.eventKey;
  try {
    await processWechat(text, primaryKey, media, batch.slice(1).map((item) => item.eventKey));
    // 只有确认思考完成（非 processing/未抛错）才清理被合并消息的持久化待办；收据已在 chat 内补齐。
  } catch {
    // 失败或结果未确认都留给下一轮心跳按 inbound_work 恢复；首条收据决定是否会重复回复。
  }
}

wechat.setReceiver(async (incoming) => {
  const receiptKey = `wechat:${incoming.eventKey}`;
  // 轮询重投时若已有 complete 收据，直接清理残留待办并返回，不再进合并缓冲或再次处理。
  if (store.inboundStatus(receiptKey) === 'complete') {
    store.removeInboundWork(receiptKey);
    return;
  }
  store.saveInboundWork({ eventKey: receiptKey, source: 'wechat', text: incoming.text, media: (incoming.media ?? []).map((item) => item.path) });
  const existing = pendingBatch.find((item) => item.eventKey === incoming.eventKey);
  if (existing) {
    existing.text = incoming.text;
    existing.media = incoming.media ?? [];
    existing.lastAt = Date.now();
  } else if (pendingBatch.length < 8) {
    pendingBatch.push({ eventKey: incoming.eventKey, text: incoming.text, media: incoming.media ?? [], firstAt: Date.now(), lastAt: Date.now() });
  } else {
    // 满 8 条后的第 9 条也先进入内存缓冲尾部并立即触发一次 flush，不让长模型调用阻塞微信轮询游标推进。
    pendingBatch.push({ eventKey: incoming.eventKey, text: incoming.text, media: incoming.media ?? [], firstAt: Date.now(), lastAt: Date.now() });
    void flushWechatBatch();
    return;
  }
  scheduleWechatFlush();
});

async function processWechat(
  text: string,
  eventKey: string,
  media: Array<{ path: string; mime: string }>,
  extraEventKeys: readonly string[] = [],
): Promise<ChatResult> {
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
  return engine.chat(text, 'wechat', attachments, eventKey, extraEventKeys);
}
const server = createApp(config, engine, store, { wechat, sandbox, tieba, settings, stickers, wall, webdav, model, vectors });
// 单条模型、绘画和沙箱工具已有自己的硬超时，HTTP 不再用更短的 60 秒静默截断。
server.requestTimeout = 0;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

let stopped = false;
let timer: NodeJS.Timeout | undefined;

export function nextHeartbeatDelayMs(current: { autonomousEnabled: boolean; autonomousIntervalMs: number }, random = Math.random): number {
  const jitter = Math.floor(random() * Math.min(300_000, current.autonomousIntervalMs / 5));
  return current.autonomousEnabled
    ? Math.max(60_000, current.autonomousIntervalMs / 4) + jitter
    : 60_000;
}

function scheduleHeartbeat(delay?: number): void {
  if (stopped) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void heartbeat(), delay ?? nextHeartbeatDelayMs(settings.get()));
  timer.unref?.();
}

function noteInboundFailure(eventKey: string, error: unknown): void {
  // 结果未确认（uncertain）的消息不能自动重放，记录退避计数供无收据残留时参考。
  if (error instanceof InboundUncertain) return;
  const key = `inbound:failures:${eventKey}`;
  store.setSettings({
    [key]: Math.min(10, store.setting<number>(key, 0) + 1),
    [`inbound:lastFail:${eventKey}`]: Date.now(),
  });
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
    // 30 秒内的待办可能正躺在内存合并批里，跳过避免与正常防抖流程抢跑；
    // 超过 30 秒的微信待办按最多 8 条一组恢复合并，防止“第一批已回、后半批重放成单条”。
    const cutoff = Date.now() - 30_000;
    const ready = store.recoverableInboundWork(50, cutoff).filter((item) => {
      // 连续瞬时失败按待办年龄指数退避（2m → 4m → 8m …封顶 1h），避免坏模型每周期空烧 token。
      const failures = store.setting<number>(`inbound:failures:${item.eventKey}`, 0);
      if (failures <= 0) return true;
      const backoff = Math.min(3_600_000, 120_000 * 2 ** Math.min(5, failures - 1));
      return Date.now() - item.createdAt >= backoff && Date.now() - store.setting<number>(`inbound:lastFail:${item.eventKey}`, 0) >= backoff;
    });
    const wechatReady = ready.filter((item) => item.source === 'wechat');
    for (let i = 0; i < wechatReady.length && !stopped; i += 8) {
      const group = wechatReady.slice(i, i + 8);
      const media = group.flatMap((item) => item.media).slice(0, 2).map(restoredMedia).filter((entry): entry is { path: string; mime: string } => entry !== undefined);
      try {
        const result = await processWechat(group.map((item) => item.text).filter(Boolean).join('\n'), group[0]!.eventKey.slice('wechat:'.length), media, group.slice(1).map((item) => item.eventKey.slice('wechat:'.length)));
        if (!result.processing) {
          // complete 的待办已在 chat 内清理；这里只清结果已落库项的失败计数，不动人工核对项。
          for (const item of group) if (store.inboundStatus(item.eventKey) === 'complete') store.setSetting(`inbound:failures:${item.eventKey}`, 0);
        }
      } catch (error) {
        for (const item of group) noteInboundFailure(item.eventKey, error);
      }
    }
    for (const item of ready) {
      if (stopped) break;
      if (item.source === 'sms') {
        try {
          const result = await engine.chat(item.text, 'sms', [], item.eventKey.slice('sms:'.length));
          if (!result.processing) { store.removeInboundWork(item.eventKey); store.setSetting(`inbound:failures:${item.eventKey}`, 0); }
        } catch (error) { noteInboundFailure(item.eventKey, error); }
      }
    }
    const now = Date.now();
    tickSocialWorld(store, now, world.observe(now), settings.get().timeZone);
    // 三个后台子任务各自隔离故障：独处/日记异常不能连带跳过向量回填与每日 WebDAV 备份。
    await Promise.allSettled([engine.heartbeat(), vectors.tickBackfill(), webdav.tick()]);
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
  if (flushTimer) clearTimeout(flushTimer);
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
