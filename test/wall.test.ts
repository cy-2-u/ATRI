import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/storage/journal.js';
import { Wall } from '../src/wall.js';
import { Sandbox } from '../src/sandbox.js';
import { Stickers } from '../src/stickers.js';
import { lifeTools } from '../src/domain/tools.js';

function wallFixture(imageQuota?: number, now: () => number = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'atri-wall-'));
  const journal = new Journal(':memory:', now);
  const sandbox = new Sandbox(join(dir, 'sandbox'), {
    enabled: () => true,
    network: () => false,
    sizeLimitBytes: () => 64 * 1024 * 1024,
  });
  const wall = new Wall(journal.db, dir, now, imageQuota);
  return {
    dir,
    journal,
    sandbox,
    wall,
    close: () => {
      journal.close();
    },
  };
}

// 最小合法 PNG（1x1）：发布校验认头四字节就够。
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082',
  'hex',
);
const CALL = { signal: new AbortController().signal, deadlineAt: Date.now() + 1000 };

test('留言墙：双方可发、图片快照独立于工作目录、路径白名单', async () => {
  const env = wallFixture();
  try {
    await env.sandbox.writeBytes('pictures/a.png', PNG);
    const hers = await env.wall.post('her', '小水母上墙！', 'pictures/a.png', env.sandbox);
    assert.equal(hers.from, 'her');
    assert.ok(hers.image, '图片应快照进 wall 目录');
    // 快照独立：她删了工作目录里的原图，墙上的还在。
    await env.sandbox.delete('pictures/a.png');
    const file = env.wall.imageFile(hers.image!);
    assert.ok(file && existsSync(file), '快照文件必须仍在');
    // 他直接写。
    const his = await env.wall.post('him', '收到，验收通过');
    assert.equal(his.from, 'him');
    // 时间线倒序。
    assert.deepEqual(
      env.wall.list().map((note) => note.from),
      ['him', 'her'],
    );
    // 路径穿越与伪造名全拒。
    assert.equal(env.wall.imageFile('../journal.db'), undefined);
    assert.equal(env.wall.imageFile('not-png.txt'), undefined);
    // 全空留言拒。
    await assert.rejects(() => env.wall.post('him', ''));
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('图库满了最老的图过期：便签留着、标「已过期」，新图照发——不是一堵她翻不过去的墙', async () => {
  // 配额 17MB：她最早那张小图 + 四张 4MB 刚好放得下；第五张大图进来时腾两格地方。
  const env = wallFixture(17 * 1024 * 1024);
  try {
    await env.sandbox.writeBytes('pictures/first.png', PNG);
    const first = await env.wall.post('her', '第一张', 'pictures/first.png', env.sandbox);
    const big = Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]);
    const bigs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const path = `pictures/big${i}.png`;
      await env.sandbox.writeBytes(path, big);
      bigs.push((await env.wall.post('her', `大图${i}`, path, env.sandbox)).id);
    }
    assert.ok(env.wall.note(first.id)?.image, '还没满：最早的那张还在');
    await env.sandbox.writeBytes('pictures/onemore.png', big);
    const newest = await env.wall.post('her', '还想贴', 'pictures/onemore.png', env.sandbox);
    assert.ok(newest.image, '图库满了也发得出去');
    const gone = env.wall.note(first.id)!;
    assert.equal(gone.image, undefined, '最老的那张过期：不再端着一个不存在的文件');
    assert.equal(gone.imageExpired, true);
    assert.equal(gone.text, '第一张', '便签本身还在');
    assert.equal(env.wall.imageFile(first.image!), undefined, '过期图的文件已清');
    assert.equal(env.wall.note(bigs[0]!)?.imageExpired, true, '小图不够腾：次老的也过期');
    assert.ok(env.wall.note(bigs[1]!)?.image, '放得下就停手：第三老的还在');
    assert.deepEqual(
      env.wall
        .list()
        .filter((note) => note.imageExpired)
        .map((note) => note.id),
      [bigs[0], first.id],
      '列表里同样标出来',
    );
    assert.ok(env.wall.post('him', '文字不受限'));
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('publish 工具：她贴图上墙，坏图拒；sticker 表情包直接上墙', async () => {
  const env = wallFixture();
  try {
    await env.sandbox.writeBytes('pictures/ok.png', PNG);
    await env.sandbox.write('pictures/bad.txt', 'not a png');
    const tools = lifeTools(env.journal, { sandbox: env.sandbox, wall: env.wall });
    const publish = tools.find((tool) => tool.definition.name === 'publish');
    assert.ok(publish, 'publish 工具必须注册');
    const result = (await publish!.execute({ text: '第一幅作品', path: 'pictures/ok.png' }, CALL, {
      id: 't',
      peer: 'p',
      version: 0,
      kind: 'beat',
    })) as { posted: boolean };
    assert.equal(result.posted, true);
    const notes = env.wall.list();
    assert.equal(notes.length, 1);
    assert.equal(notes[0]!.from, 'her');
    assert.equal(notes[0]!.text, '第一幅作品');
    // 坏图拒，工具把错误如实报回给她。
    await assert.rejects(() =>
      publish!.execute({ text: 'x', path: 'pictures/bad.txt' }, CALL, {
        id: 't',
        peer: 'p',
        version: 0,
        kind: 'beat',
      }),
    );
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('表情包上墙：sticker slug 快照成墙图，jpg 也认，坏 slug 报错', async () => {
  const env = wallFixture();
  try {
    // 假表情目录：一个 jpg 表情（魔数 FF D8 FF），落盘走 custom/。
    // Stickers.list() 合并内置目录——fixture 里给个空 catalog 躲开真素材。
    const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300ffd9', 'hex');
    const slug = 'jelly-wave';
    mkdirSync(join(env.dir, 'assets', 'stickers'), { recursive: true });
    writeFileSync(join(env.dir, 'assets', 'stickers', 'catalog.json'), '[]');
    const customDir = join(env.dir, 'custom');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, 's.jpg'), JPEG);
    env.journal.setSetting('stickers:custom', [
      { slug, description: '挥手的小水母', tags: ['挥手'], file: 'custom/s.jpg' },
    ]);
    const stickers = new Stickers(env.dir, env.dir, env.journal);
    const tools = lifeTools(env.journal, {
      sandbox: env.sandbox,
      wall: env.wall,
      stickers,
    });
    const publish = tools.find((tool) => tool.definition.name === 'publish')!;
    // 纯表情包便签（无 text 无 path）：贴上墙且图是 jpg。
    const result = (await publish.execute({ sticker: slug }, CALL, {
      id: 't',
      peer: 'p',
      version: 0,
      kind: 'beat',
    })) as { posted: boolean };
    assert.equal(result.posted, true);
    const note = env.wall.list()[0]!;
    assert.ok(note.image?.endsWith('.jpg'), '表情包按嗅探落成 jpg');
    assert.equal(
      Buffer.from(env.wall.imageBytes(note.image!)!).subarray(0, 3).toString('hex'),
      'ffd8ff',
    );
    // 文字 + 表情包一起贴；目录里没有的 slug 报错。
    await publish.execute({ text: '接住！', sticker: slug }, CALL, {
      id: 't',
      peer: 'p',
      version: 0,
      kind: 'beat',
    });
    assert.equal(env.wall.list()[0]!.text, '接住！');
    await assert.rejects(() =>
      publish.execute({ sticker: 'no-such' }, CALL, {
        id: 't',
        peer: 'p',
        version: 0,
        kind: 'beat',
      }),
    );
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('墙：他看过的回执（his-seen 指针与 latestMine 对表）', async () => {
  const env = wallFixture();
  try {
    assert.equal(env.wall.hisSeenAt(), 0, '没人看过墙时指针为零');
    await env.wall.post('her', '我贴的画');
    assert.ok(env.wall.latestMine(), '她的便签在 latestMine 里');
    // 指针落后于她的便签 = 还没看过。
    assert.ok(env.wall.latestMine()!.at > env.wall.hisSeenAt());
    env.wall.markHisView();
    assert.ok(env.wall.hisSeenAt() >= env.wall.latestMine()!.at, '看墙时刻覆盖她的贴出时刻');
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('他看墙的指针限频：一分钟内无新便签不反复写库，新便签/超时立刻推进', async () => {
  let now = 1_000_000;
  const env = wallFixture(undefined, () => now);
  try {
    env.wall.markHisView();
    assert.equal(env.wall.hisSeenAt(), now);
    now += 5_000;
    env.wall.markHisView();
    assert.equal(env.wall.hisSeenAt(), 1_000_000, '一分钟内空闲轮询沿用旧指针');
    // 她贴了新便签：下一次看墙立刻推进，不能等满一分钟。
    await env.wall.post('her', '新画');
    now += 1_000;
    env.wall.markHisView();
    assert.equal(env.wall.hisSeenAt(), 1_006_000);
    // 满一分钟即使没新便签也推进一次。
    now += 60_000;
    env.wall.markHisView();
    assert.equal(env.wall.hisSeenAt(), 1_066_000);
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('墙是场所不是信道：SQL 下推翻阅 + unseen 提示牌 + read_wall 推进 seen', async () => {
  const env = wallFixture();
  try {
    await env.sandbox.writeBytes('pictures/p.png', PNG);
    // 三张便签：两他一她。不 sleep——同毫秒由 rowid DESC 破平，插入序即时序。
    const his1 = await env.wall.post('him', '第一张便签');
    const hers = await env.wall.post('her', '我自己的便签', 'pictures/p.png', env.sandbox);
    const his2 = await env.wall.post('him', '第二张便签');
    assert.ok(his1.at <= hers.at && hers.at <= his2.at);

    // notes()：作者过滤 + limit 下推，文本截断是工具层的事这里给全量。
    assert.deepEqual(
      env.wall.notes({ from: 'him', limit: 10 }).map((n) => n.text),
      ['第二张便签', '第一张便签'],
    );
    assert.equal(env.wall.notes({ from: 'her' }).length, 1);
    assert.equal(env.wall.notes({ limit: 1 }).length, 1);
    assert.equal(env.wall.notes({ limit: 99 }).length, 3, 'limit 硬顶 20，99 收敛（全墙 3 张）');
    assert.equal(env.wall.notes({ from: 'him', limit: 99 }).length, 2, 'from 过滤仍生效');
    // note(id) 单张全量；图名有效、坏名 undefined。
    const single = env.wall.note(hers.id);
    assert.equal(single?.text, '我自己的便签');
    assert.equal(env.wall.note('nope'), undefined);
    assert.ok(env.wall.imageBytes(hers.image!), '图字节可读');
    assert.equal(env.wall.imageBytes('../journal.db'), undefined);

    // unseen：她没看过 → 两张他的都在牌上；read_wall（列表 or 单张）推进 seen → 清零。
    assert.equal(env.wall.unseenByHer().count, 2);
    assert.equal(env.wall.unseenByHer().latest?.text, '第二张便签');
    const tools = lifeTools(env.journal, { sandbox: env.sandbox, wall: env.wall });
    const readWall = tools.find((tool) => tool.definition.name === 'read_wall');
    assert.ok(readWall, 'read_wall 工具必须注册');
    const catalog = (await readWall.execute({}, CALL, {
      id: 't',
      peer: 'p',
      version: 0,
      kind: 'beat',
    })) as Array<{ id: string; hasImage: boolean }>;
    assert.equal(catalog.length, 3, '目录含双方便签');
    assert.equal(catalog.filter((n) => n.hasImage).length, 1);
    assert.equal(env.wall.unseenByHer().count, 0, '翻过即看过');

    // 单张全量 + 图复制进沙箱：她凑近看那张带图的。
    await env.sandbox.writeBytes('pictures/p.png', PNG); // 上面 post 时快照已拷走，沙箱原件可再写
    const viewed = (await readWall.execute({ id: hers.id }, CALL, {
      id: 't',
      peer: 'p',
      version: 0,
      kind: 'beat',
    })) as { from: string; text: string; image?: string };
    assert.equal(viewed.from, 'her');
    assert.equal(viewed.text, '我自己的便签');
    assert.ok(viewed.image?.startsWith('wall-'), '墙图应复制进沙箱供她看');
    assert.ok(env.sandbox.readFile(viewed.image!, 1024 * 1024), '复制出的文件真实可读');
    // 不存在的 id 报错给她。
    await assert.rejects(() =>
      readWall.execute({ id: 'nope' }, CALL, { id: 't', peer: 'p', version: 0, kind: 'beat' }),
    );
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test('朋友圈的反应：赞一人一个可取消，评论按时间；她的提示牌只挂他给她的', async () => {
  const env = wallFixture();
  const TURN = { id: 't', peer: 'p', version: 0, kind: 'beat' as const };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 3));
  try {
    const hers = await env.wall.post('her', '我晒的画');
    const his = await env.wall.post('him', '他发的');
    assert.deepEqual([hers.likes, hers.comments], [[], []], '新发的一条还没有反应');
    // 赞：重复点还是那一个；取消就没了；自己的便签不收自己的赞。
    env.wall.like(hers.id, 'him');
    assert.deepEqual(env.wall.like(hers.id, 'him').likes, ['him']);
    env.wall.like(hers.id, 'him', false);
    assert.deepEqual(env.wall.note(hers.id)!.likes, []);
    assert.throws(() => env.wall.like(his.id, 'him'), /你自己贴的/);
    assert.throws(() => env.wall.like('nope', 'him'), /没有这张/);
    // 评论：双方都能评，自己的便签下也能补一句；空评论拒。
    env.wall.comment(hers.id, 'him', '  这张我喜欢  ');
    env.wall.comment(hers.id, 'her', '画了一下午');
    assert.deepEqual(
      env.wall.note(hers.id)!.comments.map((item) => [item.from, item.text]),
      [
        ['him', '这张我喜欢'],
        ['her', '画了一下午'],
      ],
    );
    assert.throws(() => env.wall.comment(hers.id, 'him', '   '), /不能为空/);
    // 她翻过之后（read_wall 推进 seen），他再有的反应才挂上提示牌。
    env.wall.markSeen();
    await pause();
    assert.deepEqual(env.wall.reactionsForHer(), [], '看过的不再挂');
    env.wall.like(hers.id, 'him');
    env.wall.comment(his.id, 'him', '自己顶自己一条');
    await pause();
    // 他的赞挂在她的提示牌上；他在自己那条下补的话不算（那不是对她说）。
    const shown = env.wall.reactionsForHer();
    assert.equal(shown.length, 1);
    assert.equal(shown[0]!.kind, 'like');
    assert.equal(shown[0]!.note, '我晒的画');
    assert.equal('text' in shown[0]!, false, '赞没有正文');
    assert.ok(shown[0]!.at > 0);
    // react 工具：她给他发的点赞、评论；只点赞或只评论都行，什么都没有打回。
    const react = lifeTools(env.journal, { sandbox: env.sandbox, wall: env.wall }).find(
      (tool) => tool.definition.name === 'react',
    )!;
    const result = (await react.execute(
      { id: his.id, like: true, comment: '哈哈这个好' },
      CALL,
      TURN,
    )) as {
      liked: boolean;
      commented: string;
      likes: string[];
      comments: { from: string; text: string }[];
    };
    assert.equal(result.liked, true);
    assert.equal(result.commented, '哈哈这个好');
    assert.deepEqual(result.likes, ['her']);
    assert.deepEqual(
      result.comments.map((item) => [item.from, item.text]),
      [
        ['him', '自己顶自己一条'],
        ['her', '哈哈这个好'],
      ],
    );
    await assert.rejects(() => react.execute({ id: his.id }, CALL, TURN), /至少/);
    await assert.rejects(
      () => react.execute({ id: hers.id, like: true }, CALL, TURN),
      /你自己贴的/,
    );
    // read_wall：目录带谁赞过与评论数，单张带评论全文。
    const readWall = lifeTools(env.journal, { sandbox: env.sandbox, wall: env.wall }).find(
      (tool) => tool.definition.name === 'read_wall',
    )!;
    const catalog = (await readWall.execute({}, CALL, TURN)) as Array<{
      id: string;
      likedBy?: string[];
      comments?: number;
    }>;
    const entry = catalog.find((item) => item.id === his.id)!;
    assert.deepEqual([entry.likedBy, entry.comments], [['her'], 2]);
    const single = (await readWall.execute({ id: his.id }, CALL, TURN)) as {
      likes: string[];
      comments: { from: string; text: string }[];
    };
    assert.deepEqual(single.likes, ['her']);
    assert.equal(single.comments.at(-1)!.text, '哈哈这个好');
  } finally {
    env.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});
