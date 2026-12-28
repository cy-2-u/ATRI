import dns from 'node:dns';
import net from 'node:net';

// Node 24.23 的 autoSelectFamily 竞速在无 IPv6 路由的环境会让 fetch 卡死，
// 这里显式先 IPv4，同时仍允许 IPv4 不通时回退 IPv6。
dns.setDefaultResultOrder('ipv4first');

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
