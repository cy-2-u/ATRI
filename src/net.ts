import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

// Node 24 的 Happy Eyeballs 会在 IPv6 黑洞环境里制造固定的连接延迟。
// 新版所有出站适配器统一使用这个传输层，优先 IPv4 并关闭地址族竞速。
dns.setDefaultResultOrder('ipv4first');

export const lookupIpv4First: net.LookupFunction = (hostname, _options, callback) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, '', 4);
    const selected = addresses.find((address) => address.family === 4) ?? addresses[0];
    if (!selected) return callback(new Error(`DNS 无解析结果：${hostname}`), '', 4);
    callback(null, selected.address, selected.family);
  });
};

function abortReason(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(reason === undefined ? 'aborted' : String(reason));
}

async function requestWithLookup(
  input: string | URL | Request,
  init: RequestInit | undefined,
  lookup: net.LookupFunction,
): Promise<Response> {
  const requestUrl = input instanceof Request ? input.url : String(input);
  const url = new URL(requestUrl);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const body = init?.body !== undefined && init.body !== null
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
  if (body && headers['content-length'] === undefined) headers['content-length'] = String(body.byteLength);

  const transport = url.protocol === 'http:' ? http : https;
  return new Promise<Response>((resolve, reject) => {
    const request = transport.request(
      url,
      { method, headers, autoSelectFamily: false, lookup } as https.RequestOptions,
      (response) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
          else if (value !== undefined) responseHeaders.set(key, value);
        }
        const responseBody = method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304
          ? null
          : (Readable.toWeb(response) as ReadableStream<Uint8Array>);
        const result = new Response(responseBody, {
          status: response.statusCode ?? 200,
          statusText: response.statusMessage ?? '',
          headers: responseHeaders,
        });
        const abortStream = () => {
          if (!response.destroyed) response.destroy(abortReason(signal));
          signal?.removeEventListener('abort', abortStream);
        };
        if (signal?.aborted) abortStream();
        else signal?.addEventListener('abort', abortStream, { once: true });
        response.on('close', () => signal?.removeEventListener('abort', abortStream));
        resolve(result);
      },
    );
    const onAbort = () => request.destroy(abortReason(signal));
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    if (body?.length) request.write(body);
    request.end();
  });
}

export const ipv4Fetch: typeof fetch = (input, init) => requestWithLookup(input, init, lookupIpv4First);

/** 读取模型返回的图片等不可信 URL：先解析所有地址并拒绝私网，再把同一地址钉死到连接，避免 DNS 竞态 SSRF。 */
export async function publicIpv4Fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const requestUrl = input instanceof Request ? input.url : String(input);
  const url = new URL(requestUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        dns.lookup(hostname, { all: true }, (error, values) => {
          if (error) reject(error);
          else resolve(values);
        });
      });
  if (!addresses.length || addresses.some((item) => isPrivateAddress(item.address)))
    throw new Error('该地址不是允许读取的公开地址');
  const selected = addresses.find((item) => item.family === 4) ?? addresses[0]!;
  const pinned: net.LookupFunction = (_host, _options, callback) =>
    callback(null, selected.address, selected.family);
  return requestWithLookup(input, init, pinned);
}

export function causeCode(error: unknown): string {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let index = 0; index < 4 && current; index++) {
    chain.push(current);
    current = (current as { cause?: unknown })?.cause;
  }
  for (const item of chain) {
    const code = (item as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code) return `（${code}）`;
  }
  return '';
}

export function isPrivateAddress(ip: string): boolean {
  const address = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(address)) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = address.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd')
    || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb');
}

export function isPrivateHostLiteral(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0 ? isPrivateAddress(clean) : clean === 'localhost' || clean.endsWith('.local');
}
