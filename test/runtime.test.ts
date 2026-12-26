import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { Mind } from '../src/domain/mind.js';
import type { Model } from '../src/model/types.js';
import { Journal } from '../src/storage/journal.js';
import { Runtime, wakeForMessage, type RuntimeOptions } from '../src/runtime/runtime.js';
import type { Message } from '../src/model/types.js';

// 等条件的上限：本机 2 秒，快速失败；CI 机器负载不稳（同机十几个测试
// 进程抢两个核），真实定时器偶尔晚一两秒——一次假红要人手动重跑，不值。
const WAIT_MS = process.env.CI ? 8000 : 2000;
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(2);
  }
  assert.fail('运行时未在预期内推进');
}

function setup(
  model: Model,
  send: (text: string) => Promise<'sent' | 'unknown' | 'failed'>,
  extra?: Partial<RuntimeOptions>,
) {
  const journal = new Journal(':memory:');
  const errors: unknown[] = [];
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'person',
    material: () => ({ activity: 'reading' }),
    send: (_peer, part) => send(part.text ?? ''),
    nextBeat: () => undefined,
    onError: (error) => errors.push(error),
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 2,
    pacing: false,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
    ...extra,
  });
  return {
    journal,
    runtime,
    errors,
    async close() {
      await runtime.stop();
      journal.close();
    },
  };
}

const reply: Model = {
  async complete() {
    return {
      message: {
        role: 'assistant',
        content: '{"action":"speak","parts":[{"type":"text","text":"hello"}]}',
      },
      usage: { input: 1, output: 1, cached: 0 },
    };
  },
};

test('入站持久化任务经统一思考到确认送达，无需轮询', async () => {
  const sent: string[] = [];
  const env = setup(reply, async (text) => {
    sent.push(text);
    return 'sent';
  });
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'one', 'hi');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    assert.deepEqual(sent, ['hello']);
    assert.equal(env.errors.length, 0);
  } finally {
    await env.close();
  }
});

test('送达未知阻塞后续，确认后唤醒，不重复发送原气泡', async () => {
  let calls = 0;
  const env = setup(reply, async () => {
    calls++;
    return calls === 1 ? 'unknown' : 'sent';
  });
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'one', 'hi');
    await until(() => env.journal.blocked('peer'));
    const unknown = env.journal.unresolved('peer')[0]!;
    assert.equal(calls, 1);
    assert.equal(env.journal.events('peer').filter((event) => event.kind === 'said').length, 0);
    env.runtime.receive('peer', 'two', 'new');
    for (let i = 0; i < 10; i++) await yieldTurn();
    assert.equal(calls, 1);
    assert.equal(env.runtime.resolveDelivery(unknown.id, 'sent'), true);
    await until(() => calls === 2);
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'said').length === 2,
    );
    assert.equal(env.journal.unresolved('peer').length, 0);
  } finally {
    await env.close();
  }
});

test('送达未知只暂停外发，不暂停心跳思考', async () => {
  let calls = 0;
  const modes: string[] = [];
  const model: Model = {
    async complete(messages, tools, options) {
      modes.push(JSON.parse(messages.at(-1)!.content).mode);
      return reply.complete(messages, tools, options);
    },
  };
  const env = setup(model, async () => {
    calls++;
    return 'unknown';
  });
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'one', 'hello');
    await until(() => env.journal.blocked('peer'));
    env.runtime.schedule('peer', Date.now());
    await until(() => modes.includes('beat'));
    assert.equal(calls, 1);
    assert.equal(env.journal.unresolved('peer').length, 1);
    assert.equal(env.errors.length, 0);
  } finally {
    await env.close();
  }
});

