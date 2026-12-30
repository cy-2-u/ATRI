import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  feel,
  memorySalience,
  memoryId,
  projectState,
  scoreMemory,
  type Memory,
} from '../src/domain.js';

const DAY = 86_400_000;

test('心情随时间衰减，内在需求会缓慢积累且同一时刻不重复增长', () => {
  const start = Date.UTC(2026, 0, 1);
  const angry = feel(createInitialState(start), 'angry', 0.8, '被误解', start);
  const later = projectState(angry, start + 4 * 3_600_000);
  assert.ok(Math.abs(later.mood.intensity - 0.4) < 1e-9);
  assert.ok(later.needs.connection > angry.needs.connection);
  assert.deepEqual(projectState(later, start + 4 * 3_600_000), later);
});

test('重要且反复回想的记忆保留更久；忘掉的记忆不会再参与召回', () => {
  const now = Date.UTC(2026, 6, 1);
  const base: Memory = {
    id: memoryId(),
    body: '你喜欢下雨天听旧爵士唱片',
    kind: 'preference',
    tags: ['下雨天', '音乐'],
    importance: 0.25,
    createdAt: now - 100 * DAY,
    lastRecalledAt: null,
    recallCount: 0,
    forgottenAt: null,
  };
  const repeated: Memory = {
    ...base,
    id: memoryId(),
    importance: 0.9,
    lastRecalledAt: now - 2 * DAY,
    recallCount: 8,
  };
  assert.ok(memorySalience(repeated, now) > memorySalience(base, now));
  assert.ok(scoreMemory(repeated, '雨天 爵士', now) > 0);
  assert.equal(scoreMemory(repeated, '火星天气', now), 0);
  assert.equal(memorySalience({ ...repeated, forgottenAt: now }, now), 0);
});
