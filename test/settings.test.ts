import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from '../src/storage/journal.js';
import { Settings } from '../src/settings.js';

function fixture() {
  const journal = new Journal(':memory:');
  const settings = new Settings(journal, { LLM_API_KEY: 'primary-secret' });
  return { journal, settings };
}

test('备用渠道密钥独立，公开配置剥离两套密钥，留空保持', () => {
  const { journal, settings } = fixture();
  try {
    settings.update({ fallback: { model: 'backup-model', apiKey: 'backup-secret' } });
    const publicConfig = JSON.stringify(settings.public());
    assert.ok(!publicConfig.includes('primary-secret'));
    assert.ok(!publicConfig.includes('backup-secret'));
    settings.update({ primary: { apiKey: '' }, fallback: { apiKey: '' } });
    assert.equal(settings.routes().primary.apiKey, 'primary-secret');
    assert.equal(settings.routes().fallback!.apiKey, 'backup-secret');
    settings.update({ fallback: { apiKey: 'backup-secret-2' } });
    assert.equal(settings.routes().fallback!.apiKey, 'backup-secret-2');
    settings.update({ fallback: null });
    assert.equal(settings.routes().fallback, undefined);
  } finally {
    journal.close();
  }
});

test('贴吧配置：BDUSS 留空保持已存，公开配置脱敏，未知项拒绝', () => {
  const { journal, settings } = fixture();
  try {
    settings.update({ tieba: { bduss: 'super-secret-bduss', enabled: true } });
    assert.equal(settings.get().tieba.bduss, 'super-secret-bduss');
    assert.equal(settings.get().tieba.enabled, true);
    // BDUSS 不进公开配置；提交不带 bduss 字段 = 保持已存
    const publicConfig = JSON.stringify(settings.public());
    assert.ok(!publicConfig.includes('super-secret-bduss'));
    assert.equal((settings.public().tieba as { hasBduss: boolean }).hasBduss, true);
    // 不带 bduss = 保持已存；吧名是工具参数，配置里没有这一项——退役键
    // （forum/replyLimit/hour）不再被静默吞掉，与其余未知键同样拒绝。
    settings.update({ tieba: { enabled: false } });
    assert.equal(settings.get().tieba.bduss, 'super-secret-bduss');
    assert.equal(settings.get().tieba.enabled, false);
    assert.throws(() => settings.update({ tieba: { forum: '大肥鱼' } }), /未知贴吧配置项/);
    assert.throws(() => settings.update({ tieba: { nonsense: 1 } }), /未知贴吧配置项/);
    // 回帖开关独立
    settings.update({ tieba: { replyEnabled: true } });
    assert.equal(settings.get().tieba.replyEnabled, true);
  } finally {
    journal.close();
  }
});

test('NAI 子配置：密钥留空保持已存（保存不带 apiKey 不静默清密钥）', () => {
  const { journal, settings } = fixture();
  try {
    settings.update({
      image: {
        engine: 'nai',
        model: 'gpt-fallback',
        apiKey: 'gpt-key',
        baseUrl: 'https://gpt.example.com',
        nai: {
          baseUrl: 'https://nai.example.com',
          apiKey: 'nai-secret',
          model: 'nai-diffusion-4-5-full',
          steps: 28,
        },
      },
    });
    assert.equal(settings.get().image!.nai!.apiKey, 'nai-secret');
    // 管理页契约「密钥留空 = 保持已存」：提交的 nai 不带 apiKey 字段，
    // 已存密钥必须活着（2026-12-02 事故：nai 合并漏 previous，保存一次
    // 就清密钥，画笔当场报未配置）。
    settings.update({
      image: {
        model: 'gpt-fallback',
        nai: { model: 'nai-diffusion-4-5-full', baseUrl: 'https://nai.example.com', steps: 24 },
      },
    });
    const nai = settings.get().image!.nai!;
    assert.equal(nai.apiKey, 'nai-secret');
    assert.equal(nai.steps, 24);
    assert.equal(settings.get().image!.engine, 'nai');
    // 显式 null 仍然清空（想清就得明确说清）。
    settings.update({ image: { nai: null } });
    assert.equal(settings.get().image!.nai, undefined);
  } finally {
    journal.close();
  }
});

test('NAI 独立凭据：引擎 nai 可只配 nai 子组，不要求 GPT 顶层凭据；半截 NAI 拒绝', () => {
  const { journal, settings } = fixture();
  try {
    settings.update({
      image: {
        engine: 'nai',
        nai: { baseUrl: 'https://nai.example.com/', model: 'nai-diffusion-4-5-full', apiKey: 'k' },
      },
    });
    const image = settings.get().image!;
    assert.equal(image.engine, 'nai');
    assert.equal(image.model, '');
    assert.equal(image.baseUrl, '');
    assert.equal(image.nai!.apiKey, 'k');
    assert.equal(image.nai!.baseUrl, 'https://nai.example.com');
    // 留空 apiKey 的保存沿用已存密钥；从零开始配半截 NAI 则明确拒绝。
    settings.update({ image: { engine: 'nai', nai: { model: 'nai-next' } } });
    assert.equal(settings.get().image!.nai!.model, 'nai-next');
    assert.equal(settings.get().image!.nai!.apiKey, 'k');
    settings.update({ image: null });
    assert.throws(
      () => settings.update({ image: { engine: 'nai', nai: { model: 'only-model' } } }),
      /同时配置/,
    );
    // 清掉 NAI 组时，旧顶层凭据完整仍可保留占位对象（既有契约）。
    settings.update({
      image: { engine: 'nai', model: 'gpt', apiKey: 'g', baseUrl: 'https://gpt.example.com' },
    });
    settings.update({ image: { nai: null } });
    assert.equal(settings.get().image!.nai, undefined);
  } finally {
    journal.close();
  }
});