test('新消息取消旧思考，仅发送新版本回复', async () => {
  let calls = 0;
  const sent: string[] = [];
  const model: Model = {
    async complete(_messages, _tools, options) {
      calls++;
      if (calls === 1)
        await new Promise<void>((_resolve, reject) => {
          options.signal!.addEventListener('abort', () => reject(options.signal!.reason), {
            once: true,
          });
        });
      return reply.complete([], [], options);
    },
  };
  const env = setup(model, async (text) => {
    sent.push(text);
    return 'sent';
  });
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'one', 'first');
    await until(() => calls === 1);
    env.runtime.receive('peer', 'two', 'second');
    await until(() => sent.length === 1);
    assert.equal(calls, 2);
    assert.deepEqual(sent, ['hello']);
    assert.equal(env.errors.length, 0);
    // 打断不是渠道故障：interrupted 终态、不落 failure——failure 计数
    // 是 chat 重试的闸门，被它占走会让重试资格随他的手速分叉（审查 F4）。
    const states = env.journal.db
      .prepare("SELECT state FROM kernel_turns WHERE peer='peer'")
      .all() as { state: string }[];
    assert.equal(states.filter((row) => row.state === 'failed').length, 0, '打断不落 failed 终态');
    assert.equal(env.journal.events('peer').filter((e) => e.kind === 'failure').length, 0);
  } finally {
    await env.close();
  }
});

test('注入入站可用时刻：到期前不思考，到期后照常回复', async () => {
  let calls = 0;
  const model: Model = {
    async complete(_m, _t, options) {
      calls++;
      return reply.complete([], [], options);
    },
  };
  const sent: string[] = [];
  const env = setup(
    model,
    async (text) => {
      sent.push(text);
      return 'sent';
    },
    { incomingDue: () => Date.now() + 250 },
  );
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'one', 'hi');
    await delay(100);
    assert.equal(calls, 0);
    await until(() => sent.length === 1);
    assert.deepEqual(sent, ['hello']);
    assert.equal(env.errors.length, 0);
  } finally {
    await env.close();
  }
});

test('视觉注入只给最近两条含图消息，更早的图留文字', async () => {
  // 直接落三条带 media 的 received 事件，readFile 恒返回最小 PNG。每条
  // 消息各触发一轮思考——断言只看最后一轮（此时三条都已在历史里）。
  let lastMessages: Message[] = [];
  const model: Model = {
    async complete(messages, _t, options) {
      lastMessages = messages;
      return reply.complete([], [], options);
    },
  };
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const env = setup(model, async () => 'sent', {
    vision: () => true,
    readFile: () => Promise.resolve(png),
  });
  try {
    env.runtime.start();
    for (const [i, label] of ['一', '二', '三'].entries()) {
      env.runtime.receive(
        'peer',
        `k${i}`,
        JSON.stringify({
          text: `图${label}`,
          media: [{ path: `media/${i}.png`, mime: 'image/png' }],
        }),
      );
      await delay(80);
    }
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    const withImages = lastMessages.filter(
      (message) => message.role === 'user' && message.images?.length,
    );
    assert.equal(withImages.length, 2, '只有最近两条含图消息注入图片');
    assert.deepEqual(
      withImages.map((message) => message.content),
      ['图二', '图三'],
    );
  } finally {
    await env.close();
  }
});

test('chat 思考失败重试一次为限：持续故障不变成无限循环', async () => {
  const broken: Model = {
    async complete() {
      throw new Error('渠道持续故障');
    },
  };
  const env = setup(broken, async () => 'sent');
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'k1', '在吗');
    // 第一次失败：留下 failure 记录，并排一次 60 秒后的重试。
    await until(() => env.journal.events('peer').some((event) => event.kind === 'failure'));
    await until(() => env.journal.jobs().some((job) => job.peer === 'peer' && job.kind === 'chat'));
    // 他等不及又发了一条（覆盖 job 立即到期）：第二次失败后不再有重试排期。
    env.runtime.receive('peer', 'k2', '还在吗');
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'failure').length >= 2,
    );
    await delay(60);
    assert.equal(
      env.journal.jobs().some((job) => job.peer === 'peer' && job.kind === 'chat'),
      false,
      '重试链的第二次失败后不应再排新的 chat job',
    );
  } finally {
    await env.close();
  }
});

