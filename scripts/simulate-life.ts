import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { LifeEngine } from '../src/life.js';
import { ToolHost } from '../src/tools.js';
import { WorldSim } from '../src/environment/world.js';
import { EmbeddingClient, MemoryIndex } from '../src/memory-vectors.js';
import { computeHeart } from '../src/domain.js';
import { tickSocialWorld } from '../src/social.js';
import type { Model } from '../src/llm.js';

const args = process.argv.slice(2);
const daysIdx = args.indexOf('--days');
const days = Math.max(1, Math.min(60, daysIdx >= 0 ? Number(args[daysIdx + 1]) || 7 : 7));
const keep = args.includes('--keep');

const dir = mkdtempSync(join(tmpdir(), 'little-life-sim-'));
let now = Date.UTC(2026, 3, 6, 0, 30); // 上海时间 2026-04-06 08:30，周一
const store = new Store(join(dir, 'life.sqlite'), () => now, '亚托莉', '夏生');
const world = new WorldSim(store, () => 'Asia/Shanghai', () => now);
const index = new MemoryIndex(store, new EmbeddingClient(() => ({})), () => now);

// 完全离线的本地剧本模型：不访问任何真实模型、微信、贴吧或绘画服务。
let step = 0;
const localModel: Model = {
  async complete(messages, tools) {
    const joined = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : '在吗';
    if (joined.includes('整理这一天')) {
      return {
        text: `【模拟日记】今天上课、吃饭、和他聊了几句话。风从窗缝里进来，比昨天暖和一点。`,
        toolCalls: tools.some((t) => t.function.name === 'remember')
          ? [{ id: `mem-${step++}`, name: 'remember', arguments: JSON.stringify({ fact: `第 ${store.countEvents('user', 0) + 1} 次日常对话里他提到了：${userText.slice(0, 24)}`, kind: 'event', importance: 0.55, tags: ['模拟'] }) }]
          : [],
      };
    }
    if (joined.includes('约定已经到期')) return { text: '约定的这件事我记起来啦，刚刚看了一眼窗外的天。', toolCalls: [] };
    if (userText.includes('考试') && tools.some((t) => t.function.name === 'feel')) {
      return { text: '', toolCalls: [{ id: `feel-${step++}`, name: 'feel', arguments: JSON.stringify({ emotion: 'joy', intensity: 0.7, reason: '他考过了想去的考试' }) }] };
    }
    const replies = [
      '刚刚在下课路上看见晚霞了，想着你要是也在就好了。',
      '嗯，我在呢。今天有点慢吞吞的，但听你说完就精神了一点。',
      '那也很好呀，不用急着把每件事都做完。',
      '我有点困了，不过还想再听你说一句。',
    ];
    return { text: replies[step++ % replies.length]!, toolCalls: [] };
  },
};

const tools = new ToolHost(store, {
  workDir: join(dir, 'artworks'),
  timeZone: () => 'Asia/Shanghai',
  world,
  onMemorySaved: (memory) => index.indexLocal(memory),
  memorySearch: (query, limit) => index.search(query, limit),
}, () => now);
const life = new LifeEngine(store, localModel, tools, {
  timeZone: 'Asia/Shanghai',
  maxTokens: 600,
  maxToolRounds: 2,
  autonomousIntervalMs: 70 * 60_000,
  autonomousEnabled: true,
  wakeTime: '08:00',
  sleepTime: '23:30',
  diaryTime: '23:00',
}, () => now, undefined, world, { memorySearch: (query, limit, at) => index.search(query, limit, at) });

const SAMPLES = ['今天上课听懂了最难的那一章', '我通过考试啦！', '有点累，不太想说话', '晚上吃了热乎乎的汤面', '你在干嘛呢'];
console.log(`开始 ${days} 天离线人生模拟（纯本地临时目录 ${dir}，零外部网络请求）\n`);
console.log('日期        | 对话 | 记忆 | 亲密度 | 主情绪   | 想念  | 赌气  | 社交/独处/日记');

for (let day = 0; day < days; day++) {
  const dayStart = Date.UTC(2026, 3, 6 + day, 0, 0); // 08:00 上海
  now = dayStart + 2 * 3_600_000; // 10:00 第一条
  await life.chat(SAMPLES[day % SAMPLES.length]!, 'web');
  now = dayStart + 6.5 * 3_600_000; // 14:30
  tickSocialWorld(store, now, world.observe(now), 'Asia/Shanghai');
  await life.chat('下午有点走神，看到窗外的云了', 'web');
  now = dayStart + 14.5 * 3_600_000; // 22:30
  await life.chat('准备睡了，晚安', 'web');
  now = dayStart + 15.2 * 3_600_000; // 23:12 触发日记
  tickSocialWorld(store, now, world.observe(now), 'Asia/Shanghai');
  await life.heartbeat();

  const state = store.readState();
  const heart = computeHeart({ events: store.events(120), deliveries: store.deliveries({ limit: 80 }), lastContactAt: state.lastContactAt, closeness: state.closeness, connectionNeed: state.needs.connection, now });
  const socialCount = store.events(200).filter((e) => e.kind === 'social').length;
  const diaries = store.events(200).filter((e) => e.kind === 'diary').length;
  const dateLabel = new Date(dayStart).toISOString().slice(0, 10);
  console.log(`${dateLabel}  | ${String(store.countEvents('user', 0)).padEnd(4)} | ${String(store.memoryCount()).padEnd(4)} | ${state.closeness.toFixed(3)}  | ${state.mood.emotion.padEnd(8)} | ${heart.urge.toFixed(2)}  | ${heart.pout.toFixed(2)}  | 社交 ${socialCount} · 日记 ${diaries}`);
}

await life.stop();
store.close();
if (!keep) rmSync(dir, { recursive: true, force: true });
console.log(`\n模拟结束。临时数据${keep ? `保留在 ${dir}` : '已清理，残留 0'}。`);

