import { resolve } from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  workDir: string;
  publicDir: string;
  adminPassword?: string;
  cookieSecure: boolean;
  timeZone: string;
  personaName: string;
  relationshipName: string;
  modelBaseUrl: string;
  modelApiKey?: string;
  modelName?: string;
  modelTimeoutMs: number;
  maxTokens: number;
  maxToolRounds: number;
  autonomousIntervalMs: number;
  imageEngine?: 'gpt' | 'nai';
  imageBaseUrl?: string;
  imageApiKey?: string;
  imageModel?: string;
  naiBaseUrl?: string;
  naiApiKey?: string;
  naiModel?: string;
  naiSteps?: number;
  smsEndpoint?: string;
  smsToken?: string;
  smsInboundToken?: string;
  smsInboundSender?: string;
  sandboxEnabled?: boolean;
  sandboxImage?: string;
  sandboxWorks?: string;
  sandboxNetwork?: boolean;
  sandboxSizeLimitBytes?: number;
  sandboxTimeoutMs?: number;
  sandboxMemoryLimitMb?: number;
  webSearchApiKey?: string;
  tiebaEnabled?: boolean;
}

function integerEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return value;
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value || undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = resolve(env.DATA_DIR?.trim() || './data');
  const modelApiKey = optional(env, 'MODEL_API_KEY');
  const modelName = optional(env, 'MODEL_NAME');
  const imageApiKey = optional(env, 'IMAGE_API_KEY');
  const imageModel = optional(env, 'IMAGE_MODEL');
  const imageEngineRaw = optional(env, 'IMAGE_ENGINE')?.toLowerCase() || 'gpt';
  if (imageEngineRaw !== 'gpt' && imageEngineRaw !== 'nai') throw new Error('IMAGE_ENGINE 只能是 gpt 或 nai');
  const naiBaseUrl = optional(env, 'NAI_BASE_URL');
  const naiApiKey = optional(env, 'NAI_API_KEY');
  const naiModel = optional(env, 'NAI_MODEL');
  const smsEndpoint = optional(env, 'SMS_ENDPOINT');
  const smsInboundToken = optional(env, 'SMS_INBOUND_TOKEN');
  const smsInboundSender = optional(env, 'SMS_INBOUND_SENDER');
  const sandboxImage = optional(env, 'SANDBOX_IMAGE');
  const sandboxWorks = optional(env, 'SANDBOX_WORKS');
  const webSearchApiKey = optional(env, 'WEB_SEARCH_API_KEY');
  const modelBaseUrl = optional(env, 'MODEL_BASE_URL') || 'https://api.openai.com/v1';

  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: integerEnv(env, 'PORT', 3000, 1, 65_535),
    dataDir,
    workDir: resolve(dataDir, 'artworks'),
    publicDir: resolve(import.meta.dirname, '../public'),
    adminPassword: optional(env, 'ADMIN_PASSWORD'),
    cookieSecure: env.COOKIE_SECURE?.trim().toLowerCase() === 'true',
    timeZone: env.TIME_ZONE?.trim() || 'Asia/Shanghai',
    personaName: optional(env, 'PERSONA_NAME') || '小栖',
    relationshipName: optional(env, 'RELATIONSHIP_NAME') || '你',
    modelBaseUrl,
    ...(modelApiKey ? { modelApiKey } : {}),
    ...(modelName ? { modelName } : {}),
    modelTimeoutMs: integerEnv(env, 'MODEL_TIMEOUT_MS', 45_000, 5_000, 120_000),
    maxTokens: integerEnv(env, 'MAX_COMPLETION_TOKENS', 700, 128, 2_048),
    maxToolRounds: integerEnv(env, 'MAX_TOOL_ROUNDS', 3, 0, 5),
    autonomousIntervalMs: integerEnv(env, 'AUTONOMOUS_INTERVAL_MINUTES', 60, 15, 1_440) * 60_000,
    ...(optional(env, 'IMAGE_BASE_URL') ? { imageBaseUrl: optional(env, 'IMAGE_BASE_URL') } : {}),
    imageEngine: imageEngineRaw,
    ...(imageApiKey ? { imageApiKey } : {}),
    ...(imageModel ? { imageModel } : {}),
    ...(naiBaseUrl ? { naiBaseUrl } : {}),
    ...(naiApiKey ? { naiApiKey } : {}),
    ...(naiModel ? { naiModel } : {}),
    naiSteps: integerEnv(env, 'NAI_STEPS', 28, 1, 28),
    ...(smsEndpoint ? { smsEndpoint } : {}),
    ...(optional(env, 'SMS_TOKEN') ? { smsToken: optional(env, 'SMS_TOKEN') } : {}),
    ...(smsInboundToken ? { smsInboundToken } : {}),
    ...(smsInboundSender ? { smsInboundSender } : {}),
    sandboxEnabled: env.SANDBOX_ENABLED?.trim().toLowerCase() === 'true',
    ...(sandboxImage ? { sandboxImage } : {}),
    ...(sandboxWorks ? { sandboxWorks } : {}),
    sandboxNetwork: env.SANDBOX_NETWORK?.trim().toLowerCase() === 'true',
    sandboxSizeLimitBytes: integerEnv(env, 'SANDBOX_SIZE_LIMIT_MB', 512, 0, 4_096) * 1024 * 1024,
    sandboxTimeoutMs: integerEnv(env, 'SANDBOX_TIMEOUT_SECONDS', 600, 0, 3_600) * 1_000,
    sandboxMemoryLimitMb: integerEnv(env, 'SANDBOX_MEMORY_MB', 512, 0, 4_096),
    ...(webSearchApiKey ? { webSearchApiKey } : {}),
    tiebaEnabled: env.TIEBA_ENABLED?.trim().toLowerCase() === 'true',
  };
}
