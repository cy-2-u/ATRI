import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractMediaRefs,
  extractText,
  isAllowedMediaUrl,
  isVisionMime,
  sniffMediaMime,
  ITEM_TYPE,
} from '../src/wechat/media.js';

// 微信渠道纯函数层（media.ts）：SSRF 防线是出站下载的唯一闸门，魔数
// 识别与附件提取决定她能不能看见他发的东西——全部可离线直测。

test('sniffMediaMime 魔数识别：图片族与边界', () => {
  assert.equal(
    sniffMediaMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/png',
  );
  assert.equal(sniffMediaMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffMediaMime(Buffer.from('GIF89a', 'latin1')), 'image/gif');
  // RIFF 容器按 form 分流：WEBP 进图片、WAVE 进音频。
  assert.equal(
    sniffMediaMime(
      Buffer.concat([
        Buffer.from('RIFF', 'latin1'),
        Buffer.alloc(4),
        Buffer.from('WEBP', 'latin1'),
      ]),
    ),
    'image/webp',
  );
  assert.equal(
    sniffMediaMime(
      Buffer.concat([
        Buffer.from('RIFF', 'latin1'),
        Buffer.alloc(4),
        Buffer.from('WAVE', 'latin1'),
      ]),
    ),
    'audio/wav',
  );
});

test('sniffMediaMime 魔数识别：音频/视频/未知与退化输入', () => {
  assert.equal(sniffMediaMime(Buffer.from('#!SILK_V3', 'latin1')), 'audio/silk');
  // 引导字节偏移的 SILK 也能认出。
  assert.equal(sniffMediaMime(Buffer.from('\x02#!SILK_V3', 'latin1')), 'audio/silk');
  assert.equal(
    sniffMediaMime(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A ', 'latin1')])),
    'audio/mp4',
  );
  assert.equal(
    sniffMediaMime(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom', 'latin1')])),
    'video/mp4',
  );
  assert.equal(sniffMediaMime(Buffer.from('%PDF-1.7', 'latin1')), 'application/pdf');
  assert.equal(sniffMediaMime(Buffer.from('hello world')), null);
  assert.equal(sniffMediaMime(Buffer.alloc(0)), null);
  assert.equal(sniffMediaMime(Buffer.alloc(3)), null); // 不足 4 字节
});

test('isVisionMime 只放行视觉可接受的图片格式', () => {
  assert.equal(isVisionMime('image/png'), true);
  assert.equal(isVisionMime('image/webp'), true);
  assert.equal(isVisionMime('audio/silk'), false);
  assert.equal(isVisionMime(null), false);
  assert.equal(isVisionMime(undefined), false);
});

test('extractMediaRefs 提取附件并容忍类型号撒谎', () => {
  const msg = {
    item_list: [
      { type: ITEM_TYPE.text, text_item: { text: '纯文本' } },
      {
        type: ITEM_TYPE.image,
        image_item: { media: { encrypt_query_param: 'eq1', aes_key: 'k1' } },
      },
      // 类型号写 video 但字段是图片族：声明 kind 无字段，回退扫描认出图片。
      { type: ITEM_TYPE.video, image_item: { media: { full_url: 'https://cdn.example/x.jpg' } } },
      // 语音带转写。
      {
        type: ITEM_TYPE.voice,
        voice_item: { media: { encrypt_query_param: 'eq2' }, text: '他说了句话' },
      },
      // 什么字段都没有的条目：不产出幽灵附件。
      { type: ITEM_TYPE.file },
    ],
  };
  const refs = extractMediaRefs(msg);
  assert.equal(refs.length, 3);
  assert.deepEqual(
    refs.map((ref) => ref.kind),
    ['image', 'image', 'voice'],
  );
  assert.equal(refs[0]!.encryptQueryParam, 'eq1');
  assert.equal(refs[0]!.aesKey, 'k1');
  assert.equal(refs[1]!.fullUrl, 'https://cdn.example/x.jpg');
  assert.equal(refs[2]!.transcript, '他说了句话');
});

test('isAllowedMediaUrl SSRF 防线：白名单内外与攻击面', () => {
  const opts = { cdnBaseUrl: 'https://cdn.weixin.example.com', extraHosts: ['media.self.example'] };
  assert.equal(isAllowedMediaUrl('https://cdn.weixin.example.com/a.jpg', opts), true);
  assert.equal(isAllowedMediaUrl('https://a.weixin.qq.com/b.jpg', opts), true);
  assert.equal(isAllowedMediaUrl('https://media.self.example/c.jpg', opts), true);
  // 攻击面：内网字面量、带凭据、非 http 协议、解析不了的串。
  assert.equal(isAllowedMediaUrl('http://127.0.0.1:3000/healthz', opts), false);
  assert.equal(isAllowedMediaUrl('http://10.0.0.5/x', opts), false);
  assert.equal(isAllowedMediaUrl('http://169.254.169.254/latest/meta-data', opts), false);
  assert.equal(isAllowedMediaUrl('https://user:pass@cdn.weixin.example.com/a', opts), false);
  assert.equal(isAllowedMediaUrl('file:///etc/passwd', opts), false);
  assert.equal(isAllowedMediaUrl('https://evil.example/a.jpg', opts), false);
  assert.equal(isAllowedMediaUrl('not a url', opts), false);
  // 伪装后缀：evil.qq.com.attacker.com 不属于 .qq.com 子域。
  assert.equal(isAllowedMediaUrl('https://evil.qq.com.attacker.com/x', opts), false);
});

test('extractText 拼接文字与语音转写，空消息返回 null', () => {
  const msg = {
    item_list: [
      { type: ITEM_TYPE.text, text_item: { text: '第一句' } },
      { type: ITEM_TYPE.image, image_item: { media: { encrypt_query_param: 'x' } } },
      { type: ITEM_TYPE.voice, voice_item: { text: '语音内容' } },
    ],
  };
  assert.equal(extractText(msg), '第一句\n语音内容');
  // 不收语音转写时只剩文字。
  assert.equal(extractText(msg, { includeVoiceTranscript: false }), '第一句');
  // 全空。
  assert.equal(extractText({ item_list: [{ type: ITEM_TYPE.text }] }), null);
});
