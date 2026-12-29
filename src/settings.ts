import type { Store } from './db/store.js';
import type { Endpoint, WireFormat } from './llm/types.js';
import { isRecord } from './util.js';

export interface SandboxConfig {
  enabled: boolean;
  network: boolean;
  sizeLimitMb: number;
  memoryLimitMb: number;
  timeoutMs: number;
}

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ImageConfig {
  engine: 'gpt' | 'nai';
  baseUrl: string;
  apiKey: string;
  model: string;
  nai?: { baseUrl: string; apiKey: string; model: string; steps: number };
}

export interface WebDavConfig {
  url: string;
  user: string;
  password: string;
}

export interface TiebaConfig {
  bduss: string;
  enabled: boolean;
  replyEnabled: boolean;
}

export interface NotifyConfig {
  channel: 'none' | 'timelynotify';
  deviceKey: string;
  url: string;
  title: string;
}

export interface Config {
  primary: Endpoint & { retries?: number };
  fallback?: Endpoint & { retries?: number };
  embedding?: EmbeddingConfig;
  image?: ImageConfig;
  webdav?: WebDavConfig;
  tieba: TiebaConfig;
  notify: NotifyConfig;
  heartbeat: boolean;
  closeness: number;
  timezone: string;
  sleepStart: number;
  sleepEnd: number;
  diaryHour: number;
  turnTimeoutMs: number;
  debounceMs: number;
  persona: string;
  webSearchKey: string;
  sandbox: SandboxConfig;
}

const NOTIFY_DEFAULT_URL = 'https://timelynotify.oicode.cn/push';

function intIn(v: unknown, name: string, min: number, max: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
    throw new TypeError(`${name} 必须是 ${min}–${max} 的整数`);
  return n;
}

function boolOf(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw new TypeError(`${name} 必须是布尔值`);
  return v;
}

