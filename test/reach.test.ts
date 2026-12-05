import test from 'node:test';
import assert from 'node:assert/strict';
import { reach, WECHAT_QUOTA, type ReachFacts } from '../src/domain/reach.js';

const base: ReachFacts = {
  now: 0,
  minuteOfDay: 14 * 60, // 下午两点，他醒着
  lastReceivedAt: -3_600_000,
  bubbles: 0,
  turns: 0,
  rejected: false,
  sms: false,
  pendingReply: false,
  replyQueued: false,
  due: [],
};

test('门 = 他给的回复额度：十条用完即关，被拒过也算关', () => {
  assert.equal(WECHAT_QUOTA, 10);
  const last = reach({ ...base, bubbles: 10 });
  assert.equal(last.door, 'closed');
  assert.equal(last.left, 0);
  assert.equal(last.maySpeak, false);
  assert.equal(reach({ ...base, rejected: true }).door, 'closed');
});

test('额度剩一条也能说一句：平台自己的十条就是墙，墙内不另设闸', () => {
  // 此前自加了一道「剩六条才开口」：比平台更严，她的主动被自己人拦下。
  const one = reach({ ...base, bubbles: 9 });
  assert.equal(one.door, 'open');
  assert.equal(one.maySpeak, true);
  assert.match(one.note, /只剩 1 条/);
  assert.equal(reach({ ...base, bubbles: 4 }).maySpeak, true);
  assert.doesNotMatch(reach({ ...base, bubbles: 4 }).note, /只剩/);
});

test('他不回，她最多单方面说四轮', () => {
  assert.equal(reach({ ...base, turns: 3 }).maySpeak, true);
  const fifth = reach({ ...base, turns: 4 });
  assert.equal(fifth.maySpeak, false);
  assert.match(fifth.note, /4 轮没回/);
});

test('深夜不出声，正事除外；睡前的零点后照常说', () => {
  // 她一点才睡：零点半给恋人发一句「还不睡」是常事，不算吵他。
  assert.equal(reach({ ...base, minuteOfDay: 30 }).maySpeak, true);
  const night = { ...base, minuteOfDay: 5 * 60 };
  assert.equal(reach(night).maySpeak, false);
  assert.match(reach(night).note, /深夜/);
  assert.equal(reach({ ...night, due: ['到点的约定：提醒他背单词'] }).maySpeak, true);
});

test('正事只看门：门开着就够说，门关着就只剩短信', () => {
  const due = ['到点的约定：提醒他吃药'];
  // 只剩一条额度、已是深夜：正事照样开口。
  assert.equal(reach({ ...base, bubbles: 9, minuteOfDay: 5 * 60, due }).maySpeak, true);
  assert.equal(reach({ ...base, pendingReply: true, bubbles: 9 }).maySpeak, true);
  // 门关着：正事也发不出去，有短信才提短信。
  const closed = reach({ ...base, rejected: true, due, sms: true });
  assert.equal(closed.maySpeak, false);
  assert.equal(closed.urgent, true);
  assert.match(closed.note, /短信/);
  assert.doesNotMatch(reach({ ...base, rejected: true }).note, /短信/);
});

test('他的话没回、但回话已排上：下一轮就是它，这一拍不另起话头', () => {
  // 睡前留言被折到醒来后，醒来首拍的 beat 先跑——它要是先回一句，
  // 几分钟后的 chat 再回一句，同一条消息回两遍。
  const queued = reach({ ...base, pendingReply: true, replyQueued: true });
  assert.equal(queued.maySpeak, false);
  assert.equal(queued.urgent, false);
  assert.match(queued.note, /回话马上就到/);
  // chat 轮没能回上（没排回话）：这一拍接住。
  assert.equal(reach({ ...base, pendingReply: true }).urgent, true);
});