test('聊天把心跳往后推：第 9 分钟他来，第 10 分钟的主动拍让路', async () => {
  // 心跳的触发条件是「一个节奏没说话」，不是「距上次心跳一个节奏」。
  const env = setup(reply, async () => 'sent', {
    nextBeat: () => Date.now() + 10 * 60_000,
  });
  try {
    env.runtime.start();
    // 运维排了一个 10 分钟后的心跳。
    const due = Date.now() + 10 * 60_000;
    env.runtime.schedule('peer', due);
    // 第 9 分钟他来找她（假时钟不可用，直接用真实时间提前量模拟：
    // chat 轮发生在心跳到期前，nextBeat 返回比现有 due 更晚的时刻）。
    env.runtime.receive('peer', 'k1', '在忙吗');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    // 心跳被推到新的节奏点（nextBeat 的返回），而不是原 10 分钟刻度。
    const beat = env.journal.jobs().find((job) => job.peer === 'peer' && job.kind === 'beat');
    assert.ok(beat, 'beat job 应仍存在');
    assert.ok(beat!.due_at > due, '聊天后心跳应被推迟到 nextBeat 的新节奏点');
  } finally {
    await env.close();
  }
});

test('聊天不提前心跳，运维没排心跳也不偷偷造一个', async () => {
  let beatCalls = 0;
  const env = setup(reply, async () => 'sent', {
    // nextBeat 只在 beat 收口时该被问；chat 收口时它返回更早的时刻，
    // 语义要求「只推迟不提前」。
    nextBeat: () => {
      beatCalls++;
      return Date.now() - 1000;
    },
  });
  try {
    env.runtime.start();
    const due = Date.now() + 30 * 60_000;
    env.runtime.schedule('peer', due);
    env.runtime.receive('peer', 'k1', '早');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    const beat = env.journal.jobs().find((job) => job.peer === 'peer' && job.kind === 'beat');
    assert.ok(beat);
    assert.equal(beat!.due_at, due, 'nextBeat 更早时保持原到期时刻不变');
    // 没排过心跳的 peer：聊天后也不该凭空出现 beat job。
    env.runtime.receive('quiet', 'k1', '在吗');
    await until(() => env.journal.events('quiet').some((event) => event.kind === 'said'));
    assert.equal(
      env.journal.jobs().some((job) => job.peer === 'quiet' && job.kind === 'beat'),
      false,
      '未排心跳的联系人不应被聊天造出 beat job',
    );
  } finally {
    await env.close();
  }
});

test('上一轮失败早已恢复成功后，新的 chat 失败仍可重试一次', async () => {
  let calls = 0;
  const flaky: Model = {
    async complete(messages, tools, options) {
      calls++;
      if (calls === 1 || calls === 3) throw new Error('渠道抖动');
      return reply.complete(messages, tools, options);
    },
  };
  const env = setup(flaky, async () => 'sent');
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'k1', '在吗');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'failure'));
    // 第一次失败已排重试；他补一句进来，这一轮成功回复。
    env.runtime.receive('peer', 'k2', '还在吗');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    // 随后独立的新消息失败：这是新失败链的第一轮，不该被旧 failure 挡住重试。
    env.runtime.receive('peer', 'k3', '成功了吗');
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'failure').length >= 2,
    );
    await until(() => env.journal.jobs().some((job) => job.peer === 'peer' && job.kind === 'chat'));
  } finally {
    await env.close();
  }
});

