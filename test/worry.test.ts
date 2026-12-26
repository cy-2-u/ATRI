import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal, nextOccurrence, type Recurrence } from '../src/storage/journal.js';

const DAY = 86_400_000;

test('nextDue 是最近一个还没提的有日子的心事：改期和了结后重算', () => {
  const journal = new Journal(':memory:', () => 1000);
  try {
    journal.worry('peer', null, { content: '第二件', dueAt: 3000 });
    assert.equal(journal.nextDue('peer'), 3000);
    journal.worry('peer', null, { content: '第一件', dueAt: 2000 });
    assert.equal(journal.nextDue('peer'), 2000);
    // 同一件事改期：改在同一条上，不攒第二条。
    const first = journal.worry('peer', null, { content: '第一件', dueAt: 5000 });
    journal.worry('peer', null, { content: '第一件', dueAt: 5000 });
    assert.equal(
      journal.events('peer').filter((event) => event.kind === 'muse').length,
      2,
      '改期不是新惦记',
    );
    assert.equal(journal.nextDue('peer'), 3000);
    journal.settle('peer', [journal.worries('peer').find((item) => item.content === '第二件')!.id]);
    assert.equal(journal.nextDue('peer'), 5000);
    // 说出口的就不再拉拍。
    journal.settle('peer', [first]);
    assert.equal(journal.nextDue('peer'), undefined);
  } finally {
    journal.close();
  }
});

test('逾期未提的约定立即拉拍一次叫醒；叫过之后推进水位不反复拉拍；超 2 小时宽限挂材料', () => {
  let now = 1000;
  const journal = new Journal(':memory:', () => now);
  try {
    const stale = journal.worry('peer', null, { content: '过期的提醒', dueAt: 500 });
    assert.equal(journal.nextDue('peer'), now, '刚过期且尚未叫过她：立即拉拍');
    journal.markWorryWakeChecked('peer', now);
    assert.equal(journal.nextDue('peer'), undefined, '叫过她一次后推进水位，不每分钟空拉');
    now = 2 * 3_600_000 + 5000;
    journal.worry('peer', null, { content: '早已过点的旧事', dueAt: 600 });
    assert.equal(journal.nextDue('peer'), undefined, '超过 2 小时宽限的旧约定不再强拉拍');
    assert.ok(journal.worries('peer').some((item) => item.id === stale));
  } finally {
    journal.close();
  }
});

test('换皮克隆的约定自动合并成一条；开口说出的话命中到期约定即自动了结/续期', () => {
  let now = Date.parse('2026-12-26T19:00:00+08:00');
  const journal = new Journal(':memory:', () => now);
  try {
    const due = Date.parse('2026-12-26T20:30:00+08:00');
    const first = journal.worry('peer', null, {
      content: '提醒他八点半去吃饭',
      dueAt: due,
      recurring: 'day',
    });
    // 换种说法、同一到期时刻再写十次：全部合并成同一条。
    for (const text of ['提醒他晚上八点半吃饭', '八点半提醒他去吃饭', '答应他八点半喊他吃饭'])
      assert.equal(journal.worry('peer', null, { content: text, dueAt: due }), first);
    assert.equal(journal.worries('peer').length, 1, '材料里只挂一条约定，不堆克隆');
    // 到点后她开口说了这句话：开口即履约，周期约定自动滚到明天。
    now = due + 2 * 60_000;
    const settled = journal.settleMentioned('peer', ['宝，八点半啦，快去吃饭！']);
    assert.deepEqual(settled, [first]);
    const renewed = journal.worries('peer')[0]!;
    assert.equal(renewed.dueAt, due + 24 * 3600 * 1000, '周期约定自动滚到明天同一时刻');
    assert.equal(renewed.recurring, 'day');
    // 普通约定说出口后直接退场，不再浮回来念叨。
    const once = journal.worry('peer', null, { content: '问他明天的票买了没', dueAt: now });
    const onceDone = journal.settleMentioned('peer', ['明天的票你买了没呀']);
    assert.ok(onceDone.includes(once));
    assert.equal(
      journal.worries('peer').some((w) => w.id === once),
      false,
    );
  } finally {
    journal.close();
  }
});

