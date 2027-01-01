import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Completion, Model, ChatMessage, ToolDefinition } from '../src/llm.js';
import { ChannelHub } from '../src/body/channels.js';
import { LifeEngine } from '../src/life.js';
import type { ChannelAdapter, ChannelMessage, DeliveryResult } from '../src/core/ports.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';

class ScriptedModel implements Model {
  readonly calls: Array<{ messages: ChatMessage[]; maxTokens: number; tools: ToolDefinition[] }> = [];

  constructor(private readonly responses: Completion[]) {}

  async complete(messages: ChatMessage[], tools: ToolDefinition[], maxTokens: number): Promise<Completion> {
    this.calls.push({ messages, maxTokens, tools });
    const response = this.responses.shift();
    if (!response) throw new Error('测试模型没有更多响应');
    return response;
  }
}

function setup(t: { after(fn: () => void): void }, model: Model, now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'little-life-engine-'));
  const store = new Store(join(dir, 'life.sqlite'), now);
  const tools = new ToolHost(store, { workDir: join(dir, 'artworks') }, now);
  const life = new LifeEngine(store, model, tools, {
    timeZone: 'Asia/Shanghai',
    maxTokens: 333,
    maxToolRounds: 2,
    autonomousIntervalMs: 60 * 60_000,
  }, now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, tools, life };
}

test('对话可同时改变情绪、留下长期记忆；稳定提示词不重复塞入当前消息', async (t) => {
  const start = Date.UTC(2026, 0, 1, 12);
  const model = new ScriptedModel([
    {
      text: '',
      toolCalls: [
        { id: 'feel-1', name: 'feel', arguments: JSON.stringify({ emotion: 'joy', intensity: 0.72, reason: '听到好消息' }) },
        { id: 'remember-1', name: 'remember', arguments: JSON.stringify({ fact: '你通过了想去的考试', kind: 'event', importance: 0.8, tags: ['考试'] }) },
      ],
      usage: { inputTokens: 700, outputTokens: 70, totalTokens: 770 },
    },
    {
      text: '真的替你开心，这件事我会记得。',
      toolCalls: [],
      usage: { inputTokens: 820, outputTokens: 20, totalTokens: 840 },
    },
  ]);
  const env = setup(t, model, () => start);
  const result = await env.life.chat('我通过考试啦');

  assert.equal(result.text, '真的替你开心，这件事我会记得。');
  assert.deepEqual(result.usedTools, ['feel', 'remember']);
  assert.equal(result.state.mood.emotion, 'joy');
  assert.equal(env.store.memories()[0]?.body, '你通过了想去的考试');
  assert.equal(env.store.events(10).filter((event) => event.kind === 'assistant').length, 1);
  assert.equal(env.store.usageSince(start).calls, 2);
  assert.equal(model.calls[0]?.maxTokens, 333);
  const prompt = model.calls[0]!.messages.map((message) => message.content || '').join('\n');
  assert.equal(prompt.split('我通过考试啦').length - 1, 1);
});

test('独处思考只写入私密生活片段；后台间隔未到时不额外消耗模型调用', async (t) => {
  let now = Date.UTC(2026, 0, 1, 12);
  const model = new ScriptedModel([
    { text: '今天先把那本书翻到下一章。', toolCalls: [] },
    { text: '', toolCalls: [] },
  ]);
  const env = setup(t, model, () => now);

  const early = await env.life.heartbeat();
  assert.equal(early.thought, false);
  assert.equal(model.calls.length, 0);

  now += 70 * 60_000;
  const later = await env.life.heartbeat();
  assert.equal(later.thought, true);
  assert.equal(model.calls.length, 1);
  assert.equal(env.store.events(10).some((event) => event.kind === 'thought'), true);
  assert.equal(env.store.events(10).some((event) => event.kind === 'assistant'), false);
});

