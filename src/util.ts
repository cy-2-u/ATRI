import { randomBytes } from 'node:crypto';

export const shortId = (): string => randomBytes(8).toString('hex');

export const clamp = (v: number, min = 0, max = 1): number =>
  Math.min(max, Math.max(min, Number.isFinite(v) ? v : min));

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

export const num = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** 键排序的稳定 JSON，用于幂等签名。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** 保留头尾的截断：报错汇总、命令输出尾部往往比开头重要。 */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head - 24;
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - head - tail} 字）…\n${text.slice(-tail)}`;
}

/** 深度裁剪工具回执里的长字符串字段，避免撑爆上下文。 */
export function clipObject(value: unknown, fieldMax = 2400, totalMax = 12_000): unknown {
  const clip = (v: unknown): unknown => {
    if (typeof v === 'string') return clipText(v, fieldMax);
    if (Array.isArray(v)) return v.slice(0, 40).map(clip);
    if (isRecord(v))
      return Object.fromEntries(
        Object.entries(v)
          .slice(0, 40)
          .map(([k, item]) => [k, clip(item)]),
      );
    return v;
  };
  const clipped = clip(value);
  const encoded = JSON.stringify(clipped) ?? '';
  return encoded.length <= totalMax ? clipped : clipText(encoded, totalMax);
}