test('pullEarlier 只提前不推后：到点的心事把排着的拍拉过来，没有排期就种一拍', () => {
  const journal = new Journal(':memory:', () => 1000);
  try {
    journal.receive('peer', 'one', '十分钟后叫我');
    journal.schedule('peer', 'beat', 9000);
    journal.pullEarlier('peer', 'beat', 2000);
    assert.equal(journal.jobs().find((job) => job.kind === 'beat')!.due_at, 2000);
    journal.pullEarlier('peer', 'beat', 5000);
    assert.equal(journal.jobs().find((job) => job.kind === 'beat')!.due_at, 2000, '不推后');
    journal.pullEarlier('fresh', 'beat', 4000.6);
    assert.equal(journal.jobs().find((job) => job.peer === 'fresh')!.due_at, 4001);
    assert.throws(() => journal.pullEarlier('peer', 'beat', Number.NaN));
  } finally {
    journal.close();
  }
});

test('周期心事说出口即续期：day/week/month/year，落后几期直接追到下一期，挨得太近的那期算过', () => {
  const now = Date.UTC(2026, 10, 13);
  const journal = new Journal(':memory:', () => now);
  try {
    for (const [unit, next] of [
      ['day', now + DAY],
      ['week', now + 7 * DAY],
      ['month', Date.UTC(2026, 11, 13)],
      ['year', Date.UTC(2027, 10, 13)],
    ] as [Recurrence, number][]) {
      const id = journal.worry('peer', null, {
        content: `浇水${unit}`,
        dueAt: now,
        recurring: unit,
      });
      journal.settle('peer', [id]);
      const left = journal.worries('peer').find((item) => item.id === id)!;
      assert.equal(left.dueAt, next, unit);
      assert.equal(left.recurring, unit);
      assert.equal(
        journal.nextDue('peer'),
        Math.min(...journal.worries('peer').map((w) => w.dueAt!)),
      );
    }
    // 落后三期才提：直接滚到下一期，不一期期补问。
    const late = journal.worry('peer', null, {
      content: '每天监督他背单词',
      dueAt: now - 3 * DAY,
      recurring: 'day',
    });
    journal.settle('peer', [late]);
    assert.equal(journal.worries('peer').find((item) => item.id === late)!.dueAt, now + DAY);
    assert.deepEqual(
      journal.setting<string[]>('settled:peer', []),
      [],
      '续期不进了结名单——它还挂着',
    );
    // 下一期就在几小时后的（今天那期刚提过，或还没到点就提前说了）：这一期
    // 算提过了，再往后推一期——同一件事不同一天被拉两次拍。
    const tonight = journal.worry('peer', null, {
      content: '每天问他背单词',
      dueAt: now + 30 * 60_000,
      recurring: 'day',
    });
    journal.settle('peer', [tonight]);
    assert.equal(
      journal.worries('peer').find((item) => item.id === tonight)!.dueAt,
      now + 30 * 60_000 + DAY,
    );
    // 普通心事 settle 后退场；没有日子的周期不是周期。
    const plain = journal.worry('peer', null, { content: '想问他周末有没有空', recurring: 'week' });
    assert.equal(journal.worries('peer').find((item) => item.id === plain)!.recurring, undefined);
    journal.settle('peer', [plain, '不存在']);
    assert.equal(
      journal.worries('peer').some((item) => item.id === plain),
      false,
    );
  } finally {
    journal.close();
  }
});

