import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beatDelay,
  evolveSelf,
  initialSelf,
  motives,
  projectMemory,
  projectSelf,
  rehearseMemory,
  type MemoryStrength,
  type SelfState,
} from '../src/domain/state.js';

const hour = 3_600_000;

test('她在做的事与惦记的事：变了才记时刻，重复报同一件不动；旧账里的死字段读出来就被拾掉', () => {
  const now = 100 * hour;
  const first = evolveSelf(initialSelf(now), now + hour, { kind: 'activity', value: '整理笔记' });
  assert.equal(first.activity, '整理笔记');
  assert.equal(first.activitySince, now + hour);
  assert.deepEqual(
    evolveSelf(first, now + 2 * hour, { kind: 'activity', value: '整理笔记' }),
    first,
    '同一件事原样不动',
  );
  const wished = evolveSelf(first, now + 2 * hour, { kind: 'pursuit', value: '把新家画完' });
  assert.equal(wished.pursuitSince, now + 2 * hour);
  assert.equal(wished.activity, '整理笔记', '换心愿不动手头的事');
  // 旧库里的账带着早已摘掉的「社交电量」「表达欲」等字段：读出来即清，不再跟着走。
  const stale = { ...first, social: 1, expression: 0.2, integratedAt: now } as SelfState;
  const cleaned = projectSelf(stale);
  assert.equal('social' in cleaned, false);
  assert.equal('expression' in cleaned, false);
  assert.equal('integratedAt' in cleaned, false);
  assert.equal(cleaned.activity, '整理笔记');
});

test('单方面表达不重置想念，确实收到回复才重置', () => {
  const received = evolveSelf(initialSelf(hour), hour, { kind: 'received' });
  const before = motives(received, 11 * hour).longing;
  const sent = evolveSelf(received, 11 * hour, { kind: 'delivered' });
  assert.equal(motives(sent, 11 * hour).longing, before);
  assert.equal(sent.lastReceivedAt, hour);
  const answered = evolveSelf(sent, 11 * hour, { kind: 'received' });
  assert.equal(motives(answered, 11 * hour).longing, 0);
});

test('回想巩固残存记忆，不恢复已经遗失的细节', () => {
  const memory: MemoryStrength = {
    detail: 1,
    importance: 0.6,
    emotion: 0.2,
    consolidation: 0,
    createdAt: hour,
    evaluatedAt: hour,
    lastRehearsedAt: 0,
  };
  const now = hour + 30 * 24 * hour;
  const faded = projectMemory(memory, now);
  assert.ok(faded.detail < 0.1);
  // 被后来的事盖着（翻日记时）淡得更快；记忆本身从不带搅扰。
  assert.ok(projectMemory(memory, now, 0.1).detail < faded.detail);
  const rehearsed = rehearseMemory(memory, now);
  assert.equal(rehearsed.detail, faded.detail);
  assert.ok(rehearsed.consolidation > faded.consolidation);
  const again = rehearseMemory(rehearsed, now + hour);
  assert.equal(again.consolidation, rehearsed.consolidation);
  assert.ok(again.detail <= rehearsed.detail);
});

test('警觉窗只在他说话而她未接时生效，接完即回正常节拍', () => {
  const now = 100 * hour;
  // 他刚开口、她还没接：短拍警觉（≤5 分钟，抖动后仍在 15 分钟窗内）。
  const waiting = { ...initialSelf(now), lastReceivedAt: now - 60_000, lastDeliveredAt: 0 };
  const alerted = beatDelay(waiting, now, 0.5, 0);
  const normal = beatDelay({ ...initialSelf(now) }, now, 0.5, 0);
  assert.ok(alerted < normal, '未接住时应当比正常节拍更密');
  assert.ok(alerted <= 5 * 60_000 * 1.25 + 60_000, '警觉拍不超过 5 分钟档');
  // 她已经接住（送达晚于收到）：即使收到的消息还在 15 分钟内，也不再警觉。
  const answered = {
    ...initialSelf(now),
    lastReceivedAt: now - 60_000,
    lastDeliveredAt: now - 30_000,
  };
  assert.ok(beatDelay(answered, now, 0.5, 0) >= normal);
});

test('刚主动开过口还没等到回应时收敛，防止连发轰炸', () => {
  const now = 100 * hour;
  // 他两小时前说过话，她三十秒前主动回了——此刻该收敛，不是更急。
  const calm = {
    ...initialSelf(now),
    lastReceivedAt: now - 2 * hour,
    lastDeliveredAt: now - 30_000,
  };
  const baseline = beatDelay({ ...initialSelf(now) }, now, 0.5, 0);
  const delayed = beatDelay(calm, now, 0.5, 0);
  assert.ok(delayed > baseline, '主动后未获回应应当收敛');
  // 等满两小时后收敛解除。
  const settled = beatDelay(calm, now + 3 * hour, 0.5, 0);
  assert.ok(Math.abs(settled - baseline) < 1e-9);
});

test('睡眠不是无聊：无聊与想念从今天醒来那一刻起算', () => {
  // 睡前 23:00 他说了最后一句，她一觉睡到次日 07:00。
  const slept = evolveSelf(initialSelf(0), 23 * hour, { kind: 'received' });
  const now = 29 * hour;
  // 不给醒来点：六个小时被算成「六个小时没人刺激」→ 闲得发慌、刚好够「有点想他」（6h/20h = 0.3）。
  assert.equal(motives(slept, now).boredom, 1);
  assert.ok(motives(slept, now).longing >= 0.3);
  // 给了醒来点：刚醒的人精神是满的。
  assert.equal(motives(slept, now, now).boredom, 0);
  assert.equal(motives(slept, now, now).longing, 0);
  // 醒来三小时后才开始闲（3h/4h = 0.75）。
  assert.ok(Math.abs(motives(slept, now + 3 * hour, now).boredom - 0.75) < 1e-9);
  // 节拍同样吃醒来点：醒来首拍不该因「无聊满格」被压到最密。
  const dense = beatDelay(slept, now, 0.5, 0);
  const fresh = beatDelay(slept, now, 0.5, 0, now);
  assert.ok(fresh > dense, '醒来首拍的节拍不该被睡眠时长压密');
});
