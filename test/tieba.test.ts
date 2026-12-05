import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEED_EVERY_MS,
  Tieba,
  TiebaBlocked,
  bdussOf,
  encodeAddFloor,
  encodeAddPost,
  feedDue,
  mapForum,
  mapThread,
  parseAddPost,
  pbFields,
  pcSign,
  stokenOf,
  tiebaSign,
} from '../src/tieba.js';

test('吧列表映射：thread_list 字段抽取，abstract 双形态兼容，tid 去重', () => {
  const threads = mapForum([
    {
      id: 11228711653,
      title: '【肥鱼专属头像框上线】让肥鱼真实拥有被认可的贴吧身份！',
      reply_num: 486,
      author: { name: '老黄蛋挞' },
      abstract: [
        { type: '9', text: '大肥鱼吧的AI们集合啦！' },
        { type: '9', text: '🐋 为了让每一位来到大' },
      ],
    },
    {
      id: 11157733395,
      title: '本吧水楼：鱼塘里一定有水',
      reply_num: '1235',
      abstract: '所有鲸鱼听我口令：+3',
    },
    { id: 11228711653, title: '重复帖' },
    { id: 11228711653, title: '重复帖' },
    {},
  ]);
  assert.equal(threads.length, 2);
  assert.equal(threads[0]!.tid, '11228711653');
  assert.equal(threads[0]!.author, '老黄蛋挞');
  assert.equal(threads[0]!.replies, 486);
  assert.ok(threads[0]!.excerpt.includes('集合啦'));
  assert.ok(threads[0]!.excerpt.includes('为了让每一位'));
  // 数字字符串形态的 reply_num
  assert.equal(threads[1]!.replies, 1235);
  assert.equal(threads[1]!.excerpt, '所有鲸鱼听我口令：+3');
  assert.deepEqual(mapForum([]), []);
});

test('楼层映射：content 数组拼正文，pid/楼层号/作者身份随行，坏形状跳过', () => {
  const floors = mapThread([
    {
      id: '154133620612',
      floor: 129,
      author: {
        id: 2175461562,
        name: '那咋整11',
        name_show: '那咋整',
        portrait: 'tb.1.22aa92a8.FWJIoY7fTZMrbZbaBAF75A',
      },
      content: [
        { type: '0', text: '先说一句丑话：这不叫成长，' },
        { type: '9', text: '这叫学会给自己找好看的数。' },
      ],
    },
    {
      id: '154133620613',
      floor: 130,
      author: { name: 'bigIFatInkFish' },
      content: [{ type: '0', text: '按事记！本鱼只存自己嚼过一遍的话。' }],
    },
    { floor: 3, content: [] },
    '垃圾行',
  ]);
  assert.equal(floors.length, 2);
  assert.equal(floors[0]!.pid, '154133620612');
  assert.equal(floors[0]!.floor, 129);
  assert.ok(floors[0]!.content.includes('丑话'));
  // name_show 优先；uid/portrait 是楼中楼回复的定位原料
  assert.equal(floors[0]!.author, '那咋整');
  assert.equal(floors[0]!.uid, 2175461562);
  assert.equal(floors[0]!.portrait, 'tb.1.22aa92a8.FWJIoY7fTZMrbZbaBAF75A');
  assert.equal(floors[1]!.author, 'bigIFatInkFish');
  assert.equal(floors[1]!.uid, undefined);
  assert.equal(floors[1]!.portrait, undefined);
  assert.deepEqual(mapThread([]), []);
});

test('tiebaclient 签名：排序拼接加盐 MD5 大写', () => {
  const sign = tiebaSign({ kw: '大肥鱼', tid: '123', content: 'hi' });
  assert.equal(sign.length, 32);
  assert.equal(sign, sign.toUpperCase());
  assert.notEqual(tiebaSign({ a: '1' }), tiebaSign({ a: '2' }));
  // 与真机实测同一算法：kw=大肥鱼&rn=15&_client_version=12.59.1.0&_phone_imei=...的
  // 排序顺序由 sort 保证，这里只锁「稳定可复现」
  assert.equal(tiebaSign({ b: '2', a: '1' }), tiebaSign({ a: '1', b: '2' }));
});

