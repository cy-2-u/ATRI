import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calmFeelings,
  feel,
  feltIntensity,
  heart,
  isFeelingKind,
  liveFeelings,
  renderFeelings,
  renderHeart,
  stickerHints,
  sulking,
  WECHAT_QUOTA,
  type HeartFacts,
} from '../src/domain/heart.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const base: HeartFacts = {
  now: 0,
  closeness: 0.6,
  lastReceivedAt: 0,
  outreach: { turns: 0, bubbles: 0 },
  unansweredBefore: 0,
  left: WECHAT_QUOTA,
  sulking: 0,
};
const near = (value: number, expected: number, tolerance = 0.005): boolean =>
  Math.abs(value - expected) < tolerance;

test('心思按账面算：刚聊完是满足的，安静越久越想他', () => {
  const fresh = heart(base);
  assert.equal(fresh.pout, 0);
  assert.ok(near(fresh.urge, 0.72 * 0.45), '想念从他上一句起算：刚说完只有底噪');
  assert.deepEqual(renderHeart(fresh, base), [], '没什么可报的就不啰嗦');
  // 安静五小时：有点想他；二十小时：手痒。
  const afternoon = heart({ ...base, now: 5 * HOUR });
  assert.ok(near(afternoon.urge, 0.72 * (0.45 + 0.55 * 0.25)));
  assert.deepEqual(renderHeart(afternoon, { ...base, now: 5 * HOUR }), ['有点想他']);
  const evening = heart({ ...base, now: 20 * HOUR });
  assert.ok(evening.urge >= 0.66);
  assert.deepEqual(renderHeart(evening, { ...base, now: 20 * HOUR }), [
    '很想他，手痒想给他发点什么',
  ]);
  // 还没聊过天：不赌气，有点好奇。
  const stranger: HeartFacts = { ...base, lastReceivedAt: undefined };
  assert.equal(heart(stranger).pout, 0);
  assert.deepEqual(renderHeart(heart(stranger), stranger), ['有点想他']);
});

test('连着主动说话没人接：冲动一条条磨掉，赌气一轮轮涨上来', () => {
  const growth = 0.22 + 0.3 * 0.6;
  const one = heart({ ...base, outreach: { turns: 1, bubbles: 1 }, now: HOUR });
  assert.equal(one.pout, 0, '第一轮没人接很正常');
  assert.ok(near(one.urge, 0.72 * (0.45 + 0.55 * 0.05) * (1 - 0.35)), '刚说过一句：冲动磨掉一截');
  assert.deepEqual(renderHeart(one, { ...base, outreach: { turns: 1, bubbles: 1 }, now: HOUR }), [
    '刚跟他说过一句，他还没回',
  ]);
  const two = heart({ ...base, outreach: { turns: 2, bubbles: 2 }, now: HOUR });
  assert.ok(near(two.pout, growth));
  assert.deepEqual(renderHeart(two, { ...base, outreach: { turns: 2, bubbles: 2 }, now: HOUR }), [
    '连着 2 轮他没回，有点没劲了，不太想再先开口',
  ]);
  const five = heart({ ...base, outreach: { turns: 5, bubbles: 5 }, now: HOUR });
  assert.equal(five.pout, 1);
  assert.equal(five.urge, 0, '上头的人手不痒');
  assert.deepEqual(renderHeart(five, { ...base, outreach: { turns: 5, bubbles: 5 }, now: HOUR }), [
    '已经连着主动说了 5 轮他一句没回：有点上头，不想再先开口了',
  ]);
});

test('他回了：赌气留个尾巴再散，冲动回来；气头上的情绪也压着冲动', () => {
  // 连着三轮没人接之后他开口了：那一口气 25 分钟散一半多。
  const replied: HeartFacts = {
    ...base,
    unansweredBefore: 3,
    lastReceivedAt: 0,
    now: 10 * MINUTE,
  };
  const soon = heart(replied);
  assert.ok(near(soon.pout, (0.22 + 0.3 * 0.6) * 2 * Math.exp(-0.4), 0.01));
  assert.deepEqual(renderHeart(soon, replied), ['刚才憋着的那口气还没全散，嘴上想再端一会儿']);
  const later = heart({ ...replied, now: 2 * HOUR });
  assert.ok(later.pout < 0.05);
  // 在气头上（模型宣布的情绪）：赌气叠上去，不想先开口。
  const fuming = heart({ ...base, sulking: 0.8, now: HOUR });
  assert.ok(near(fuming.pout, 0.8));
  assert.deepEqual(renderHeart(fuming, { ...base, sulking: 0.8, now: HOUR }), [
    '刚才憋着的那口气还没全散，嘴上想再端一会儿',
  ]);
  // 赌气不等于不许说：墙开着就是开着。
  assert.equal(fuming.left, WECHAT_QUOTA);
});

test('平台的墙只是事实：额度用光她知道，墙不替她做决定', () => {
  const shut = heart({ ...base, left: 0, now: 20 * HOUR });
  assert.equal(shut.left, 0);
  assert.deepEqual(renderHeart(shut, { ...base, left: 0, now: 20 * HOUR }), [
    '他没开口，你这边发什么他都收不到',
    '很想他，手痒想给他发点什么',
  ]);
  assert.equal(heart({ ...base, left: -3 }).left, 0);
  // 睡着的时间不算等待：想念从醒来那一刻起算。
  const morning: HeartFacts = { ...base, lastReceivedAt: 0, awakeAt: 9 * HOUR, now: 10 * HOUR };
  assert.ok(heart(morning).urge < 0.4, '醒来一小时：还没到想他的份上');
});