test('聊完有安静期：落在 quietMs 里的心跳托到下限，更晚的保持不动', async () => {
  // 实录：15 次聊完 2~20 分钟她又主动开口。话音刚落至少静一会儿。
  const quietMs = 25 * 60_000;
  const env = setup(reply, async () => 'sent', {
    // 节拍算出的下一拍（20 分钟后）比安静期短，比 near 的原到期点长。
    nextBeat: () => Date.now() + 20 * 60_000,
    quietMs,
  });
  try {
    env.runtime.start();
    const before = Date.now();
    env.runtime.schedule('near', before + 10 * 60_000);
    env.runtime.schedule('later', before + 60 * 60_000);
    env.runtime.receive('near', 'k1', '早');
    env.runtime.receive('later', 'k1', '早');
    await until(
      () =>
        env.journal.events('near').some((event) => event.kind === 'said') &&
        env.journal.events('later').some((event) => event.kind === 'said'),
    );
    const after = Date.now();
    const near = env.journal.jobs().find((job) => job.peer === 'near' && job.kind === 'beat')!;
    const later = env.journal.jobs().find((job) => job.peer === 'later' && job.kind === 'beat')!;
    // 下限只托底：节拍与原到期点都在安静期里，才托到「聊完 + quietMs」。
    assert.ok(near.due_at >= before + quietMs && near.due_at <= after + quietMs);
    // 原到期点比安静期与节拍都晚：保持不动，安静期不改她本来的节奏。
    assert.equal(later.due_at, before + 60 * 60_000);
  } finally {
    await env.close();
  }
});

test('聊完的定义是气泡全部送达：安静期从最后一条送达起算', async () => {
  // 只要还有一条没送到，账面上 lastReceived 晚于 lastDelivered，节拍落在
  // 5 分钟警觉窗——推迟若在发送途中做就整个落空。
  const quietMs = 25 * 60_000;
  const sentAt: number[] = [];
  const askedAt: number[] = [];
  const twoBubbles: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            action: 'speak',
            parts: [
              { type: 'text', text: '先说' },
              { type: 'text', text: '再说' },
            ],
          }),
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(
    twoBubbles,
    async () => {
      await delay(40);
      sentAt.push(Date.now());
      return 'sent';
    },
    {
      nextBeat: () => {
        askedAt.push(Date.now());
        return Date.now() + 60_000;
      },
      quietMs,
    },
  );
  try {
    env.runtime.start();
    const before = Date.now();
    env.runtime.schedule('peer', before + 5 * 60_000);
    env.runtime.receive('peer', 'k1', '讲讲');
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'said').length >= 2,
    );
    await until(() => askedAt.length > 0);
    assert.equal(sentAt.length, 2);
    assert.ok(askedAt[0]! >= sentAt.at(-1)!, '推迟必须等气泡全部送达之后');
    const beat = env.journal.jobs().find((job) => job.peer === 'peer' && job.kind === 'beat')!;
    assert.ok(beat.due_at >= sentAt.at(-1)! + quietMs);
  } finally {
    await env.close();
  }
});

test('墙撞着的拍不说话：气泡不入队，想说的话存成心事等他开口', async () => {
  // 心跳让她活着，不是催她开口：这一拍发什么他都收不到，模型照样给了
  // 两条气泡——一个字都不能发出去，但话不丢。
  const speakAnyway: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            action: 'speak',
            parts: [
              { type: 'text', text: '早' },
              { type: 'text', text: '想你了' },
            ],
          }),
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(speakAnyway, async () => 'sent', {
    limit: (turn) => (turn.peer === 'shut' ? { left: 0, hold: true } : undefined),
  });
  try {
    env.runtime.start();
    env.runtime.receive('shut', 'k1', '睡了吗');
    env.runtime.receive('open', 'k1', '睡了吗');
    await until(
      () =>
        env.journal.events('shut').some((event) => event.kind === 'muse') &&
        env.journal.events('open').filter((event) => event.kind === 'said').length >= 2,
    );
    await delay(40);
    // 墙没撞着：照常说。
    assert.equal(env.journal.events('open').filter((event) => event.kind === 'said').length, 2);
    // 撞墙：一条都没发，两条气泡的话并成一条「想说没说出口」的心事。
    assert.equal(
      env.journal.events('shut').some((event) => event.kind === 'said'),
      false,
    );
    assert.deepEqual(env.journal.pending('shut'), []);
    const muse = env.journal.events('shut').find((event) => event.kind === 'muse')!;
    assert.deepEqual(JSON.parse(muse.content), { content: '早\n想你了', unsaid: true });
    assert.equal(env.journal.worries('shut')[0]!.unsaid, true);
  } finally {
    await env.close();
  }
});

