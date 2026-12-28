import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSpeech } from '../src/life/speech.js';
import {
  calmFeelings,
  feel,
  feltIntensity,
  liveFeelings,
  type MoodEntry,
} from '../src/life/mood.js';

const resolveSticker = (q: string) => {
  if (q.includes('开心') || q === 'happy') return 'happy';
  if (q === 'unknown-slug') return undefined;
  return undefined;
};

test('文本气泡解析：纯自然文本按空行分气泡，不依赖任何 JSON', () => {
  const r = parseSpeech('刚画完一笔。\n\n你吃饭了吗');
  assert.deepEqual(r.bubbles, [
    { type: 'text', text: '刚画完一笔。' },
    { type: 'text', text: '你吃饭了吗' },
  ]);
  assert.equal(r.warnings.length, 0);
});

test('文本气泡解析：行内 [表情：…] 标记转成真实表情气泡并从正文剥除', () => {
  const r = parseSpeech('嘿嘿被夸了 [表情：开心]', resolveSticker);
  assert.deepEqual(r.bubbles, [
    { type: 'text', text: '嘿嘿被夸了' },
    { type: 'sticker', slug: 'happy' },
  ]);
});

test('文本气泡解析：旧 JSON 信封只拆出气泡，不再产生 feel/thoughts 状态副作用', () => {
  const raw = JSON.stringify({
    action: 'speak',
    parts: [
      { type: 'text', text: '我在呢' },
      { type: 'sticker', slug: 'happy' },
    ],
    feel: { kind: 'happy', intensity: 0.7, because: '他夸我好看' },
    thoughts: ['偷偷想的别自动记心事'],
  });
  const r = parseSpeech(raw, resolveSticker);
  assert.deepEqual(r.bubbles, [
    { type: 'text', text: '我在呢' },
    { type: 'sticker', slug: 'happy' },
  ]);
  assert.equal('inner' in r, false);
  assert.equal(r.warnings.length, 1);

  // 纯状态 JSON（没有正文）和半截 JSON 都不能把协议壳发给用户
  const onlyFeel = parseSpeech('{"feel":{"kind":"down"},"thoughts":[{"content":"心事"}]}');
  assert.equal(onlyFeel.bubbles.length, 0);
  assert.ok(onlyFeel.warnings.length >= 1);
});

test('文本气泡解析：半截截断 JSON 只捞完整短句；超过 6 条合并进末条；未知表情不产出空气泡', () => {
  const broken = '{"action":"speak","parts":["第一条话","第二条话"],"broken":"未闭合';
  const rb = parseSpeech(broken);
  assert.deepEqual(rb.bubbles, [
    { type: 'text', text: '第一条话' },
    { type: 'text', text: '第二条话' },
  ]);
  const garbage = parseSpeech('{"action":"speak","parts":["半截话');
  assert.ok(
    garbage.bubbles.every((b) => b.type !== 'text' || !(b.text ?? '').includes('{"action')),
  );

  const many = Array.from({ length: 12 }, (_, i) => `第${i + 1}句`).join('\n\n');
  const rm = parseSpeech(many);
  assert.ok(rm.bubbles.length >= 5 && rm.bubbles.length <= 6);
  const last = rm.bubbles[rm.bubbles.length - 1];
  assert.ok(last?.type === 'text' && last.text?.includes('第12句'));

  const ru = parseSpeech('在吗', () => undefined);
  assert.deepEqual(ru.bubbles, [{ type: 'text', text: '在吗' }]);
});

test('情绪动力学：任何时刻只有一股主情绪；淡淡开心只冲淡低落而不是并列', () => {
  const t0 = 1_000_000;
  let active: MoodEntry[] = feel([], 'down', 0.9, '画改不动', t0);
  assert.equal(active.length, 1);
  // 40 分钟后淡淡开心（强度 0.3），低落强度约 0.9 * 0.5^(40/42) ≈ 0.47
  const t1 = t0 + 40 * 60_000;
  active = feel(active, 'happy', 0.3, '他夸了一句', t1);
  assert.equal(active.length, 1);
  assert.equal(active[0]?.kind, 'down');
  // 冲淡后 intensity 基准落库：真实强度比冲淡前明显下降
  assert.ok(feltIntensity(active[0]!, t1) < 0.47 * 0.9);

  // 强烈开心压过残余低落：直接换主情绪，仍只有一条
  active = feel(active, 'excited', 0.85, '他又认真夸了两遍', t1 + 60_000);
  assert.equal(active.length, 1);
  assert.equal(active[0]?.kind, 'excited');
});

test('情绪动力学：半衰期真实衰减、过硬期限消散、calmFeelings 只平息负面保留正面', () => {
  const t0 = 1_000_000;
  const m = feel([], 'angry', 0.8, undefined, t0)[0]!;
  assert.ok(Math.abs(feltIntensity(m, t0 + 12 * 60_000) - 0.4) < 1e-6);
  assert.equal(liveFeelings([m], t0 + 50 * 60_000).length, 0); // 过 until

  const t1 = t0 + 10 * 60_000;
  const mixed: MoodEntry[] = [
    { kind: 'pout', intensity: 0.9, since: t1, until: t1 + 60 * 60_000 },
    { kind: 'shy', intensity: 0.7, since: t1, until: t1 + 30 * 60_000 },
  ];
  // 兼容旧库两条遗留：liveFeelings 只挑最占上风一条；calmFeelings 过滤后 happy/shy 类保留
  assert.equal(liveFeelings(mixed, t1).length, 1);
  const calmed = calmFeelings([m], t0 + 5 * 60_000);
  assert.equal(calmed.length, 0);
});

test('表情解析：行内标记留在原句位置、同回复最多 1 个表情、解析不到的词剥掉不产毒丸', () => {
  const r = parseSpeech(
    '哼，你又不理我 [表情：委屈] 我现在不想说话。\n\n算了还是理你一下吧 [表情：抱抱]',
    (q) => (q === '委屈' ? 'cat002' : q === '抱抱' ? 'cat043' : undefined),
  );
  assert.deepEqual(r.bubbles, [
    { type: 'text', text: '哼，你又不理我' },
    { type: 'sticker', slug: 'cat002' },
    { type: 'text', text: '我现在不想说话。' },
    { type: 'text', text: '算了还是理你一下吧' },
  ]);
  const unknown = parseSpeech('哈喽 [表情：根本不存在的代号xyz] 在干嘛', () => undefined);
  assert.deepEqual(unknown.bubbles, [{ type: 'text', text: '哈喽 在干嘛' }]);
  // 未提供 resolve 回调时也不放行幻觉 slug 或旧的裸 slug
  const noResolver = parseSpeech(JSON.stringify({ parts: [{ type: 'sticker', slug: 'cat999' }] }));
  assert.equal(noResolver.bubbles.length, 0);
});