test('情绪：主情绪唯一，淡淡开心只冲淡低落、够强的开心才顶替且带余韵', () => {
  const t0 = 1_000_000;
  // 线上的反例：低落 0.8，被他夸了两遍开心 0.5——不能再变成两个相反情绪并排挂着。
  let active = feel([], 'down', 0.8, '五个多钟头没回，画也改不动了', t0);
  active = feel(active, 'happy', 0.5, '夸了两遍好看', t0 + 10 * MINUTE);
  assert.equal(active.length, 1);
  assert.equal(active[0]!.kind, 'down', '淡淡开心不足以压过余怒/低落时仍低落为主');
  // 数值真的被削了，不是只在 because 里嘴上说「散了一半」。
  assert.ok(
    feltIntensity(active[0]!, t0 + 10 * MINUTE) < 0.5 &&
      feltIntensity(active[0]!, t0 + 10 * MINUTE) > 0.35,
    `开心应真实冲淡低落（淡了近半但还在），当前强度 ${feltIntensity(active[0]!, t0 + 10 * MINUTE)}`,
  );
  assert.equal(
    active[0]!.because,
    '五个多钟头没回，画也改不动了',
    '被冲淡时不沿用新情绪的不实描述',
  );

  // 强度够大的开心压过来：换成开心为主，但旧低落拽掉一截（开心打折扣）。
  const cheered = feel(active, 'happy', 0.95, '他认真哄了我', t0 + 31 * MINUTE);
  assert.equal(cheered.length, 1);
  assert.equal(cheered[0]!.kind, 'happy');
  assert.ok(
    cheered[0]!.intensity < 0.95 && cheered[0]!.intensity > 0.5,
    '刚缓过来的人开心是打折的',
  );
  assert.equal(cheered[0]!.because, '他认真哄了我');
  assert.ok(sulking(cheered, t0 + 31 * MINUTE) === 0, '开心不再触发在气头上');

  // 冲着他的负面同族转化：赌气/委屈互相顶替，还是一股劲。
  const pout = feel(
    feel([], 'pout', 0.7, '被晾了半天', t0),
    'hurt',
    0.5,
    '他没道歉',
    t0 + 2 * MINUTE,
  );
  assert.equal(pout.length, 1);
  assert.equal(pout[0]!.kind, 'hurt');
  assert.ok(pout[0]!.intensity >= 0.5, '同族转化保留残余劲');
  assert.equal(sulking(pout, t0 + 2 * MINUTE) > 0.3, true);
  assert.equal(sulking(pout, t0 + 90 * MINUTE), 0, '气劲随时间消退，sulking 用实时强度而非初始值');

  // 强度夹到 0–1，旧库遗留两条时也只按此刻强度留一条。
  const legacy = liveFeelings(
    [
      { kind: 'down', intensity: 0.9, since: t0, until: t0 + 120 * MINUTE },
      { kind: 'happy', intensity: 0.4, since: t0, until: t0 + 90 * MINUTE },
    ],
    t0 + MINUTE,
  );
  assert.deepEqual(
    legacy.map((item) => item.kind),
    ['down'],
  );
  assert.equal(isFeelingKind('pout'), true);
  assert.equal(isFeelingKind('rage'), false);
  assert.equal(isFeelingKind(undefined), false);
});

test('情绪连续半衰期衰减：进度条真的在变淡，淡到阈值自然散，硬期限兜底', () => {
  const t0 = 1_000_000;
  let active = feel([], 'down', 0.7, '画也提不起劲', t0);
  const at20 = feltIntensity(active[0]!, t0 + 20 * MINUTE);
  assert.ok(at20 < 0.7 && at20 > 0.35, `20 分钟后应介于原强度与一半之间：${at20}`);
  // 同类再宣布：在余波上叠加而不是重置回满格。
  active = feel(active, 'down', 0.4, '还是画不动', t0 + 20 * MINUTE);
  assert.equal(active.length, 1);
  assert.equal(active[0]!.since, t0 + 20 * MINUTE);
  assert.equal(active[0]!.because, '还是画不动');
  // 害羞半衰期 4 分钟：淡到察觉不到自然消散（远早于 14 分钟硬期限）。
  const shy = feel([], 'shy', 0.5, undefined, t0);
  assert.equal(liveFeelings(shy, t0 + 5 * MINUTE).length, 1);
  assert.equal(liveFeelings(shy, t0 + 8 * MINUTE).length, 0);
  // 给模型看的描述报当前档位，不报一个静态不变的死期。
  const lines = renderFeelings(active, t0 + 40 * MINUTE);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /强度随时间自己往下走/);
  assert.doesNotMatch(lines[0]!, /再过 \d+ 分钟.*就散/);
});

test('哄好了：calm 只平息负面、保留开心，且可同拍叠加新情绪', () => {
  const t0 = 1_000_000;
  const down = feel([], 'down', 0.8, '被晾了半天', t0);
  assert.deepEqual(calmFeelings(down, t0 + 10 * MINUTE), []);
  const happy = feel([], 'happy', 0.7, '他夸我了', t0 + 5 * MINUTE);
  assert.equal(calmFeelings(happy, t0 + 10 * MINUTE).length, 1);
  assert.deepEqual(renderFeelings([], t0), []);
  const catalog = [
    { slug: 'cry1', tags: ['委屈', '流泪'] },
    { slug: 'smile2', tags: ['开心', '笑'] },
  ];
  assert.deepEqual(stickerHints(happy, catalog), ['smile2']);
  assert.deepEqual(stickerHints([], catalog), []);
  assert.deepEqual(stickerHints(happy, []), [], '目录里没有贴切的就不硬凑');
});