test('说得比剩余额度多：多出的气泡不入队，不替平台把门撞死', async () => {
  // 平台的十条是硬墙：额度只剩两条她给了三条，第三条入队也只会被拒。
  const greedy: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            action: 'speak',
            parts: [
              { type: 'text', text: '一' },
              { type: 'text', text: '二' },
              { type: 'text', text: '三' },
            ],
          }),
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const sent: string[] = [];
  const env = setup(
    greedy,
    async (text) => {
      sent.push(text);
      return 'sent';
    },
    { limit: () => ({ left: 2 }) },
  );
  try {
    env.runtime.start();
    env.runtime.schedule('peer', Date.now());
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    await delay(60);
    assert.deepEqual(sent, ['一', '二']);
  } finally {
    await env.close();
  }
});

test('到点的心事压过安静期：他托付的钟点不受「聊完静一会儿」拖延', async () => {
  const quietMs = 25 * 60_000;
  const due = Date.now() + 5 * 60_000;
  const far = () => Date.now() + 60 * 60_000;
  const env = setup(reply, async () => 'sent', {
    nextBeat: far,
    dueBeat: () => due,
    quietMs,
  });
  try {
    env.runtime.start();
    env.runtime.schedule('peer', Date.now() + 30 * 60_000);
    env.runtime.receive('peer', 'k1', '五分钟后叫我');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    await until(() =>
      env.journal
        .jobs()
        .some((job) => job.peer === 'peer' && job.kind === 'beat' && job.due_at === due),
    );
    // 没有到点的心事：聊完照旧安静一阵，拍不被提前。
    const calm = setup(reply, async () => 'sent', { nextBeat: far, quietMs });
    try {
      calm.runtime.start();
      const before = Date.now();
      calm.runtime.schedule('peer', before + 10 * 60_000);
      calm.runtime.receive('peer', 'k1', '早');
      await until(() => calm.journal.events('peer').some((event) => event.kind === 'said'));
      const kept = calm.journal.jobs().find((job) => job.peer === 'peer' && job.kind === 'beat')!;
      assert.ok(kept.due_at >= before + quietMs);
    } finally {
      await calm.close();
    }
  } finally {
    await env.close();
  }
});

test('睡着时收到的消息：离醒来还远就等醒来再赖一会儿，不到半小时就是闹钟', () => {
  const due = 1_000_000_000;
  const minute = 60_000;
  // 不在睡眠窗里：照常处理。
  assert.equal(
    wakeForMessage(due, due, () => 0.99),
    due,
  );
  // 凌晨来、离醒来还远：等醒来，再赖 0–12 分钟。
  assert.equal(
    wakeForMessage(due, due + 3 * 60 * minute, () => 0),
    due + 180 * minute,
  );
  const snooze = wakeForMessage(due, due + 3 * 60 * minute, () => 0.99);
  assert.ok(snooze > due + 180 * minute && snooze < due + 192 * minute);
  // 离醒来不到半小时：他这一声就是闹钟，两三分钟内醒，不再赖床。
  assert.equal(
    wakeForMessage(due, due + 29 * minute, () => 0),
    due,
  );
  const stirred = wakeForMessage(due, due + 20 * minute, () => 0.99);
  assert.ok(stirred > due && stirred < due + 3 * minute);
});

