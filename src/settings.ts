import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { AppConfig } from './config.js';
import type { Store } from './store.js';
import { DEFAULT_PERSONA_PROMPT } from './defaults.js';

export interface RuntimeConfig {
  timeZone: string;
  personaName: string;
  relationshipName: string;
  personaPrompt: string;
  autonomousEnabled: boolean;
  wakeTime: string;
  sleepTime: string;
  diaryTime: string;
  modelBaseUrl: string;
  modelApiKey?: string;
  modelName?: string;
  fallbackBaseUrl?: string;
  fallbackApiKey?: string;
  fallbackModelName?: string;
  fallbackTimeoutMs: number;
  modelTimeoutMs: number;
  reasoningEffort?: string;
  maxTokens: number;
  maxToolRounds: number;
  autonomousIntervalMs: number;
  embeddingBaseUrl?: string;
  embeddingModel?: string;
  embeddingApiKey?: string;
  imageEngine: 'gpt' | 'nai';
  imageBaseUrl?: string;
  imageApiKey?: string;
  imageModel?: string;
  naiBaseUrl?: string;
  naiApiKey?: string;
  naiModel?: string;
  naiSteps: number;
  webSearchApiKey?: string;
  smsEndpoint?: string;
  smsToken?: string;
  smsProvider: 'webhook' | 'timelynotify';
  notifyUrl?: string;
  notifyDeviceKey?: string;
  notifyTitle: string;
  webdavUrl?: string;
  webdavUser?: string;
  webdavPassword?: string;
  smsInboundToken?: string;
  smsInboundSender?: string;
  sandboxEnabled: boolean;
  sandboxNetwork: boolean;
  sandboxSizeLimitBytes: number;
  sandboxTimeoutMs: number;
  tiebaEnabled: boolean;
  tiebaDailyReplyLimit: number;
}

type SecretName = 'modelApiKey' | 'fallbackApiKey' | 'embeddingApiKey' | 'imageApiKey' | 'naiApiKey' | 'webSearchApiKey' | 'smsToken' | 'smsInboundToken' | 'notifyDeviceKey' | 'webdavPassword';
type PublicRuntimeConfig = Omit<RuntimeConfig, SecretName> & Record<`has${Capitalize<SecretName>}`, boolean>;

