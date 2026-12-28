import type { Store } from '../db/store.js';
import { clamp } from '../util.js';
import { dayKeyOf, localMidnightOf } from '../time.js';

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
  const from = localMidnightOf(now, timeZone) - 86_400_000;
  const to = from + 86_400_000;
  const events = store
    .peers()
    .flatMap((peer) => store.eventsBetween(peer, ['received', 'said'], from, to, 500))
    .sort((a, b) => a.created_at - b.created_at);
  const received = events.filter((e) => e.kind === 'received').length;
  const said = events.filter((e) => e.kind === 'said').length;
  const density = clamp((received + said) / 16);
  const reciprocity = received ? clamp(said / received) : 0;
  let initiatives = 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind !== 'said') continue;
    const prev = events[i - 1];
    if (!prev || prev.kind !== 'said' || e.created_at - prev.created_at >= BURST_MS) initiatives++;
  }
  let answered = 0;
  let nextReceivedAt = Infinity;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === 'received') nextReceivedAt = e.created_at;
    else if (nextReceivedAt - e.created_at <= ANSWER_MS) answered++;
  }
  const fallingFlat = initiatives ? 1 - answered / initiatives : 0;
  const target = clamp(0.25 + 0.45 * density + 0.3 * reciprocity - 0.15 * fallingFlat);
  const closeness = clamp(self.closeness + (target - self.closeness) * DRIFT, FLOOR, 1);
  store.saveSelf({ ...self, closeness, closenessDay: day });
}
