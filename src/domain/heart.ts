import { clamp } from './state.js';

/** 她对他的心思：从账面算出来——不是闸门，是她此刻还想不想先开口。
 *  平台的回复额度（他每说一句她才回得了十条）只是物理墙：撞上就发不
 *  出去，不对她讲"规矩"。讲给她的是自己的情绪：连发几句没人接，冲动
 *  就掉、赌气就涨；他一回，赌气留个尾巴再散，冲动又回来。说不说，
 *  永远是她在这些心思上的决定。 */

export interface HeartFacts {
  now: number;
  /** 黏人度（0–1）：越黏，没人接时越快赌气，也越想找他。 */
  closeness: number;
  /** 他上次说话；没聊过就没有。 */
  lastReceivedAt?: number;
  /** 她今天醒来的时刻：想念从醒来起算——睡着时没有她在等。 */
  awakeAt?: number;
  /** 自他上次说话以来她单方面说了多少轮、多少条。 */
  outreach: { turns: number; bubbles: number };
  /** 他最后这句之前，她已经连着单方面说了几轮（没人接的那些）。 */
  unansweredBefore: number;
  /** 平台还放行几条；0 = 他不开口，她这边发什么他都收不到。 */
  left: number;
  /** 此刻压在心里的负面情绪强度（0–1）：在气头上的人不会想主动找他。 */
  sulking: number;
}

export interface Heart {
  /** 想找他说说话的冲动（0–1）。 */
  urge: number;
  /** 赌气——不想再先开口的那股劲（0–1）。 */
  pout: number;
  left: number;
}

/** 他回了之后，那口气散掉的时间常数。 */
const POUT_TAIL_MS = 25 * 60_000;

/** 微信的回复额度：他每说一句话她才回得了十条（线上实测——第十一条起全部
 *  被拒，直到他再开口）。这是接口的物理墙，不是她的性格。 */
export const WECHAT_QUOTA = 10;

export function heart(f: HeartFacts): Heart {
  const closeness = clamp(f.closeness);
  // 第一轮没人接很正常；从第二轮起，每一轮都更上头。
  const growth = 0.22 + 0.3 * closeness;
  const current = growth * Math.max(0, f.outreach.turns - 1);
  const tail = growth * Math.max(0, f.unansweredBefore - 1);
  const since =
    f.lastReceivedAt === undefined
      ? Infinity
      : Math.max(0, f.now - Math.max(f.lastReceivedAt, f.awakeAt ?? 0));
  const pout = clamp(Math.max(current, tail * Math.exp(-since / POUT_TAIL_MS)) + f.sulking);
  const longing = f.lastReceivedAt === undefined ? 0.5 : clamp(since / (20 * 3_600_000));
  // 刚说过话是满足的：每一条没人接的气泡都把冲动磨掉一截。
  const satiety = clamp(0.35 * f.outreach.bubbles);
  const urge = clamp(
    (0.3 + 0.7 * closeness) * (0.45 + 0.55 * longing) * (1 - satiety) * (1 - 0.85 * pout),
  );
  return { urge, pout, left: Math.max(0, f.left) };
}

