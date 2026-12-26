import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Mind, parseThought } from '../src/domain/mind.js';
import { Journal } from '../src/storage/journal.js';
import type { Completion, Message, Model } from '../src/model/types.js';

const output = (content: string): Completion => ({
  message: { role: 'assistant', content },
  usage: { input: 1, output: 1, cached: 0 },
});
const silent = '{"action":"nothing","parts":[]}';

test('聊天与心跳使用同一稳定前缀，当前自身状态放在动态材料中', async () => {
  const journal = new Journal(':memory:');
  const prompts: Message[][] = [];
  const model: Model = {
    async complete(messages) {
      prompts.push(structuredClone(messages));
      return output(silent);
    },
  };
  try {
    const mind = new Mind(model, journal);
    const chat = journal.begin('peer', 'chat');
    const thought = await mind.think(
      chat,
      'person',
      [],
      { activity: 'reading', now: 1 },
      { deadlineAt: Date.now() + 1000 },
    );
    journal.draft(chat, thought.parts);
    const beat = journal.begin('peer', 'beat');
    await mind.think(
      beat,
      'person',
      [],
      { activity: 'writing', now: 2 },
      { deadlineAt: Date.now() + 1000 },
    );
    assert.equal(prompts[0]![0]!.content, prompts[1]![0]!.content);
    assert.ok(prompts[0]!.at(-1)!.content.includes('reading'));
    assert.ok(prompts[1]!.at(-1)!.content.includes('writing'));
    assert.ok(!prompts[0]![0]!.content.includes('reading'));
  } finally {
    journal.close();
  }
});

test('工具完成后遇到取消仍留真实回执，不生成表达记录', async () => {
  const journal = new Journal(':memory:');
  const controller = new AbortController();
  const model: Model = {
    async complete() {
      return {
        ...output(''),
        message: {
          role: 'assistant',
          content: '',
          calls: [{ id: 'one', name: 'write', arguments: {} }],
        },
      };
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'write', description: 'write', parameters: { type: 'object' } },
        async execute() {
          controller.abort();
          return { path: 'note.txt' };
        },
      },
    ]);
    const turn = journal.begin('peer', 'beat');
    await assert.rejects(
      mind.think(
        turn,
        'person',
        [],
        {},
        { signal: controller.signal, deadlineAt: Date.now() + 1000 },
      ),
      { name: 'AbortError' },
    );
    assert.deepEqual(
      journal.events('peer').map((event) => event.kind),
      ['experienced'],
    );
  } finally {
    journal.close();
  }
});

test('结构错误仅修复一次，不能无限请求', async () => {
  const journal = new Journal(':memory:');
  let calls = 0;
  const model: Model = {
    async complete() {
      calls++;
      return output('{"action":"speak","parts":[');
    },
  };
  try {
    const mind = new Mind(model, journal);
    await assert.rejects(
      mind.think(
        journal.begin('peer', 'chat'),
        'person',
        [],
        {},
        { deadlineAt: Date.now() + 1000 },
      ),
    );
    assert.equal(calls, 2);
  } finally {
    journal.close();
  }
});

test('纯文本不是合法输出：修复一次，修不好就失败，不静默降级成只会说话的壳', async () => {
  // 渠道不认结构化输出时模型会直接说人话。以前把它当她的话发出去——看着
  // 能聊，其实 action/心事/在做的事全丢，夜里连日记都写不出来。
  const journal = new Journal(':memory:');
  let calls = 0;
  const model: Model = {
    async complete() {
      calls++;
      return output('那你呢，晚上吃上饭了没');
    },
  };
  try {
    const mind = new Mind(model, journal);
    await assert.rejects(
      mind.think(
        journal.begin('peer', 'chat'),
        'person',
        [],
        {},
        { deadlineAt: Date.now() + 1000 },
      ),
    );
    assert.equal(calls, 2);
  } finally {
    journal.close();
  }
});

