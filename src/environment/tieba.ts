import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Store } from '../store.js';
import { causeCode, ipv4Fetch } from '../net.js';
import type { WebTools } from './web-sense.js';

export interface TiebaThread {
  tid: string;
  title: string;
  excerpt: string;
  author: string;
  replies: number;
}

export interface TiebaFloor {
  pid: string;
  floor: number;
  author: string;
  content: string;
  uid?: number;
  portrait?: string;
}

export interface TiebaNotice {
  id: string;
  kind: 'reply' | 'agree';
  who: string;
  forum: string;
  tid: string;
  title: string;
  pid?: string;
  content?: string;
  quote?: string;
  at: number;
}

export type TiebaAccountStatus =
  | 'not_configured'
  | 'configured'
  | 'connected'
  | 'expired'
  | 'verification_required'
  | 'blocked'
  | 'error';

export interface TiebaPublicStatus {
  configured: boolean;
  enabled: boolean;
  replyEnabled: boolean;
  status: TiebaAccountStatus;
  blockedUntil: number;
  checkedAt: number;
  detail?: string;
  dailyReplyLimit?: number;
  todayReplies?: number;
}

export interface TiebaCredentialStore {
  cookie(): string | undefined;
  setCookie(cookie: string): void;
  clear(): void;
  status(): TiebaPublicStatus;
  update(patch: Partial<TiebaPublicStatus>): TiebaPublicStatus;
}

