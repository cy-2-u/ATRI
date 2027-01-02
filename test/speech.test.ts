import test from 'node:test';
import assert from 'node:assert/strict';
import { clipReceipt, visibleSpeech } from '../src/speech.js';

test('正文净化去掉工具协议、半截 JSON 和无正文 JSON 信封', () => {
  assert.equal(visibleSpeech('<|im_start|>assistant\n<tool_call>{"name":"send_sms"}</tool_call>你好'), '你好');
  assert.equal(visibleSpeech('{"text":"真实正文"}'), '真实正文');
  assert.equal(visibleSpeech('{"name":"send_sms","arguments":{}'), '');
  assert.equal(visibleSpeech('{"tool_call":{"name":"send_wechat"}}'), '');
  assert.equal(visibleSpeech('<tool_call>{"name":"send_wechat"'), '');
  assert.equal(visibleSpeech('<think>他这是想让我发表情包……用偷瞄吧</think>\n\n看表情包？行啊'), '看表情包？行啊');
  assert.equal(visibleSpeech('<thinking>内部盘算</thinking>真实说出口的话'), '真实说出口的话');
  assert.equal(visibleSpeech('<think>没闭合的思考流半截'), '');
});

test('工具回执保留头尾错误，不再只保留开头四百字', () => {
  const result = clipReceipt(`${'a'.repeat(5_000)}关键失败原因${'b'.repeat(100)}`, 1_000);
  assert.ok(result.length <= 1_010);
  assert.match(result, /中间内容已省略/);
  assert.match(result, /关键失败原因/);
});

test('工具回执默认上限收紧到 2000 字符并保留头尾', () => {
  const result = clipReceipt(`开头${'x'.repeat(4_000)}结尾`);
  assert.ok(result.length <= 2_010);
  assert.ok(result.startsWith('开头'));
  assert.ok(result.endsWith('结尾'));
  assert.match(result, /中间内容已省略/);
});