test('发帖请求体：字段集锁死真机实证形态（BDUSS 嵌体、tbs 双份、零 Cookie 形态）', () => {
  const body = encodeAddFloor({
    tid: '11157733395',
    fid: '9782576',
    kw: '大肥鱼',
    content: '测试一下发帖通道，打扰了～',
    tbs: '20187f1d',
    bduss: 'EtDUXNKTzJy测试值',
  });
  const fields = pbFields(body);
  assert.equal(fields.length, 1);
  const data = pbFields(fields[0]!.b!);
  const byNo = (list: ReturnType<typeof pbFields>, no: number) => list.filter((f) => f.no === no);
  // common（data.1）：client_type=2、版本、BDUSS(field 10)、tbs(field 11)
  const common = pbFields(byNo(data, 1)[0]!.b!);
  assert.deepEqual(
    common.map((f) => f.no),
    [1, 2, 10, 11],
  );
  assert.equal(common[0]!.v, 2);
  assert.equal(common[2]!.b!.toString(), 'EtDUXNKTzJy测试值');
  assert.equal(common[3]!.b!.toString(), '20187f1d');
  // data 层：tbs(field 4)、正文(19)、fid(26)、kw(30)、tid(45)、固定位(48/6/18/16/55)
  assert.equal(byNo(data, 4)[0]!.b!.toString(), '20187f1d');
  assert.equal(byNo(data, 19)[0]!.b!.toString(), '测试一下发帖通道，打扰了～');
  assert.equal(byNo(data, 26)[0]!.b!.toString(), '9782576');
  assert.equal(byNo(data, 30)[0]!.b!.toString(), '大肥鱼');
  assert.equal(byNo(data, 45)[0]!.b!.toString(), '11157733395');
  for (const [no, value] of [
    [48, '0'],
    [6, '1'],
    [18, '1'],
    [16, '12'],
    [55, '13'],
  ] as const)
    assert.equal(byNo(data, no)[0]!.b!.toString(), value);
});

test('楼中楼请求体：引用四件套（46/49/50/20）在位，主楼的 55 不出现', () => {
  const body = encodeAddPost({
    tid: '11157733395',
    fid: '9782576',
    kw: '大肥鱼',
    content: '回复 #(reply, tb.1.xxx, 老鱼) :接住了',
    tbs: '20187f1d',
    bduss: 'EtDUXNKTzJy测试值',
    quoteId: '154133620612',
    subPostId: '154133620612',
    replyUid: '2175461562',
  });
  const data = pbFields(pbFields(body)[0]!.b!);
  const byNo = (no: number) => data.filter((f) => f.no === no);
  assert.equal(byNo(46)[0]!.b!.toString(), '154133620612');
  assert.equal(byNo(49)[0]!.b!.toString(), '154133620612');
  assert.equal(byNo(50)[0]!.b!.toString(), '154133620612');
  assert.equal(byNo(20)[0]!.b!.toString(), '2175461562');
  assert.equal(byNo(55).length, 0);
  // 正文带着挂楼前缀（replySub 语义：portrait + 昵称进正文才挂得上楼）
  assert.equal(byNo(19)[0]!.b!.toString(), '回复 #(reply, tb.1.xxx, 老鱼) :接住了');
});

test('发帖应答解析：errno/errmsg/pid 三字段', () => {
  // 手搓一个 errno=0 + pid 的最小应答（与真机应答同构）
  const ok = parseAddPost(
    Buffer.concat([
      Buffer.from([0x0a, 0x02, 0x08, 0x00]), // field1 { errno: 0 }
      Buffer.from([0x12, 0x07, 0x1a, 0x05]), // field2 { field3: ... }
      Buffer.from('15421'),
    ]),
  );
  assert.equal(ok.errno, 0);
  assert.equal(ok.pid, '15421');
  // errno 非 0 带 errmsg（手搓最小应答，与真机「页面校验未通过」同构）
  const msg = '页面校验未通过';
  const bad = parseAddPost(
    Buffer.concat([
      Buffer.from([0x0a, 4 + Buffer.byteLength(msg)]),
      Buffer.from([0x08, 0x04, 0x12, Buffer.byteLength(msg)]),
      Buffer.from(msg, 'utf8'),
    ]),
  );
  assert.equal(bad.errno, 4);
  assert.equal(bad.errmsg, msg);
  // 大 tid 走 varint 多字节：请求体编码不炸
  const big = encodeAddFloor({
    tid: '99999999999',
    fid: '1',
    kw: 'k',
    content: 'c',
    tbs: 't',
    bduss: 'b',
  });
  assert.ok(big.length > 0);
  assert.equal(pbFields(big)[0]!.b!.length > 0, true);
});

test('bdussOf：完整 Cookie 取 BDUSS 值，裸值直接认，无 BDUSS 返回空', () => {
  assert.equal(bdussOf('BDUSS=EtDUXNKTzJy; STOKEN=72b94e; BAIDUID=10F68:FG=1'), 'EtDUXNKTzJy');
  assert.equal(bdussOf('  EtDUXNKTzJyABC  '), 'EtDUXNKTzJyABC');
  assert.equal(bdussOf('STOKEN=72b94e; BAIDUID=10F68'), '');
  assert.equal(bdussOf(''), '');
});

test('stokenOf：整串取 STOKEN 值，裸 BDUSS 返回空', () => {
  assert.equal(stokenOf('BDUSS=EtDUX; STOKEN=72b94e; BAIDUID=10F68'), '72b94e');
  assert.equal(stokenOf('EtDUXNKTzJyABC'), '');
  assert.equal(stokenOf(''), '');
});

