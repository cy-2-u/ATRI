import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Journal } from '../src/storage/journal.js';

function fixture() {
  let now = 1000;
  const directory = mkdtempSync(join(tmpdir(), 'atri-journal-'));
  const path = join(directory, 'test.db');
  let journal = new Journal(path, () => now);
  return {
    path,
    get journal() {
      return journal;
    },
    advance(step = 1000) {
      now += step;
    },
    reopen() {
      journal.close();
      journal = new Journal(path, () => now);
      journal.recover();
    },
    close() {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('入站幂等，草稿不冒充说过，确认送达才落账', () => {
  const env = fixture();
  try {
    assert.equal(env.journal.receive('peer', 'event-1', 'hello'), true);
    assert.equal(env.journal.receive('peer', 'event-1', 'hello'), false);
    const turn = env.journal.begin('peer', 'chat');
    assert.equal(env.journal.draft(turn, [{ type: 'text', text: 'hi' }]), true);
    assert.deepEqual(
      env.journal.events('peer').map((event) => event.kind),
      ['received'],
    );
    const envelope = env.journal.pending('peer')[0]!;
    assert.equal(env.journal.startDelivery(envelope.id), true);
    env.advance();
    assert.equal(env.journal.delivery(envelope.id, 'sent'), true);
    assert.equal(env.journal.delivery(envelope.id, 'sent'), false);
    assert.deepEqual(
      env.journal.events('peer').map((event) => event.kind),
      ['received', 'said'],
    );
    assert.equal(env.journal.events('peer').at(-1)!.created_at, 2000);
  } finally {
    env.close();
  }
});

test('新消息作废旧思考和未发草稿，旧版本不能回写', () => {
  const env = fixture();
  try {
    env.journal.receive('peer', '1', 'one');
    const stale = env.journal.begin('peer', 'chat');
    env.journal.receive('peer', '2', 'two');
    assert.equal(env.journal.draft(stale, [{ type: 'text', text: 'stale' }]), false);
    const next = env.journal.begin('peer', 'chat');
    env.journal.draft(next, [{ type: 'text', text: 'draft' }]);
    env.journal.receive('peer', '3', 'three');
    assert.deepEqual(env.journal.pending('peer'), []);
  } finally {
    env.close();
  }
});

test('发送中崩溃恢复为未知，不重复发送，人工确认后才落账', () => {
  const env = fixture();
  try {
    env.journal.receive('peer', '1', 'one');
    const turn = env.journal.begin('peer', 'chat');
    env.journal.draft(turn, [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ]);
    const [first, second] = env.journal.pending('peer');
    assert.equal(env.journal.startDelivery(first!.id), true);
    env.reopen();
    assert.equal(env.journal.startDelivery(first!.id), false);
    assert.equal(env.journal.startDelivery(second!.id), false);
    assert.equal(env.journal.events('peer').filter((event) => event.kind === 'said').length, 0);
    assert.equal(env.journal.self().lastDeliveredAt, 0);
    assert.equal(env.journal.delivery(first!.id, 'sent'), true);
    assert.equal(env.journal.startDelivery(second!.id), true);
    assert.equal(env.journal.delivery(second!.id, 'sent'), true);
    assert.equal(env.journal.self().lastDeliveredAt, 1000);
    assert.equal(env.journal.self().lastReceivedAt, 1000);
  } finally {
    env.close();
  }
});

test('工具经历独立于草稿和取消留存，失败尝试不记成做过', () => {
  const env = fixture();
  try {
    env.journal.receive('peer', '1', 'one');
    const turn = env.journal.begin('peer', 'beat');
    env.journal.receipt(turn, 'write_file', { path: 'note.txt' }, true);
    env.journal.receipt(turn, 'run', { error: 'denied' }, false);
    env.journal.receive('peer', '2', 'two');
    assert.equal(env.journal.draft(turn, [{ type: 'text', text: 'stale' }]), false);
    assert.deepEqual(
      env.journal.events('peer').map((event) => event.kind),
      ['received', 'experienced', 'attempted', 'received'],
    );
  } finally {
    env.close();
  }
});

test('失败原因落 last_error：failed 进材料窗口，sent 清空，unknown 过期后带原因收场', () => {
  const env = fixture();
  try {
    env.journal.receive('peer', '1', 'one');
    const turn = env.journal.begin('peer', 'chat');
    env.journal.draft(turn, [{ type: 'image', path: 'pictures/small.png' }]);
    const envelope = env.journal.pending('peer')[0]!;
    // 上传阶段确定性失败：原因落库，failed 不封通道，进 unresolved（材料窗口）。
    assert.equal(env.journal.startDelivery(envelope.id), true);
    assert.equal(env.journal.delivery(envelope.id, 'failed', 'CDN 上传失败：HTTP 500'), true);
    assert.equal(env.journal.blocked('peer'), false);
    const dead = env.journal.unresolved('peer')[0]!;
    assert.equal(dead.status, 'failed');
    assert.equal(dead.lastError, 'CDN 上传失败：HTTP 500');
    // 人工改判送达（误判兜底）：原因清空，不再浮在材料里。
    assert.equal(env.journal.delivery(envelope.id, 'sent'), true);
    assert.equal(env.journal.unresolved('peer').length, 0);
    // unknown 过期自愈：expireUnknown 判死并带上当时的失败原因。
    env.journal.receive('peer', '2', 'two');
    const turn2 = env.journal.begin('peer', 'chat');
    env.journal.draft(turn2, [{ type: 'text', text: 'again' }]);
    const envelope2 = env.journal.pending('peer')[0]!;
    assert.equal(env.journal.startDelivery(envelope2.id), true);
    assert.equal(env.journal.delivery(envelope2.id, 'unknown', '微信接口超时'), true);
    env.advance(10 * 60_000 + 1_000);
    assert.equal(env.journal.expireUnknown(10 * 60_000), 1);
    const healed = env.journal.unresolved('peer')[0]!;
    assert.equal(healed.status, 'failed');
    assert.equal(healed.lastError, '微信接口超时');
    // 一小时窗口外的老死件不再进材料。
    env.advance(2 * 3_600_000);
    assert.equal(env.journal.unresolved('peer').length, 0);
  } finally {
    env.close();
  }
});

test('设置只编码一次，重启后保持对象类型', () => {
  const env = fixture();
  try {
    env.journal.setSetting('feel:peer', [{ kind: 'pout' }]);
    env.reopen();
    assert.deepEqual(env.journal.setting('feel:peer', []), [{ kind: 'pout' }]);
  } finally {
    env.close();
  }
});

test('心事：有日子的在前、没日子的只留最近四条，了结的不再浮，坏行跳过', () => {
  const env = fixture();
  try {
    const muse = (content: unknown, extra: Record<string, unknown> = {}) =>
      env.journal.appendEvent('peer', null, 'muse', { content, ...extra });
    const first = muse('想问他周末有没有空', { dueAt: 5000 });
    env.advance();
    muse('', {});
    muse('不是对象');
    env.journal.appendEvent('peer', null, 'muse', '不是 JSON');
    env.advance();
    const unsaid = muse('想说声谢谢', { unsaid: true });
    env.advance();
    const third = muse('惦记他的胃');
    env.advance();
    muse('第四件');
    env.advance();
    const fifth = muse('第五件');
    assert.deepEqual(
      env.journal.worries('peer').map((item) => [item.id, item.content]),
      [
        [first, '想问他周末有没有空'],
        [unsaid, '想说声谢谢'],
        [third, '惦记他的胃'],
        [env.journal.events('peer').at(-2)!.id, '第四件'],
        [fifth, '第五件'],
      ],
      '有日子的排在前面；没日子的最早的让位，只留最近四条',
    );
    assert.equal(env.journal.worries('peer')[0]!.dueAt, 5000);
    // 了结只认还没淡忘的真实心事；说出口的、放下的都不再浮回来。
    env.journal.settle('peer', [unsaid, '不存在']);
    assert.deepEqual(
      env.journal
        .worries('peer')
        .map((item) => item.id)
        .includes(unsaid),
      false,
    );
    assert.deepEqual(env.journal.setting<string[]>('settled:peer', []), [unsaid]);
    assert.equal(env.journal.worries('peer')[1]!.unsaid, undefined);
    // 一周后整体过期（有日子的按日子算：日子过了七天也就淡了）；再了结新心事
    // 时，旧的了结记录跟着清掉——名单不无限长。
    env.advance(8 * 86_400_000);
    assert.deepEqual(env.journal.worries('peer'), []);
    const fresh = muse('新的心事');
    env.journal.settle('peer', [fresh]);
    assert.deepEqual(env.journal.setting('settled:peer', []), [fresh]);
    assert.deepEqual(env.journal.worries('peer'), []);
  } finally {
    env.close();
  }
});

test('账号换绑：记忆与对话整体搬到新账号 peer，旧 peer 退场', () => {
  const env = fixture();
  try {
    const oldPeer = 'wechat:old-bot:alice';
    const newPeer = 'wechat:new-bot:alice';
    env.journal.receive(oldPeer, 'event-1', '我不吃香菜');
    env.journal.saveMemory(oldPeer, {
      id: 'mem-1',
      content: '他不吃香菜',
      kind: 'stated',
      sources: ['event-1'],
      status: 'active',
      detail: 0.9,
      importance: 0.7,
      emotion: 0,
      consolidation: 0,
      interference: 0,
      createdAt: 1000,
      evaluatedAt: 1000,
      lastRehearsedAt: 0,
      pinned: false,
    } as never);
    env.journal.setSetting(`feel:${oldPeer}`, [{ kind: 'pout', intensity: 0.4 }]);
    env.journal.setSetting(`settled:${oldPeer}`, ['muse-1']);
    env.journal.savePeerModel(oldPeer, {
      beliefs: [{ text: '他在忙项目', basis: ['event-1'] }],
      updatedAt: 1000,
    });
    env.journal.setSetting(`notes:${oldPeer}`, '最近在聊装修');
    env.journal.setSetting(`notes:seq:${oldPeer}`, 42);
    env.journal.schedule(oldPeer, 'beat', 5000);
    // 换绑前新账号已长出自己的情绪瞬态：保留现值，旧账号的不搬过来。
    env.journal.setSetting(`feel:${newPeer}`, [{ kind: 'happy', intensity: 0.8 }]);
    env.journal.setSetting(`settled:${newPeer}`, ['muse-9']);

    env.journal.remapPeers('old-bot', 'new-bot');

    assert.equal(env.journal.events(newPeer).length, 1);
    assert.equal(env.journal.events(oldPeer).length, 0);
    assert.equal(env.journal.memories(newPeer).length, 1);
    // 心智模型与话题笔记是她的资产：换绑账号不能丢（连同笔记游标）。
    assert.equal(env.journal.peerModel(newPeer)?.beliefs[0]?.text, '他在忙项目');
    assert.equal(env.journal.setting(`notes:${newPeer}`, ''), '最近在聊装修');
    assert.equal(env.journal.setting(`notes:seq:${newPeer}`, 0), 42);
    assert.deepEqual(env.journal.setting(`feel:${newPeer}`, []), [
      { kind: 'happy', intensity: 0.8 },
    ]);
    // 了结的心事照搬，撞名时旧账号的优先（她的历史不可丢）。
    assert.deepEqual(env.journal.setting(`settled:${newPeer}`, []), ['muse-1']);
    assert.deepEqual(env.journal.setting(`feel:${oldPeer}`, []), []);
    assert.ok(env.journal.jobs().some((job) => job.peer === newPeer && job.kind === 'beat'));
    assert.equal(
      env.journal.peers().some((peer) => peer === oldPeer),
      false,
    );
  } finally {
    env.close();
  }
});

test('过程数据退场：终态轮次连投递件一起走，未结算的 ready 与事件不动', () => {
  const env = fixture();
  const state = (turn: { id: string }) =>
    String(env.journal.db.prepare('SELECT state FROM kernel_turns WHERE id=?').get(turn.id)!.state);
  try {
    // other：气泡在队里等发送（ready + pending）——必须保留。
    const live = env.journal.begin('other', 'chat');
    env.journal.draft(live, [{ type: 'text', text: '等发送' }]);
    env.advance();
    // 草稿就绪、还没来得及发他就插话：气泡作废，这一轮却永远挂在 ready。
    const stuck = env.journal.begin('peer', 'chat');
    assert.equal(env.journal.draft(stuck, [{ type: 'text', text: '被打断的话' }]), true);
    env.journal.receive('peer', '1', '插话');
    assert.equal(state(stuck), 'ready');
    env.advance();
    // 想到一半他插话：superseded。
    const mid = env.journal.begin('peer', 'chat');
    env.journal.receive('peer', '2', '又插话');
    assert.equal(state(mid), 'superseded');
    env.advance();
    // 正常说完送达：done。
    const done = env.journal.begin('peer', 'chat');
    env.journal.draft(done, [{ type: 'text', text: '说完了' }]);
    const envelope = env.journal.pending('peer')[0]!;
    assert.equal(env.journal.startDelivery(envelope.id), true);
    env.journal.delivery(envelope.id, 'sent');
    assert.equal(state(done), 'done');
    // 8 天后：上面的超龄；other 仍在等发送，fresh 是刚说完的新轮次。
    for (let i = 0; i < 8; i++) env.advance(86_400_000);
    const fresh = env.journal.begin('peer', 'chat');
    env.journal.draft(fresh, [{ type: 'text', text: '刚说完' }]);
    const last = env.journal.pending('peer')[0]!;
    assert.equal(env.journal.startDelivery(last.id), true);
    env.journal.delivery(last.id, 'sent');
    const events = () => env.journal.events('peer').length + env.journal.events('other').length;
    const before = events();
    assert.equal(env.journal.pruneTerminal(7 * 86_400_000), 3);
    const db = new DatabaseSync(env.path, { readOnly: true });
    try {
      const rows = (table: string) =>
        Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
      // 留下 other（待结算）与 fresh（没超龄）：轮次与投递件各两行。
      assert.equal(rows('kernel_turns'), 2);
      assert.equal(rows('kernel_outbox'), 2);
    } finally {
      db.close();
    }
    // 她的历史是事件表：一条不少，清理只动过程数据。
    assert.equal(events(), before);
    assert.equal(state(live), 'ready');
    assert.equal(env.journal.pruneTerminal(7 * 86_400_000), 0);
  } finally {
    env.close();
  }
});

test('自他上次说话以来的账：气泡数与单方面开口的轮数分着数', () => {
  // 微信的额度按气泡算，「连着几轮没人接」按轮算——同一份账两个口径。
  const env = fixture();
  try {
    env.journal.receive('peer', '1', '在吗');
    env.advance(); // 她回话总在他之后：账面时间要往前走
    const since = env.journal.self().lastReceivedAt;
    const say = (kind: 'chat' | 'beat', texts: string[]) => {
      const turn = env.journal.begin('peer', kind);
      env.journal.draft(
        turn,
        texts.map((text) => ({ type: 'text' as const, text })),
      );
      for (const item of env.journal.pending('peer')) {
        env.journal.startDelivery(item.id);
        env.journal.delivery(item.id, 'sent');
      }
    };
    say('chat', ['在', '怎么啦']);
    say('beat', ['对了']);
    say('beat', ['还有一件事', '哈哈哈']);
    assert.deepEqual(env.journal.outreachSince('peer', since), { bubbles: 5, turns: 2 });
    // 他再开口：账从头算。
    env.journal.receive('peer', '2', '没事');
    assert.deepEqual(env.journal.outreachSince('peer', env.journal.self().lastReceivedAt), {
      bubbles: 0,
      turns: 0,
    });
  } finally {
    env.close();
  }
});

test('旧库升级：念头与约定转心事、提醒排期与三轴心情清走，记忆对话一行不动', () => {
  const env = fixture();
  try {
    env.journal.receive('peer', '1', 'hello');
    env.journal.setSetting('mood:peer', { valence: 0.3 });
    env.journal.setSetting('plan:peer', { items: [] });
    env.journal.schedule('peer', 'beat', 9000);
    env.journal.db.exec("INSERT INTO kernel_jobs(peer,kind,due_at) VALUES('peer','reminder',5000)");
    env.journal.db.exec(`CREATE TABLE kernel_thoughts (
      peer TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(peer,id))`);
    env.journal.db.exec(`CREATE TABLE kernel_effects (
      turn_id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const insert = env.journal.db.prepare(
      'INSERT INTO kernel_thoughts(peer,id,value) VALUES(?,?,?)',
    );
    insert.run(
      'peer',
      't1',
      JSON.stringify({ topic: '他的感冒', meaning: '不知道好没好', dueAt: 8000, state: 'idle' }),
    );
    insert.run('peer', 't2', JSON.stringify({ topic: '说过了', meaning: 'x', state: 'expressed' }));
    insert.run('ghost', 't3', JSON.stringify({ topic: '没人认领', meaning: 'y', state: 'idle' }));
    // 旧「约定」表：还挂着的搬成心事（有日子的带日子与周期），了结的不搬。
    env.journal.db.exec(`CREATE TABLE kernel_commitments (
      id TEXT PRIMARY KEY, peer TEXT NOT NULL, value TEXT NOT NULL)`);
    const put = env.journal.db.prepare(
      'INSERT INTO kernel_commitments(id,peer,value) VALUES(?,?,?)',
    );
    put.run(
      'c1',
      'peer',
      JSON.stringify({
        content: '每天监督他背单词',
        kind: 'reminder',
        sources: [],
        dueAt: 5000,
        recurring: 'day',
        state: 'open',
        askedAt: 0,
        createdAt: 1000,
      }),
    );
    put.run(
      'c2',
      'peer',
      JSON.stringify({
        content: '惦记他的胃',
        kind: 'concern',
        sources: [],
        dueAt: 0,
        recurring: 'none',
        state: 'open',
        askedAt: 0,
        createdAt: 1000,
      }),
    );
    put.run(
      'c3',
      'peer',
      JSON.stringify({
        content: '蛋糕买过了',
        kind: 'promise',
        sources: [],
        dueAt: 0,
        recurring: 'none',
        state: 'resolved',
        askedAt: 0,
        createdAt: 1000,
      }),
    );
    env.journal.upgrade();
    // 幂等：再跑一遍不炸不变。
    env.journal.upgrade();
    const tables = (
      env.journal.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    assert.equal(tables.includes('kernel_thoughts'), false);
    assert.equal(tables.includes('kernel_commitments'), false);
    assert.equal(tables.includes('kernel_effects'), false);
    assert.deepEqual(
      env.journal.events('peer').map((event) => event.kind),
      ['received', 'muse', 'muse', 'muse'],
    );
    assert.deepEqual(JSON.parse(env.journal.events('peer')[1]!.content), {
      content: '他的感冒：不知道好没好',
      dueAt: 8000,
    });
    // 有日子的排前面、按日子先后；周期的带着周期；了结的约定没搬过来。
    assert.deepEqual(
      env.journal.worries('peer').map((item) => [item.content, item.dueAt, item.recurring]),
      [
        ['每天监督他背单词', 5000, 'day'],
        ['他的感冒：不知道好没好', 8000, undefined],
        ['惦记他的胃', undefined, undefined],
      ],
    );
    assert.equal(env.journal.nextDue('peer'), 5000, '搬过来的日子照常把拍拉过去');
    assert.equal(env.journal.setting('mood:peer', undefined), undefined);
    assert.equal(env.journal.setting('plan:peer', undefined), undefined);
    // 提醒的排期没了（入站带来的回话排期与心跳照旧）。
    assert.deepEqual(
      env.journal.jobs().map((job) => job.kind),
      ['chat', 'beat'],
    );
  } finally {
    env.close();
  }
});

test('崩溃恢复：running 的旧 reminder 拍并进心跳', () => {
  const env = fixture();
  try {
    env.journal.db.exec("INSERT INTO kernel_peers(id,version) VALUES('peer',0)");
    const insert = env.journal.db.prepare(
      "INSERT INTO kernel_turns(id,peer,version,kind,state,created_at) VALUES(?,'peer',0,?,'running',1000)",
    );
    insert.run('t-beat', 'beat');
    insert.run('t-reminder', 'reminder');
    env.reopen();
    assert.deepEqual(
      env.journal
        .jobs()
        .filter((job) => job.peer === 'peer')
        .map((job) => job.kind),
      ['beat'],
    );
    assert.equal(
      env.journal.turnRunning('peer', 'beat'),
      false,
      '被崩溃打断的轮次落 interrupted，不挡新拍',
    );
  } finally {
    env.close();
  }
});

test('用量流水超龄退场', () => {
  const env = fixture();
  try {
    env.journal.recordUsage('primary', 'm', 10, 5, 0); // at = 1000
    for (let i = 0; i < 91; i++) env.advance(86_400_000); // now = 1000 + 91d
    assert.equal(env.journal.pruneUsage(90 * 86_400_000), 1);
    assert.deepEqual(env.journal.usage(7), []);
  } finally {
    env.close();
  }
});

test('媒体引用集：SQL 侧只筛含 media 的行，误报文本不炸', () => {
  const env = fixture();
  try {
    env.journal.receive(
      'peer',
      'with-media',
      JSON.stringify({ text: '看这张', media: [{ path: 'media/a.jpg', mime: 'image/jpeg' }] }),
    );
    env.journal.receive('peer', 'plain', '他聊到 "media": 这个词，不是附件');
    env.journal.receive('peer', 'text', '普通一句话');
    const referenced = env.journal.referencedMedia('peer');
    assert.equal(referenced.size, 1);
    assert.ok(referenced.has('media/a.jpg'));
  } finally {
    env.close();
  }
});

test('待补嵌入计数不随一批语料的上限截断', () => {
  const env = fixture();
  try {
    for (let i = 0; i < 300; i++) env.journal.receive('peer', `k${i}`, `消息${i}`);
    // searchable 是"一批嵌入语料"（截到 128），计数是真实积压。
    assert.equal(env.journal.searchable('peer', 'embed-model', 4096).length, 128);
    assert.equal(env.journal.searchablePendingCount('peer', 'embed-model'), 300);
    const first = env.journal.searchable('peer', 'embed-model', 1)[0]!;
    env.journal.setEmbedding(first.id, 'embed-model', new Float32Array([1, 0]));
    assert.equal(env.journal.searchablePendingCount('peer', 'embed-model'), 299);
  } finally {
    env.close();
  }
});

test('referencedMedia 并入 outbox 在途件：正在发的图不被当孤儿', () => {
  const env = fixture();
  try {
    // 落进 outbox 的图气泡：还没送达（无 said 事件），清扫跑在这条投递
    // 中间时不能把它删了。
    env.journal.receive('peer', '1', '画一张');
    const turn = env.journal.begin('peer', 'chat');
    env.journal.draft(turn, [{ type: 'image', path: 'media/in-flight.png' }]);
    assert.ok(
      env.journal.referencedMedia('peer').has('media/in-flight.png'),
      'pending 的图应在引用集里',
    );
    // 送达落账后 said 事件接管引用，不回退。
    const envelope = env.journal.pending('peer')[0]!;
    env.journal.startDelivery(envelope.id);
    env.journal.delivery(envelope.id, 'sent');
    assert.ok(env.journal.referencedMedia('peer').has('media/in-flight.png'));
    // unknown（发送中悬置）也保护：它可能其实已送达，文件不能被清。
    env.journal.receive('peer', '2', '再画一张');
    const turn2 = env.journal.begin('peer', 'chat');
    env.journal.draft(turn2, [{ type: 'image', path: 'media/uncertain.png' }]);
    const uncertain = env.journal.pending('peer').find((item) => item.turn === turn2.id)!;
    env.journal.startDelivery(uncertain.id);
    env.journal.delivery(uncertain.id, 'unknown', '发送超时');
    assert.ok(env.journal.referencedMedia('peer').has('media/uncertain.png'), 'unknown 也算在途');
  } finally {
    env.close();
  }
});