test('墙撞着的拍里她自己收住的话也算「没说出口」：他来了同样带出来', async () => {
  // 提示词让她把想说的话攒进 thought：乖乖照做的路也得有回音，不能只给
  // 被墙拦下的 speak 发「带回来」的票。
  const quiet: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content: '{"action":"muse","parts":[],"thought":"想说早，忍住了"}',
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(quiet, async () => 'sent', {
    limit: () => ({ left: 0, hold: true }),
  });
  try {
    env.runtime.start();
    env.runtime.receive('peer', 'k1', '在吗');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'muse'));
    const muse = env.journal.events('peer').find((event) => event.kind === 'muse')!;
    assert.deepEqual(JSON.parse(muse.content), { content: '想说早，忍住了', unsaid: true });
  } finally {
    await env.close();
  }
});

test('心事到点的墙钟时刻按她的时区换算，换不动的当没有时刻', async () => {
  // 明天（上海日历）的 21:00，写成模型爱吐的裸墙钟——测试不依赖跑的那天。
  const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Shanghai',
  });
  const bare = `${tomorrow}T21:00:00`;
  let round = 0;
  const model: Model = {
    async complete() {
      round++;
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            action: 'muse',
            parts: [],
            thought: '周五提醒他',
            dueAt: round === 1 ? bare : '下周五',
          }),
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(model, async () => 'sent', { timeZone: () => 'Asia/Shanghai' });
  try {
    env.runtime.start();
    env.runtime.schedule('peer', Date.now());
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'muse').length >= 1,
    );
    env.runtime.schedule('peer', Date.now());
    await until(() => round >= 2 && !env.journal.turnRunning('peer', 'beat'));
    // 第二拍的时刻换不动：丢弃，不是整轮失败；同一句还挂在心里，也不攒第二条。
    assert.deepEqual(
      env.journal
        .events('peer')
        .filter((event) => event.kind === 'muse')
        .map((event) => JSON.parse(event.content)),
      [{ content: '周五提醒他', dueAt: Date.parse(`${bare}+08:00`) }],
    );
    assert.equal(env.errors.length, 0);
  } finally {
    await env.close();
  }
});