test('思考请求带结构化输出约束，工具往返的每一轮都带', async () => {
  // 提示词约束不了这个模型（历史是纯文本，它就照着说人话），格式靠解码层保证。
  const journal = new Journal(':memory:');
  const carried: boolean[] = [];
  const model: Model = {
    async complete(messages, _tools, options) {
      carried.push(options.schema?.name === 'thought' && options.schema.schema.type === 'object');
      return messages.at(-1)?.role === 'tool'
        ? output(silent)
        : {
            ...output(''),
            message: {
              role: 'assistant',
              content: '',
              calls: [{ id: 'a', name: 'peek', arguments: {} }],
            },
          };
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'peek', description: 'peek', parameters: { type: 'object' } },
        async execute() {
          return { n: 1 };
        },
      },
    ]);
    await mind.think(
      journal.begin('peer', 'chat'),
      'person',
      [],
      {},
      { deadlineAt: Date.now() + 1000 },
    );
    assert.deepEqual(carried, [true, true]);
  } finally {
    journal.close();
  }
});

test('禁止空发言、静默携带气泡和越界图片路径', () => {
  for (const value of [
    { action: 'speak', parts: [] },
    { action: 'nothing', parts: [{ type: 'text', text: 'oops' }] },
    { action: 'speak', parts: [{ type: 'image', path: '../secret.png' }] },
    { action: 'speak', parts: [{ type: 'image', path: 'C:\\secret.png' }] },
    { action: 'muse', parts: [] },
  ])
    assert.throws(() => parseThought(JSON.stringify(value)));
});

test('mutates 幂等：同轮同参回放缓存不重跑，纯读每次真跑', async () => {
  const journal = new Journal(':memory:');
  let runs = 0;
  let reads = 0;
  const model: Model = {
    async complete(_messages, _tools) {
      if (_messages.at(-1)?.role !== 'tool') {
        return {
          ...output(''),
          message: {
            role: 'assistant',
            content: '',
            calls: [
              { id: 'draw1', name: 'draw', arguments: { prompt: '猫' } },
              { id: 'draw2', name: 'draw', arguments: { prompt: '猫' } }, // 同参重试
              { id: 'draw3', name: 'draw', arguments: { prompt: '狗' } }, // 换参不串
              { id: 'peek', name: 'peek', arguments: {} }, // 纯读
            ],
          },
        };
      }
      // 工具回执后：收口。
      return output('{"action":"speak","parts":[{"type":"text","text":"画好了"}]}');
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'draw', description: 'draw', parameters: { type: 'object' } },
        mutates: true,
        async execute(args) {
          runs++;
          return { path: `pictures/${runs}.png`, prompt: args.prompt };
        },
      },
      {
        definition: { name: 'peek', description: 'peek', parameters: { type: 'object' } },
        async execute() {
          reads++;
          return { n: reads };
        },
      },
    ]);
    const turn = journal.begin('peer', 'beat');
    const thought = await mind.think(turn, 'person', [], {}, {
      deadlineAt: Date.now() + 1000,
    } as never);
    void thought;
    // 三次 draw 只真跑两次（同参回放）；键序不影响签名。纯读两次调用都真跑。
    assert.equal(runs, 2);
    assert.equal(reads, 1);
    const actions = journal
      .events('peer', ['attempted', 'experienced'])
      .map((event) => JSON.parse(event.content));
    // 回放的收到与首跑相同的结果（不重画），换参的拿到自己的。
    const paths = actions
      .filter((item) => item.tool === 'draw')
      .map((item) => (item.result as { path: string }).path);
    assert.deepEqual(paths, ['pictures/1.png', 'pictures/1.png', 'pictures/2.png']);
  } finally {
    journal.close();
  }
});

