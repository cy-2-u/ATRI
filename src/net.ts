import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

// Node 24 默认开启 Happy Eyeballs（autoSelectFamily），在只有 IPv4 路由、
// IPv6 地址结构可达却全部黑洞的环境（如本机容器网络）里，竞速会让 fetch /
// https.request 每次都在 ~2.26s 报 ETIMEDOUT（curl 正常）。这里先调整全局顺序，
// 并对非流式出站请求提供关闭 autoSelectFamily 且优先 IPv4 的 ipv4Fetch。
dns.setDefaultResultOrder('ipv4first');

/** 优先取 IPv4 地址，没有 A 记录才回退 IPv6。 */
export const lookupIpv4First: net.LookupFunction = (hostname, _options, callback) => {
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return callback(err, '', 4);
    const pick = addrs.find((a) => a.family === 4) ?? addrs[0];
    if (!pick) return callback(new Error(`DNS 无解析结果：${hostname}`), '', 4);
    callback(null, pick.address, pick.family);
  });
};

/** 与 fetch 兼容、但走关闭 Happy Eyeballs 的 node:https/http 请求（支持流式响应与 AbortSignal）。 */
export const ipv4Fetch: typeof fetch = async (input, init) => {
  const reqUrl = input instanceof Request ? input.url : String(input);
  const url = new URL(reqUrl);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const rawBody =
    init?.body !== undefined && init.body !== null
      ? Buffer.from(await new Response(init.body).arrayBuffer())
      : input instanceof Request && input.body
        ? Buffer.from(await input.arrayBuffer())
        : undefined;
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  signal?.throwIfAborted();

  const headers: Record<string, string | string[]> = {};
  const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  new Headers(rawHeaders).forEach((value, key) => {
    headers[key] = value;
  });
  if (rawBody && headers['content-length'] === undefined)
    headers['content-length'] = String(rawBody.byteLength);

  const transport = url.protocol === 'http:' ? http : https;
  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method,
        headers,
        autoSelectFamily: false,
        lookup: lookupIpv4First,
      } as https.RequestOptions,
      (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) for (const item of v) h.append(k, item);
          else if (v !== undefined) h.set(k, v);
        }
        const body =
          method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304
            ? null
            : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        const response = new Response(body, {
          status: res.statusCode ?? 200,
          statusText: res.statusMessage ?? '',
          headers: h,
        });
        // 响应头到达后 signal 若中止，同步掐断响应流（原生 fetch 语义，防 SSE 流悬挂）。
        const abortStream = () => {
          if (!res.destroyed) res.destroy(reasonOf(signal));
          signal?.removeEventListener('abort', abortStream);
        };
        if (signal?.aborted) abortStream();
        else signal?.addEventListener('abort', abortStream, { once: true });
        res.on('close', () => signal?.removeEventListener('abort', abortStream));
        resolve(response);
      },
    );
    const onAbort = () => {
      req.destroy(reasonOf(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => reject(err));
    if (rawBody?.length) req.write(rawBody);
    req.end();
  });
};

function reasonOf(signal?: AbortSignal): Error {
  const r = signal?.reason;
  return r instanceof Error ? r : new Error(r === undefined ? 'aborted' : String(r));
}

export function causeCode(error: unknown): string {
  const chain: unknown[] = [];
  let cur: unknown = error;
  for (let i = 0; i < 4 && cur; i++) {
    chain.push(cur);
    cur = (cur as { cause?: unknown })?.cause;
  }
  for (const item of chain) {
    const code = (item as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code) return `（${code}）`;
  }
  return '';
}

export function isPrivateAddress(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(addr)) {
    const parts = addr.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  const lower = addr.toLowerCase();
  return (
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe8') ||
    lower.startsWith('fe9') ||
    lower.startsWith('fea') ||
    lower.startsWith('feb')
  );
}

export function isPrivateHostLiteral(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0
    ? isPrivateAddress(clean)
    : clean === 'localhost' || clean.endsWith('.local');
}
