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

function isPrivateIpv4Bytes(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** 把合法 IPv6（含 :: 压缩与末尾点分 IPv4）展开成 16 字节；调用方保证 net.isIPv6 为真。 */
function ipv6Bytes(ip: string): number[] {
  const clean = ip.split('%')[0]!.toLowerCase();
  const tailV4 = clean.includes('.') ? clean.slice(clean.lastIndexOf(':') + 1) : undefined;
  const v6 = tailV4
    ? `${clean.slice(0, clean.length - tailV4.length)}${(() => {
        const [a = 0, b = 0, c = 0, d = 0] = tailV4.split('.').map(Number);
        return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
      })()}`
    : clean;
  const [head = '', tail] = v6.split('::');
  const headGroups = head ? head.split(':').map((g) => parseInt(g, 16)) : [];
  const tailGroups = tail !== undefined ? (tail ? tail.split(':').map((g) => parseInt(g, 16)) : []) : [];
  const groups = tail !== undefined
    ? [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill(0), ...tailGroups]
    : headGroups;
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

export function isPrivateAddress(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '').split('%')[0]!;
  const mapped = clean.replace(/^::ffff:/i, '');
  if (net.isIPv4(mapped)) {
    const [a = 0, b = 0] = mapped.split('.').map(Number);
    return isPrivateIpv4Bytes(a, b);
  }
  if (net.isIPv4(clean)) {
    const [a = 0, b = 0] = clean.split('.').map(Number);
    return isPrivateIpv4Bytes(a, b);
  }
  if (!net.isIPv6(clean)) return true;
  const b = ipv6Bytes(clean);
  // IPv4-mapped（::ffff:7f00:1）与 IPv4-compatible（::7f00:1，含 ::/::1 落进 0.x 私网段）内嵌 IPv4 必须同样校验，
  // 否则 URL 解析器把 [::ffff:127.0.0.1] 规范成 [::ffff:7f00:1] 后会绕过字符串前缀判断。
  if (b.slice(0, 10).every((byte) => byte === 0) && b[10] === 0xff && b[11] === 0xff)
    return isPrivateIpv4Bytes(b[12]!, b[13]!);
  if (b.slice(0, 12).every((byte) => byte === 0)) return isPrivateIpv4Bytes(b[12]!, b[13]!);
  // NAT64（64:ff9b::/96）与 6to4（2002::/16）内嵌私网 IPv4 同样拦截。
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((byte) => byte === 0))
    return isPrivateIpv4Bytes(b[12]!, b[13]!);
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIpv4Bytes(b[2]!, b[3]!);
  return b.every((byte) => byte === 0)
    || (b.slice(0, 15).every((byte) => byte === 0) && b[15] === 1)
    || b[0] === 0xfc || b[0] === 0xfd
    || (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80)
    || b[0] === 0xff;
}

export function isPrivateHostLiteral(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0 ? isPrivateAddress(clean) : clean === 'localhost' || clean.endsWith('.local');
}
