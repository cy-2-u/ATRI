import {
  $,
  el,
  enc,
  api,
  empty,
  toast,
  createDropdown,
  timeText,
  uiConfirm,
  uiPrompt,
  uiPickModel,
} from './core.js';

let cfgCache = null;
let sysSection = localStorage.getItem('sysSection') || 'models';
const dirtyFields = new Set();
const dirtyVersions = new Map();
let savingSystem = false;
let usageLoaded = false;
let modelListCache = {};

export const dropdowns = {
  primaryFormat: createDropdown('primary-format', [
    { value: 'openai', label: 'OpenAI Chat' },
    { value: 'responses', label: 'OpenAI Responses' },
  ]),
  fallbackFormat: createDropdown('fallback-format', [
    { value: 'openai', label: 'OpenAI Chat' },
    { value: 'responses', label: 'OpenAI Responses' },
  ]),
  imageEngine: createDropdown(
    'image-engine',
    [
      { value: 'gpt', label: 'GPT（自然语言提示）' },
      { value: 'nai', label: 'NAI（danbooru tag）' },
    ],
    () => toggleVisibility(),
  ),
  notifyChannel: createDropdown(
    'notify-channel',
    [
      { value: 'none', label: '不启用' },
      { value: 'timelynotify', label: 'timelynotify 设备推送' },
    ],
    () => toggleVisibility(),
  ),
};

function setVal(id, v) {
  const n = $(id);
  if (n) n.value = v ?? '';
}
function getVal(id) {
  return $(id)?.value ?? '';
}
function isDirty() {
  return dirtyFields.size > 0;
}
export const isSystemDirty = isDirty;

export async function discardSystemEdits() {
  dirtyFields.clear();
  dirtyVersions.clear();
  updateSavebar();
  const cfg = await api('/api/config');
  cfgCache = cfg;
  fillSystem(cfg);
}
function updateSavebar() {
  const bar = $('system-savebar');
  if (bar) bar.hidden = !isDirty();
}

export function markSysDirty(id) {
  if (id) {
    dirtyFields.add(id);
    dirtyVersions.set(id, (dirtyVersions.get(id) || 0) + 1);
  }
  updateSavebar();
}

window.addEventListener('atri:sys-dirty', (e) => markSysDirty(e.detail?.id));

export function fillSystem(cfg) {
  if (isDirty()) return; // 正在编辑时不覆盖他的输入
  cfgCache = cfg;
  setVal('primary-model', cfg.primary?.model);
  setVal('primary-url', cfg.primary?.baseUrl);
  setVal('primary-key', '');
  dropdowns.primaryFormat.set(cfg.primary?.format || 'openai');
  $('primary-vision').checked = Boolean(cfg.primary?.vision);
  setVal('primary-temp', cfg.primary?.temperature ?? 1);
  setVal('primary-timeout', Math.round((cfg.primary?.timeoutMs || 90000) / 1000));
  setVal('primary-max-tokens', cfg.primary?.maxTokens || 8192);
  setVal('primary-retries', cfg.primary?.retries ?? 2);
  const pk = $('primary-key-state');
  if (pk) pk.textContent = cfg.primary?.hasApiKey ? '（已保存，留空不改）' : '';

  const fb = cfg.fallback;
  $('fallback-on').checked = Boolean(fb);
  if (fb) {
    setVal('fallback-model', fb.model);
    setVal('fallback-url', fb.baseUrl);
    setVal('fallback-key', '');
    dropdowns.fallbackFormat.set(fb.format || 'openai');
    $('fallback-vision').checked = Boolean(fb.vision);
    setVal('fallback-temp', fb.temperature ?? 1);
    setVal('fallback-timeout', Math.round((fb.timeoutMs || 90000) / 1000));
    setVal('fallback-max-tokens', fb.maxTokens || 8192);
    setVal('fallback-retries', fb.retries ?? 1);
    $('fallback-key-state').textContent = fb.hasApiKey ? '（已保存，留空不改）' : '';
  }

  $('sandbox-on').checked = cfg.sandbox?.enabled !== false;
  $('sandbox-net').checked = cfg.sandbox?.network !== false;
  setVal('sandbox-size', cfg.sandbox?.sizeLimitMb ?? 512);
  setVal('sandbox-memory', cfg.sandbox?.memoryLimitMb ?? 2048);

  setVal('web-key', '');
  $('web-key-state').textContent = cfg.hasWebSearchKey ? '（已保存，留空不改）' : '';
  const emb = cfg.embedding;
  $('embedding-on').checked = Boolean(emb);
  if (emb) {
    setVal('embedding-model', emb.model);
    setVal('embedding-url', emb.baseUrl);
    setVal('embedding-key', '');
    $('embedding-key-state').textContent = emb.hasApiKey ? '（已保存，留空不改）' : '';
  }

  const im = cfg.image;
  $('image-on').checked = Boolean(im);
  if (im) {
    dropdowns.imageEngine.set(im.engine || 'gpt');
    setVal('image-model', im.model);
    setVal('image-url', im.baseUrl);
    setVal('image-key', '');
    $('image-key-state').textContent = im.hasApiKey ? '（已保存）' : '';
    setVal('image-nai-model', im.nai?.model);
    setVal('image-nai-steps', im.nai?.steps ?? 28);
    setVal('image-nai-url', im.nai?.baseUrl);
    setVal('image-nai-key', '');
    $('image-nai-key-state').textContent = im.nai?.hasApiKey ? '（已保存）' : '';
  }

  $('tieba-on').checked = Boolean(cfg.tieba?.enabled);
  $('tieba-reply').checked = Boolean(cfg.tieba?.replyEnabled);
  setVal('tieba-bduss', '');
  $('tieba-bduss-state').textContent = cfg.tieba?.hasBduss ? '（已保存，留空不改）' : '';

  dropdowns.notifyChannel.set(cfg.notify?.channel || 'none');
  setVal('notify-key', '');
  $('notify-key-state').textContent = cfg.notify?.hasDeviceKey ? '（已保存）' : '';
  setVal('notify-url', cfg.notify?.url);
  setVal('notify-title', cfg.notify?.title);

  const wd = cfg.webdav;
  $('webdav-on').checked = Boolean(wd);
  if (wd) {
    setVal('webdav-url', wd.url);
    setVal('webdav-user', wd.user);
    setVal('webdav-password', '');
    $('webdav-password-state').textContent = wd.hasPassword ? '（已保存）' : '';
  }

  const navModels = $('sys-nav-models-state');
  if (navModels)
    navModels.textContent = `${cfg.primary?.model || '未设置'}${cfg.fallback ? ' · 有备用' : ''}`;
  toggleVisibility();
  updateSavebar();
  syncKeyPlaceholders();
}