test('情绪留到该散的时候、说出口的心事了结、周期心事说出口即续期：都由这一轮的输出落', async () => {
  let round = 0;
  let settled: string[] = [];
  const model: Model = {
    async complete() {
      round++;
      return {
        message: {
          role: 'assistant',
          content: JSON.stringify(
            round === 1
              ? {
                  action: 'speak',
                  parts: [{ type: 'text', text: '周日有空吗' }],
                  feel: { kind: 'happy', intensity: 0.6, because: '要见面了' },
                  settled,
                }
              : {
                  action: 'speak',
                  parts: [{ type: 'text', text: '好吧' }],
                  calm: true,
                  feel: { kind: 'down', intensity: 0.7, because: '他语气淡淡的' },
                },
          ),
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(model, async () => 'sent');
  try {
    const now = Date.now();
    env.journal.worry('peer', null, { content: '想问他周日有没有空' });
    env.journal.worry('peer', null, {
      content: '每天监督他背单词',
      dueAt: now,
      recurring: 'day',
    });
    settled = env.journal.worries('peer').map((item) => item.id);
    env.runtime.start();
    env.runtime.receive('peer', 'k1', '在吗');
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    assert.deepEqual(
      env.journal.feelings('peer').map((item) => [item.kind, item.because]),
      [['happy', '要见面了']],
    );
    // 普通心事说出口就不再浮回来；周期心事说出口是这一期的了了——滚到下一期接着挂。
    const left = env.journal.worries('peer');
    assert.equal(left.length, 1);
    assert.equal(left[0]!.content, '每天监督他背单词');
    assert.ok(left[0]!.dueAt! > now, '续到下一期，不依赖她再调任何工具');
    assert.equal(env.journal.nextDue('peer'), left[0]!.dueAt);
    // calm 平掉负面的同时冒出来的新情绪不能被吞掉（曾因 if/else 互斥丢掉 feel）。
    env.runtime.receive('peer', 'k2', '怎么了');
    await until(
      () => env.journal.events('peer').filter((event) => event.kind === 'said').length >= 2,
    );
    assert.deepEqual(
      env.journal.feelings('peer').map((item) => [item.kind, item.because]),
      [['down', '他语气淡淡的']],
    );
  } finally {
    await env.close();
  }
});

test('「输入中」跟着话走：安静的独处拍不亮，对话轮一想就亮', async () => {
  // 每个心跳拍一开始就点亮「输入中」，多数拍却什么都不说——他看到的是
  // 一天十几次「对方正在输入…」然后没有下文。
  const typing: [string, boolean][] = [];
  let round = 0;
  const model: Model = {
    async complete() {
      round++;
      const content =
        round === 3
          ? '{"action":"speak","parts":[{"type":"text","text":"在呢"}]}'
          : '{"action":"muse","parts":[],"thought":"想喝茶"}';
      return {
        message: { role: 'assistant', content },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const env = setup(model, async () => 'sent', {
    onComposing: (peer, active) => {
      typing.push([peer, active]);
      return Promise.resolve();
    },
    reactionMs: () => 5,
  });
  try {
    env.runtime.start();
    // 安静的 beat：一个指示请求都没有。
    env.runtime.schedule('peer', Date.now());
    await until(() => env.journal.events('peer').some((event) => event.kind === 'muse'));
    await delay(30);
    assert.deepEqual(typing, []);
    // 对话轮：一想就亮，没话也收掉。
    env.runtime.receive('peer', 'k1', '在吗');
    await until(() => typing.length >= 2);
    await delay(30);
    assert.deepEqual(typing, [
      ['peer', true],
      ['peer', false],
    ]);
    // 要说话的 beat：气泡发出前才亮，亮了后面一定跟着一句话。
    typing.length = 0;
    env.runtime.schedule('peer', Date.now());
    await until(() => env.journal.events('peer').some((event) => event.kind === 'said'));
    await delay(30);
    assert.deepEqual(typing, [
      ['peer', true],
      ['peer', false],
    ]);
  } finally {
    await env.close();
  }
});

test('图片确定性失败不停发同轮后续气泡，原因落库进待办', async () => {
  // 一轮产出 [图(路径错，确定性失败), 文字]：图 failed 后文字照发——
  // 今天深潜版水母的第三条气泡就是被旧语义（failed 也停发）扣住的。
  const results: Array<'sent' | 'unknown' | 'failed' | ['unknown' | 'failed', string]> = [
    ['failed', '图片文件不存在：jelly_deep.png'],
    'sent',
  ];
  const sent: string[] = [];
  const model: Model = {
    async complete() {
      return {
        message: {
          role: 'assistant',
          content:
            '{"action":"speak","parts":[{"type":"image","path":"jelly_deep.png"},{"type":"text","text":"警灯会亮了"}]}',
        },
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  const journal = new Journal(':memory:');
  const runtime = new Runtime(journal, new Mind(model, journal), {
    persona: () => 'p',
    material: () => ({}),
    send: (_p, part) => {
      if (part.type === 'text') sent.push(part.text ?? '');
      return Promise.resolve(results.shift()!);
    },
    nextBeat: () => undefined,
    onError: () => {},
    timeoutMs: 1000,
    debounceMs: 0,
    concurrency: 1,
    pacing: false,
    stickerSlugs: () => new Set(),
    vision: () => false,
    readFile: () => Promise.resolve(undefined),
  });
  try {
    runtime.start();
    runtime.receive('peer', 'one', '发图');
    await until(() => sent.length === 1);
    assert.deepEqual(sent, ['警灯会亮了'], '图失败后同轮文字仍应发出');
    const dead = journal.unresolved('peer')[0]!;
    assert.equal(dead.status, 'failed');
    assert.equal(dead.lastError, '图片文件不存在：jelly_deep.png');
  } finally {
    await runtime.stop();
    journal.close();
  }
});