test('通知配置：env 迁移入库一次，设置里的密钥/通道优先且公开配置脱敏', () => {
  const journal = new Journal(':memory:');
  const notifyOf = (settings: Settings) =>
    settings.public().notify as {
      channel: string;
      url: string;
      title: string;
      hasDeviceKey: boolean;
      configured: boolean;
    };
  try {
    // 旧部署只在 env 里填了 ATRI_SMS_KEY：首次启动迁进设置并落库。
    const seeded = new Settings(journal, { ATRI_SMS_KEY: 'sms-secret-1' });
    assert.equal(seeded.get().notify.channel, 'timelynotify');
    assert.equal(seeded.get().notify.deviceKey, 'sms-secret-1');
    assert.equal(seeded.get().notify.url, 'https://timelynotify.oicode.cn/push');
    assert.equal(notifyOf(seeded).hasDeviceKey, true);
    assert.equal(notifyOf(seeded).configured, true);
    assert.ok(!JSON.stringify(seeded.public()).includes('sms-secret-1'));

    // 已落库后由设置说话：重启时 env 仍带旧 key 也不能覆盖用户保存的新值。
    seeded.update({ notify: { deviceKey: 'sms-secret-2' } });
    const restarted = new Settings(journal, { ATRI_SMS_KEY: 'sms-secret-old' });
    assert.equal(restarted.get().notify.deviceKey, 'sms-secret-2');
    // 留空保持已存；通道可关，密钥还在但不视为已配置。
    restarted.update({ notify: { channel: 'none', deviceKey: '' } });
    assert.equal(restarted.get().notify.deviceKey, 'sms-secret-2');
    assert.equal(restarted.get().notify.channel, 'none');
    assert.equal(notifyOf(restarted).configured, false);
    // 同语义：清掉密钥字段但保留已存密钥。
    restarted.update({ notify: { channel: 'timelynotify' } });
    assert.equal(restarted.get().notify.deviceKey, 'sms-secret-2');
    assert.equal(notifyOf(restarted).configured, true);

    // 校验：未知键、非法通道、带凭据/查询/片段的地址、空标题都拒绝。
    for (const patch of [
      { notify: { nonsense: 1 } },
      { notify: { channel: 'email' } },
      { notify: { url: 'ftp://example.org/push' } },
      { notify: { url: 'https://user:pass@example.org/push' } },
      { notify: { url: 'https://example.org/push?key=1' } },
      { notify: { url: 'https://example.org/push#frag' } },
      { notify: { title: '   ' } },
      { notify: { title: 'x'.repeat(101) } },
      { notify: { deviceKey: 123 } },
    ])
      assert.throws(() => restarted.update(patch));
    // 地址规范化：去尾斜杠，合法自定义地址可保存。
    restarted.update({ notify: { url: 'https://push.example.org/hook/', title: '新标题' } });
    assert.equal(restarted.get().notify.url, 'https://push.example.org/hook');
    assert.equal(restarted.get().notify.title, '新标题');
  } finally {
    journal.close();
  }
  // 没有 env 也没有设置：通知默认关闭。
  const clean = new Journal(':memory:');
  try {
    const fresh = new Settings(clean, {});
    assert.equal(fresh.get().notify.channel, 'none');
    assert.equal(fresh.get().notify.deviceKey, '');
    assert.equal(notifyOf(fresh).configured, false);
  } finally {
    clean.close();
  }
});

test('无效更新不改变内存或持久配置', () => {
  const { journal, settings } = fixture();
  try {
    settings.update({ closeness: 60 });
    for (const patch of [
      { primary: { baseUrl: 'https://user:password@example.org' } },
      { fallback: { baseUrl: 'https://example.org?key=secret' } },
      { heartbeat: 'false' },
      { concurrency: 0 },
      { timezone: 'invalid/zone' },
      { turnTimeoutMs: 5000 },
      { unexpected: true },
    ])
      assert.throws(() => settings.update(patch));
    assert.equal(settings.get().closeness, 60);
    assert.equal(new Settings(journal, {}).get().closeness, 60);
  } finally {
    journal.close();
  }
});

test('配置快照不能从外部修改运行态', () => {
  const { journal, settings } = fixture();
  try {
    const snapshot = settings.get();
    // 配置是冻结的只读真相：误改直接抛错，而不是悄悄污染后谁也看不见。
    assert.throws(() => {
      snapshot.primary.apiKey = 'changed';
    }, TypeError);
    assert.equal(settings.routes().primary.apiKey, 'primary-secret');
  } finally {
    journal.close();
  }
});

test('地址留空保持旧值，首次缺地址给中文报错', () => {
  const { journal, settings } = fixture();
  try {
    // 主渠道清空地址：保持旧值（默认 deepseek），不是裸 Invalid URL。
    settings.update({ primary: { baseUrl: '' } });
    assert.equal(settings.routes().primary.baseUrl, 'https://api.deepseek.com');
    // 向量/画图：有旧值时空串保持旧值；没有旧值时中文报错。
    settings.update({ embedding: { model: 'm', apiKey: 'k', baseUrl: 'https://e.example' } });
    settings.update({ embedding: { model: 'm2' } });
    assert.equal(settings.get().embedding?.model, 'm2');
    assert.equal(settings.get().embedding?.baseUrl, 'https://e.example');
    settings.update({ embedding: null });
    assert.throws(
      () => settings.update({ embedding: { model: 'm', apiKey: 'k' } }),
      /向量服务地址/,
    );
    assert.throws(() => settings.update({ image: { model: 'm', apiKey: 'k' } }), /画图服务地址/);
  } finally {
    journal.close();
  }
});