/** 已保存但值为空的密钥框用圆点占位，避免看起来像丢了密钥 */
function syncKeyPlaceholders() {
  const pairs = [
    ['primary-key', $('primary-key-state')?.textContent],
    ['fallback-key', $('fallback-key-state')?.textContent],
    ['web-key', $('web-key-state')?.textContent],
    ['embedding-key', $('embedding-key-state')?.textContent],
    ['image-key', $('image-key-state')?.textContent],
    ['image-nai-key', $('image-nai-key-state')?.textContent],
    ['tieba-bduss', $('tieba-bduss-state')?.textContent],
    ['notify-key', $('notify-key-state')?.textContent],
    ['webdav-password', $('webdav-password-state')?.textContent],
  ];
  for (const [id, stateText] of pairs) {
    const input = $(id);
    if (!input) continue;
    const saved = String(stateText || '').includes('已保存');
    input.placeholder = saved ? '••••••••••••' : '';
  }
}

function toggleVisibility() {
  const show = (id, on) => {
    const n = $(id);
    if (n) n.hidden = !on;
  };
  show('fallback-fields', $('fallback-on').checked);
  show('embedding-fields', $('embedding-on').checked);
  show('image-fields', $('image-on').checked);
  show('image-gpt-fields', dropdowns.imageEngine.value !== 'nai');
  show('image-nai-fields', dropdowns.imageEngine.value === 'nai');
  show('notify-fields', dropdowns.notifyChannel.value !== 'none');
  show('webdav-fields', $('webdav-on').checked);
  $('image-engine')?.closest('.card')?.classList.toggle('off', !$('image-on').checked);
}

function buildPatch() {
  const prev = cfgCache || {};
  const ep = (prefix, dropdown, existing) => ({
    format: dropdown.value,
    baseUrl: getVal(prefix + '-url').trim(),
    model: getVal(prefix + '-model').trim(),
    apiKey: getVal(prefix + '-key').trim(),
    vision: $(prefix + '-vision').checked,
    temperature: Number(getVal(prefix + '-temp') || 1),
    timeoutMs: Math.min(300, Math.max(5, Number(getVal(prefix + '-timeout') || 90))) * 1000,
    maxTokens: Math.min(65536, Math.max(256, Number(getVal(prefix + '-max-tokens') || 8192))),
    retries: Math.min(4, Math.max(0, Number(getVal(prefix + '-retries') ?? 1))),
    ...(existing?.reasoningEffort ? { reasoningEffort: existing.reasoningEffort } : {}),
  });
  const patch = {
    primary: ep('primary', dropdowns.primaryFormat, prev.primary),
    fallback: $('fallback-on').checked
      ? ep('fallback', dropdowns.fallbackFormat, prev.fallback || undefined)
      : null,
    sandbox: {
      enabled: $('sandbox-on').checked,
      network: $('sandbox-net').checked,
      sizeLimitMb: Number(getVal('sandbox-size') || 512),
      memoryLimitMb: Number(getVal('sandbox-memory') || 2048),
      timeoutMs: prev.sandbox?.timeoutMs || 600000,
    },
    webSearchKey: getVal('web-key').trim() || undefined,
    tieba: {
      enabled: $('tieba-on').checked,
      replyEnabled: $('tieba-reply').checked,
      bduss: getVal('tieba-bduss').trim() || undefined,
    },
    notify: {
      channel: dropdowns.notifyChannel.value,
      deviceKey: getVal('notify-key').trim() || undefined,
      url: getVal('notify-url').trim(),
      title: getVal('notify-title').trim(),
    },
  };
  if ($('embedding-on').checked) {
    patch.embedding = {
      baseUrl: getVal('embedding-url').trim(),
      model: getVal('embedding-model').trim(),
      apiKey: getVal('embedding-key').trim() || undefined,
    };
  } else if (prev.embedding) patch.embedding = null;

  if ($('image-on').checked) {
    const engine = dropdowns.imageEngine.value;
    patch.image = {
      engine,
      model: getVal('image-model').trim(),
      baseUrl: getVal('image-url').trim() || (engine === 'gpt' ? getVal('primary-url').trim() : ''),
      apiKey: getVal('image-key').trim() || undefined,
      ...(engine === 'nai'
        ? {
            nai: {
              baseUrl: getVal('image-nai-url').trim(),
              apiKey: getVal('image-nai-key').trim() || undefined,
              model: getVal('image-nai-model').trim(),
              steps: Number(getVal('image-nai-steps') || 28),
            },
          }
        : {}),
    };
  } else if (prev.image) patch.image = null;

  if ($('webdav-on').checked) {
    patch.webdav = {
      url: getVal('webdav-url').trim(),
      user: getVal('webdav-user').trim(),
      password: getVal('webdav-password').trim() || undefined,
    };
  } else if (prev.webdav) patch.webdav = null;
  return patch;
}