interface CredentialBlob {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

const BLOCK_MS = 8 * 3_600_000;
const FEED_TTL_MS = 10 * 60_000;
const TBS_TTL_MS = 10 * 60_000;
const APP_HOST = 'https://c.tieba.baidu.com';
const APP_VERSION = '12.59.1.0';
const WRITE_VERSION = '22.12.1.0';
const APP_UA = `bdtb for Android ${APP_VERSION}`;
const WRITE_UA = 'aiotieba/4.8.1';
const WEB_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36';
const ADD_POST_URL = 'https://tiebac.baidu.com/c/c/post/add?cmd=309731&format=protobuf';
const FINAL_EFFECTS = new Set(['succeeded', 'failed', 'unknown']);

export class TiebaBlocked extends Error {
  constructor(readonly until: number, reason = '平台暂时拒绝访问') {
    super(`贴吧暂时不让进入：${reason}`);
    this.name = 'TiebaBlocked';
  }
}

export class TiebaUnknown extends Error {
  constructor(message = '贴吧投递结果未知') {
    super(message);
    this.name = 'TiebaUnknown';
  }
}

export function tiebaSign(params: Record<string, string>): string {
  const flat = Object.keys(params).sort().map((key) => `${key}=${params[key]!}`).join('');
  return createHash('md5').update(flat + 'tiebaclient!!!').digest('hex').toUpperCase();
}

const PC_SALT = '36770b1f34c9bbf2e7d1a99d2b82fa9e';
export function pcSign(params: Record<string, string>): string {
  const flat = Object.keys(params).sort().map((key) => `${key}=${params[key]!}`).join('');
  return createHash('md5').update(flat + PC_SALT).digest('hex');
}

const pbVarint = (n: number): Buffer => {
  const out: number[] = [];
  let value = BigInt(Math.trunc(n));
  while (value > 127n) {
    out.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  out.push(Number(value));
  return Buffer.from(out);
};
const pbBytes = (no: number, value: Buffer): Buffer => Buffer.concat([pbVarint((no << 3) | 2), pbVarint(value.length), value]);
const pbInt = (no: number, value: number): Buffer => Buffer.concat([pbVarint(no << 3), pbVarint(value)]);
const pbStr = (no: number, value: string): Buffer => pbBytes(no, Buffer.from(value));

function addPostBody(
  fields: { fid: string; kw: string; tid: string; content: string; tbs: string; bduss: string },
  tail: Buffer,
): Buffer {
  const common = Buffer.concat([
    pbInt(1, 2),
    pbStr(2, WRITE_VERSION),
    pbStr(10, fields.bduss),
    pbStr(11, fields.tbs),
  ]);
  return pbBytes(1, Buffer.concat([
    pbBytes(1, common),
    pbStr(4, fields.tbs),
    pbStr(19, fields.content),
    pbStr(26, fields.fid),
    pbStr(30, fields.kw),
    pbStr(45, fields.tid),
    pbStr(48, '0'),
    pbStr(6, '1'),
    pbStr(18, '1'),
    pbStr(16, '12'),
    tail,
  ]));
}

export function encodeAddFloor(fields: {
  tid: string;
  fid: string;
  kw: string;
  content: string;
  tbs: string;
  bduss: string;
}): Buffer {
  return addPostBody(fields, pbStr(55, '13'));
}

export function encodeAddPost(fields: {
  tid: string;
  fid: string;
  kw: string;
  content: string;
  tbs: string;
  bduss: string;
  quoteId: string;
  subPostId: string;
  replyUid: string;
}): Buffer {
  return addPostBody(fields, Buffer.concat([
    pbStr(46, fields.quoteId),
    pbStr(49, fields.quoteId),
    pbStr(50, fields.subPostId),
    pbStr(20, fields.replyUid),
  ]));
}

function readVarint(buffer: Buffer, start: number): { value: number; next: number } {
  let value = 0n;
  let shift = 0n;
  let cursor = start;
  while (cursor < buffer.length) {
    const byte = buffer[cursor++]!;
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return { value: Number(value), next: cursor };
    shift += 7n;
    if (shift > 63n) break;
  }
  return { value: 0, next: cursor };
}

export function pbFields(buffer: Buffer): Array<{ no: number; wire: number; value?: number; bytes?: Buffer }> {
  const fields: Array<{ no: number; wire: number; value?: number; bytes?: Buffer }> = [];
  let cursor = 0;
  while (cursor < buffer.length) {
    const tag = readVarint(buffer, cursor);
    if (tag.next === cursor) break;
    cursor = tag.next;
    const no = Math.floor(tag.value / 8);
    const wire = tag.value & 7;
    if (wire === 0) {
      const value = readVarint(buffer, cursor);
      fields.push({ no, wire, value: value.value });
      cursor = value.next;
    } else if (wire === 2) {
      const length = readVarint(buffer, cursor);
      cursor = length.next;
      fields.push({ no, wire, bytes: buffer.subarray(cursor, cursor + length.value) });
      cursor += length.value;
    } else if (wire === 1) cursor += 8;
    else if (wire === 5) cursor += 4;
    else break;
  }
  return fields;
}

export function parseAddPost(buffer: Buffer): { errno: number; errmsg: string; pid: string } {
  let errno = 0;
  let errmsg = '';
  let pid = '';
  for (const field of pbFields(buffer)) {
    if (field.no === 1 && field.bytes) {
      for (const inner of pbFields(field.bytes)) {
        if (inner.no === 1 && inner.wire === 0) errno = inner.value ?? 0;
        else if (inner.no === 2 && inner.bytes) errmsg = inner.bytes.toString('utf8');
      }
    } else if (field.no === 2 && field.bytes) {
      for (const inner of pbFields(field.bytes)) if (inner.no === 3 && inner.bytes) pid = inner.bytes.toString('utf8');
    }
  }
  return { errno, errmsg, pid };
}

export function bdussOf(cookie: string): string {
  const value = cookie.trim();
  const match = /(?:^|;\s*)BDUSS=([^;\s]+)/.exec(value);
  return match?.[1] ?? (value.includes('=') ? '' : value);
}

export function stokenOf(cookie: string): string {
  return /(?:^|;\s*)STOKEN=([^;\s]+)/.exec(cookie.trim())?.[1] ?? '';
}

function deriveKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, Buffer.concat([Buffer.from('little-life:tieba:v1:'), salt]), 32);
}

export class EncryptedTiebaAccount implements TiebaCredentialStore {
  constructor(
    private readonly store: Store,
    private readonly key: () => string,
  ) {}

