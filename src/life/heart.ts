import { clamp } from '../util.js';
import { fromLocal, localTime } from '../time.js';

/** 她对他的心思：纯事实账本推导，不设硬性禁言闸门。
 *  微信额度只是物理墙，这里算的是「她此刻想不想先开口」。 */
export interface HeartFacts {
  now: number;
  closeness: number;
  lastReceivedAt?: number;
  awakeAt?: number;
  outreach: { turns: number; bubbles: number };
  unansweredBefore: number;
  left: number;
  sulking: number;
}

export interface Heart {
  urge: number;
  pout: number;
  left: number;
}

export const WECHAT_QUOTA = 10;
const POUT_TAIL_MS = 25 * 60_000;

export function heart(f: HeartFacts): Heart {
  const closeness = clamp(f.closeness);
  const growth = 0.22 + 0.3 * closeness;
  const current = growth * Math.max(0, f.outreach.turns - 1);
  const tail = growth * Math.max(0, f.unansweredBefore - 1);
  const since =
    f.lastReceivedAt === undefined
      ? Infinity
      : Math.max(0, f.now - Math.max(f.lastReceivedAt, f.awakeAt ?? 0));
  const pout = clamp(Math.max(current, tail * Math.exp(-since / POUT_TAIL_MS)) + f.sulking);
  const longing = f.lastReceivedAt === undefined ? 0.5 : clamp(since / (20 * 3_600_000));
  // 饱足感只反映「单方面连发」的腻劲，且封顶 0.6：正常回他几句话不该把想念直接清零，
  // 更不该在后来他很久没来（longing 拉满）时还继续压死。
  const satiety = clamp(0.25 * Math.max(0, f.outreach.turns - 1), 0, 0.6);
  const urge = clamp(
    (0.3 + 0.7 * closeness) * (0.45 + 0.55 * longing) * (1 - satiety) * (1 - 0.85 * pout),
  );
  return { urge, pout, left: Math.max(0, f.left) };
}

export function renderHeart(h: Heart, f: HeartFacts): string[] {
  const lines: string[] = [];
  if (f.left <= 0) lines.push('你没开口回应之前，有些想说的话可能暂时递不到他手里');
  if (f.outreach.turns >= 2 && h.pout >= 0.33)
    lines.push(
      h.pout >= 0.66
        ? `已经连着主动说了 ${f.outreach.turns} 轮他一句没回：有点上头，不想再先开口了`
        : `连着 ${f.outreach.turns} 轮他没回，有点没劲了，不太想再先开口`,
    );
  else if (h.pout >= 0.2 && f.lastReceivedAt !== undefined)
    lines.push('刚才憋着的那口气还没全散，嘴上想再端一会儿');
  if (h.pout < 0.6) {
    if (h.urge >= 0.66) lines.push('很想他，手痒想给他发点什么');
    else if (h.urge >= 0.4) lines.push('有点想他');
    else if (f.outreach.turns === 1 && f.left > 0) lines.push('刚跟他说过一句，他还没回');
  }
  return lines;
}

/** 统计自他上次开口以来她单方面说了几轮、几条气泡，以及平台剩余额度。 */
export function outreachFacts(events: { kind: string; created_at: number }[]): {
  turns: number;
  bubbles: number;
  unansweredBefore: number;
  left: number;
} {
  const lastIn = events.reduce(
    (max, e) => (e.kind === 'received' && e.created_at > max ? e.created_at : max),
    0,
  );
  const after = events
    .filter((e) => e.kind === 'said' && e.created_at > lastIn)
    .sort((a, b) => a.created_at - b.created_at);
  let turns = 0;
  for (let i = 0; i < after.length; i++) {
    const prev = after[i - 1];
    if (!prev || after[i]!.created_at - prev.created_at >= 5 * 60_000) turns++;
  }
  // 上一次他开口前，她在他两次开口之间一共主动说了几轮（>1 说明中间有几轮他晾着没回）。
  let unansweredBefore = 0;
  if (lastIn > 0) {
    const before = events.filter((e) => e.created_at < lastIn);
    const prevIn = before.reduce(
      (m, e) => (e.kind === 'received' && e.created_at > m ? e.created_at : m),
      0,
    );
    const saidBetween = before
      .filter((e) => e.kind === 'said' && e.created_at > prevIn)
      .sort((a, b) => a.created_at - b.created_at);
    for (let i = 0; i < saidBetween.length; i++) {
      const prev = saidBetween[i - 1];
      if (!prev || saidBetween[i]!.created_at - prev.created_at >= 5 * 60_000) unansweredBefore++;
    }
  }
  return {
    turns,
    bubbles: after.length,
    unansweredBefore,
    left: Math.max(0, WECHAT_QUOTA - after.length),
  };
}

/** 他的消息给 10 条平台额度；调用方须传锚定真实最近一条 received 的事件序列（store.outreachEvents），
 *  不能传会被连发刷掉锚点的固定条数窗口。物理门关由 bridge.doorClosed 兜底。 */
export function remainingQuota(
  events: { kind: string; created_at: number }[],
  now: number,
): number {
  const lastIn = events.reduce(
    (m, e) => (e.kind === 'received' && e.created_at <= now && e.created_at > m ? e.created_at : m),
    0,
  );
  if (!lastIn) return WECHAT_QUOTA;
  const sentAfter = events.filter((e) => e.kind === 'said' && e.created_at > lastIn).length;
  return Math.max(0, WECHAT_QUOTA - sentAfter);
}

export function computeAwakeAt(now: number, tz: string, sleepEnd: number): number {
  const l = localTime(now, tz);
  const todayWake = fromLocal(
    {
      year: l.year,
      month: l.month,
      day: l.day,
      hour: Math.floor(sleepEnd / 60),
      minute: sleepEnd % 60,
      second: 0,
    },
    tz,
  );
  return now >= todayWake ? todayWake : todayWake - 86_400_000;
}

/** 独处下一拍间隔：黏人度越高醒来越勤，没接住消息时短拍警觉，刚主动过则收敛。 */
export function beatDelay(
  self: { stimulatedAt: number; lastReceivedAt: number; lastDeliveredAt: number },
  now: number,
  closeness: number,
  random: number,
  awakeSince?: number,
): number {
  const awake = Math.max(self.stimulatedAt, awakeSince ?? 0);
  const boredom = clamp((now - awake) / (4 * 3_600_000));
  const longing = self.lastReceivedAt
    ? clamp((now - Math.max(self.lastReceivedAt, awakeSince ?? 0)) / (20 * 3_600_000))
    : 0.5;
  let minutes = 90 - 72 * clamp(closeness);
  if (self.lastReceivedAt > self.lastDeliveredAt && now - self.lastReceivedAt < 15 * 60_000)
    minutes = Math.min(minutes, 5);
  if (self.lastDeliveredAt > self.lastReceivedAt && now - self.lastDeliveredAt < 2 * 3_600_000)
    minutes *= 1.35;
  if (Math.max(boredom, longing) > 0.75) minutes *= 0.55;
  return clamp(minutes * (0.75 + clamp(random) * 0.5), 3, 240) * 60_000;
}
