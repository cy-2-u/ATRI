export interface LocalTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${tz}:${JSON.stringify(opts)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts });
    formatters.set(key, f);
  }
  return f;
}

const zhFormatters = new Map<string, Intl.DateTimeFormat>();
export function zoneFormat(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${tz}:${JSON.stringify(opts)}`;
  let f = zhFormatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('zh-CN', { timeZone: tz, ...opts });
    zhFormatters.set(key, f);
  }
  return f;
}

export function localTime(at: number, timeZone: string): LocalTime {
  const parts = formatter(timeZone, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** 由本地墙钟时间反推 UTC 时间戳（迭代两次消除时区偏移猜测误差）。 */
export function fromLocal(p: LocalTime, timeZone: string): number {
  let guess = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  for (let i = 0; i < 3; i++) {
    const l = localTime(guess, timeZone);
    const asUtc = Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second);
    const target = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += target - asUtc;
  }
  return guess;
}

export const minutesOfDay = (at: number, tz: string): number => {
  const l = localTime(at, tz);
  return l.hour * 60 + l.minute;
};
export const hourOf = (at: number, tz: string): number => localTime(at, tz).hour;
export const dayKeyOf = (at: number, tz: string): string => {
  const l = localTime(at, tz);
  return `${l.year}-${String(l.month).padStart(2, '0')}-${String(l.day).padStart(2, '0')}`;
};

export function dayStart(key: string, tz: string): number {
  const [y = 1970, m = 1, d = 1] = key.split('-').map(Number);
  return fromLocal({ year: y, month: m, day: d, hour: 0, minute: 0, second: 0 }, tz);
}

export const localMidnightOf = (at: number, tz: string): number => dayStart(dayKeyOf(at, tz), tz);

/** 严格按她的本地时区构造墙钟时间：时分秒、年月日全部真实存在（拒绝 25:30、2月30日 静默滚动）。 */
function strictLocal(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tz: string,
): number | undefined {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59)
    return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const ts = fromLocal({ year, month, day, hour, minute, second }, tz);
  const back = localTime(ts, tz);
  if (
    back.year !== year ||
    back.month !== month ||
    back.day !== day ||
    back.hour !== hour ||
    back.minute !== minute ||
    back.second !== second
  )
    return undefined;
  return ts;
}

/** 解析模型给的时间（带时区 ISO 直接算，不带时区严格按她的本地时区解释；非法时刻返回 undefined）。 */
export function parseInstant(value: unknown, tz: string, now = Date.now()): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const raw = value.trim();
  if (/^\d{3,4}$/.test(raw)) {
    const n = Number(raw);
    const hh = Math.floor(n / 100);
    const mm = n % 100;
    if (hh < 24 && mm < 60) return nextClockTime(now, hh * 60 + mm, tz);
    return undefined;
  }
  if (/^\d{1,3}\s*(m|min|分钟|分)$/i.test(raw)) {
    return now + Number.parseInt(raw, 10) * 60_000;
  }
  if (/^\d{1,3}\s*(h|hr|小时|时)$/i.test(raw)) {
    return now + Number.parseFloat(raw) * 3_600_000;
  }
  // 带显式时区的完整 ISO：仍须是合法日历日期与时钟（拒绝 2026-02-30T25:00:00+08:00 滚动）
  if (
    /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw)
  ) {
    const ymd = raw.slice(0, 10).split('-').map(Number) as [number, number, number];
    const hm = raw.slice(11, 19).split(':').map(Number);
    if (ymd[1] < 1 || ymd[1] > 12 || ymd[2] < 1 || ymd[2] > 31) return undefined;
    const utcDays = new Date(Date.UTC(ymd[0], ymd[1], 0)).getUTCDate();
    if (ymd[2] > utcDays || hm[0]! > 23 || hm[1]! > 59 || (hm.length > 2 && hm[2]! > 59))
      return undefined;
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : undefined;
  }
  // 形如 21:30 / 21:30:05 / 明天 08:00（整串锚定，不接受尾部杂质）
  const timeOnly = /^(明[天日]\s*)?(\d{1,2})[:：点](\d{1,2})(?:[:：](\d{1,2}))?/.exec(raw);
  if (timeOnly) {
    const fullMatch = /^(?:明[天日]\s*)?\d{1,2}[:：点]\d{1,2}(?:[:：]\d{1,2})?$/.test(raw);
    if (!fullMatch) return undefined;
    const hh = Number(timeOnly[2]);
    const mm = Number(timeOnly[3]);
    const ss = Number(timeOnly[4] || 0);
    if (hh > 23 || mm > 59 || ss > 59) return undefined;
    const min = hh * 60 + mm;
    return timeOnly[1] ? nextClockTime(now, min, tz, 1) : nextClockTime(now, min, tz);
  }
  const full =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2})[:：](\d{1,2})(?:[:：](\d{1,2}))?)?$/.exec(raw);
  if (full)
    return strictLocal(
      Number(full[1]),
      Number(full[2]),
      Number(full[3]),
      Number(full[4] || 0),
      Number(full[5] || 0),
      Number(full[6] || 0),
      tz,
    );
  return undefined;
}

function nextClockTime(now: number, minuteOfDay: number, tz: string, extraDays = 0): number {
  const l = localTime(now, tz);
  const build = (dayOffset: number) =>
    fromLocal(
      {
        year: l.year,
        month: l.month,
        day: l.day + dayOffset,
        hour: Math.floor(minuteOfDay / 60),
        minute: minuteOfDay % 60,
        second: 0,
      },
      tz,
    );
  let ts = build(extraDays);
  // 跨日按本地日历加一天（而非固定 +24h，避开夏令时切换日的 23/25 小时）
  if (ts <= now) ts = build(extraDays + 1);
  return ts;
}

export function inSleepWindow(minute: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** 把落在睡眠窗里的时刻推到醒来点（加少量随机赖床抖动）。 */
export function foldSleep(
  at: number,
  tz: string,
  start: number,
  end: number,
  jitterMs = 0,
  random: () => number = Math.random,
): number {
  const l = localTime(at, tz);
  const min = l.hour * 60 + l.minute;
  if (!inSleepWindow(min, start, end)) return at;
  const wakeHour = Math.floor(end / 60);
  const wakeMin = end % 60;
  let wake = fromLocal(
    { year: l.year, month: l.month, day: l.day, hour: wakeHour, minute: wakeMin, second: 0 },
    tz,
  );
  if (wake <= at)
    wake = fromLocal(
      { year: l.year, month: l.month, day: l.day + 1, hour: wakeHour, minute: wakeMin, second: 0 },
      tz,
    );
  return wake + (jitterMs > 0 ? Math.floor(random() * jitterMs) : 0);
}

/** 收到深夜消息时：离醒来不到半小时就当她被消息吵醒（少等一会），否则睡到醒来带赖床。 */
export function wakeForIncoming(
  due: number,
  tz: string,
  sleepStart: number,
  sleepEnd: number,
  random = Math.random,
): number {
  const wake = foldSleep(due, tz, sleepStart, sleepEnd, 0);
  if (wake <= due) return due;
  if (wake - due <= 30 * 60_000) return due + Math.floor(random() * 180_000);
  return wake + Math.floor(random() * 10 * 60_000);
}
