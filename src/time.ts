export type ReminderRepeat = 'daily' | 'weekly' | 'monthly';

function parts(at: number, timeZone: string): Record<string, number> {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  return Object.fromEntries(values.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

function offset(at: number, timeZone: string): number {
  const value = parts(at, timeZone);
  return Date.UTC(value.year!, value.month! - 1, value.day!, value.hour!, value.minute!, value.second!) - Math.floor(at / 1_000) * 1_000;
}

export function localDateTime(value: string, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new TypeError('本地提醒时间必须是 YYYY-MM-DDTHH:mm');
  const [, year, month, day, hour, minute] = match;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.getUTCFullYear() !== Number(year) || calendar.getUTCMonth() !== Number(month) - 1 || calendar.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59)
    throw new TypeError('本地提醒日期或时间不存在');
  let at = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  for (let index = 0; index < 3; index++) at = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) - offset(at, timeZone);
  const actual = parts(at, timeZone);
  if (actual.year !== Number(year) || actual.month !== Number(month) || actual.day !== Number(day) || actual.hour !== Number(hour) || actual.minute !== Number(minute))
    throw new TypeError('该时区此刻不存在，请换一个提醒时间');
  return at;
}

export function nextRepeatedTime(dueAt: number, repeat: ReminderRepeat, timeZone: string): number {
  const current = parts(dueAt, timeZone);
  const date = new Date(Date.UTC(current.year!, current.month! - 1, current.day!));
  if (repeat === 'daily') date.setUTCDate(date.getUTCDate() + 1);
  else if (repeat === 'weekly') date.setUTCDate(date.getUTCDate() + 7);
  else {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + 1);
    date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
  }
  const local = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}T${String(current.hour).padStart(2, '0')}:${String(current.minute).padStart(2, '0')}`;
  return localDateTime(local, timeZone);
}