function applySysSectionUi(next) {
  sysSection = next;
  localStorage.setItem('sysSection', next);
  for (const b of document.querySelectorAll('.sys-nav-item'))
    b.classList.toggle('selected', b.dataset.sys === next);
  for (const p of document.querySelectorAll('[data-sys-panel]')) {
    const on = p.dataset.sysPanel === next;
    p.hidden = !on;
    p.classList.toggle('selected', on);
  }
}

export function setSysSection(next) {
  applySysSectionUi(next);
  if (next === 'status') {
    usageLoaded = true;
    loadUsage();
    loadFootprint();
    loadSandboxMeta();
  }
  if (next === 'sandbox') loadSandbox();
  if (next === 'live') loadLiveCalls();
}

export function refreshStatusPanel() {
  if (sysSection === 'status') {
    loadUsage();
    loadFootprint();
  }
}

let savedRefreshFn;
async function saveSystem() {
  if (savingSystem) return;
  savingSystem = true;
  const btn = $('save-system-float');
  const sentVersions = new Map(dirtyVersions);
  if (btn) {
    btn.disabled = true;
    btn.textContent = '保存中…';
  }
  try {
    await api('/api/config', { method: 'PUT', body: buildPatch() });
    // 只清本次提交前已有的版本号：保存途中用户继续改的字段保持未保存状态，不被吞掉
    for (const [key, ver] of sentVersions)
      if ((dirtyVersions.get(key) || 0) === ver) {
        dirtyVersions.delete(key);
        dirtyFields.delete(key);
      }
    updateSavebar();
    cfgCache = await api('/api/config');
    fillSystem(cfgCache);
    savedRefreshFn?.();
    toast(isDirty() ? '已保存刚才的修改，当前还有未保存的新编辑' : '已保存');
  } catch (e) {
    toast(`保存失败（你的修改还在，可重试）：${e.message}`, true);
  } finally {
    savingSystem = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '保存修改';
    }
  }
}

// ---------- 渠道与状态 ----------
async function testLlm(channel) {
  toast(`正在测试${channel === 'fallback' ? '备用' : '主'}渠道…`);
  try {
    const r = await api('/api/test-llm', { method: 'POST', body: { channel } });
    if (!r.ok) return toast(`连不上：${r.error}`, true);
    toast(
      `${r.model} 连通正常（${(r.latencyMs / 1000).toFixed(1)}s），指令遵循：${r.persona?.ok ? '通过' : '未通过（回复：' + (r.persona?.reply || '') + '）'}`,
      !r.persona?.ok,
    );
    refreshChannelHealth();
  } catch (e) {
    toast(e.message, true);
  }
}