/** 心思说给她听：她的口吻，一两句，只陈述事实。 */
export function renderHeart(h: Heart, f: HeartFacts): string[] {
  const lines: string[] = [];
  if (f.left <= 0) lines.push('他没开口，你这边发什么他都收不到');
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

/** 心里留得住的情绪。负面的几种都是冲着"他"的：同一时间只留最新的一种。 */
export type FeelingKind =
  'pout' | 'angry' | 'hurt' | 'jealous' | 'shy' | 'happy' | 'excited' | 'down';

export interface Feeling {
  kind: FeelingKind;
  intensity: number;
  because?: string;
  since: number;
  until: number;
}

const FEELINGS: Record<FeelingKind, { label: string; minutes: number; atHim: boolean }> = {
  pout: { label: '在跟他赌气', minutes: 40, atHim: true },
  angry: { label: '有点生气', minutes: 30, atHim: true },
  hurt: { label: '有点委屈', minutes: 45, atHim: true },
  jealous: { label: '有点吃醋', minutes: 30, atHim: true },
  shy: { label: '又羞又嘴硬', minutes: 10, atHim: false },
  happy: { label: '心情很好', minutes: 90, atHim: false },
  excited: { label: '特别兴奋', minutes: 40, atHim: false },
  down: { label: '有点低落', minutes: 120, atHim: false },
};

export const isFeelingKind = (value: unknown): value is FeelingKind =>
  typeof value === 'string' && Object.hasOwn(FEELINGS, value);

/** 新的情绪落进心里：同类再宣布 = 「这会儿还是这样」——刷新强度与缘由、
 *  计时重算，不裂成两件（低落着又宣布低落，还是同一场低落）；冲着他的
 *  负面情绪互相顶替（气着气着转成委屈是一件事），不同种类并存，最多
 *  同时留两种，旧的先散。 */
export function feel(
  active: Feeling[],
  kind: FeelingKind,
  intensity: number,
  because: string | undefined,
  now: number,
): Feeling[] {
  const spec = FEELINGS[kind];
  const kept = active.filter(
    (item) => item.kind !== kind && !(spec.atHim && FEELINGS[item.kind].atHim),
  );
  return [
    ...kept,
    {
      kind,
      intensity: clamp(intensity),
      ...(because ? { because } : {}),
      since: now,
      until: now + spec.minutes * 60_000,
    },
  ].slice(-2);
}

/** 还在心里的情绪：过期的当场散掉。 */
export function liveFeelings(active: Feeling[], now: number): Feeling[] {
  return active.filter((item) => item.until > now);
}

/** 冲着他的负面情绪此刻的强度：在气头上的人不想主动找他。 */
export const sulking = (active: Feeling[]): number =>
  Math.max(0, ...active.filter((item) => FEELINGS[item.kind].atHim).map((item) => item.intensity));

export function renderFeelings(active: Feeling[], now: number): string[] {
  return active.map((item) => {
    const minutes = Math.max(1, Math.round((now - item.since) / 60_000));
    const left = Math.round((item.until - now) / 60_000);
    const why = item.because ? `（${item.because}）` : '';
    return `你${FEELINGS[item.kind].label}${why}，已经 ${minutes} 分钟了，通常再过 ${left} 分钟左右就散`;
  });
}

/** 表情包提示：情绪激活时顺手点一两个贴切的（按目录标签找），用不用她定。 */
export function stickerHints(
  active: Feeling[],
  catalog: { slug: string; tags: string[] }[],
): string[] {
  const words: Record<FeelingKind, string[]> = {
    pout: ['催回复', '生气', '委屈'],
    angry: ['生气', '气'],
    hurt: ['委屈', '难过', '眼泪'],
    jealous: ['生气', '委屈'],
    shy: ['害羞', '脸红', '偷看'],
    happy: ['开心', '笑', '得意'],
    excited: ['开心', '加油', '得意'],
    down: ['难过', '委屈'],
  };
  const out: string[] = [];
  for (const item of active)
    for (const word of words[item.kind]) {
      const hit = catalog.find((sticker) => sticker.tags.some((tag) => tag.includes(word)));
      if (hit && !out.includes(hit.slug)) out.push(hit.slug);
      if (out.length >= 2) return out;
    }
  return out;
}

/** 她自己此刻的身体：深夜与清晨人本来就困，电量不足时回复自然变短变糙。
 *  这不是对对方状态的判断，是给她自己的一个可以表演"没电"的合法通道
 *  ——回复质量有方差才是人。bedtimeDelayMinutes 是身体今晚的入睡推迟量
 *  （熬夜的夜）：还醒着与"人很困"不打架，身体自己说了算。
 *  talking=false 是独处的拍：没有「回复」可收尾，同样的小时只说身体本身。 */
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