interface ProtectedBlob {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

const SECRETS: readonly SecretName[] = [
  'modelApiKey', 'fallbackApiKey', 'embeddingApiKey', 'imageApiKey', 'naiApiKey', 'webSearchApiKey', 'smsToken', 'smsInboundToken', 'notifyDeviceKey', 'webdavPassword',
];
const FIELDS = new Set([
  'timeZone', 'personaName', 'relationshipName', 'personaPrompt', 'autonomousEnabled', 'wakeTime', 'sleepTime', 'diaryTime', 'modelBaseUrl', 'modelApiKey',
  'modelName', 'fallbackBaseUrl', 'fallbackApiKey', 'fallbackModelName', 'fallbackTimeoutMs', 'modelTimeoutMs', 'reasoningEffort', 'maxTokens', 'maxToolRounds', 'autonomousIntervalMs', 'embeddingBaseUrl', 'embeddingModel', 'embeddingApiKey', 'imageEngine',
  'imageBaseUrl', 'imageApiKey', 'imageModel', 'naiBaseUrl', 'naiApiKey', 'naiModel', 'naiSteps',
  'webSearchApiKey', 'smsEndpoint', 'smsToken', 'smsInboundToken', 'smsInboundSender', 'smsProvider', 'notifyUrl', 'notifyDeviceKey', 'notifyTitle',
  'webdavUrl', 'webdavUser', 'webdavPassword', 'tiebaEnabled', 'tiebaDailyReplyLimit',
  'sandboxEnabled', 'sandboxNetwork', 'sandboxSizeLimitBytes', 'sandboxTimeoutMs',
  ...SECRETS.map((name) => `clear${name[0]!.toUpperCase()}${name.slice(1)}`),
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, name: string, max: number, optional = false): string | undefined {
  if (typeof value !== 'string') throw new TypeError(`${name}必须是文本`);
  const clean = value.trim();
  if (!optional && !clean) throw new TypeError(`${name}不能为空`);
  if (clean.length > max) throw new TypeError(`${name}不能超过 ${max} 个字符`);
  return clean || undefined;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new TypeError(`${name}必须是 ${min} 到 ${max} 之间的整数`);
  return value;
}

function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${name}必须是布尔值`);
  return value;
}

function url(value: unknown, name: string, optional = true): string | undefined {
  const clean = text(value, name, 2_048, optional);
  if (!clean) return undefined;
  let parsed: URL;
  try { parsed = new URL(clean); } catch { throw new TypeError(`${name}不是有效地址`); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash)
    throw new TypeError(`${name}必须是无嵌入凭据和片段的 HTTP/HTTPS 地址`);
  return clean.replace(/\/+$/, '');
}

function timeZone(value: unknown): string {
  const clean = text(value, '时区', 80) ?? '';
  try { new Intl.DateTimeFormat('en', { timeZone: clean }).format(); } catch { throw new TypeError('时区无效'); }
  return clean;
}

function clock(value: unknown, name: string): string {
  const clean = text(value, name, 5) ?? '';
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clean)) throw new TypeError(`${name}必须是 00:00 到 23:59 的本地时间`);
  return clean;
}

export function validateRuntimeConfig(value: RuntimeConfig): RuntimeConfig {
  if (!isObject(value)) throw new TypeError('配置必须是对象');
  return {
    timeZone: timeZone(value.timeZone),
    personaName: text(value.personaName, '名字', 40) ?? '',
    relationshipName: text(value.relationshipName, '称呼', 40) ?? '',
    personaPrompt: text(value.personaPrompt, '人格提示词', 16_000) ?? '',
    autonomousEnabled: bool(value.autonomousEnabled, '自主思考开关'),
    wakeTime: clock(value.wakeTime, '醒来时间'),
    sleepTime: clock(value.sleepTime, '入睡时间'),
    diaryTime: clock(value.diaryTime, '日记时间'),
    modelBaseUrl: url(value.modelBaseUrl, '模型地址', false) ?? '',
    ...(value.modelApiKey ? { modelApiKey: text(value.modelApiKey, '模型密钥', 16_384) } : {}),
    ...(value.modelName ? { modelName: text(value.modelName, '模型名称', 200) } : {}),
    ...(value.fallbackBaseUrl ? { fallbackBaseUrl: url(value.fallbackBaseUrl, '备用模型地址') } : {}),
    ...(value.fallbackApiKey ? { fallbackApiKey: text(value.fallbackApiKey, '备用模型密钥', 16_384) } : {}),
    ...(value.fallbackModelName ? { fallbackModelName: text(value.fallbackModelName, '备用模型名称', 200) } : {}),
    fallbackTimeoutMs: integer(value.fallbackTimeoutMs, '备用模型超时', 5_000, 120_000),
    modelTimeoutMs: integer(value.modelTimeoutMs, '模型超时', 5_000, 120_000),
    ...(value.reasoningEffort && value.reasoningEffort !== 'off' && value.reasoningEffort !== ''
      ? ['low', 'medium', 'high'].includes(value.reasoningEffort)
        ? { reasoningEffort: value.reasoningEffort }
        : (() => { throw new TypeError('推理强度只能是 low、medium 或 high'); })()
      : {}),
    maxTokens: integer(value.maxTokens, '输出 tokens', 128, 2_048),
    maxToolRounds: integer(value.maxToolRounds, '工具轮数', 0, 5),
    autonomousIntervalMs: integer(value.autonomousIntervalMs, '自主思考间隔', 15 * 60_000, 1_440 * 60_000),
    ...(value.embeddingBaseUrl ? { embeddingBaseUrl: url(value.embeddingBaseUrl, '向量服务地址') } : {}),
    ...(value.embeddingModel ? { embeddingModel: text(value.embeddingModel, '向量模型名称', 200) } : {}),
    ...(value.embeddingApiKey ? { embeddingApiKey: text(value.embeddingApiKey, '向量服务密钥', 16_384) } : {}),
    imageEngine: value.imageEngine === 'gpt' || value.imageEngine === 'nai' ? value.imageEngine : (() => { throw new TypeError('画笔引擎只能是 gpt 或 nai'); })(),
    ...(value.imageBaseUrl ? { imageBaseUrl: url(value.imageBaseUrl, 'GPT 画笔地址') } : {}),
    ...(value.imageApiKey ? { imageApiKey: text(value.imageApiKey, 'GPT 画笔密钥', 16_384) } : {}),
    ...(value.imageModel ? { imageModel: text(value.imageModel, 'GPT 画笔模型', 200) } : {}),
    ...(value.naiBaseUrl ? { naiBaseUrl: url(value.naiBaseUrl, 'NAI 地址') } : {}),
    ...(value.naiApiKey ? { naiApiKey: text(value.naiApiKey, 'NAI 密钥', 16_384) } : {}),
    ...(value.naiModel ? { naiModel: text(value.naiModel, 'NAI 模型', 200) } : {}),
    naiSteps: integer(value.naiSteps, 'NAI steps', 1, 28),
    ...(value.webSearchApiKey ? { webSearchApiKey: text(value.webSearchApiKey, '网页搜索密钥', 16_384) } : {}),
    ...(value.smsEndpoint ? { smsEndpoint: url(value.smsEndpoint, '短信出站地址') } : {}),
    ...(value.smsToken ? { smsToken: text(value.smsToken, '短信出站密钥', 16_384) } : {}),
    smsProvider: value.smsProvider === 'timelynotify' || value.smsProvider === 'webhook' ? value.smsProvider : (() => { throw new TypeError('短信服务类型只能是 webhook 或 timelynotify'); })(),
    ...(value.notifyUrl ? { notifyUrl: url(value.notifyUrl, 'timelynotify 地址') } : {}),
    ...(value.notifyDeviceKey ? { notifyDeviceKey: text(value.notifyDeviceKey, 'timelynotify Device Key', 16_384) } : {}),
    notifyTitle: text(value.notifyTitle, 'timelynotify 标题', 120) ?? '',
    ...(value.webdavUrl ? { webdavUrl: url(value.webdavUrl, 'WebDAV 地址') } : {}),
    ...(value.webdavUser ? { webdavUser: text(value.webdavUser, 'WebDAV 用户名', 200) } : {}),
    ...(value.webdavPassword ? { webdavPassword: text(value.webdavPassword, 'WebDAV 密码', 16_384) } : {}),
    ...(value.smsInboundToken ? { smsInboundToken: text(value.smsInboundToken, '短信入站密钥', 16_384) } : {}),
    ...(value.smsInboundSender ? { smsInboundSender: text(value.smsInboundSender, '短信发送方', 200) } : {}),
    sandboxEnabled: bool(value.sandboxEnabled, '工作区开关'),
    sandboxNetwork: bool(value.sandboxNetwork, '沙箱网络开关'),
    sandboxSizeLimitBytes: integer(value.sandboxSizeLimitBytes, '工作区容量', 1024 * 1024, 4 * 1024 * 1024 * 1024),
    sandboxTimeoutMs: integer(value.sandboxTimeoutMs, '命令超时', 1_000, 3_600_000),
    tiebaEnabled: bool(value.tiebaEnabled, '贴吧开关'),
    tiebaDailyReplyLimit: integer(value.tiebaDailyReplyLimit ?? 2, '贴吧每日回帖次数', 0, 50),
  };
}

export function initialRuntimeConfig(config: AppConfig): RuntimeConfig {
  return validateRuntimeConfig({
    timeZone: config.timeZone,
    personaName: config.personaName,
    relationshipName: config.relationshipName,
    personaPrompt: DEFAULT_PERSONA_PROMPT,
    autonomousEnabled: true,
    wakeTime: '08:00',
    sleepTime: '00:00',
    diaryTime: '23:30',
    modelBaseUrl: config.modelBaseUrl,
    ...(config.modelApiKey ? { modelApiKey: config.modelApiKey } : {}),
    ...(config.modelName ? { modelName: config.modelName } : {}),
    fallbackTimeoutMs: config.modelTimeoutMs,
    modelTimeoutMs: config.modelTimeoutMs,
    // 默认低推理强度：减少思考 token 占用和首字延迟；推理模型思考与正文共享 max_tokens。
    reasoningEffort: 'low',
    maxTokens: config.maxTokens,
    maxToolRounds: config.maxToolRounds,
    autonomousIntervalMs: config.autonomousIntervalMs,
    imageEngine: config.imageEngine === 'nai' ? 'nai' : 'gpt',
    ...(config.imageBaseUrl ? { imageBaseUrl: config.imageBaseUrl } : {}),
    ...(config.imageApiKey ? { imageApiKey: config.imageApiKey } : {}),
    ...(config.imageModel ? { imageModel: config.imageModel } : {}),
    ...(config.naiBaseUrl ? { naiBaseUrl: config.naiBaseUrl } : {}),
    ...(config.naiApiKey ? { naiApiKey: config.naiApiKey } : {}),
    ...(config.naiModel ? { naiModel: config.naiModel } : {}),
    naiSteps: config.naiSteps ?? 28,
    ...(config.webSearchApiKey ? { webSearchApiKey: config.webSearchApiKey } : {}),
    ...(config.smsEndpoint ? { smsEndpoint: config.smsEndpoint } : {}),
    ...(config.smsToken ? { smsToken: config.smsToken } : {}),
    smsProvider: 'webhook',
    notifyTitle: '来自小栖的短信',
    ...(config.smsInboundToken ? { smsInboundToken: config.smsInboundToken } : {}),
    ...(config.smsInboundSender ? { smsInboundSender: config.smsInboundSender } : {}),
    sandboxEnabled: config.sandboxEnabled !== false,
    sandboxNetwork: config.sandboxNetwork === true,
    sandboxSizeLimitBytes: config.sandboxSizeLimitBytes ?? 512 * 1024 * 1024,
    sandboxTimeoutMs: config.sandboxTimeoutMs ?? 600_000,
    tiebaEnabled: config.tiebaEnabled === true,
    tiebaDailyReplyLimit: 2,
  });
}

export class RuntimeSettings {
  private current: RuntimeConfig;
  private readonly sealed = new Map<SecretName, ProtectedBlob>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: Store,
    private readonly defaults: RuntimeConfig,
    private readonly secret: () => string,
  ) {
    this.current = this.read();
  }

  get(): RuntimeConfig { return { ...this.current }; }

  public(): PublicRuntimeConfig & { protectedSecrets: boolean; secretProtection: string } {
    const value = this.current;
    const safe: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!SECRETS.includes(key as SecretName)) safe[key] = item;
    }
    for (const name of SECRETS) safe[`has${name[0]!.toUpperCase()}${name.slice(1)}`] = Boolean(value[name]);
    return {
      ...safe,
      protectedSecrets: Boolean(this.secret()),
      secretProtection: this.secret() ? 'AES-\u0032\u0035\u0036-GCM（scrypt 派生密钥）加密保存；留空沿用，显式清除才删除' : '缺少 SETTINGS_KEY 或 ADMIN_PASSWORD，不能保存新密钥',
    } as PublicRuntimeConfig & { protectedSecrets: boolean; secretProtection: string };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(patch: unknown): RuntimeConfig {
    if (!isObject(patch)) throw new TypeError('配置必须是对象');
    for (const key of Object.keys(patch)) if (!FIELDS.has(key)) throw new TypeError(`未知配置字段：${key.slice(0, 80)}`);
    const next: Record<string, unknown> = { ...this.current };
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith('clear')) {
        if (typeof value !== 'boolean') throw new TypeError(`${key}必须是布尔值`);
        const name = `${key[5]!.toLowerCase()}${key.slice(6)}` as SecretName;
        if (!SECRETS.includes(name)) throw new TypeError('清除字段无效');
        if (value) delete next[name];
      } else if (SECRETS.includes(key as SecretName)) {
        if (value === undefined || value === '') continue;
        if (!this.secret()) throw new Error('请先在服务环境中配置 SETTINGS_KEY 或 ADMIN_PASSWORD，再保存密钥');
        next[key] = text(value, key, 16_384);
      } else next[key] = value;
    }
    for (const key of ['modelName', 'fallbackBaseUrl', 'fallbackModelName', 'reasoningEffort', 'embeddingBaseUrl', 'embeddingModel', 'imageBaseUrl', 'imageModel', 'naiBaseUrl', 'naiModel', 'smsEndpoint', 'smsInboundSender', 'notifyUrl', 'webdavUrl', 'webdavUser', 'webdavPassword'])
      if (patch[key] === '') delete next[key];
    const validated = validateRuntimeConfig(next as unknown as RuntimeConfig);
    const plain: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(validated)) if (!SECRETS.includes(key as SecretName)) plain[key] = value;
    const encrypted: Partial<Record<SecretName, ProtectedBlob | null>> = {};
    for (const name of SECRETS) {
      if (patch[name] !== undefined && patch[name] !== '') encrypted[name] = this.seal(validated[name]);
      else if (validated[name] && this.sealed.has(name)) encrypted[name] = this.sealed.get(name);
      else if (patch[`clear${name[0]!.toUpperCase()}${name.slice(1)}`] === true) encrypted[name] = null;
    }
    try {
      const state = validated.personaName !== this.current.personaName || validated.relationshipName !== this.current.relationshipName
        ? { ...this.store.readState(), name: validated.personaName, relationshipName: validated.relationshipName }
        : undefined;
      this.store.setSettings({
        'runtime:config': plain,
        ...Object.fromEntries(Object.entries(encrypted).map(([key, value]) => [`runtime:secret:${key}`, value])),
      }, state);
    } catch (error) {
      // 事务和人格写入若发生进程级故障，下次启动以 SQLite 为唯一事实源。
      this.current = this.read();
      throw error;
    }
    for (const [name, blob] of Object.entries(encrypted) as Array<[SecretName, ProtectedBlob | null]>) {
      if (blob) this.sealed.set(name, blob);
      else this.sealed.delete(name);
    }
    this.current = validated;
    for (const listener of this.listeners) listener();
    return this.get();
  }

  modelConfig(override?: { baseUrl?: string; apiKey?: string; model?: string }): { baseUrl: string; apiKey: string; model: string; timeoutMs: number; reasoningEffort?: string } {
    const config = this.current;
    const baseUrl = override?.baseUrl ?? config.modelBaseUrl;
    const apiKey = override?.apiKey !== undefined
      ? override.apiKey : baseUrl === config.modelBaseUrl ? config.modelApiKey ?? '' : '';
    const model = override?.model ?? config.modelName ?? '';
    if (!apiKey || !model) throw new Error('请先在系统 → 模型渠道填写模型名称和 API 密钥');
    return { baseUrl, apiKey, model, timeoutMs: config.modelTimeoutMs, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) };
  }

  fallbackModelConfig(): { baseUrl: string; apiKey: string; model: string; timeoutMs: number } | undefined {
    const { fallbackBaseUrl, fallbackApiKey, fallbackModelName, fallbackTimeoutMs } = this.current;
    // 半配置时视为未启用备用，绝不因备用字段没填全而拖垮正常的主模型请求。
    if (!fallbackBaseUrl || !fallbackApiKey || !fallbackModelName) return undefined;
    return { baseUrl: fallbackBaseUrl, apiKey: fallbackApiKey, model: fallbackModelName, timeoutMs: fallbackTimeoutMs };
  }

  get fallbackIncomplete(): boolean {
    const { fallbackBaseUrl, fallbackApiKey, fallbackModelName } = this.current;
    return Boolean((fallbackBaseUrl || fallbackApiKey || fallbackModelName) && !this.fallbackModelConfig());
  }

  embeddingConfig(): { baseUrl: string; model: string; apiKey: string; timeoutMs: number } | undefined {
    const { embeddingBaseUrl, embeddingModel, embeddingApiKey } = this.current;
    if (!embeddingBaseUrl && !embeddingModel && !embeddingApiKey) return undefined;
    if (!embeddingBaseUrl || !embeddingModel || !embeddingApiKey) throw new Error('远端向量服务需要同时填写地址、模型名称和 API 密钥；不用远端向量请留空使用本地向量');
    return { baseUrl: embeddingBaseUrl, model: embeddingModel, apiKey: embeddingApiKey, timeoutMs: 20_000 };
  }

  private read(): RuntimeConfig {
    const saved = this.store.setting<unknown>('runtime:config', {});
    if (!isObject(saved)) throw new Error('运行时配置数据损坏，请检查 app_settings');
    const merged: Record<string, unknown> = { ...this.defaults, ...saved };
    for (const name of SECRETS) {
      if (Object.hasOwn(saved, name)) throw new Error('配置数据损坏：检测到不安全的密钥字段');
      const blob = this.store.setting<unknown>(`runtime:secret:${name}`, undefined);
      if (blob !== undefined && blob !== null) {
        merged[name] = this.open(blob, name);
        this.sealed.set(name, blob as ProtectedBlob);
      }
    }
    return validateRuntimeConfig(merged as unknown as RuntimeConfig);
  }

  private seal(value: string | undefined): ProtectedBlob {
    const secret = this.secret();
    if (!secret || !value) throw new Error('缺少配置保护密钥');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', scryptSync(secret, Buffer.concat([Buffer.from('little-life:settings:v1:'), salt]), 32), iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return { version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
  }

  private open(value: unknown, name: string): string {
    if (!this.secret() || !isObject(value) || value.version !== 1 || typeof value.salt !== 'string' || typeof value.iv !== 'string' || typeof value.tag !== 'string' || typeof value.data !== 'string')
      throw new Error(`${name}无法解密，请检查 SETTINGS_KEY/ADMIN_PASSWORD 后重新填写`);
    try {
      const decipher = createDecipheriv('aes-256-gcm', scryptSync(this.secret(), Buffer.concat([Buffer.from('little-life:settings:v1:'), Buffer.from(value.salt, 'base64')]), 32), Buffer.from(value.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8');
    } catch { throw new Error(`${name}无法解密，请检查 SETTINGS_KEY/ADMIN_PASSWORD 后重新填写`); }
  }
}