export async function refreshChannelHealth() {
  const box = $('channel-health');
  const r = await api('/api/llm-calls?limit=120').catch(() => null);
  if (!r) return;
  const calls = r.calls || [];
  const count = (ch, okOnly, failedOnly) =>
    calls.filter((c) => c.channel === ch && (okOnly ? c.ok : failedOnly ? !c.ok : true)).length;
  const ch = r.channel || {};
  const primaryCooling = Boolean(ch.cooling || (ch.cooldownUntil && ch.cooldownUntil > Date.now()));
  const pState = primaryCooling
    ? { text: '冷却中', cls: 'cool' }
    : ch.failures
      ? { text: `连错 ${ch.failures} 次`, cls: 'warn' }
      : { text: '正常', cls: 'ok' };

  const pPill = $('primary-channel-pill');
  if (pPill) {
    pPill.replaceChildren(
      el('span', undefined, `channel-dot ${pState.cls}`),
      el('span', pState.text, 'channel-pill-text'),
    );
  }
  const fPill = $('fallback-channel-pill');
  if (fPill) {
    const hasFb = Boolean($('fallback-on')?.checked);
    fPill.replaceChildren(
      el('span', undefined, `channel-dot ${hasFb ? 'ok' : 'idle'}`),
      el('span', hasFb ? '已启用' : '未启用', 'channel-pill-text'),
    );
  }

  if (!box) return;
  box.replaceChildren();
  const makeCard = (title, st, ok, fail, lastError) => {
    const total = ok + fail;
    const rate = total ? Math.round((ok / total) * 100) : null;
    const card = el('div', undefined, 'channel-health-card');
    const head = el('div', undefined, 'channel-health-head');
    head.append(el('strong', title), el('span', st.text, `channel-state-tag ${st.cls}`));
    card.append(
      head,
      el(
        'p',
        rate !== null ? `成功率 ${rate}%（成功 ${ok} · 失败 ${fail}）` : '近 24 小时还没有请求记录',
        'channel-health-nums',
      ),
    );
    if (lastError)
      card.append(el('p', `最近异常：${String(lastError).slice(0, 120)}`, 'channel-health-err'));
    return card;
  };
  const fbOk = count('fallback', true, false);
  const fbFail = count('fallback', false, true);
  const fbUsed = fbOk + fbFail > 0 || Boolean($('fallback-on')?.checked);
  box.append(
    makeCard(
      '主渠道',
      pState,
      count('primary', true, false),
      count('primary', false, true),
      ch.lastError,
    ),
    makeCard(
      '备用承接',
      primaryCooling
        ? { text: '已接管', cls: 'warn' }
        : fbUsed
          ? { text: '待命', cls: 'idle' }
          : { text: '未启用', cls: 'idle' },
      fbOk,
      fbFail,
    ),
  );
}

export async function loadLiveCalls() {
  const box = $('live-list');
  if (!box) return;
  const r = await api('/api/llm-calls?limit=100').catch(() => null);
  if (!r) return;
  const s = r.summary || { total: 0, ok: 0, avgLatencyMs: 0, capHits: 0 };
  $('live-kpis').textContent =
    `近 24h 共 ${s.total} 次调用 · 成功 ${s.ok} 次 · 平均耗时 ${(s.avgLatencyMs / 1000).toFixed(1)}s · 截断 ${s.capHits} 次${r.channel?.cooling ? ' · 主渠道冷却中' : ''}`;
  box.replaceChildren();
  if (!r.calls?.length) return empty(box, '还没有模型调用记录。');
  for (const c of r.calls) {
    const item = el('div', undefined, 'entry live-call-item' + (c.ok ? '' : ' failed'));
    item.append(
      el(
        'div',
        `${c.ok ? '✅' : c.purpose?.includes('truncated') ? '✂️' : '❌'} ${c.purpose} · ${c.channel} · ${c.model} · ${(c.latency_ms / 1000).toFixed(2)}s`,
        'entry-body',
      ),
      el(
        'div',
        `输入 ${c.input}（缓存命中 ${c.cached}）→ 输出 ${c.output} tok · finish=${c.finish || '-'}${c.detail ? ' · ' + String(c.detail).slice(0, 100) : ''} · ${timeText(c.at)}`,
        'entry-time',
      ),
    );
    box.append(item);
  }
}

export async function loadUsage() {
  const rows = await api('/api/usage?days=7').catch(() => []);
  const grid = $('usage-grid');
  if (!grid) return;
  grid.replaceChildren();
  const byDay = new Map();
  for (const r of rows) {
    const t = byDay.get(r.day) || { calls: 0, input: 0, output: 0, cached: 0 };
    t.calls += r.calls;
    t.input += r.input;
    t.output += r.output;
    t.cached += r.cached;
    byDay.set(r.day, t);
  }
  if (!byDay.size) {
    empty(grid, '还没有模型调用。');
    $('usage-kpis').textContent = '';
    return;
  }
  const sorted = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const chart = $('usage-chart');
  chart.replaceChildren();
  const maxIn = Math.max(...sorted.map(([, t]) => t.input), 1);
  for (const [day, t] of sorted) {
    const col = el('div', undefined, 'usage-col');
    const wrap = el('div', undefined, 'usage-bar-wrap');
    const bar = el('div', undefined, 'usage-bar');
    bar.style.height = `${Math.max(4, Math.round((t.input / maxIn) * 100))}%`;
    wrap.append(bar);
    col.append(wrap, el('span', day.slice(8) + '日', 'usage-col-label'));
    col.title = `${day}：${t.calls} 次调用，输入 ${t.input}，输出 ${t.output}，缓存命中 ${t.cached}`;
    chart.append(col);
  }
  const sum = rows.reduce(
    (a, r) => ({
      calls: a.calls + r.calls,
      in: a.in + r.input,
      out: a.out + r.output,
      cached: a.cached + r.cached,
    }),
    { calls: 0, in: 0, out: 0, cached: 0 },
  );
  $('usage-kpis').textContent =
    `7 天共 ${sum.calls} 次调用 · 输入 ${(sum.in / 10000).toFixed(1)} 万 · 输出 ${(sum.out / 10000).toFixed(1)} 万 · 缓存占比 ${sum.in ? Math.round((sum.cached / sum.in) * 100) : 0}%`;
  for (const [day, t] of [...sorted].reverse()) {
    const line = el('div', undefined, 'entry usage-day');
    line.append(
      el('span', `${day.slice(5)}（${t.calls} 次）`, 'usage-day-label'),
      el(
        'span',
        `输入 ${(t.input / 1000).toFixed(1)}k（缓存 ${(t.cached / 1000).toFixed(1)}k）· 输出 ${(t.output / 1000).toFixed(1)}k`,
        'usage-day-count',
      ),
    );
    grid.append(line);
  }
  api('/api/embeddings')
    .then((e) => {
      if ($('embeddings-state'))
        $('embeddings-state').textContent = e.model
          ? `向量模型 ${e.model}，待补向量 ${e.pending} 条`
          : '向量服务未配置';
    })
    .catch(() => undefined);
}

