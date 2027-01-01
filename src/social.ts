import type { Store } from './store.js';
import { compact } from './domain.js';
import type { WorldSnapshot } from './environment/world.js';

interface SocialState {
  lastAt: number;
  lastDay: string;
  dayCount: number;
  answeredEventIds: number[];
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const OPENERS: Record<string, string[]> = {
  mika: [
    '欸你看窗外没有，刚刚云裂开一条缝，光正好落在楼顶上。',
    '我煮了热可可，多倒了一杯放你桌上了，不喝一会儿就凉了。',
    '刚刚在楼下看见一只三花猫蹲在花坛上，表情特别像在说人坏话。',
    '晚上的选修笔记借我抄两行吗，下午那节课我走神了……',
    '绿萝好像又冒了一小片新叶，我拍了张糊糊的照片，回头给你看。',
  ],
  yan: [
    '今天那道作业题我换了个思路，回头讲给你听，比老师板书的短一半。',
    '食堂新窗口的队伍排到了门口，听我的，十一点五十之前去不用排。',
    '刚看到一本旧书里的句子挺有意思，夹着书签放桌角了，你有空可以翻。',
    '实验数据第三组好像偏了一点，我打算下课再测一遍，你要不要一起？',
  ],
  home: [
    '晚风把窗帘吹得鼓起来了，站在窗边发了五分钟呆，今天总算慢下来了。',
    '把桌上堆了几天的便签纸收拾了一下，发现还有一件答应自己的事没做完。',
    '烧了一小壶水，泡茶的时候看着热气往上冒，脑子反而清醒了一点。',
    '阳台的花盆土有点干了，浇完水顺手把叶子上的灰也擦了。',
  ],
};

const REPLIES: Record<string, (topic: string) => string> = {
  mika: (topic) => `看到你说的「${topic}」，我在旁边猛点头！回头给我也讲讲细节。`,
  yan: (topic) => `关于「${topic}」——听起来不像坏事。不过具体怎么样，还得你自己说了算。`,
  home: (topic) => `（把「${topic}」这件事悄悄记在了心里，没有说给外面听。）`,
};

function localDay(now: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function localHour(now: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  return Number(parts.find((part) => part.type === 'hour')?.value ?? 12);
}

/**
 * 模拟世界里身边的人日常动静：零额外模型开销，确定性种子可复现。
 * 所有产出写入 social 事件并在提示词里明确标注为模拟生活，不冒充真实外部消息。
 */
export function tickSocialWorld(
  store: Store,
  now: number,
  snapshot: Pick<WorldSnapshot, 'npcs' | 'term' | 'place'>,
  timeZone = 'Asia/Shanghai',
): number {
  const day = localDay(now, timeZone);
  const state = store.setting<SocialState>('life:socialState', { lastAt: 0, lastDay: day, dayCount: 0, answeredEventIds: [] });
  if (state.lastDay !== day) { state.lastDay = day; state.dayCount = 0; state.answeredEventIds = []; }
  const hour = localHour(now, timeZone);
  if (hour < 7 || hour >= 23 || state.dayCount >= 6) return 0;

  let produced = 0;
  // 1. 如果她最近两小时内写过独处心事，身边熟悉的室友/同学可能会顺口接一句（同一心事只接一次）。
  const recentThoughts = store.events(30).filter((event) => event.kind === 'thought' && now - event.createdAt < 2 * 3_600_000);
  const open = recentThoughts.find((event) => !state.answeredEventIds.includes(event.id));
  if (open && now - state.lastAt >= 25 * 60_000) {
    const seed = hashSeed(`${open.id}:${day}`);
    if (seed % 100 < 34 && snapshot.npcs.length) {
      const npc = snapshot.npcs[seed % snapshot.npcs.length]!;
      const reply = (REPLIES[npc.id] ?? REPLIES.home)!;
      store.appendEvent('social', `${npc.name}（模拟${npc.role}）回应了你的日常：${reply(compact(open.content, 24))}`, now);
      state.answeredEventIds.push(open.id);
      state.lastAt = now;
      state.dayCount++;
      produced++;
    } else {
      state.answeredEventIds.push(open.id);
    }
  }

  // 2. 距离上次身边动静超过 4 小时，按世界时段冒出一条日常小事（不算模型调用）。
  if (now - state.lastAt >= 4 * 3_600_000) {
    const pool = snapshot.place === '家' || hour < 9 || hour >= 20 ? OPENERS.home! : (OPENERS[snapshot.npcs[hashSeed(day) % Math.max(1, snapshot.npcs.length)]?.id ?? 'mika'] ?? OPENERS.mika!);
    const line = pool[hashSeed(`${day}:${Math.floor(now / (4 * 3_600_000))}`) % pool.length]!;
    const speaker = snapshot.place === '家' || hour < 9 || hour >= 20
      ? '家里/独处的时刻'
      : snapshot.npcs.length ? `${snapshot.npcs[hashSeed(line) % snapshot.npcs.length]!.name}（模拟同学/室友）` : '模拟校园日常';
    store.appendEvent('social', `${speaker}：${line}`, now);
    state.lastAt = now;
    state.dayCount++;
    produced++;
  }
  state.answeredEventIds = state.answeredEventIds.slice(-30);
  store.setSetting('life:socialState', state);
  return produced;
}
