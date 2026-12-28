import { clamp } from '../util.js';
import type { MoodEntry as StoreMood } from '../db/store.js';
export type MoodEntry = StoreMood;
const specOf = (kind: string) => FEELINGS[(isFeelingKind(kind) ? kind : 'down') as FeelingKind];

/** 心里的情绪：任何时刻只留一股占上风的主情绪——人可以五味杂陈，
 *  但此刻支配自己的只有一种劲头；相反的感受相互消耗，而不是并排挂着。 */
export type FeelingKind =
  'pout' | 'angry' | 'hurt' | 'jealous' | 'shy' | 'happy' | 'excited' | 'down';

/** intensity 是基准强度（since 那一刻的强度）；此刻真实强度用 feltIntensity
 *  按半衰期实时衰减计算——绝不在落库前把衰减值写回而保留旧 since（会二次衰减）。 */

const FEELINGS: Record<
  FeelingKind,
  { label: string; minutes: number; halfLifeMin: number; atHim: boolean; positive: boolean }
> = {
  pout: { label: '在跟他赌气', minutes: 50, halfLifeMin: 16, atHim: true, positive: false },
  angry: { label: '有点生气', minutes: 40, halfLifeMin: 12, atHim: true, positive: false },
  hurt: { label: '有点委屈', minutes: 55, halfLifeMin: 18, atHim: true, positive: false },
  jealous: { label: '有点吃醋', minutes: 40, halfLifeMin: 12, atHim: true, positive: false },
  shy: { label: '又羞又嘴硬', minutes: 14, halfLifeMin: 4, atHim: false, positive: true },
  happy: { label: '心情很好', minutes: 90, halfLifeMin: 32, atHim: false, positive: true },
  excited: { label: '特别兴奋', minutes: 45, halfLifeMin: 14, atHim: false, positive: true },
  // 低落的惯性最大：没那么容易散，但被人哄时会真的松下来。
  down: { label: '有点低落', minutes: 110, halfLifeMin: 42, atHim: false, positive: false },
};

/** 淡到这个强度以下人已经察觉不到了，自然散掉。 */
const FADE_FLOOR = 0.16;

/** 按半衰期精确估算还要多少分钟淡到察觉不到（界面与心情文案用同一个数）。 */
export function minutesUntilFade(item: MoodEntry, now: number): number {
  const cur = feltIntensity(item, now);
  if (cur < FADE_FLOOR) return 0;
  const halfLifeMin = specOf(item.kind).halfLifeMin;
  const byDecay = (Math.log(cur / FADE_FLOOR) / Math.LN2) * halfLifeMin;
  const byUntil = item.until !== undefined ? Math.max(0, (item.until - now) / 60_000) : byDecay;
  return Math.max(1, Math.round(Math.min(byDecay, byUntil)));
}

export const isFeelingKind = (value: unknown): value is FeelingKind =>
  typeof value === 'string' && Object.hasOwn(FEELINGS, value);

/** 此刻的真实强度：指数半衰期衰减，不等到死期才突然归零。 */
export function feltIntensity(item: MoodEntry, now: number): number {
  const elapsed = Math.max(0, now - item.since);
  const decay = 0.5 ** (elapsed / (specOf(item.kind).halfLifeMin * 60_000));
  return clamp(item.intensity * decay);
}

const withIntensity = (
  kind: FeelingKind,
  level: number,
  because: string | undefined,
  now: number,
): MoodEntry => ({
  kind,
  intensity: clamp(level),
  ...(because ? { because } : {}),
  since: now,
  until: now + FEELINGS[kind].minutes * 60_000,
});

/** 新的情绪落进心里（主情绪唯一）：
 *  - 同类重申：还是同一件事，在余波上叠加而不是机械覆盖，缘由更新（没给新缘由留旧的）。
 *  - 同族转化（赌气↔生气↔委屈↔吃醋、开心↔兴奋）：一股情绪变了形，留一部分残余劲。
 *  - 相反情绪相冲（正面 vs 负面）：新情绪更强 → 顶替为主，但旧情绪拽掉新情绪的一截；
 *    新情绪不够强 → 不换主情绪，只把旧情绪的强度真的削掉一截（淡淡开心只是让低落松了一点，
 *    不会变成「心情很好」和低落的并列，也不会让模型编「散了一半」而数值不变）。 */
export function feel(
  active: MoodEntry[],
  kind: FeelingKind,
  intensity: number,
  because: string | undefined,
  now: number,
): MoodEntry[] {
  const current = liveFeelings(active, now)[0];
  const next = clamp(intensity);
  const spec = FEELINGS[kind];
  if (!current) return [withIntensity(kind, next, because, now)];

  const cur = feltIntensity(current, now);
  const curSpec = specOf(current.kind);
  if (kind === current.kind) {
    const blended = Math.max(cur, next) + 0.15 * Math.min(cur, next);
    return [withIntensity(kind, blended, because || current.because, now)];
  }
  if (curSpec.atHim && spec.atHim)
    return [
      withIntensity(kind, Math.min(1, Math.max(next, cur * 0.55)), because || current.because, now),
    ];
  if (curSpec.positive && spec.positive)
    return [
      withIntensity(kind, Math.min(1, Math.max(next, cur * 0.7)), because || current.because, now),
    ];

  // 相反情绪：要么新情绪压过来（打折扣），要么只冲淡旧情绪。
  if (next >= cur * 0.85)
    return [withIntensity(kind, next * (1 - 0.25 * cur), because || undefined, now)];
  const softened = cur * (1 - 0.6 * next);
  const kept = withIntensity(
    (isFeelingKind(current.kind) ? current.kind : 'down') as FeelingKind,
    softened,
    current.because,
    now,
  );
  // 只被冲淡不是新发生：保留旧情绪原本的硬期限，不因被削了一截就续命一整个原时长。
  if (current.until !== undefined) kept.until = current.until;
  return [kept];
}