const failureState = { events: [], open: false, expanded: new Set(), query: '', rendered: false };

function failureDetail(e) {
  let text = e.content;
  let source = '';
  try {
    const p = JSON.parse(e.content);
    source = typeof p.kind === 'string' ? p.kind : typeof p.tool === 'string' ? p.tool : '';
    text = p.error || p.message || p.text || p.content || JSON.stringify(p);
  } catch {
    /* 原文 */
  }
  return { source: source || '运行', text: String(text) };
}

function buildFailureSection() {
  const section = el('div', undefined, 'failure-section');
  const head = el('div', undefined, 'failure-head');
  const toggle = el('button', undefined, 'failure-toggle');
  toggle.type = 'button';
  toggle.id = 'failure-toggle-all';
  toggle.onclick = () => {
    failureState.open = !failureState.open;
    renderFailureList();
  };
  head.append(toggle);

  const tools = el('div', undefined, 'failure-tools');
  const input = el('input', undefined, 'failure-search');
  input.type = 'search';
  input.placeholder = '筛选错误…';
  input.setAttribute('aria-label', '筛选错误记录');
  input.value = failureState.query;
  input.oninput = () => {
    failureState.query = input.value;
    failureState.open = true;
    renderFailureList();
  };
  const expandBtn = el('button', '全部展开', 'btn ghost small');
  expandBtn.type = 'button';
  expandBtn.onclick = () => {
    failureState.open = true;
    for (const e of failureState.events) failureState.expanded.add(e.id);
    renderFailureList();
  };
  const collapseBtn = el('button', '全部收起', 'btn ghost small');
  collapseBtn.type = 'button';
  collapseBtn.onclick = () => {
    failureState.expanded.clear();
    renderFailureList();
  };
  tools.append(input, expandBtn, collapseBtn);
  const list = el('div', undefined, 'failure-list');
  list.id = 'failure-list';
  section.append(head, tools, list);
  return section;
}

function renderFailureList() {
  const list = document.querySelector('#footprint-panel .failure-list');
  const headBtn = $('failure-toggle-all');
  if (!list || !headBtn) return;
  const events = failureState.events
    .slice()
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 50)
    .map((e) => ({ e, ...failureDetail(e) }));
  const q = failureState.query.trim().toLowerCase();
  const shown = q
    ? events.filter((x) => x.text.toLowerCase().includes(q) || x.source.toLowerCase().includes(q))
    : events;

  headBtn.replaceChildren(
    el('span', failureState.open ? '▾' : '▸', 'failure-chevron'),
    el('span', `最近失败记录（${events.length}）`, 'failure-head-title'),
    el('span', failureState.open ? '点击收起' : '点击展开', 'hint'),
  );
  const tools = list.parentElement.querySelector('.failure-tools');
  if (tools) tools.hidden = !failureState.open;
  list.hidden = !failureState.open;

  list.replaceChildren();
  if (!shown.length) {
    list.append(
      el('p', q ? '没有匹配的错误。' : '最近没有失败记录，一切顺利。', 'sandbox-empty-hint'),
    );
    return;
  }
  for (const item of shown.slice(0, 30)) {
    const { e, source, text } = item;
    const open = failureState.expanded.has(e.id) || Boolean(q);
    const row = el('div', undefined, 'failure-item' + (open ? ' open' : ''));
    const headBtnItem = el('button', undefined, 'failure-item-head');
    headBtnItem.type = 'button';
    headBtnItem.setAttribute('aria-expanded', String(open));
    headBtnItem.append(
      el('span', open ? '▾' : '▸', 'failure-chevron'),
      el('span', source, 'tag'),
      el('span', timeText(e.created_at), 'entry-time'),
      el('span', text.slice(0, 64) + (text.length > 64 ? '…' : ''), 'failure-summary'),
    );
    headBtnItem.onclick = () => {
      if (failureState.expanded.has(e.id)) failureState.expanded.delete(e.id);
      else failureState.expanded.add(e.id);
      renderFailureList();
    };
    row.append(headBtnItem);
    if (open) row.append(el('div', text.slice(0, 1200), 'failure-full'));
    list.append(row);
  }
}

