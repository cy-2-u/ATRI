import test from 'node:test';
import assert from 'node:assert/strict';
import {
  feel,
  heart,
  isFeelingKind,
  liveFeelings,
  renderFeelings,
  renderHeart,
  stickerHints,
  sulking,
  WECHAT_QUOTA,
  type Feeling,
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

test('情绪：冲着他的负面互相顶替，别的同时留，最多两种，到点自己散', () => {
  const t0 = 1_000_000;
  let active = feel([], 'angry', 0.9, '他说我烦', t0);
  assert.deepEqual(active, [
    { kind: 'angry', intensity: 0.9, because: '他说我烦', since: t0, until: t0 + 30 * MINUTE },
  ]);
  // 强度夹到 0–1；开心可以和生气并存（不是冲着他的）。
  active = feel(active, 'happy', 2, undefined, t0);
  assert.equal(active[1]!.intensity, 1);
  assert.equal('because' in active[1]!, false);
  // 气着气着转成委屈：顶掉生气，不是叠一层。
  active = feel(active, 'hurt', 0.5, '他没道歉', t0);
  assert.deepEqual(
    active.map((item) => item.kind),
    ['happy', 'hurt'],
  );
  // 第三种进来：最早的让位。
  active = feel(active, 'shy', 0.3, undefined, t0);
  assert.deepEqual(
    active.map((item) => item.kind),
    ['hurt', 'shy'],
  );
  // 同类再宣布 = 还是这一件：刷新强度与缘由、计时重算，不裂成两件。
  active = feel(active, 'shy', 0.6, '被他夸了', t0 + MINUTE);
  assert.deepEqual(
    active.map((item) => item.kind),
    ['hurt', 'shy'],
  );
  assert.equal(active[1]!.intensity, 0.6);
  assert.equal(active[1]!.since, t0 + MINUTE);
  // 在气头上的人不想主动找他；开心不算。
  assert.equal(sulking(active), 0.5);
  assert.equal(sulking([active[1]!]), 0);
  assert.equal(sulking([]), 0);
  // 到点自己散：害羞在 t0+1 被重申刷新过，t0+11 散；委屈四十五分钟。
  assert.deepEqual(
    liveFeelings(active, t0 + 10 * MINUTE).map((item) => item.kind),
    ['hurt', 'shy'],
  );
  assert.deepEqual(
    liveFeelings(active, t0 + 11 * MINUTE).map((item) => item.kind),
    ['hurt'],
  );
  assert.deepEqual(liveFeelings(active, t0 + 46 * MINUTE), []);
  assert.equal(isFeelingKind('pout'), true);
  assert.equal(isFeelingKind('rage'), false);
  assert.equal(isFeelingKind(undefined), false);
  // 回归：低落（不冲着他）连着两拍宣布，心里只留一件——不然她的话里
  // 「你有点低落」会重复渲染两行，各算各的钟。
  const downed = feel(
    feel([], 'down', 0.5, '连着两轮主动都没回音', t0),
    'down',
    0.7,
    '画也提不起劲',
    t0 + 20 * MINUTE,
  );
  assert.equal(downed.length, 1);
  assert.equal(downed[0]!.kind, 'down');
  assert.equal(downed[0]!.intensity, 0.7);
  assert.equal(downed[0]!.since, t0 + 20 * MINUTE);
  assert.equal(downed[0]!.because, '画也提不起劲');
});

test('情绪说给她听：她的原话、已经多久、还要多久；贴切的表情顺手点两个', () => {
  const t0 = 1_000_000;
  const active = feel(feel([], 'pout', 0.7, '被晾了半天', t0), 'happy', 0.5, undefined, t0);
  assert.deepEqual(renderFeelings(active, t0 + 5 * MINUTE), [
    '你在跟他赌气（被晾了半天），已经 5 分钟了，通常再过 35 分钟左右就散',
    '你心情很好，已经 5 分钟了，通常再过 85 分钟左右就散',
  ]);
  assert.deepEqual(renderFeelings([], t0), []);
  const catalog = [
    { slug: 'cry1', tags: ['委屈', '流泪'] },
    { slug: 'smile2', tags: ['开心', '笑'] },
  ];
  assert.deepEqual(stickerHints(active, catalog), ['cry1', 'smile2']);
  const jealous: Feeling[] = feel([], 'jealous', 0.5, undefined, t0);
  assert.deepEqual(stickerHints(jealous, catalog), ['cry1']);
  assert.deepEqual(stickerHints([], catalog), []);
  assert.deepEqual(stickerHints(active, []), [], '目录里没有贴切的就不硬凑');
});