test('闸拒不落回执：不存在与本拍不可用的调用不进经历账', async () => {
  // 回执是「她经历过」的账。被闸拒的调用此前也记一笔 attempted——她没做过的
  // 事会以「想做，没成」的样子出现在她回看的经历里。
  const journal = new Journal(':memory:');
  const model: Model = {
    async complete(_messages) {
      return _messages.at(-1)?.role === 'tool'
        ? output(silent)
        : {
            ...output(''),
            message: {
              role: 'assistant',
              content: '',
              calls: [
                { id: 'a', name: 'peek', arguments: {} },
                { id: 'b', name: 'ghost', arguments: {} }, // 不存在
                { id: 'c', name: 'draw', arguments: { prompt: '猫' } }, // 本拍不可用
              ],
            },
          };
    },
  };
  try {
    const mind = new Mind(
      model,
      journal,
      [
        {
          definition: { name: 'peek', description: 'peek', parameters: { type: 'object' } },
          async execute() {
            return { n: 1 };
          },
        },
        {
          definition: { name: 'draw', description: 'draw', parameters: { type: 'object' } },
          mutates: true,
          async execute() {
            return { path: 'pictures/1.png' };
          },
        },
      ],
      '',
      () => 24_000,
      { beat: ['peek'] },
    );
    const turn = journal.begin('peer', 'beat');
    await mind.think(turn, 'person', [], {}, { deadlineAt: Date.now() + 1000 } as never);
    const tools = journal
      .events('peer', ['attempted', 'experienced'])
      .map((event) => (JSON.parse(event.content) as { tool: string }).tool);
    assert.deepEqual(tools, ['peek']);
  } finally {
    journal.close();
  }
});

test('mutates 幂等：中断恢复的 unknown 回放带 uncertain，禁止盲目重做', async () => {
  const journal = new Journal(':memory:');
  const args = { prompt: '猫' };
  // 预置一条中断留下的 running 态（等价 recover 前的现场），跑 recover 改判。
  const mind0 = new Mind(
    {
      async complete() {
        return output(silent);
      },
    },
    journal,
  );
  void mind0;
  const turn0 = journal.begin('peer', 'beat');
  const signature = ((): string => {
    // 与 mind.ts 同一签名规则（工具名 + 键序规范化参数）。
    const canonical = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
      if (value && typeof value === 'object')
        return `{${Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
          .join(',')}}`;
      return JSON.stringify(value);
    };
    return createHash('sha256')
      .update(`draw:${canonical(args)}`)
      .digest('hex');
  })();
  journal.toolStart(`${turn0.id}:${signature}`, 'peer', turn0.id, signature);
  journal.recover(); // running → unknown
  let runs = 0;
  const model: Model = {
    async complete(_messages) {
      if (_messages.at(-1)?.role !== 'tool')
        return {
          ...output(''),
          message: {
            role: 'assistant',
            content: '',
            calls: [{ id: 'draw1', name: 'draw', arguments: args }],
          },
        };
      return output('{"action":"speak","parts":[{"type":"text","text":"知道了"}]}');
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'draw', description: 'draw', parameters: { type: 'object' } },
        mutates: true,
        async execute() {
          runs++;
          return { path: 'pictures/again.png' };
        },
      },
    ]);
    // 新一轮（turn id 不同 → runId 不同）本不该命中旧 runId……幂等键锚定
    // 轮次：同轮回放才是语义。这里直接复用同一 turn 的运行现场验证回放。
    const thought = await mind.think(turn0, 'person', [], {}, {
      deadlineAt: Date.now() + 1000,
    } as never);
    void thought;
    // unknown 回放：不重跑（runs 0），结果带 uncertain，禁止盲目重做。
    assert.equal(runs, 0);
    const action = JSON.parse(journal.events('peer', ['attempted']).at(-1)!.content) as {
      result: { uncertain?: boolean; error?: string };
    };
    assert.equal(action.result.uncertain, true);
    assert.ok(action.result.error?.includes('不能假定未产生副作用'));
  } finally {
    journal.close();
  }
});