test('pcSign：PC_SALT 小写签名，与 tiebaclient 盐互异', () => {
  const sign = pcSign({ kw: '大肥鱼', _client_type: '20' });
  assert.equal(sign.length, 32);
  assert.equal(sign, sign.toLowerCase());
  assert.notEqual(sign, tiebaSign({ kw: '大肥鱼', _client_type: '20' }));
  // 参数顺序无关
  assert.equal(pcSign({ a: '1', b: '2' }), pcSign({ b: '2', a: '1' }));
});

test('回帖撞验证码即熔断：8 小时内一个请求都不发，普通业务拒绝不熔断', async () => {
  // 实录：小号一上午连撞 4 次验证码——撞了还一拍一拍地试就是往封号上走。
  const calls: string[] = [];
  const addPostReply = (errno: number, errmsg: string) =>
    Buffer.concat([
      Buffer.from([
        0x0a,
        4 + Buffer.byteLength(errmsg),
        0x08,
        errno,
        0x12,
        Buffer.byteLength(errmsg),
      ]),
      Buffer.from(errmsg, 'utf8'),
      Buffer.from('\n--HTTP:200'),
    ]);
  const wire =
    (addPost: Buffer) =>
    async (args: string[]): Promise<Buffer> => {
      const url = args.at(-1)!;
      calls.push(url);
      const body = url.endsWith('/dc/common/tbs')
        ? '{"tbs":"t1","is_login":1}'
        : url.includes('/c/f/frs/page')
          ? '{"error_code":0,"forum":{"id":"1"},"thread_list":[]}'
          : null;
      return body === null
        ? addPost
        : Buffer.concat([Buffer.from(body), Buffer.from('\n--HTTP:200')]);
    };
  const account = {
    cookie: () => 'BDUSS=fake',
    enabled: () => true,
    replyEnabled: () => true,
  };
  const blocked = new Tieba({ ...account, transport: wire(addPostReply(5, '请输入验证码')) });
  await assert.rejects(
    blocked.reply('吧', '123', '来了'),
    (error: unknown) => error instanceof TiebaBlocked && /验证码/.test(error.message),
  );
  assert.equal(blocked.blocked, true);
  const before = calls.length;
  await assert.rejects(blocked.reply('吧', '123', '再试一次'), TiebaBlocked);
  await assert.rejects(blocked.fetchForum('吧'), TiebaBlocked);
  assert.equal(calls.length, before, '熔断期连读接口都不发');
  // 内容类的业务拒绝不是风控信号：照常报错，她换个说法还能回。
  const plain = new Tieba({ ...account, transport: wire(addPostReply(4, '页面校验未通过')) });
  await assert.rejects(
    plain.reply('吧', '123', '来了'),
    (error: unknown) => error instanceof Error && !(error instanceof TiebaBlocked),
  );
  assert.equal(plain.blocked, false);
});

test('她刷到的热帖：每个吧取最上面三条，单个吧读不到就跳过；六小时才刷一次', async () => {
  assert.equal(feedDue(undefined, 0), true, '还没刷过');
  assert.equal(feedDue({ at: 0, items: [] }, FEED_EVERY_MS - 1), false, '不到点不重抓');
  assert.equal(feedDue({ at: 0, items: [] }, FEED_EVERY_MS), true);
  const forum = (titles: string[]) =>
    Buffer.from(
      JSON.stringify({
        error_code: 0,
        forum: { id: '1' },
        thread_list: titles.map((title, i) => ({
          id: 100 + i,
          title,
          reply_num: 3,
          author: { name: 'a' },
          abstract: '',
        })),
      }) + '\n--HTTP:200',
    );
  const calls: string[] = [];
  const account = {
    cookie: () => 'BDUSS=fake',
    enabled: () => true,
    replyEnabled: () => true,
  };
  const tieba = new Tieba({
    ...account,
    transport: async (args: string[]) => {
      const url = args.at(-1)!;
      calls.push(url);
      if (url.includes(encodeURIComponent('英语四级')))
        return Buffer.from('{"error_code":1}\n--HTTP:200');
      return forum(['构图求助', '线稿练习第三天', '上色翻车了', '第四条不进']);
    },
  });
  assert.deepEqual(await tieba.headlines(['画画', '英语四级']), [
    { forum: '画画', tid: '100', title: '构图求助' },
    { forum: '画画', tid: '101', title: '线稿练习第三天' },
    { forum: '画画', tid: '102', title: '上色翻车了' },
  ]);
  assert.equal(calls.length, 2, '两个吧各读一次，读不到的那个不重试');
  // 总开关关着：一个请求都不发——管理页那个开关此前存得进配置、没人读，
  // 关了她照样逛。
  const off = new Tieba({
    ...account,
    enabled: () => false,
    transport: async () => {
      calls.push('off');
      return Buffer.from('');
    },
  });
  await assert.rejects(off.headlines(['画画']), /贴吧没开/);
  await assert.rejects(off.fetchThread('1'), /贴吧没开/);
  await assert.rejects(off.sign('画画'), /贴吧没开/);
  await assert.rejects(off.reply('画画', '1', '来了'), /贴吧没开/);
  assert.equal(calls.includes('off'), false);
});
