import type { Store } from '../db/store.js';
import { clamp } from '../util.js';
import { dayKeyOf, dayStart, localMidnightOf } from '../time.js';

const BURST_MS = 5 * 60_000;
const ANSWER_MS = 12 * 3_600_000;
const DRIFT = 0.06;
const FLOOR = 0.15;

export function seedCloseness(store: Store, seedPercent: number): void {
  const raw = store.self();
  if (store.setting('self', undefined) !== undefined) return;
  store.saveSelf({ ...raw, closeness: clamp(seedPercent / 100) });
}

export function evolveCloseness(store: Store, now: number, timeZone: string): void {
  const self = store.self();
  const day = dayKeyOf(now, timeZone);
  if (self.closenessDay === day) return;
  // 昨日本地日历日：[昨天零点, 今天零点)，跨日零点不能用固定 24h 减
  const to = localMidnightOf(now, timeZone);
  const from = dayStart(dayKeyOf(to - 1, timeZone), timeZone) || to - 86_400_000;
  const events = store
    .peers()
    .flatMap((peer) => store.eventsBetween(peer, ['received', 'said'], from, to, 2000))
    .sort((a, b) => a.created_at - b.created_at);

  // 把连续同方向的气泡归并为一个「回合」，再统计「她先起头」与「主人是否接住了她的主动」。
  // 旧实现把主人刚说完后她的正常回复算成主动开口，又在反向循环里拿她的后续发言/主人的后发消息
  // 去冲抵「回应了她的主动」，导致 responded 按气泡数膨胀甚至超过 initiatives。
  const turns: { dir: 'received' | 'said'; at: number }[] = [];
  for (const e of events) {
    const dir = e.kind === 'received' ? 'received' : 'said';
    const prev = turns.at(-1);
    if (prev && prev.dir === dir && e.created_at - prev.at < BURST_MS) continue;
    turns.push({ dir, at: e.created_at });
  }

  const received = events.filter((e) => e.kind === 'received').length;
  const said = events.filter((e) => e.kind === 'said').length;
  const density = clamp((received + said) / 16);
  // 有来有往的回合占比（比按气泡条数比值更抗刷屏）
  const hisTurns = turns.filter((t) => t.dir === 'received').length;
  const herTurns = turns.filter((t) => t.dir === 'said').length;
  const reciprocity = hisTurns ? clamp(herTurns / hisTurns) : 0;

  let initiatives = 0;
  let answered = 0;
  for (let i = 0; i < turns.length; i++) {
    const cur = turns[i]!;
    if (cur.dir !== 'said') continue;
    // 前一条是主人的消息则只是回他的话，不算她主动起头
    const prev = turns[i - 1];
    if (prev && prev.dir === 'received') continue;
    initiatives++;
    const next = turns[i + 1];
    if (next && next.dir === 'received' && next.at - cur.at <= ANSWER_MS) answered++;
  }

  const fallingFlat = initiatives ? Math.max(0, 1 - answered / initiatives) : 0;
  // 昨日完全没收到他的话时 reciprocity=0 会天然把 target 拉向 0.25；只在有互动的日子调节，
  // 全静的日子轻微朝中性回落，不拿「他没说话」惩罚她。
  const target = clamp(0.25 + 0.45 * density + 0.3 * reciprocity - 0.15 * fallingFlat);
  const closeness = clamp(self.closeness + (target - self.closeness) * DRIFT, FLOOR, 1);
  store.saveSelf({ ...self, closeness, closenessDay: day });
}