test('新版从配置的名字和称呼开始，不继承旧人格或未定时心事', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const model = new ScriptedModel([{ text: '很高兴从今天开始认识你。', toolCalls: [] }]);
  const env = setup(t, model, () => now);
  env.store.saveState({ ...env.store.readState(), name: '亚托莉', relationshipName: '夏生' });
  const result = await env.life.chat('你好');
  const prompt = model.calls[0]?.messages.map((message) => message.content || '').join('\n') || '';
  assert.match(prompt, /你的名字是亚托莉/);
  assert.match(prompt, /对方可称为夏生/);
  assert.doesNotMatch(prompt, /migration:|旧版延续|resolve_legacy_thought/);
  assert.equal(result.text, '很高兴从今天开始认识你。');
  assert.equal(env.store.memories().length, 0);
  assert.equal(env.store.pendingThoughts().length, 0);
  assert.equal(env.store.deliveries().length, 0);
  const removed = await env.tools.execute('resolve_legacy_thought', JSON.stringify({ thought_id: 'old-muse' }));
  assert.match(removed.text, /工具不存在/);
});

test('工具输入被当作不可信 JSON；未配置短信时绝不投递', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const env = setup(t, new ScriptedModel([]), () => now);
  const malformed = await env.tools.execute('remember', '{broken');
  assert.match(malformed.text, /格式不对/);
  const sms = await env.tools.execute('send_sms', JSON.stringify({ text: '在吗' }));
  assert.match(sms.text, /没有配置/);
  assert.equal(env.store.countEvents('push_sent', 0), 0);
});

test('微信图片进入多模态上下文；图片失败不影响文字入站', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const model = new ScriptedModel([{ text: '我看到了。', toolCalls: [] }]);
  const env = setup(t, model, () => now);
  await env.life.chat('这张图你觉得呢', 'wechat', [{ mime: 'image/png', dataUri: 'data:image/png;base64,AAAA' }]);
  const message = model.calls[0]?.messages.at(-1);
  assert.ok(message && Array.isArray(message.content));
  assert.equal(message?.content?.[1]?.type, 'image_url');
});

test('截断工具参数绝不执行；工具耗尽后用无工具收尾', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const truncated = new ScriptedModel([{ text: '', truncated: true, incompleteArgs: true, toolCalls: [{ id: 'partial', name: 'send_wechat', arguments: '{"text":' }] }]);
  const env = setup(t, truncated, () => now);
  await assert.rejects(env.life.chat('测试半截参数'), /不完整工具参数/);
  assert.equal(env.store.deliveries().length, 0);
  const exhausted = new ScriptedModel([
    { text: '', toolCalls: [{ id: 'memory', name: 'remember', arguments: JSON.stringify({ fact: '一件小事', kind: 'event', importance: 0.4 }) }] },
    { text: '', toolCalls: [{ id: 'mood', name: 'feel', arguments: JSON.stringify({ emotion: 'calm', intensity: 0.2, reason: '把小事收好' }) }] },
    { text: '', toolCalls: [{ id: 'ignored', name: 'send_wechat', arguments: JSON.stringify({ text: '不能执行' }) }] },
    { text: '收尾只保留真实记忆。', toolCalls: [] },
  ]);
  const end = setup(t, exhausted, () => now);
  const result = await end.life.chat('记住并继续');
  assert.equal(result.text, '收尾只保留真实记忆。');
  assert.equal(exhausted.calls.at(-1)!.tools.length, 0);
  assert.equal(end.store.deliveries().length, 0);
  assert.equal(end.store.memories().length, 1);
});

test('日记每天只整理一次，写作工具不包含现实渠道', async (t) => {
  const now = Date.UTC(2026, 0, 1, 15, 35);
  const model = new ScriptedModel([{ text: '今天留下了一场真实的对话。', toolCalls: [] }]);
  const env = setup(t, model, () => now);
  const first = await env.life.heartbeat();
  assert.equal(first.diary, true);
  assert.equal(env.store.events(20).filter((event) => event.kind === 'diary').length, 1);
  const second = await env.life.heartbeat();
  assert.equal(second.diary, false);
  assert.equal(model.calls.length, 1);
  const tools = model.calls[0]!.tools.map((tool) => tool.function.name);
  assert.equal(tools.includes('send_wechat'), false);
  assert.equal(tools.includes('send_sms'), false);
  assert.equal(tools.includes('tieba_reply'), false);
  assert.equal(tools.includes('remember'), true);
});