async function loadFootprint() {
  const deedsBox = $('deeds-panel');
  if (deedsBox) {
    const deeds = await api('/api/footprint').catch(() => []);
    deedsBox.replaceChildren();
    const labeled = deeds.filter((d) => d.label).slice(0, 10);
    if (!labeled.length) deedsBox.append(el('p', '最近还没用工具做点什么。', 'hint'));
    for (const d of labeled) {
      const item = el('div', undefined, 'entry');
      item.append(
        el(
          'div',
          `${d.ok ? '✓' : '✗'} ${d.label}${d.summary ? `：${String(d.summary).slice(0, 80)}` : ''}`,
          'entry-body',
        ),
        el('div', timeText(d.at), 'entry-time'),
      );
      deedsBox.append(item);
    }
  }

  const box = $('footprint-panel');
  if (!box) return;
  const events = await api('/api/events?kinds=failure&limit=60').catch(() => []);
  if (!failureState.rendered || !box.querySelector('#failure-list')) {
    failureState.rendered = true;
    box.replaceChildren(buildFailureSection());
  }
  failureState.events = events;
  renderFailureList();
}

// ---------- 沙箱文件浏览 ----------
let sbDir = '.';
const sbExpanded = new Set(['.']);
let sbSelected = '';
let sbPreviewDirty = false;
let sbOpenSeq = 0;

async function loadSandboxMeta() {
  const st = await api('/api/sandbox').catch(() => ({ enabled: false }));
  const elState = $('sandbox-state');
  if (elState)
    elState.textContent = st.enabled
      ? `沙箱运行中：${st.usage?.files ?? 0} 个文件，占用 ${((st.usage?.bytes || 0) / 1024 / 1024).toFixed(1)} MB`
      : '沙箱未启用';
  const tb = $('sandbox-toolbar');
  if (tb) tb.hidden = !st.enabled;
}

export async function loadSandbox() {
  const meta = await api('/api/sandbox').catch(() => ({ enabled: false }));
  await loadSandboxMeta();
  const root = $('sandbox-files');
  if (!root) return;
  if (!meta.enabled) {
    empty(root, '沙箱未启用');
    return;
  }
  root.replaceChildren();
  try {
    await renderTreeLevel(root, '.', 0);
  } catch (e) {
    empty(root, e.message);
  }
}

async function renderTreeLevel(parentEl, dir, depth) {
  const data = await api(`/api/sandbox/files?path=${enc(dir)}`);
  for (const entry of data.entries || []) {
    const full = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    const isDir = entry.kind === 'directory';
    const row = el('div', undefined, 'sandbox-file-row');
    if (!isDir && sbSelected === full) row.classList.add('selected');
    row.style.paddingLeft = '8px';
    row.title = full;
    const label = el(
      'span',
      `${isDir ? (sbExpanded.has(full) ? '📂' : '📁') : '📄'} ${entry.name}`,
      'sandbox-file-label',
    );
    row.append(label);
    row.onclick = async (ev) => {
      ev.stopPropagation();
      if (isDir) {
        if (sbExpanded.has(full)) sbExpanded.delete(full);
        else {
          sbExpanded.add(full);
          sbDir = full;
        }
        renderBreadcrumb();
        await loadSandbox();
      } else {
        sbDir = dir;
        renderBreadcrumb();
        await openSandboxFile(full);
      }
    };
    const del = el('button', '删', 'btn ghost small');
    del.type = 'button';
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (isDir && !(await uiConfirm(`删除文件夹 ${full} 及其全部内容？`, { okLabel: '删除' })))
        return;
      try {
        await api('/api/sandbox/delete', {
          method: 'POST',
          body: { path: full, recursive: isDir },
        });
        toast('已删除');
        loadSandbox();
      } catch (e) {
        toast(e.message, true);
      }
    };
    row.append(del);
    parentEl.append(row);
    if (isDir && sbExpanded.has(full)) {
      const sub = el('div', undefined, 'sandbox-subtree');
      parentEl.append(sub);
      try {
        await renderTreeLevel(sub, full, depth + 1);
      } catch {
        /* ignore */
      }
    }
  }
}