test('日子过了七天还没提的，惦记就淡了；没日子的按存下的那天算七天', () => {
  let now = Date.UTC(2026, 11, 5);
  const journal = new Journal(':memory:', () => now);
  try {
    journal.worry('peer', null, { content: '提醒他交作业', dueAt: now });
    journal.worry('peer', null, { content: '惦记他的胃' });
    // 六天后：有日子的（日子过了六天）与没日子的（存下六天）都还在。
    now += 6 * DAY;
    assert.equal(journal.worries('peer').length, 2);
    // 八天后：都淡了。
    now += 2 * DAY;
    assert.deepEqual(journal.worries('peer'), []);
    // 存下很久、日子在很远的将来的：按日子活，不按存下的那天淡。
    journal.worry('peer', null, { content: '纪念日', dueAt: now + 20 * DAY });
    now += 10 * DAY;
    assert.deepEqual(
      journal.worries('peer').map((item) => item.content),
      ['纪念日'],
    );
    assert.equal(journal.nextDue('peer'), Date.UTC(2026, 11, 5) + 8 * DAY + 20 * DAY);
  } finally {
    journal.close();
  }
});

test('心事挂在心里时同一句不攒第二条；带日子的升级改在同一条上', () => {
  const journal = new Journal(':memory:', () => 1000);
  try {
    const id = journal.worry('peer', null, { content: '提醒他带伞' });
    assert.equal(journal.worry('peer', null, { content: '提醒他带伞' }), id);
    assert.equal(
      journal.events('peer').filter((event) => event.kind === 'muse').length,
      1,
      '同一句还挂着就不重复',
    );
    // 他给了日子，还变成每天的事：都改在这一条上。
    journal.worry('peer', null, { content: '提醒他带伞', dueAt: 9000, recurring: 'day' });
    const item = journal.worries('peer')[0]!;
    assert.equal(item.id, id);
    assert.equal(item.dueAt, 9000);
    assert.equal(item.recurring, 'day');
    // 再写一句不带日子的同内容：不把已有的日子与周期抹掉。
    journal.worry('peer', null, { content: '提醒他带伞' });
    assert.equal(journal.worries('peer')[0]!.dueAt, 9000);
    assert.equal(journal.worries('peer')[0]!.recurring, 'day');
    // 心事不能是空的。
    assert.throws(() => journal.worry('peer', null, { content: '   ' }), /不能为空/);
  } finally {
    journal.close();
  }
});

test('nextOccurrence：day/week 加法递进，month/year 月份算术 + 月末 clamp', () => {
  const anchor = Date.UTC(2026, 0, 31, 9, 30); // 1月31日 09:30
  // day/week 保持时分秒；了结发生在发生时刻，下一次严格更晚。
  assert.equal(nextOccurrence(anchor, 'day', anchor), Date.UTC(2026, 1, 1, 9, 30));
  assert.equal(
    nextOccurrence(anchor, 'day', Date.UTC(2026, 1, 1, 9, 30)),
    Date.UTC(2026, 1, 2, 9, 30),
  );
  assert.equal(
    nextOccurrence(anchor, 'week', Date.UTC(2026, 1, 1, 9, 30)),
    Date.UTC(2026, 1, 7, 9, 30),
  );
  // 1/31 + 1 月 → 2/28（clamp），+ 2 月 → 3/31（恢复）。
  assert.equal(nextOccurrence(anchor, 'month', anchor), Date.UTC(2026, 1, 28, 9, 30));
  assert.equal(
    nextOccurrence(anchor, 'month', Date.UTC(2026, 1, 28, 9, 30)),
    Date.UTC(2026, 2, 31, 9, 30),
  );
  // 闰日年：2/29 → 平年 2/28，闰年 2/29。
  const leap = Date.UTC(2024, 1, 29, 12);
  assert.equal(nextOccurrence(leap, 'year', leap), Date.UTC(2025, 1, 28, 12));
  assert.equal(nextOccurrence(leap, 'year', Date.UTC(2025, 1, 28, 12)), Date.UTC(2026, 1, 28, 12));
  // 落后多年的锚点直接跳到未来；平年 clamp 过的闰日到了闰年恢复 2/29。
  assert.equal(nextOccurrence(leap, 'year', Date.UTC(2026, 5, 1)), Date.UTC(2027, 1, 28, 12));
  assert.equal(nextOccurrence(leap, 'year', Date.UTC(2027, 11, 1)), Date.UTC(2028, 1, 29, 12));
});