test('周期提醒完成一次后生成下一次独立约定，不补跑停机历史', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const env = setup(t, new ScriptedModel([{ text: '今天的约定已处理。', toolCalls: [] }]), () => now);
  env.store.scheduleThought({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', thought: '每天看看', dueAt: now, createdAt: now, repeat: 'daily' });
  const result = await env.life.heartbeat();
  assert.equal(result.reminders, 1);
  const pending = env.store.pendingThoughts();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.dueAt, now + 86_400_000);
  assert.equal(pending[0]!.repeat, 'daily');
  assert.notEqual(pending[0]!.id, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
});
test('同一轮最多画三幅，作品搜索和删除面对真实文件', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const responses: Completion[] = [];
  for (let round = 0; round < 2; round++) responses.push({
    text: '', toolCalls: [0, 1].map((index) => ({ id: `draw-${round}-${index}`, name: 'draw', arguments: JSON.stringify({ title: `作品${round}${index}`, description: '雨和窗' }) })),
  });
  responses.push({ text: '画到这里。', toolCalls: [] });
  const model = new ScriptedModel(responses);
  const env = setup(t, model, () => now);
  const result = await env.life.chat('画几张窗边的雨');
  assert.equal(result.text, '画到这里。');
  const receipts = model.calls[2]!.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
  assert.equal(receipts.some((text) => text.includes('已经画了三幅')), true, JSON.stringify(model.calls.map((call) => call.messages.filter((message) => message.role === 'tool').map((message) => message.content))));
  assert.equal(env.store.artworks().length, 3);
  const search = await env.tools.execute('list_artworks', JSON.stringify({ query: '作品00' }));
  const id = env.store.artworks(20, '作品00')[0]!.id;
  assert.match(search.text, new RegExp(id));
  const missingId = env.store.artworks().find((work) => work.id !== id)!.id;
  const missing = env.store.artwork(missingId)!;
  await unlink(join(env.dir, 'artworks', missing.fileName));
  const cleanedMissing = await env.tools.execute('delete_artwork', JSON.stringify({ artwork_id: missingId }));
  assert.match(cleanedMissing.text, /永久删除/);
  assert.equal(env.store.artwork(missingId), undefined);
  const removed = await env.tools.execute('delete_artwork', JSON.stringify({ artwork_id: id }));
  assert.match(removed.text, /永久删除/);
  assert.equal(env.store.artwork(id), undefined);
  assert.equal(env.store.artworks().length, 1);
});

test('外部通道对话：微信来信的自然回复回微信，发送事实进入独立投递账', async (t) => {
  const start = Date.UTC(2026, 0, 1, 12);
  const dir = mkdtempSync(join(tmpdir(), 'little-life-channel-chat-'));
  const store = new Store(join(dir, 'life.sqlite'), () => start);
  const sent: ChannelMessage[] = [];
  const wechat: ChannelAdapter = {
    channel: 'wechat',
    async send(message): Promise<DeliveryResult> {
      sent.push(message);
      return { status: 'sent' };
    },
  };
  const hub = new ChannelHub([wechat]);
  const model = new ScriptedModel([{ text: '我刚吃完，正在想你。', toolCalls: [] }]);
  const tools = new ToolHost(store, { workDir: join(dir, 'artworks') }, () => start, hub);
  const life = new LifeEngine(store, model, tools, {
    timeZone: 'Asia/Shanghai',
    maxTokens: 333,
    maxToolRounds: 2,
    autonomousIntervalMs: 60 * 60_000,
  }, () => start, hub);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const result = await life.chat('你吃饭了吗', 'wechat');
  assert.equal(result.text, '我刚吃完，正在想你。');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.channel, 'wechat');
  assert.equal(sent[0]?.text, result.text);
  assert.equal(store.deliveries({ channel: 'sms' }).length, 0);
  assert.equal(store.deliveries({ channel: 'wechat' })[0]?.status, 'sent');
  const prompt = model.calls[0]?.messages.map((message) => message.content || '').join('\n') || '';
  assert.match(prompt, /微信=可用/);
  assert.match(prompt, /最近现实反馈：还没有出站记录/);
});