async function openSandboxFile(path) {
  const preview = $('sandbox-file-preview');
  if (!preview) return;
  if (sbPreviewDirty && sbSelected && sbSelected !== path) {
    if (
      !(await uiConfirm(`文件 ${sbSelected} 有未保存的修改，切换会丢弃，确定切换吗？`, {
        okLabel: '仍要切换',
      }))
    )
      return;
  }
  const seq = ++sbOpenSeq;
  sbSelected = path;
  for (const n of document.querySelectorAll('#sandbox-files .sandbox-file-row')) {
    n.classList.toggle('selected', n.title === path);
  }
  sbPreviewDirty = false;
  preview.replaceChildren(el('p', '读取中…', 'hint'));
  try {
    if (/\.(png|jpe?g|gif|webp)$/i.test(path)) {
      preview.replaceChildren();
      const img = el('img');
      img.src = `/api/sandbox/raw?path=${enc(path)}`;
      img.style.maxWidth = '100%';
      preview.append(img);
      return;
    }
    const r = await api(`/api/sandbox/file?path=${enc(path)}`);
    if (seq !== sbOpenSeq || sbSelected !== path) return; // 期间又点了别的文件：旧响应不覆盖新预览
    preview.replaceChildren();
    preview.append(el('p', path, 'row-title'));
    const ta = el('textarea');
    ta.className = 'sandbox-preview-body';
    ta.rows = 14;
    ta.style.width = '100%';
    ta.value = r.content || '';
    ta.oninput = () => {
      sbPreviewDirty = true;
    };
    const save = el('button', '保存文件', 'btn primary small');
    save.type = 'button';
    save.onclick = async () => {
      try {
        await api('/api/sandbox/file', { method: 'PUT', body: { path, content: ta.value } });
        sbPreviewDirty = false;
        toast('文件已保存');
      } catch (e) {
        toast(e.message, true);
      }
    };
    preview.append(ta, save);
  } catch (e) {
    if (seq === sbOpenSeq && sbSelected === path)
      preview.replaceChildren(el('p', e.message, 'hint'));
  }
}

