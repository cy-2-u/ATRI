import { isPrivateHostLiteral, ipv4Fetch, publicIpv4Fetch } from '../net.js';
import { isVisionMime, sniffMediaMime } from '../body/wechat/media.js';

const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const PAINT_TIMEOUT_MS = 120_000;
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

async function boundedText(response: Response): Promise<string> {
  if (!response.body) throw new Error('画笔没有返回内容');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > RESPONSE_MAX_BYTES) { await reader.cancel().catch(() => undefined); throw new Error('画笔回应超过大小上限'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, total).toString('utf8');
}

export interface PainterConfig {
  engine?: 'gpt' | 'nai';
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  nai?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    steps: number;
  };
}

export interface PaintedImage {
  bytes: Buffer;
  ext: string;
  mime: string;
}

export interface Painter {
  readonly configured: boolean;
  readonly engine: 'gpt' | 'nai';
  paint(prompt: string, signal?: AbortSignal): Promise<PaintedImage>;
}

export class ImagePainter implements Painter {
  constructor(
    private readonly getConfig: () => PainterConfig,
    private readonly fetcher: typeof fetch = ipv4Fetch,
    private readonly publicFetcher: typeof fetch = publicIpv4Fetch,
  ) {}

  get configured(): boolean {
    const config = this.getConfig();
    if (config.engine === 'nai') return Boolean(config.nai?.model && config.nai.apiKey && config.nai.baseUrl);
    return Boolean(config.model && config.apiKey && config.baseUrl);
  }

  get engine(): 'gpt' | 'nai' {
    return this.getConfig().engine === 'nai' ? 'nai' : 'gpt';
  }

  async paint(prompt: string, signal?: AbortSignal): Promise<PaintedImage> {
    const config = this.getConfig();
    const useNai = config.engine === 'nai';
    const baseUrl = useNai ? config.nai?.baseUrl : config.baseUrl;
    const apiKey = useNai ? config.nai?.apiKey : config.apiKey;
    const model = useNai ? config.nai?.model : config.model;
    if (!baseUrl || !apiKey || !model) throw new Error('你的画笔现在用不了');
    const trimmed = prompt.trim();
    if (!trimmed || trimmed.length > 4_000) throw new TypeError('画图描述必须是一段不超过 4000 字的文本');

    const base = baseUrl.replace(/\/+$/, '').replace(/\/images\/generations$/, '');
    const endpoint = `${/\/v\d+$/.test(base) ? base : `${base}/v1`}/images/generations`;
    const timeout = AbortSignal.timeout(PAINT_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const body: Record<string, unknown> = useNai
      ? {
          model,
          prompt: trimmed,
          n: 1,
          response_format: 'b64_json',
          parameters: {
            steps: Math.min(28, Math.max(1, Math.round(config.nai?.steps ?? 28))),
            cfg_scale: 6,
            sampler: 'k_dpmpp_2m_sde',
            noise_schedule: 'karras',
          },
        }
      : { model, prompt: trimmed, n: 1 };
    const response = await this.fetcher(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: combined,
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`画图失败（HTTP ${response.status}）`);
    let data: { data?: Array<{ b64_json?: string; url?: string }> };
    try {
      data = JSON.parse(await boundedText(response)) as typeof data;
    } catch {
      throw new Error('画笔的回应看不懂');
    }
    const item = data.data?.[0];
    if (!item) throw new Error('画笔画了半天没出图');
    const bytes = item.b64_json
      ? Buffer.from(item.b64_json, 'base64')
      : item.url
        ? await this.download(item.url, combined)
        : undefined;
    if (!bytes?.length) throw new Error('画笔画出来一张空图');
    const mime = sniffMediaMime(bytes);
    if (!mime || !isVisionMime(mime)) throw new Error('画笔画出来的东西不是图（只支持 PNG/JPEG/GIF/WebP）');
    if (bytes.length > IMAGE_MAX_BYTES) throw new Error('图片超过 5 MB 上限，发不出去');
    return { bytes, ext: mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length), mime };
  }

  private async download(url: string, signal?: AbortSignal): Promise<Buffer> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('画笔给的图片地址不对');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || isPrivateHostLiteral(parsed.hostname))
      throw new Error('图片地址不在允许范围');
    const timeout = AbortSignal.timeout(PAINT_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.publicFetcher(url, { signal: combined, redirect: 'error' });
    if (!response.ok || !response.body) throw new Error(`图片下载失败（HTTP ${response.status}）`);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > IMAGE_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error('图片下载超过大小上限');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
}