test('微信图片工具已经产生现实副作用后，不再额外自动发一条自然文字回复', async (t) => {
  const start = Date.UTC(2026, 0, 1, 12);
  const dir = mkdtempSync(join(tmpdir(), 'little-life-image-reply-'));
  const workDir = join(dir, 'artworks');
  const store = new Store(join(dir, 'life.sqlite'), () => start);
  const artworkId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, `${artworkId}.png`), bytes);
  store.saveArtwork({ id: artworkId, title: '窗边的光', fileName: `${artworkId}.png`, mime: 'image/png', createdAt: start });
  const images: Buffer[] = [];
  const natural: ChannelMessage[] = [];
  const hub = new ChannelHub([{
    channel: 'wechat',
    async send(message) {
      natural.push(message);
      return { status: 'sent' };
    },
  }]);
  const model = new ScriptedModel([
    { text: '', toolCalls: [{ id: 'image-1', name: 'send_wechat_image', arguments: JSON.stringify({ artwork_id: artworkId }) }] },
    { text: '图片发给你了。', toolCalls: [] },
  ]);
  const tools = new ToolHost(store, {
    workDir,
    wechatImage: {
      async sendImage(image) {
        images.push(image);
        return { status: 'sent' };
      },
    },
  }, () => start, hub);
  const life = new LifeEngine(store, model, tools, {
    timeZone: 'Asia/Shanghai',
    maxTokens: 333,
    maxToolRounds: 2,
    autonomousIntervalMs: 60 * 60_000,
  }, () => start, hub);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const result = await life.chat('把刚才那幅画发给我', 'wechat');
  assert.equal(result.text, '图片发给你了。');
  assert.equal(images.length, 1);
  assert.equal(natural.length, 0);
  assert.equal(store.deliveries({ channel: 'wechat' }).length, 1);
});


test('工具 schema 按开关裁剪：未开贴吧不下发 tieba_*，无搜索密钥保留 open_web 去掉 search_web', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const make = (cfg: Partial<import('../src/life.js').LifeConfig>) => {
    const model = new ScriptedModel([{ text: '嗯。', toolCalls: [] }]);
    const dir = mkdtempSync(join(tmpdir(), 'little-life-tools-'));
    const store = new Store(join(dir, 'life.sqlite'), () => now);
    const tools = new ToolHost(store, { workDir: join(dir, 'artworks') }, () => now);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const life = new LifeEngine(store, model, tools, { timeZone: 'Asia/Shanghai', maxTokens: 333, maxToolRounds: 2, autonomousIntervalMs: 60 * 60_000, ...cfg }, () => now);
    return { life, model };
  };
  const off = make({ tiebaEnabled: false, webSearchEnabled: false });
  await off.life.chat('在吗');
  const offNames = off.model.calls[0]!.tools.map((tool) => tool.function.name);
  assert.equal(offNames.some((n) => n.startsWith('tieba_')), false);
  assert.equal(offNames.includes('search_web'), false);
  assert.equal(offNames.includes('open_web'), true);
  assert.ok(offNames.length > 20);

  const on = make({ tiebaEnabled: true, webSearchEnabled: true });
  await on.life.chat('在吗');
  const onNames = on.model.calls[0]!.tools.map((tool) => tool.function.name);
  assert.equal(onNames.some((n) => n.startsWith('tieba_')), true);
  assert.equal(onNames.includes('search_web'), true);

  const legacy = make({});
  await legacy.life.chat('在吗');
  const legacyNames = legacy.model.calls[0]!.tools.map((tool) => tool.function.name);
  assert.equal(legacyNames.includes('search_web'), true);
  assert.equal(legacyNames.some((n) => n.startsWith('tieba_')), false);
});