export function bindSystem(refreshConfig) {
  savedRefreshFn = typeof refreshConfig === 'function' ? refreshConfig : null;
  for (const b of document.querySelectorAll('.sys-nav-item'))
    b.addEventListener('click', () => {
      const next = b.dataset.sys;
      // 离开 status 再回来也应能看到最新用量；没改动的脏标记不影响状态面板
      if (next !== 'status') usageLoaded = false;
      setSysSection(next);
    });
  const sysContent = document.querySelector('.sys-content');
  sysContent?.addEventListener('input', (e) => {
    const id = e.target?.id;
    if (id && !['sandbox-search'].includes(id)) markSysDirty(id);
  });
  sysContent?.addEventListener('change', (e) => {
    toggleVisibility();
    if (e.target?.id) markSysDirty(e.target.id);
  });

  $('save-system-float')?.addEventListener('click', saveSystem);
  $('discard-system')?.addEventListener('click', async () => {
    dirtyFields.clear();
    dirtyVersions.clear();
    updateSavebar();
    cfgCache = await api('/api/config');
    fillSystem(cfgCache);
  });
  $('test-llm')?.addEventListener('click', () => testLlm('primary'));
  $('test-llm-fallback')?.addEventListener('click', () => testLlm('fallback'));
  $('test-embedding')?.addEventListener('click', async () => {
    const r = await api('/api/test-embedding', { method: 'POST' });
    if ($('embeddings-state'))
      $('embeddings-state').textContent = r.ok
        ? `连通正常（${(r.latencyMs / 1000).toFixed(1)}s，维度 ${r.dims}）`
        : `失败：${r.error}`;
  });
  const fetchModels = async (channel) => {
    const prefix = channel === 'fallback' ? 'fallback' : 'primary';
    const btn = $(prefix === 'primary' ? 'fetch-models' : 'fetch-models-fallback');
    if (btn?.disabled) return;
    const prevLabel = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '拉取中…';
    }
    let r;
    try {
      r = await api('/api/models', {
        method: 'POST',
        body: { channel, baseUrl: getVal(prefix + '-url'), apiKey: getVal(prefix + '-key') },
      });
    } catch (err) {
      toast(err.message || '拉取模型失败', true);
      return;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevLabel || '拉取模型';
      }
    }
    if (!r.models?.length) return toast(r.error || '拉不到模型列表', true);
    modelListCache[channel] = r.models;
    const cur = getVal(prefix + '-model');
    const chosen = await uiPickModel(r.models, cur);
    if (!chosen) return;
    setVal(prefix + '-model', chosen);
    markSysDirty(prefix + '-model');
  };
  $('fetch-models')?.addEventListener('click', () => fetchModels('primary'));
  $('fetch-models-fallback')?.addEventListener('click', () => fetchModels('fallback'));

  $('sandbox-refresh')?.addEventListener('click', () => loadSandbox());
  $('sandbox-collapse-all')?.addEventListener('click', () => {
    sbExpanded.clear();
    sbExpanded.add('.');
    loadSandbox();
  });
  $('sandbox-new-folder')?.addEventListener('click', async () => {
    const name = await uiPrompt('新文件夹名（可含子路径）', { title: '新建文件夹' });
    if (!name) return;
    try {
      await api('/api/sandbox/mkdir', {
        method: 'POST',
        body: { path: sbDir === '.' ? name : `${sbDir}/${name}` },
      });
      loadSandbox();
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('sandbox-new-file')?.addEventListener('click', async () => {
    const name = await uiPrompt('新文件名', { title: '新建文件' });
    if (!name) return;
    const p = sbDir === '.' ? name : `${sbDir}/${name}`;
    try {
      await api('/api/sandbox/file', { method: 'PUT', body: { path: p, content: '' } });
      await loadSandbox();
      openSandboxFile(p);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('sandbox-upload-btn')?.addEventListener('click', () => $('sandbox-upload-input')?.click());
  $('sandbox-upload-input')?.addEventListener('change', async (e) => {
    try {
      for (const file of e.target.files || []) {
        const b64 = await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result).split(',')[1]);
          r.onerror = rej;
          r.readAsDataURL(file);
        });
        await api('/api/sandbox/file', {
          method: 'PUT',
          body: { path: sbDir === '.' ? file.name : `${sbDir}/${file.name}`, base64: b64 },
        });
      }
      toast('上传完成');
    } catch (err) {
      toast(`上传失败：${err.message}`, true);
    } finally {
      e.target.value = '';
      loadSandbox();
    }
  });

  $('backup-now')?.addEventListener('click', async () => {
    if ($('webdav-on').checked && isDirty()) await saveSystem();
    if ($('backup-state')) $('backup-state').textContent = '正在备份（含数据库、作品与她的家）…';
    try {
      const r = await api('/api/backup', { method: 'POST' });
      if ($('backup-state')) $('backup-state').textContent = `备份完成：${r.state?.at || '刚刚'}`;
      toast('备份完成');
    } catch (e) {
      if ($('backup-state')) $('backup-state').textContent = `备份失败：${e.message}`;
    }
  });

  $('live-refresh')?.addEventListener('click', loadLiveCalls);

  // 沙箱高级容量折叠开关（此前 HTML 有按钮但无人绑定，点不开）
  $('sandbox-advanced-toggle')?.addEventListener('click', () => {
    const panel = $('sandbox-advanced');
    const btn = $('sandbox-advanced-toggle');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    btn?.setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
  });

  // 面包屑跳转（委托处理动态生成的各级路径按钮）
  $('sandbox-crumb')?.addEventListener('click', async (e) => {
    const target = e.target?.closest?.('[data-crumb]')?.dataset?.crumb;
    if (typeof target !== 'string') return;
    sbDir = target || '.';
    renderBreadcrumb();
    await loadSandbox().catch((err) => toast(err.message, true));
  });

  // 文件名筛选：有匹配关键字的文件直接列出，保留目录层级路径
  let sbFilterSeq = 0;
  $('sandbox-search')?.addEventListener('input', async (e) => {
    const q = String(e.target.value || '')
      .trim()
      .toLowerCase();
    const seq = ++sbFilterSeq;
    if (!q) return loadSandbox();
    const root = $('sandbox-files');
    if (!root) return;
    root.replaceChildren(el('p', '搜索中…', 'hint'));
    const hits = [];
    const walk = async (dir, depth) => {
      if (depth > 6 || hits.length >= 200) return;
      const data = await api(`/api/sandbox/files?path=${enc(dir)}`).catch(() => null);
      if (!data || seq !== sbFilterSeq) return;
      for (const entry of data.entries || []) {
        const full = dir === '.' ? entry.name : `${dir}/${entry.name}`;
        if (entry.kind === 'directory') {
          if (entry.name.toLowerCase().includes(q)) hits.push({ path: full, dir, isDir: true });
          await walk(full, depth + 1);
          if (seq !== sbFilterSeq) return;
        } else if (entry.name.toLowerCase().includes(q)) {
          hits.push({ path: full, dir, isDir: false });
        }
      }
    };
    await walk(sbDir, 0);
    if (seq !== sbFilterSeq) return;
    root.replaceChildren();
    if (!hits.length) return empty(root, `没找到名字含「${q}」的文件`);
    for (const h of hits) {
      const row = el('div', undefined, 'sandbox-file-row');
      const label = el(
        'span',
        `${h.isDir ? '📁' : '📄'} ${h.path.split('/').pop()}`,
        'sandbox-file-label',
      );
      label.append(el('span', h.path, 'sandbox-file-sub'));
      row.append(label);
      row.title = h.path;
      row.onclick = async () => {
        sbDir = h.dir;
        renderBreadcrumb();
        if (h.isDir) {
          sbExpanded.add(h.dir);
          $('sandbox-search').value = '';
          await loadSandbox();
          // 展开目标目录链
          expandTo(h.path);
          await loadSandbox();
        } else {
          await openSandboxFile(h.path);
        }
      };
      root.append(row);
    }
  });

  // 未登录初始化只还原面板选中态，不提前打管理接口
  applySysSectionUi(sysSection);
}

function renderBreadcrumb() {
  const box = $('sandbox-crumb');
  if (!box) return;
  box.replaceChildren();
  const parts = sbDir === '.' || !sbDir ? [] : sbDir.split('/').filter(Boolean);
  const mk = (label, path) => {
    const b = el('button', label, 'crumb-btn');
    b.type = 'button';
    b.dataset.crumb = path;
    return b;
  };
  box.append(mk('全部文件', '.'));
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    box.append(el('span', ' / ', 'hint'), mk(part, acc));
  }
}

function expandTo(fullDir) {
  const parts = fullDir.split('/').filter(Boolean);
  let cur = '.';
  sbExpanded.add('.');
  for (const p of parts) {
    cur = cur === '.' ? p : `${cur}/${p}`;
    sbExpanded.add(cur);
  }
}