/** 哄好了：只平息负面的气/委屈/低落，刚冒出来的开心与羞涩保留。 */
export function calmFeelings(active: MoodEntry[], now: number): MoodEntry[] {
  return liveFeelings(active, now).filter((item) => specOf(item.kind).positive);
}

/** 还在心里的情绪：过了硬期限或已淡到察觉不到的当场散掉（项本身保持基准强度不变）。 */
export function liveFeelings(active: MoodEntry[], now: number): MoodEntry[] {
  const alive = active.filter(
    (item) =>
      (item.until === undefined || item.until > now) && feltIntensity(item, now) >= FADE_FLOOR,
  );
  // 兼容旧库里最多两条的遗留：按此刻真实强度只留最占上风的一条。
  if (alive.length <= 1) return alive;
  return [
    alive.reduce((best, item) =>
      feltIntensity(item, now) > feltIntensity(best, now) ? item : best,
    ),
  ];
}

/** 冲着他的负面情绪此刻的强度：在气头上的人不想主动找他，气劲随时间真实消退。 */
export const sulking = (active: MoodEntry[], now = Date.now()): number =>
  Math.max(
    0,
    ...liveFeelings(active, now)
      .filter((item) => specOf(item.kind).atHim)
      .map((item) => feltIntensity(item, now)),
  );

/** 此刻强度的口语档位（给材料和界面共用同一套感知）。 */
function weightLabel(level: number): string {
  if (level >= 0.62) return '这会儿还很浓';
  if (level >= 0.32) return '已经淡了一些';
  return '只剩一点尾巴';
}

export function renderFeelings(active: MoodEntry[], now: number): string[] {
  return liveFeelings(active, now).map((item) => {
    const level = feltIntensity(item, now);
    const minutes = Math.max(1, Math.round((now - item.since) / 60_000));
    const why = item.because ? `，起因是${item.because}` : '';
    return `你此刻${specOf(item.kind).label}${why}（已持续 ${minutes} 分钟，${weightLabel(level)}，强度随时间自己往下走）`;
  });
}

/** 今晚入睡推迟量（分钟）：兴奋或害羞兴致高时把入睡往后推最多 90 分钟。 */
export function bedtimeDelayMinutes(active: MoodEntry[], now: number): number {
  let delay = 0;
  for (const item of liveFeelings(active, now)) {
    if (item.kind === 'excited') delay = Math.max(delay, Math.round(90 * feltIntensity(item, now)));
    else if (item.kind === 'happy')
      delay = Math.max(delay, Math.round(45 * feltIntensity(item, now)));
  }
  return delay;
}

/** 她自己此刻的身体：深夜与清晨人本来就困，电量不足时回复自然变短变糙。 */
export function renderSelfHour(hour: number, bedtimeDelayMinutes = 0, talking = true): string {
  if (hour === 0 || (hour >= 1 && hour < 7)) {
    if (bedtimeDelayMinutes > 0 && hour < 2 + bedtimeDelayMinutes / 60)
      return talking
        ? '今晚你的身体把入睡往后推了（兴奋的夜）：这个点还醒着是正常的，按此刻真实的困意说话，困了就自然收尾。'
        : '今晚你的身体把入睡往后推了（兴奋的夜）：这个点还醒着是正常的，困了就去睡，不必找事硬撑。';
    return talking
      ? '现在是你的深夜，人很困：回复可以短、可以糊、可以只打几个字，也允许明早再回的语气。不必完整接住对方每个话题。'
      : '现在是你的深夜，人很困：想做点什么就做点轻的，困了就去睡。';
  }
  if (hour >= 23)
    return bedtimeDelayMinutes > 0
      ? talking
        ? '已经很晚了；今晚你多半会晚点睡（身体还兴奋着）：话可以少一点，收尾自然一点（"我先睡了"是合法回复）。'
        : '已经很晚了；今晚你多半会晚点睡（身体还兴奋着）：想睡就去睡，不必硬撑。'
      : talking
        ? '已经很晚了，你有点困了：话可以少一点，收尾自然一点（"我先睡了"是合法回复）。'
        : '已经很晚了，你有点困了：想睡就去睡，不必硬撑着找事做。';
  if (hour >= 12 && hour < 14)
    return talking ? '是中午，你可能正吃饭或想歇一会儿：忙的话回短一点没关系。' : '';
  return '';
}
