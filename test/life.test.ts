import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Completion, Model, ChatMessage, ToolDefinition } from '../src/llm.js';
import { ChannelHub } from '../src/body/channels.js';
import { LifeEngine } from '../src/life.js';
import type { ChannelAdapter, ChannelMessage, DeliveryResult } from '../src/core/ports.js';
import { Store } from '../src/store.js';
import { ToolHost } from '../src/tools.js';

class ScriptedModel implements Model {
  readonly calls: Array<{ messages: ChatMessage[]; maxTokens: number }> = [];

  constructor(private readonly responses: Completion[]) {}

  async complete(messages: ChatMessage[], _tools: ToolDefinition[], maxTokens: number): Promise<Completion> {
    this.calls.push({ messages, maxTokens });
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

  const thought = await env.life.thinkNow();
  assert.equal(thought.text, '今天先把那本书翻到下一章。');
  assert.equal(env.store.events(10).some((event) => event.kind === 'thought'), true);
  assert.equal(env.store.events(10).some((event) => event.kind === 'assistant'), false);
  const before = model.calls.length;

  now += 30 * 60_000;
  const early = await env.life.heartbeat();
  assert.equal(early.thought, false);
  assert.equal(model.calls.length, before);

  now += 40 * 60_000;
  const later = await env.life.heartbeat();
  assert.equal(later.thought, true);
  assert.equal(model.calls.length, before + 1);
});

test('迁移人格与未定时心事进入提示词，了结只改归档状态不联系任何人', async (t) => {
  const now = Date.UTC(2026, 0, 1, 12);
  const model = new ScriptedModel([
    { text: '', toolCalls: [{ id: 'legacy-1', name: 'resolve_legacy_thought', arguments: JSON.stringify({ thought_id: 'old-muse' }) }] },
    { text: '这件事我记住了，但不会假装曾经发过提醒。', toolCalls: [] },
  ]);
  const env = setup(t, model, () => now);
  env.store.saveState({ ...env.store.readState(), name: '亚托莉', relationshipName: '夏生' });
  env.store.setSetting('migration:persona', '旧版延续的人格描述');
  env.store.setSetting('migration:untimedThought:old-muse', { thought: '一句尚未安排的话', createdAt: now - 1000 });
  const result = await env.life.chat('你还记得吗');
  const prompt = model.calls[0]?.messages.map((message) => message.content || '').join('\n') || '';
  assert.match(prompt, /你的名字是亚托莉/);
  assert.match(prompt, /旧版延续的人格描述/);
  assert.match(prompt, /一句尚未安排的话/);
  assert.match(prompt, /编号 old-muse/);
  assert.equal(result.text, '这件事我记住了，但不会假装曾经发过提醒。');
  assert.ok(env.store.setting<{ resolvedAt?: number }>('migration:untimedThought:old-muse', {}).resolvedAt);
  assert.equal(env.store.pendingThoughts().length, 0);
  assert.equal(env.store.deliveries().length, 0);
  const repeat = await env.tools.execute('resolve_legacy_thought', JSON.stringify({ thought_id: 'old-muse' }));
  assert.match(repeat.text, /没有找到/);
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