function mergeEndpoint(
  patch: unknown,
  prev: Endpoint & { retries?: number },
  label: string,
): Endpoint & { retries?: number } {
  const p = isRecord(patch) ? patch : {};
  const merged: Record<string, unknown> = { ...prev, ...p };
  const format: WireFormat = merged.format === 'responses' ? 'responses' : 'openai';
  const baseUrlRaw = String(merged.baseUrl || prev.baseUrl || '').trim();
  if (!baseUrlRaw) throw new TypeError(`请填写${label}地址`);
  const url = new URL(baseUrlRaw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new TypeError(`${label}地址必须是无凭据的 HTTP/HTTPS 地址`);
  const model = String(merged.model || prev.model || '').trim();
  if (!model) throw new TypeError(`请填写${label}模型名称`);
  const patchKey = typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : prev.apiKey;
  const out: Endpoint & { retries?: number } = {
    format,
    baseUrl: url.toString().replace(/\/+$/, ''),
    apiKey: patchKey,
    model,
    vision: boolOf(merged.vision ?? prev.vision ?? true, `${label}.vision`),
    timeoutMs: intIn(merged.timeoutMs ?? 90_000, `${label}.timeoutMs`, 5_000, 300_000),
    maxTokens: intIn(merged.maxTokens ?? 8192, `${label}.maxTokens`, 256, 65_536),
    inputTokens: intIn(merged.inputTokens ?? 256_000, `${label}.inputTokens`, 4096, 1_000_000),
    temperature:
      typeof merged.temperature === 'number' && merged.temperature >= 0 && merged.temperature <= 2
        ? merged.temperature
        : 1,
    retries: intIn(merged.retries ?? 2, `${label}.retries`, 0, 4),
  };
  if (
    merged.reasoningEffort === 'low' ||
    merged.reasoningEffort === 'medium' ||
    merged.reasoningEffort === 'high' ||
    merged.reasoningEffort === 'none'
  )
    out.reasoningEffort = merged.reasoningEffort;
  return out;
}

export class Settings {
  private value: Config;

  constructor(
    private readonly store: Store,
    personaDefault: string,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    const saved = store.setting<Record<string, unknown> | undefined>('config', undefined) ?? {};
    const primarySaved = isRecord(saved.primary) ? saved.primary : undefined;
    const primary: Endpoint & { retries?: number } = {
      format: 'responses',
      baseUrl: String(env.ATRI_PRIMARY_URL || ''),
      apiKey: String(env.ATRI_PRIMARY_KEY || ''),
      model: '',
      vision: true,
      timeoutMs: 90_000,
      // 默认 8192：DeepSeek 系思考链吃 output token，3000 会把 JSON/工具参数拦腰截断
      maxTokens: 8192,
      inputTokens: 256_000,
      temperature: 1,
      retries: 2,
      ...(primarySaved as Partial<Endpoint> | undefined),
    } as Endpoint & { retries?: number };
    // 老库迁移的关键修复：如果线上还是 3000 的小上限，自动抬到 8192，根治思考链吃光预算。
    if (primary.maxTokens < 4096) primary.maxTokens = 8192;

    let fallback: (Endpoint & { retries?: number }) | undefined;
    if (saved.fallback && typeof saved.fallback === 'object') {
      fallback = {
        ...primary,
        apiKey: '',
        model: '',
        ...(saved.fallback as Partial<Endpoint>),
      } as Endpoint & {
        retries?: number;
      };
      if (fallback.maxTokens < 4096) fallback.maxTokens = 8192;
    }

    const tz = typeof saved.timezone === 'string' ? saved.timezone : env.TZ || 'Asia/Shanghai';
    this.value = {
      primary: {
        ...primary,
        baseUrl: String(primary.baseUrl || '').replace(/\/+$/, ''),
        timeoutMs: Math.max(45_000, Number(primary.timeoutMs) || 90_000),
        temperature: Number(primary.temperature ?? 1),
      },
      ...(fallback ? { fallback } : {}),
      ...(saved.embedding && typeof saved.embedding === 'object'
        ? { embedding: saved.embedding as EmbeddingConfig }
        : {}),
      ...(saved.image && typeof saved.image === 'object'
        ? { image: saved.image as ImageConfig }
        : {}),
      ...(saved.webdav && typeof saved.webdav === 'object'
        ? { webdav: saved.webdav as WebDavConfig }
        : {}),
      tieba: {
        bduss: '',
        enabled: false,
        replyEnabled: false,
        ...((saved.tieba as Partial<TiebaConfig>) ?? {}),
      },
      notify: {
        channel: env.ATRI_SMS_KEY ? 'timelynotify' : 'none',
        deviceKey: env.ATRI_SMS_KEY || '',
        url: NOTIFY_DEFAULT_URL,
        title: '来自亚托莉的短信',
        ...((saved.notify as Partial<NotifyConfig>) ?? {}),
      },
      heartbeat: typeof saved.heartbeat === 'boolean' ? saved.heartbeat : true,
      closeness: typeof saved.closeness === 'number' ? saved.closeness : 50,
      timezone: tz,
      sleepStart: typeof saved.sleepStart === 'number' ? saved.sleepStart : 60,
      sleepEnd: typeof saved.sleepEnd === 'number' ? saved.sleepEnd : 420,
      diaryHour: typeof saved.diaryHour === 'number' ? saved.diaryHour : 3,
      turnTimeoutMs: Math.max(180_000, Number(saved.turnTimeoutMs) || 360_000),
      debounceMs: typeof saved.debounceMs === 'number' ? saved.debounceMs : 800,
      persona:
        typeof saved.persona === 'string' && saved.persona.trim() ? saved.persona : personaDefault,
      webSearchKey:
        typeof saved.webSearchKey === 'string' ? saved.webSearchKey : env.TAVILY_API_KEY || '',
      sandbox: {
        enabled: true,
        network: true,
        sizeLimitMb: 512,
        memoryLimitMb: 2048,
        timeoutMs: 600_000,
        ...((saved.sandbox as Partial<SandboxConfig>) ?? {}),
      },
    };
    // 若抬高了过小的 maxTokens，回写一次设置（保留 apiKey），以后重启一致
    if (
      (isRecord(saved.primary) &&
        typeof saved.primary.maxTokens === 'number' &&
        saved.primary.maxTokens < 4096) ||
      (isRecord(saved.fallback) &&
        typeof saved.fallback.maxTokens === 'number' &&
        saved.fallback.maxTokens < 4096)
    ) {
      this.store.setSetting('config', this.value);
    }
  }

  get(): Config {
    return this.value;
  }

  routes(): { primary: Endpoint; fallback?: Endpoint } {
    return {
      primary: { ...this.value.primary },
      ...(this.value.fallback ? { fallback: { ...this.value.fallback } } : {}),
    };
  }

  update(patch: unknown): Config {
    if (!isRecord(patch)) throw new TypeError('配置必须是对象');
    const prev = this.value;
    const primary =
      patch.primary !== undefined
        ? mergeEndpoint(patch.primary, prev.primary, '主渠道')
        : prev.primary;
    let fallback = prev.fallback;
    if (patch.fallback === null) fallback = undefined;
    else if (patch.fallback !== undefined)
      fallback = mergeEndpoint(
        patch.fallback,
        prev.fallback ?? { ...prev.primary, apiKey: '' },
        '备用渠道',
      );

    const next: Config = {
      ...prev,
      primary,
      ...(fallback ? { fallback } : {}),
      heartbeat:
        patch.heartbeat !== undefined ? boolOf(patch.heartbeat, 'heartbeat') : prev.heartbeat,
      closeness:
        patch.closeness !== undefined
          ? intIn(patch.closeness, 'closeness', 0, 100)
          : prev.closeness,
      timezone: typeof patch.timezone === 'string' ? patch.timezone : prev.timezone,
      sleepStart:
        patch.sleepStart !== undefined
          ? intIn(patch.sleepStart, 'sleepStart', 0, 1439)
          : prev.sleepStart,
      sleepEnd:
        patch.sleepEnd !== undefined ? intIn(patch.sleepEnd, 'sleepEnd', 0, 1439) : prev.sleepEnd,
      diaryHour:
        patch.diaryHour !== undefined ? intIn(patch.diaryHour, 'diaryHour', 0, 23) : prev.diaryHour,
      turnTimeoutMs:
        patch.turnTimeoutMs !== undefined
          ? intIn(patch.turnTimeoutMs, 'turnTimeoutMs', 60_000, 900_000)
          : prev.turnTimeoutMs,
      debounceMs:
        patch.debounceMs !== undefined
          ? intIn(patch.debounceMs, 'debounceMs', 0, 10_000)
          : prev.debounceMs,
      persona:
        typeof patch.persona === 'string' && patch.persona.trim()
          ? patch.persona.trim()
          : prev.persona,
      webSearchKey:
        typeof patch.webSearchKey === 'string' && patch.webSearchKey.trim()
          ? patch.webSearchKey.trim()
          : prev.webSearchKey,
      sandbox: (() => {
        const s = isRecord(patch.sandbox) ? { ...prev.sandbox, ...patch.sandbox } : prev.sandbox;
        return {
          enabled: boolOf(s.enabled, 'sandbox.enabled'),
          network: boolOf(s.network, 'sandbox.network'),
          sizeLimitMb: intIn(s.sizeLimitMb, 'sandbox.sizeLimitMb', 0, 65536),
          memoryLimitMb: intIn(s.memoryLimitMb, 'sandbox.memoryLimitMb', 0, 65536),
          timeoutMs: intIn(s.timeoutMs, 'sandbox.timeoutMs', 5000, 1_800_000),
        };
      })(),
      tieba: (() => {
        const t = isRecord(patch.tieba) ? patch.tieba : {};
        return {
          bduss: typeof t.bduss === 'string' && t.bduss.trim() ? t.bduss.trim() : prev.tieba.bduss,
          enabled:
            t.enabled !== undefined ? boolOf(t.enabled, 'tieba.enabled') : prev.tieba.enabled,
          replyEnabled:
            t.replyEnabled !== undefined
              ? boolOf(t.replyEnabled, 'tieba.replyEnabled')
              : prev.tieba.replyEnabled,
        };
      })(),
      notify: (() => {
        const n = isRecord(patch.notify) ? patch.notify : {};
        return {
          channel:
            n.channel === 'none' || n.channel === 'timelynotify' ? n.channel : prev.notify.channel,
          deviceKey:
            typeof n.deviceKey === 'string' && n.deviceKey.trim()
              ? n.deviceKey.trim()
              : prev.notify.deviceKey,
          url: typeof n.url === 'string' && n.url.trim() ? n.url.trim() : prev.notify.url,
          title: typeof n.title === 'string' && n.title.trim() ? n.title.trim() : prev.notify.title,
        };
      })(),
    };
    try {
      new Intl.DateTimeFormat('en', { timeZone: next.timezone }).format();
    } catch {
      throw new TypeError('时区无效');
    }
    if (patch.embedding !== undefined) {
      next.embedding =
        patch.embedding === null ? undefined : mergeEmbedding(patch.embedding, prev.embedding);
    }
    if (patch.image !== undefined)
      next.image = patch.image === null ? undefined : mergeImage(patch.image, prev.image);
    if (patch.webdav !== undefined)
      next.webdav = patch.webdav === null ? undefined : mergeWebdav(patch.webdav, prev.webdav);
    // 清理 undefined 键，避免写进库里变成脏 JSON
    const clean = JSON.parse(JSON.stringify(next)) as Config;
    this.store.setSetting('config', clean);
    this.value = clean;
    return clean;
  }

  public(): Record<string, unknown> {
    const ep = (e: Endpoint) => {
      const { apiKey, ...rest } = e;
      return { ...rest, hasApiKey: Boolean(apiKey) };
    };
    const c = this.value;
    // 显式剔除明文 webSearchKey（前端只用 hasWebSearchKey；PATCH 空值沿用 prev）
    const { webSearchKey, ...publicRest } = c;
    void webSearchKey;
    return {
      ...publicRest,
      primary: ep(c.primary),
      fallback: c.fallback ? ep(c.fallback) : null,
      hasWebSearchKey: Boolean(c.webSearchKey),
      embedding: c.embedding
        ? {
            baseUrl: c.embedding.baseUrl,
            model: c.embedding.model,
            hasApiKey: Boolean(c.embedding.apiKey),
          }
        : null,
      image: c.image
        ? {
            engine: c.image.engine,
            baseUrl: c.image.baseUrl,
            model: c.image.model,
            hasApiKey: Boolean(c.image.apiKey),
            nai: c.image.nai
              ? {
                  baseUrl: c.image.nai.baseUrl,
                  model: c.image.nai.model,
                  steps: c.image.nai.steps,
                  hasApiKey: Boolean(c.image.nai.apiKey),
                }
              : null,
          }
        : null,
      webdav: c.webdav
        ? { url: c.webdav.url, user: c.webdav.user, hasPassword: Boolean(c.webdav.password) }
        : null,
      tieba: {
        enabled: c.tieba.enabled,
        replyEnabled: c.tieba.replyEnabled,
        hasBduss: Boolean(c.tieba.bduss),
      },
      notify: {
        channel: c.notify.channel,
        url: c.notify.url,
        title: c.notify.title,
        hasDeviceKey: Boolean(c.notify.deviceKey),
        configured: c.notify.channel === 'timelynotify' && Boolean(c.notify.deviceKey),
      },
    };
  }
}

function mergeEmbedding(raw: unknown, prev?: EmbeddingConfig): EmbeddingConfig {
  const p = isRecord(raw) ? raw : {};
  const baseUrl = String(p.baseUrl ?? prev?.baseUrl ?? '')
    .trim()
    .replace(/\/+$/, '');
  const model = String(p.model ?? prev?.model ?? '').trim();
  const apiKey =
    typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : prev?.apiKey || '';
  if (!baseUrl && !model && !apiKey) throw new TypeError('向量配置不能为空');
  return { baseUrl, model, apiKey };
}

function mergeImage(raw: unknown, prev?: ImageConfig): ImageConfig {
  const p = isRecord(raw) ? raw : {};
  const engine = p.engine === 'nai' || p.engine === 'gpt' ? p.engine : (prev?.engine ?? 'gpt');
  const naiRaw = isRecord(p.nai) ? p.nai : undefined;
  const naiPrev = prev?.nai;
  const nai =
    naiRaw || naiPrev
      ? {
          baseUrl: String(naiRaw?.baseUrl ?? naiPrev?.baseUrl ?? '').trim(),
          apiKey:
            typeof naiRaw?.apiKey === 'string' && naiRaw.apiKey.trim()
              ? naiRaw.apiKey.trim()
              : naiPrev?.apiKey || '',
          model: String(naiRaw?.model ?? naiPrev?.model ?? '').trim(),
          steps: Math.min(28, Math.max(1, Number(naiRaw?.steps ?? naiPrev?.steps ?? 28))),
        }
      : undefined;
  return {
    engine,
    baseUrl: String(p.baseUrl ?? prev?.baseUrl ?? '').trim(),
    apiKey: typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : prev?.apiKey || '',
    model: String(p.model ?? prev?.model ?? '').trim(),
    ...(nai ? { nai } : {}),
  };
}

function mergeWebdav(raw: unknown, prev?: WebDavConfig): WebDavConfig {
  const p = isRecord(raw) ? raw : {};
  const url = String(p.url ?? prev?.url ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError('WebDAV 地址必须是合法的 http/https URL');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new TypeError('WebDAV 地址必须是无凭据的 http/https URL');
  }
  return {
    url,
    user: String(p.user ?? prev?.user ?? ''),
    password: typeof p.password === 'string' && p.password ? p.password : prev?.password || '',
  };
}