  cookie(): string | undefined {
    const blob = this.store.setting<CredentialBlob | undefined>('tieba:credential', undefined);
    if (!blob || blob.version !== 1) return undefined;
    try {
      const salt = Buffer.from(blob.salt, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', deriveKey(this.key(), salt), Buffer.from(blob.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }

  setCookie(cookie: string): void {
    const clean = cookie.trim().slice(0, 20_000);
    if (!bdussOf(clean)) throw new TypeError('贴吧登录态格式无效');
    const secret = this.key();
    if (!secret) throw new Error('管理密码未配置，不能保存贴吧登录态');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
    const data = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
    const blob: CredentialBlob = {
      version: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    this.store.setSetting('tieba:credential', blob);
    this.update({ status: 'configured', detail: undefined, checkedAt: 0 });
  }

  clear(): void {
    this.store.setSetting('tieba:credential', null);
    this.update({ status: 'not_configured', blockedUntil: 0, checkedAt: 0, detail: undefined });
  }

  status(): TiebaPublicStatus {
    const saved = this.store.setting<Partial<TiebaPublicStatus>>('tieba:status', {});
    const configured = Boolean(this.store.setting<CredentialBlob | undefined>('tieba:credential', undefined));
    const status = configured ? saved.status ?? 'configured' : 'not_configured';
    return {
      configured,
      enabled: saved.enabled === true,
      replyEnabled: saved.replyEnabled === true,
      status,
      blockedUntil: Number(saved.blockedUntil) || 0,
      checkedAt: Number(saved.checkedAt) || 0,
      ...(typeof saved.detail === 'string' && saved.detail ? { detail: saved.detail } : {}),
    };
  }

  update(patch: Partial<TiebaPublicStatus>): TiebaPublicStatus {
    const previous = this.status();
    const next: TiebaPublicStatus = {
      ...previous,
      ...patch,
      configured: Boolean(this.store.setting<CredentialBlob | undefined>('tieba:credential', undefined)),
    };
    this.store.setSetting('tieba:status', next);
    return next;
  }
}

export type TiebaTransport = (args: string[], label: string) => Promise<Buffer>;

const MAX_TIEBA_RESPONSE_BYTES = 16 * 1024 * 1024;

async function readLimited(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TIEBA_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('贴吧响应超过大小上限');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function cookieHeaderFromJar(file: string): Promise<string | undefined> {
  try {
    const text = await readFile(file, 'utf8');
    const cookies = text.split(/\r?\n/).flatMap((line) => {
      if (!line || line.startsWith('#')) return [];
      const fields = line.split('\t');
      return fields.length >= 7 && fields[5] && fields[6] ? [`${fields[5]}=${fields[6]}`] : [];
    });
    return cookies.length ? cookies.join('; ') : undefined;
  } catch {
    return undefined;
  }
}

async function saveCookieJar(file: string, response: Response): Promise<void> {
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = getSetCookie?.call(response.headers) ?? [];
  if (!setCookies.length) return;
  const values = new Map<string, string>();
  for (const raw of setCookies) {
    const pair = raw.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator > 0) values.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  if (!values.size) return;
  const text = [...values]
    .map(([name, value]) => `.baidu.com\tTRUE\t/\tFALSE\t4102444800\t${name}\t${value}`)
    .join('\n') + '\n';
  await writeFile(file, text, { mode: 0o600 });
}

async function defaultTransport(args: string[], label: string): Promise<Buffer> {
  let target = '';
  let method = 'GET';
  let body: BodyInit | undefined;
  let cookieJar: string | undefined;
  let saveJar: string | undefined;
  const headers = new Headers();

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      target = args[index + 1] ?? '';
      break;
    }
    if (arg === '-A') {
      headers.set('user-agent', args[++index] ?? '');
    } else if (arg === '-H') {
      const value = args[++index] ?? '';
      const separator = value.indexOf(':');
      if (separator > 0) headers.set(value.slice(0, separator).trim(), value.slice(separator + 1).trim());
    } else if (arg === '-b') {
      cookieJar = args[++index];
    } else if (arg === '-c') {
      saveJar = args[++index];
    } else if (arg === '-d') {
      method = 'POST';
      body = args[++index] ?? '';
    } else if (arg === '-F') {
      const value = args[++index] ?? '';
      const match = /^data=@(.+);filename=(.*)$/.exec(value);
      if (!match) throw new Error('贴吧上传参数无效');
      const form = new FormData();
      form.append('data', new Blob([new Uint8Array(await readFile(match[1]))]), match[2]);
      method = 'POST';
      body = form;
    }
  }

  const url = assertTiebaUrl(target);
  const cookie = cookieJar ? await cookieHeaderFromJar(cookieJar) : undefined;
  if (cookie) headers.set('cookie', cookie);
  let response: Response;
  try {
    response = await ipv4Fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(25_000),
      redirect: 'error',
    });
    if (saveJar) await saveCookieJar(saveJar, response);
    const raw = await readLimited(response);
    return Buffer.concat([raw, Buffer.from(`\n--HTTP:${response.status}`)]);
  } catch (error) {
    if (error instanceof TiebaUnknown) throw error;
    throw new TiebaUnknown(`${label}连接中断${causeCode(error)}`);
  }
}

function splitHttpMark(buffer: Buffer): { code: string; raw: Buffer } {
  const marker = buffer.lastIndexOf(Buffer.from('\n--HTTP:'));
  return {
    code: marker >= 0 ? buffer.subarray(marker + 8).toString().trim() : '',
    raw: marker >= 0 ? buffer.subarray(0, marker) : buffer,
  };
}

function assertTiebaUrl(raw: string): URL {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  const allowed = host === 'tieba.baidu.com' || host === 'c.tieba.baidu.com' || host === 'tiebac.baidu.com';
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowed)
    throw new Error('贴吧请求地址不在允许范围');
  return url;
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export function mapForum(list: unknown[]): TiebaThread[] {
  const seen = new Set<string>();
  const threads: TiebaThread[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const tid = String(item.id ?? '');
    const title = cleanText(item.title, 180);
    if (!tid || !title || seen.has(tid)) continue;
    seen.add(tid);
    const abstract = Array.isArray(item.abstract)
      ? item.abstract.map((part) => part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : String(part)).join(' ')
      : String(item.abstract ?? '');
    const author = item.author && typeof item.author === 'object' ? String((item.author as { name?: unknown }).name ?? '') : '';
    threads.push({ tid, title, excerpt: cleanText(abstract, 120), author: cleanText(author, 80), replies: Number(item.reply_num) || 0 });
    if (threads.length >= 20) break;
  }
  return threads;
}

export function mapThread(list: unknown[]): TiebaFloor[] {
  const floors: TiebaFloor[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const content = Array.isArray(item.content)
      ? item.content.map((part) => part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : '').join('')
      : '';
    if (cleanText(content, 800).length < 2) continue;
    const author = item.author && typeof item.author === 'object' ? item.author as Record<string, unknown> : {};
    const uid = Number(author.id);
    const portrait = cleanText(author.portrait, 200);
    floors.push({
      pid: String(item.id ?? ''),
      floor: Number(item.floor) || 0,
      author: cleanText(author.name_show, 80) || cleanText(author.name, 80) || '匿名',
      content: cleanText(content, 800),
      ...(uid ? { uid } : {}),
      ...(portrait ? { portrait } : {}),
    });
    if (floors.length >= 30) break;
  }
  return floors;
}

const replyer = (item: Record<string, unknown>): string => {
  const value = item.replyer && typeof item.replyer === 'object' ? item.replyer as Record<string, unknown> : {};
  return cleanText(value.name_show ?? value.name, 80);
};

export function mapReplyMe(list: unknown[]): TiebaNotice[] {
  const notices: TiebaNotice[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const id = String(item.post_id ?? '');
    const tid = String(item.thread_id ?? '');
    const at = Number(item.time) * 1000;
    if (!id || !tid || !Number.isFinite(at)) continue;
    notices.push({
      id,
      kind: 'reply',
      who: replyer(item),
      forum: cleanText(item.fname, 80),
      tid,
      title: cleanText(item.title, 180),
      pid: String(item.quote_pid ?? '') || id,
      content: cleanText(item.content, 120),
      quote: cleanText(item.quote_content, 120),
      at,
    });
  }
  return notices;
}

export function mapAgreeMe(list: unknown[]): TiebaNotice[] {
  const notices: TiebaNotice[] = [];
  for (const raw of list) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const id = String(item.id ?? '');
    const tid = String(item.thread_id ?? '');
    const at = Number(item.time ?? item.op_time) * 1000;
    if (!id || !tid || !Number.isFinite(at) || String(item.is_del ?? '0') === '1') continue;
    const agreeer = item.agreeer && typeof item.agreeer === 'object' ? item.agreeer as Record<string, unknown> : {};
    const info = item.thread_info && typeof item.thread_info === 'object' ? item.thread_info as Record<string, unknown> : {};
    const post = item.post_info && typeof item.post_info === 'object' ? item.post_info as Record<string, unknown> : {};
    const quote = Array.isArray(post.content)
      ? post.content.map((part) => part && typeof part === 'object' ? String((part as { text?: unknown }).text ?? '') : String(part)).join(' ')
      : '';
    notices.push({
      id,
      kind: 'agree',
      who: cleanText(agreeer.name_show ?? agreeer.name, 80),
      forum: cleanText(info.fname, 80),
      tid,
      title: cleanText(info.title, 180),
      pid: String(item.post_id ?? '') || undefined,
      quote: cleanText(quote, 120),
      at,
    });
  }
  return notices;
}