test('工具递到眼前的图走视觉通道：回执、经历、计量里不留 base64', async () => {
  const journal = new Journal(':memory:');
  const cat = 'data:image/png;base64,QVRSSUNBVA==';
  const prompts: Message[][] = [];
  let round = 0;
  const model: Model = {
    async complete(messages) {
      prompts.push(structuredClone(messages));
      if (round++ === 0)
        return {
          ...output(''),
          message: {
            role: 'assistant',
            content: '',
            calls: [
              { id: 'a', name: 'draw', arguments: {} },
              { id: 'b', name: 'open', arguments: {} },
            ],
          },
        };
      return output('{"action":"speak","parts":[{"type":"text","text":"看到了"}]}');
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'draw', description: 'draw', parameters: { type: 'object' } },
        mutates: true,
        async execute() {
          return { path: 'pictures/cat.png', sights: [{ dataUri: cat, note: '你刚画的那张' }] };
        },
      },
      {
        definition: { name: 'open', description: 'open', parameters: { type: 'object' } },
        async execute() {
          // 形状不对的 sight 当没有，原样进回执。
          return { path: 'notes.txt', sights: 'not-an-array' };
        },
      },
    ]);
    const turn = journal.begin('peer', 'beat');
    await mind.think(turn, 'person', [], {}, { deadlineAt: Date.now() + 1000 });
    // 两次模型调用：工具轮之前、工具轮之后（带图的那条在最末）。
    assert.equal(prompts.length, 2);
    const after = prompts[1]!;
    const sight = after.at(-1)!;
    assert.equal(sight.role, 'user');
    assert.deepEqual(sight.images, [cat]);
    assert.match(sight.content!, /你刚画的那张/);
    // 工具回执：画的那条只剩事实，形状不对的原样保留。
    const receipts = after.filter((message) => message.role === 'tool');
    assert.equal(receipts.length, 2);
    assert.ok(!receipts.some((message) => message.content.includes('base64')));
    assert.match(receipts[0]!.content, /pictures\/cat\.png/);
    assert.match(receipts[1]!.content, /not-an-array/);
    // 经历与工具计量同样干净。
    const stored = journal
      .events('peer', ['experienced'])
      .map((event) => event.content)
      .join('\n');
    assert.ok(!stored.includes('base64'));
    const runs = (
      journal.db.prepare('SELECT result FROM kernel_tool_runs').all() as { result: string }[]
    )
      .map((row) => row.result)
      .join('\n');
    assert.ok(!runs.includes('base64'));
  } finally {
    journal.close();
  }
});

test('跨轮工具回执压缩：再早轮次的长回执压成合法 JSON 头尾摘要，当前批原样完整', async () => {
  const journal = new Journal(':memory:');
  const seen: Message[][] = [];
  let round = 0;
  const big = 'X'.repeat(4000) + 'MIDDLE_MARK' + 'Y'.repeat(4000);
  const model: Model = {
    async complete(messages) {
      seen.push(structuredClone(messages));
      round++;
      if (round <= 3)
        return {
          message: {
            role: 'assistant',
            content: '',
            calls: [
              { id: `c${round}`, name: 'run_command', arguments: { command: `echo ${round}` } },
            ],
          },
          usage: { input: 1, output: 1, cached: 0 },
        };
      return output('{"action":"nothing","parts":[]}');
    },
  };
  try {
    const mind = new Mind(model, journal, [
      {
        definition: { name: 'run_command', description: 'run', parameters: { type: 'object' } },
        async execute() {
          return { command: 'long', stdout: big };
        },
      },
    ]);
    const turn = journal.begin('peer', 'beat');
    await mind.think(turn, 'person', [], {}, { deadlineAt: Date.now() + 5000 });
    assert.equal(seen.length, 4);
    const toolsAt = (idx: number) =>
      seen[idx]!.filter((m) => m.role === 'tool').map((m) => String(m.content));
    assert.ok(toolsAt(1)[0]!.includes('MIDDLE_MARK'), '第 2 轮时第 1 批回执仍完整');
    const lastTools = toolsAt(3);
    assert.equal(lastTools.length, 3);
    const c0 = JSON.parse(lastTools[0]!) as { compacted?: boolean; head: string; tail: string };
    const c1 = JSON.parse(lastTools[1]!) as { compacted?: boolean };
    assert.equal(c0.compacted, true);
    assert.equal(c1.compacted, true);
    assert.ok(!lastTools[0]!.includes('MIDDLE_MARK'));
    assert.ok(lastTools[2]!.includes('MIDDLE_MARK'), '当前批工具结果必须完整保留');
  } finally {
    journal.close();
  }
});
