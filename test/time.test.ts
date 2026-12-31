import test from 'node:test';
import assert from 'node:assert/strict';
import { localDateTime, nextRepeatedTime } from '../src/time.js';
import { createInitialState, projectState } from '../src/domain.js';

test('提醒严格按页面时区解析，非法日期不被自动滚到下月', () => {
  assert.equal(localDateTime('2026-01-02T09:30', 'Asia/Shanghai'), Date.UTC(2026, 0, 2, 1, 30));
  assert.throws(() => localDateTime('2026-02-30T09:30', 'Asia/Shanghai'), /不存在/);
  assert.throws(() => localDateTime('2026-01-02 09:30', 'Asia/Shanghai'), /YYYY-MM-DD/);
  assert.throws(() => localDateTime('2026-03-08T02:30', 'America/New_York'), /不存在/);
});

test('周期提醒按本地日、周、月推进，不直接加固定毫秒', () => {
  const due = localDateTime('2026-01-31T09:00', 'Asia/Shanghai');
  assert.equal(nextRepeatedTime(due, 'daily', 'Asia/Shanghai'), localDateTime('2026-02-01T09:00', 'Asia/Shanghai'));
  assert.equal(nextRepeatedTime(due, 'weekly', 'Asia/Shanghai'), localDateTime('2026-02-07T09:00', 'Asia/Shanghai'));
  assert.equal(nextRepeatedTime(due, 'monthly', 'Asia/Shanghai'), localDateTime('2026-02-28T09:00', 'Asia/Shanghai'));
});

test('休息需求使用配置作息，跨午夜与全天清醒都不写死八小时', () => {
  const start = Date.UTC(2026, 0, 1, 12);
  const state = createInitialState(start);
  const end = start + 5 * 86_400_000;
  const normal = projectState(state, end, 'Asia/Shanghai');
  const shortSleep = projectState(state, end, 'Asia/Shanghai', { wakeTime: '08:00', sleepTime: '23:00' });
  const awake = projectState(state, end, 'Asia/Shanghai', { wakeTime: '08:00', sleepTime: '08:00' });
  assert.ok(shortSleep.needs.rest < normal.needs.rest, JSON.stringify({ normal: normal.needs.rest, shortSleep: shortSleep.needs.rest, awake: awake.needs.rest }));
  assert.ok(awake.needs.rest > shortSleep.needs.rest);
});