export interface TiebaSeen {
  at: number;
  ids: string[];
}

export function pickNotices(fresh: TiebaNotice[], seen: TiebaSeen | undefined, now: number): { notices: TiebaNotice[]; seen: TiebaSeen } {
  const known = new Set(seen?.ids ?? []);
  const notices = seen ? fresh.filter((item) => !known.has(item.id)) : [];
  const ids = [...new Set([...fresh.map((item) => item.id), ...known])].slice(-100);
  return { notices, seen: { at: now, ids } };
}

interface CacheEntry<T> { at: number; value: T }

export interface TiebaSenseOptions {
  setEnabled?: (enabled: boolean) => void;
  enabled: () => boolean;
  dailyReplyLimit?: () => number;
  timeZone?: () => string;
  store: Store;
  credentialKey: () => string;
  web?: Pick<WebTools, 'open'>;
  transport?: TiebaTransport;
  now?: () => number;
}

export class TiebaSense {
  private readonly account: EncryptedTiebaAccount;
  private readonly now: () => number;
  private readonly transport: TiebaTransport;
  private feedCache?: { forum: string; fid: string; threads: TiebaThread[]; at: number };
  private readonly floorCache = new Map<string, CacheEntry<TiebaFloor[]>>();
  private tbsCache?: CacheEntry<string>;
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly options: TiebaSenseOptions) {
    this.account = new EncryptedTiebaAccount(options.store, options.credentialKey);
    this.now = options.now ?? Date.now;
    this.transport = options.transport ?? defaultTransport;
    if (!options.store.setting('tieba:status', undefined)) {
      this.account.update({ status: 'not_configured' });
    }
  }

  status(): TiebaPublicStatus {
    const status = this.account.status();
    const current = { ...status, enabled: this.options.enabled(), dailyReplyLimit: this.replyLimit(), todayReplies: this.replyCountToday() };
    if (status.blockedUntil > 0 && status.blockedUntil <= this.now()) {
      this.account.update({ blockedUntil: 0, status: status.configured ? 'configured' : 'not_configured' });
      return { ...current, blockedUntil: 0, status: status.configured ? 'configured' : 'not_configured' };
    }
    return current;
  }

  private replyLimit(): number {
    const raw = this.options.dailyReplyLimit?.() ?? 2;
    return Number.isInteger(raw) && raw >= 0 && raw <= 50 ? raw : 2;
  }

  private replyDayKey(): string {
    const timeZone = this.options.timeZone?.() ?? 'Asia/Shanghai';
    try { return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.now()); }
    catch { return new Date(this.now()).toISOString().slice(0, 10); }
  }

  private replyCountToday(): number {
    const saved = this.options.store.setting<{ day?: unknown; count?: unknown }>('tieba:reply-quota', {});
    return saved.day === this.replyDayKey() && typeof saved.count === 'number' && Number.isFinite(saved.count) ? Math.max(0, saved.count) : 0;
  }

  private bumpReplyCount(): void {
    const count = this.replyCountToday() + 1;
    this.options.store.setSetting('tieba:reply-quota', { day: this.replyDayKey(), count });
  }

  setCredential(cookie: string): TiebaPublicStatus {
    this.account.setCookie(cookie);
    return this.account.status();
  }

  clearCredential(): void {
    this.account.clear();
    this.tbsCache = undefined;
  }

  setEnabled(enabled: boolean): TiebaPublicStatus {
    if (this.options.setEnabled) this.options.setEnabled(enabled);
    return this.account.update({ enabled, status: enabled && this.account.cookie() ? 'configured' : this.account.status().status });
  }

  setReplyEnabled(replyEnabled: boolean): TiebaPublicStatus {
    return this.account.update({ replyEnabled });
  }

  async check(): Promise<TiebaPublicStatus> {
    this.assertEnabled();
    this.requireCookie();
    try {
      await this.tbs();
      return this.account.update({ status: 'connected', checkedAt: this.now(), detail: undefined });
    } catch (error) {
      if (error instanceof TiebaBlocked) throw error;
      const detail = error instanceof Error ? error.message.slice(0, 160) : '贴吧登录检查失败';
      const status: TiebaAccountStatus = error instanceof TiebaUnknown
        ? 'error'
        : /验证码|验证/.test(detail) ? 'verification_required' : 'expired';
      return this.account.update({ status, checkedAt: this.now(), detail });
    }
  }

  async search(query: string, page = 1, signal?: AbortSignal): Promise<{ url: string; content: string; fetchedAt: string }> {
    if (!this.options.enabled()) throw new TypeError('贴吧眼睛还没有打开');
    if (!this.options.web) throw new Error('贴吧公开网页读取未接入');
    const text = query.trim();
    if (!text || text.length > 120) throw new Error('贴吧搜索词长度无效');
    const safePage = Number.isInteger(page) ? Math.min(20, Math.max(1, page)) : 1;
    const url = new URL('https://tieba.baidu.com/f/search/res');
    url.searchParams.set('ie', 'utf-8');
    url.searchParams.set('qw', text);
    url.searchParams.set('rn', '10');
    url.searchParams.set('pn', String((safePage - 1) * 10));
    const result = await this.options.web.open(url.href, signal);
    if (!/^https:\/\/(?:[^.]+\.)?tieba\.baidu\.com\//i.test(result.url)) throw new Error('贴吧结果跳到了不允许的域名');
    return result;
  }

  async browse(forum: string): Promise<TiebaThread[]> {
    this.assertEnabled();
    const name = forum.trim().slice(0, 80);
    if (!name) throw new Error('吧名不能为空');
    const cached = this.feedCache;
    if (cached && cached.forum === name && this.now() - cached.at < FEED_TTL_MS) return cached.threads;
    return this.once(`forum:${name}`, async () => {
      const response = await this.app('/c/f/frs/page', { kw: name, rn: '15', _client_version: APP_VERSION, _phone_imei: '000000000000000000' });
      const data = response as { error_code?: unknown; error_msg?: unknown; forum?: { id?: unknown }; thread_list?: unknown[] };
      this.assertBusiness(data);
      const threads = mapForum(data.thread_list ?? []);
      this.feedCache = { forum: name, fid: String(data.forum?.id ?? ''), threads, at: this.now() };
      return threads;
    });
  }

  async read(tid: string, limit = 12): Promise<TiebaFloor[]> {
    this.assertEnabled();
    const id = tid.trim();
    if (!/^\d{4,}$/.test(id)) throw new Error('帖子编号无效');
    const safeLimit = Math.min(30, Math.max(4, Math.floor(limit)));
    const cached = this.floorCache.get(id);
    if (cached && this.now() - cached.at < FEED_TTL_MS) return cached.value.slice(0, safeLimit);
    return this.once(`thread:${id}`, async () => {
      const response = await this.app('/c/f/pb/page', { kz: id, rn: String(safeLimit), _client_version: APP_VERSION, _phone_imei: '000000000000000000' });
      const data = response as { error_code?: unknown; error_msg?: unknown; post_list?: unknown[] };
      this.assertBusiness(data);
      const floors = mapThread(data.post_list ?? []);
      this.floorCache.set(id, { at: this.now(), value: floors });
      if (this.floorCache.size > 32) this.floorCache.delete(this.floorCache.keys().next().value as string);
      return floors.slice(0, safeLimit);
    });
  }

  async notices(): Promise<TiebaNotice[]> {
    this.assertEnabled();
    const bduss = this.requireCookie();
    const fresh = await this.once('notices', async () => {
      const [replies, agrees] = await Promise.all([
        this.feedMe('/c/u/feed/replyme', bduss, 'reply_list', mapReplyMe),
        this.feedMe('/c/u/feed/agreeme', bduss, 'agree_list', mapAgreeMe),
      ]);
      return [...replies, ...agrees].sort((a, b) => a.at - b.at);
    });
    const previous = this.options.store.setting<TiebaSeen | undefined>('tieba:notice-seen', undefined);
    const picked = pickNotices(fresh, previous, this.now());
    this.options.store.setSetting('tieba:notice-seen', picked.seen);
    return picked.notices;
  }

  async reply(forum: string, tid: string, content: string, quotePid?: string): Promise<{ pid?: string; downgraded?: string }> {
    this.assertWriteOpen();
    const limit = this.replyLimit();
    const used = this.replyCountToday();
    if (used >= limit) throw new TypeError(`今日贴吧回帖已达每日上限（${used}/${limit} 条），明天再回吧`);
    const text = content.trim();
    if (!text || text.length > 200) throw new TypeError('回帖需要 1 到 200 字');
    const fid = await this.forumFid(forum.trim());
    const tbs = await this.tbs();
    const bduss = this.requireCookie();
    let body: Buffer;
    let downgraded: string | undefined;
    if (quotePid) {
      const floors = await this.read(tid, 30).catch(() => []);
      const hit = floors.find((floor) => floor.pid === quotePid && floor.uid && floor.portrait);
      if (hit) {
        body = encodeAddPost({
          tid,
          fid,
          kw: forum.trim(),
          content: `回复 #(reply, ${hit.portrait}, ${hit.author.replace(/[()]/g, '')}) :${text}`,
          tbs,
          bduss,
          quoteId: quotePid,
          subPostId: quotePid,
          replyUid: String(hit.uid),
        });
      } else {
        body = encodeAddFloor({ tid, fid, kw: forum.trim(), content: text, tbs, bduss });
        downgraded = '目标楼层不在已读取范围，已改回主题主楼';
      }
    } else {
      body = encodeAddFloor({ tid, fid, kw: forum.trim(), content: text, tbs, bduss });
    }
    const file = join(tmpdir(), `little-life-tieba-${randomBytes(8).toString('hex')}.bin`);
    await writeFile(file, body, { mode: 0o600, flag: 'wx' });
    try {
      const output = await this.transport([
        '-A', WRITE_UA,
        '-H', 'x_bd_data_type: protobuf',
        '-H', 'Host: tiebac.baidu.com',
        '-F', `data=@${file};filename=file`,
        '--', ADD_POST_URL,
      ], '贴吧回帖');
      const { code, raw } = splitHttpMark(output);
      if (code !== '200' || raw.subarray(0, 1).toString() === '<') return this.tripUnknown('贴吧回帖结果未知');
      const result = parseAddPost(raw);
      if (result.errno !== 0) {
        if (result.errno === 5 || /验证码|验证/.test(result.errmsg)) this.trip(this.now() + BLOCK_MS, '回帖需要人工验证');
        throw new Error(`贴吧回帖被拒（${result.errno}）：${result.errmsg.slice(0, 80) || '未知原因'}`);
      }
      this.bumpReplyCount();
      return { ...(result.pid ? { pid: result.pid } : {}), ...(downgraded ? { downgraded } : {}) };
    } catch (error) {
      if (error instanceof TiebaBlocked || error instanceof TiebaUnknown) {
        // 结果未知时平台可能已经收到回帖，保守计入当日额度防止超发。
        this.bumpReplyCount();
        throw error;
      }
      if (error instanceof Error && /连接中断|超时/.test(error.message)) { this.bumpReplyCount(); throw new TiebaUnknown(error.message); }
      throw error;
    } finally {
      await unlink(file).catch(() => {});
    }
  }

  async like(tid: string, pid?: string): Promise<void> {
    this.assertWriteOpen();
    const tbs = await this.tbs();
    const params = {
      agree_type: '2',
      content_type: pid ? '1' : '3',
      op_type: '0',
      post_id: pid || '0',
      thread_id: tid.trim(),
      tbs,
      _client_version: WRITE_VERSION,
      _client_type: '20',
    };
    const data = await this.webForm('https://tiebac.baidu.com/c/c/agree/opAgree', { ...params, sign: pcSign(params) }, { ua: WRITE_UA, cacheControl: true });
    this.assertBusiness(data);
  }

  async sign(forum: string): Promise<{ count: number }> {
    this.assertWriteOpen();
    const name = forum.trim();
    const tbs = await this.tbs();
    const data = await this.webForm('https://tieba.baidu.com/sign/add', { ie: 'utf-8', kw: name, tbs }, { ua: WEB_UA, referer: `https://tieba.baidu.com/f?kw=${encodeURIComponent(name)}` });
    const value = data as { no?: unknown; error?: unknown; data?: { errno?: unknown; errmsg?: unknown; current_rank_info?: { sign_count?: unknown } } };
    if (Number(value.no) !== 0 || Number(value.data?.errno) !== 0) throw new Error(`签到被拒：${String(value.error ?? value.data?.errmsg ?? '未知原因').slice(0, 80)}`);
    return { count: Number(value.data?.current_rank_info?.sign_count) || 0 };
  }

  private async feedMe(path: string, bduss: string, key: string, map: (list: unknown[]) => TiebaNotice[]): Promise<TiebaNotice[]> {
    const data = await this.app(path, { BDUSS: bduss, _client_version: APP_VERSION, _phone_imei: '000000000000000000' }, true);
    this.assertBusiness(data);
    const list = (data as Record<string, unknown>)[key];
    return Array.isArray(list) ? map(list) : [];
  }

  private async forumFid(forum: string): Promise<string> {
    if (this.feedCache?.forum === forum && this.feedCache.fid) return this.feedCache.fid;
    await this.browse(forum);
    const fid = this.feedCache?.fid;
    if (!fid) throw new Error('没有找到这个吧');
    return fid;
  }

  private async tbs(): Promise<string> {
    this.assertEnabled();
    const cached = this.tbsCache;
    if (cached && this.now() - cached.at < TBS_TTL_MS) return cached.value;
    return this.once('tbs', async () => {
      const bduss = this.requireCookie();
      const jar = await this.writeJar(bduss);
      try {
        const output = await this.transport([
          '-L', '-A', WEB_UA, '-b', jar, '-c', jar,
          '-H', 'Accept-Language: zh-CN,zh;q=0.9',
          '-H', 'Referer: https://tieba.baidu.com/',
          '--', 'https://tieba.baidu.com/dc/common/tbs',
        ], '贴吧登录票据');
        const { code, raw } = splitHttpMark(output);
        this.assertAlive(code, raw.toString('utf8'));
        const data = JSON.parse(raw.toString('utf8')) as { tbs?: unknown; is_login?: unknown };
        if (!data.is_login || typeof data.tbs !== 'string' || !data.tbs) {
          this.account.update({ status: 'expired', checkedAt: this.now(), detail: '贴吧登录态已过期' });
          throw new Error('贴吧登录态已过期，请重新录入');
        }
        this.tbsCache = { at: this.now(), value: data.tbs };
        this.account.update({ status: 'connected', checkedAt: this.now(), detail: undefined });
        return data.tbs;
      } finally {
        await unlink(jar).catch(() => {});
      }
    });
  }

  private async writeJar(bduss: string): Promise<string> {
    const file = join(tmpdir(), `little-life-tieba-${randomBytes(8).toString('hex')}.jar`);
    await writeFile(file, `.baidu.com\tTRUE\t/\tFALSE\t4102444800\tBDUSS\t${bduss}\n`, { mode: 0o600, flag: 'wx' });
    return file;
  }

  private async webForm(url: string, body: Record<string, string>, init: { ua: string; referer?: string; cacheControl?: boolean }): Promise<Record<string, unknown>> {
    const target = assertTiebaUrl(url);
    const bduss = this.requireCookie();
    const jar = await this.writeJar(bduss);
    try {
      const output = await this.transport([
        '-L', '-A', init.ua, '-b', jar, '-c', jar,
        ...(init.referer ? ['-H', `Referer: ${init.referer}`] : []),
        ...(init.cacheControl ? ['-H', 'Cache-Control: no-cache'] : []),
        '-H', 'Content-Type: application/x-www-form-urlencoded',
        '-d', new URLSearchParams(body).toString(), '--', target.href,
      ], '贴吧写操作');
      const { code, raw } = splitHttpMark(output);
      const text = raw.toString('utf8');
      this.assertAlive(code, text);
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new TiebaUnknown('贴吧写操作返回了无法确认的结果');
      }
    } finally {
      await unlink(jar).catch(() => {});
    }
  }

  private async app(path: string, params: Record<string, string>, post = false): Promise<unknown> {
    const signed = { ...params, sign: tiebaSign(params) };
    const payload = new URLSearchParams(signed).toString();
    const rawUrl = `${APP_HOST}${path}${post ? '' : `?${payload}`}`;
    const url = assertTiebaUrl(rawUrl);
    const output = await this.transport([
      '-A', APP_UA,
      ...(post ? ['-H', 'Content-Type: application/x-www-form-urlencoded', '-d', payload] : []),
      '--', url.href,
    ], '贴吧连接');
    const { code, raw } = splitHttpMark(output);
    const text = raw.toString('utf8');
    this.assertAlive(code, text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TiebaUnknown('贴吧返回了无法解析的内容');
    }
  }

  private assertBusiness(data: unknown): void {
    const record = data && typeof data === 'object' ? data as Record<string, unknown> : {};
    if (record.error_code !== undefined && Number(record.error_code) !== 0) {
      throw new Error(`贴吧接口拒绝：${String(record.error_msg ?? '未知原因').slice(0, 80)}`);
    }
  }

  private assertAlive(code: string, body: string): void {
    if (code !== '200' || !body.trimStart().startsWith('{')) this.trip(this.now() + BLOCK_MS);
  }

  private assertEnabled(): void {
    const status = this.account.status();
    if (!this.options.enabled()) throw new TypeError('贴吧眼睛还没有打开');
    if (status.blockedUntil > this.now()) throw new TiebaBlocked(status.blockedUntil);
  }

  private assertWriteOpen(): void {
    this.assertEnabled();
    if (!this.account.status().replyEnabled) throw new TypeError('贴吧写操作没有打开，只能浏览');
  }

  private requireCookie(): string {
    const cookie = this.account.cookie();
    if (!cookie || !bdussOf(cookie)) throw new TypeError('贴吧账号尚未登录');
    return cookie;
  }

  private trip(until: number, reason = '平台风控'): never {
    this.account.update({ status: 'blocked', blockedUntil: until, checkedAt: this.now(), detail: reason });
    throw new TiebaBlocked(until, reason);
  }

  private tripUnknown(message: string): never {
    throw new TiebaUnknown(message);
  }

  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const promise = run().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}

export { FINAL_EFFECTS };
