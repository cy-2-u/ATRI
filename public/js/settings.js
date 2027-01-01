import { $, el, api, toast, uiConfirm } from './core.js';

// 人设页与系统页共用一份草稿：密钥留空表示沿用，显式“清除”才删除。
const controls = {
  'primary-url': 'modelBaseUrl', 'primary-model': 'modelName', 'primary-key': 'modelApiKey',
  'primary-timeout': ['modelTimeoutMs', (v) => Math.round(v / 1000), (v) => Number(v) * 1000],
  'primary-max-tokens': 'maxTokens',
  'primary-reasoning-effort': 'reasoningEffort',
  'embedding-url': 'embeddingBaseUrl', 'embedding-model': 'embeddingModel', 'embedding-key': 'embeddingApiKey',
  'fallback-url': 'fallbackBaseUrl', 'fallback-model': 'fallbackModelName', 'fallback-key': 'fallbackApiKey',
  'fallback-timeout': ['fallbackTimeoutMs', (v) => Math.round(v / 1000), (v) => Number(v) * 1000],
  'persona-text': 'personaPrompt',
  'heartbeat': 'autonomousEnabled', 'sleep-start': 'sleepTime', 'sleep-end': 'wakeTime', 'diary-hour': 'diaryTime', 'timezone': 'timeZone',
  'turn-timeout': ['autonomousIntervalMs', (v) => Math.round(v / 60000), (v) => Number(v) * 60000],
  'web-key': 'webSearchApiKey',
  'image-model': 'imageModel', 'image-url': 'imageBaseUrl', 'image-key': 'imageApiKey',
  'image-nai-model': 'naiModel', 'image-nai-steps': 'naiSteps', 'image-nai-url': 'naiBaseUrl', 'image-nai-key': 'naiApiKey',
  'notify-key': 'notifyDeviceKey', 'notify-url': 'notifyUrl', 'notify-title': 'notifyTitle',
  'webdav-url': 'webdavUrl', 'webdav-user': 'webdavUser', 'webdav-password': 'webdavPassword',
  'sandbox-on': 'sandboxEnabled', 'sandbox-net': 'sandboxNetwork',
  'sandbox-size': ['sandboxSizeLimitBytes', (v) => Math.round(v / 1048576), (v) => Number(v) * 1048576],
};
const secretControls = { 'primary-key': 'ModelApiKey', 'fallback-key': 'FallbackApiKey', 'embedding-key': 'EmbeddingApiKey', 'web-key': 'WebSearchApiKey', 'image-key': 'ImageApiKey', 'image-nai-key': 'NaiApiKey', 'notify-key': 'NotifyDeviceKey', 'webdav-password': 'WebdavPassword' };
const optional = new Set(['fallbackBaseUrl', 'fallbackModelName', 'reasoningEffort', 'embeddingBaseUrl', 'embeddingModel', 'imageModel', 'imageBaseUrl', 'naiModel', 'naiBaseUrl', 'notifyUrl', 'webdavUrl', 'webdavUser']);
const clearable = new Set(['smsEndpoint', 'smsToken', 'smsInboundSender']);
let saved;
let version = 0;
let savedVersion = 0;
let saving = false;
let rendering = false;
let bound = false;
let webhookBox;
const selectWidgets = new Map();
const clearFields = {
  'primary-key': 'modelApiKey', 'fallback-key': 'fallbackApiKey', 'embedding-key': 'embeddingApiKey', 'web-key': 'webSearchApiKey',
  'image-key': 'imageApiKey', 'image-nai-key': 'naiApiKey', 'notify-key': 'notifyDeviceKey',
  'webdav-password': 'webdavPassword', 'sms-token': 'smsToken', 'sms-inbound-token': 'smsInboundToken',
};

export const settingsDirty = () => version !== savedVersion;
const input = (id) => $(id);
const valueOf = (id, definition) => {
  const node = input(id);
  return node.type === 'checkbox' ? node.checked : Array.isArray(definition) ? definition[2](node.value) : node.type === 'number' ? Number(node.value) : node.value.trim();
};
function updateBars() {
  for (const id of ['system-savebar', 'persona-savebar']) $(id).hidden = !settingsDirty() && !saving;
  $('save-system-hint').textContent = saving ? '正在保存…' : '有未保存的修改';
}
function dirty() { if (rendering) return; version++; updateBars(); }
function closeSelectMenus(except) {
  for (const [node, widget] of selectWidgets) {
    if (node === except) continue;
    widget.menu.hidden = true;
    widget.trigger.setAttribute('aria-expanded', 'false');
    widget.trigger.classList.remove('open');
  }
}
function closeMenu(widget) {
  widget.menu.hidden = true;
  widget.trigger.setAttribute('aria-expanded', 'false');
  widget.trigger.classList.remove('open');
}
function positionMenu(node, menu) {
  menu.classList.remove('open-up');
  // 注意原生 <select> 是 .custom-select 的前置兄弟节点，不能用 node.closest('.custom-select') 查找。
  const rect = menu.parentElement?.getBoundingClientRect();
  if (!rect || !rect.width) return;
  // fixed 定位脱离滚动容器，避免下拉菜单撑高页面或被 overflow 裁切。
  const width = Math.min(rect.width, window.innerWidth - 16);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const below = window.innerHeight - rect.bottom - 14;
  const above = rect.top - 14;
  const openUp = below < 180 && above > below;
  menu.style.position = 'fixed';
  menu.style.left = `${Math.round(left)}px`;
  menu.style.width = `${Math.round(width)}px`;
  menu.style.right = 'auto';
  menu.classList.toggle('open-up', openUp);
  if (openUp) {
    menu.style.top = 'auto';
    menu.style.bottom = `${Math.round(window.innerHeight - rect.top + 6)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.min(240, above - 6))}px`;
  } else {
    menu.style.bottom = 'auto';
    menu.style.top = `${Math.round(rect.bottom + 6)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.min(240, below - 6))}px`;
  }
}
function syncSelectWidget(node) {
  const widget = selectWidgets.get(node);
  if (!widget) return;
  const current = [...node.options].find((option) => option.value === node.value);
  widget.label.textContent = current ? current.textContent : node.value;
  widget.trigger.disabled = node.disabled;
  widget.menu.replaceChildren();
  for (const option of node.options) {
    const item = el('button', option.textContent, `select-option${option.value === node.value ? ' selected' : ''}`);
    item.type = 'button';
    item.tabIndex = -1;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(option.value === node.value));
    item.onmousedown = (event) => event.preventDefault();
    item.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      chooseOption(node, option.value);
      widget.trigger.focus();
    };
    widget.menu.append(item);
  }
}
function chooseOption(node, value) {
  const widget = selectWidgets.get(node);
  if (value !== undefined && node.value !== value) {
    node.value = value;
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (widget) { syncSelectWidget(node); closeMenu(widget); }
}
function mountSelectWidget(node) {
  if (selectWidgets.has(node)) return selectWidgets.get(node);
  const wrap = el('div', undefined, 'custom-select');
  const trigger = el('button', undefined, 'select-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const label = el('span', '', 'select-value');
  trigger.append(label, el('i', undefined, 'select-caret'));
  const menu = el('div', undefined, 'select-menu');
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  node.classList.add('select-native-hidden');
  node.tabIndex = -1;
  node.after(wrap);
  wrap.append(trigger, menu);
  const widget = { trigger, menu, label };
  selectWidgets.set(node, widget);
  // 外层若是 <label>，阻止 label 默认激活隐藏的原生 select（否则会弹出系统原生浮窗）。
  trigger.onmousedown = (event) => event.preventDefault();
  trigger.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (node.disabled) return;
    const willOpen = menu.hidden;
    closeSelectMenus(node);
    if (willOpen) {
      menu.hidden = false;
      trigger.classList.add('open');
      trigger.setAttribute('aria-expanded', 'true');
      syncSelectWidget(node);
      positionMenu(node, menu);
    } else closeMenu(widget);
  };
  trigger.onkeydown = (event) => {
    const options = [...node.options];
    if (!options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (menu.hidden) {
        closeSelectMenus(node);
        menu.hidden = false;
        trigger.classList.add('open');
        trigger.setAttribute('aria-expanded', 'true');
        positionMenu(node, menu);
      }
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = Math.max(0, Math.min(options.length - 1, node.selectedIndex + delta));
      if (options[next]) {
        node.value = options[next].value;
        node.dispatchEvent(new Event('change', { bubbles: true }));
        syncSelectWidget(node);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      trigger.click();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(widget);
      return;
    }
    if (event.key === 'Tab') closeMenu(widget);
  };
  menu.addEventListener('click', (event) => event.stopPropagation());
  wrap.addEventListener('click', (event) => {
    // 防止冒泡到外层 <label> 再触发原生 select
    if (!menu.contains(event.target)) event.preventDefault();
  });
  // 即使 label 激活了隐藏 select 派发合成 click，也在这里拦截原生弹窗。
  node.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
  node.addEventListener('change', () => { syncSelectWidget(node); dirty(); });
  syncSelectWidget(node);
  return widget;
}
function select(host, id, values) {
  const box = $(host);
  box.replaceChildren();
  const node = el('select');
  node.id = id;
  for (const [value, label] of values) { const option = el('option', label); option.value = value; node.append(option); }
  box.append(node);
  mountSelectWidget(node);
  return node;
}
function fieldLabel(text, stateId) {
  const label = el('label', undefined, 'field');
  const span = el('span', text);
  if (stateId) { const state = el('span', '', 'hint'); state.id = stateId; span.classList.add('label-row'); span.append(state); }
  label.append(span);
  return label;
}
function makeInput(label, id, type = 'text', placeholder = '') {
  const node = el('input');
  node.id = id; node.type = type; node.placeholder = placeholder;
  if (type === 'password') node.autocomplete = 'new-password';
  label.append(node);
  return label;
}
function syncProviderFields() {
  const provider = $('notify-provider').value;
  $('notify-fields').hidden = provider !== 'timelynotify';
  if (webhookBox) webhookBox.hidden = provider !== 'webhook';
}
function prepareControls() {
  select('image-engine', 'image-engine-select', [['gpt', 'OpenAI 兼容画图'], ['nai', 'NovelAI（NAI）']]);
  select('notify-channel', 'notify-provider', [['timelynotify', 'timelynotify'], ['webhook', 'Webhook 短信']]);
  const notify = $('notify-fields');
  webhookBox = el('div', undefined, 'webhook-fields');
  webhookBox.id = 'webhook-fields';
  for (const id of ['sms-endpoint', 'sms-token', 'sms-inbound-token', 'sms-inbound-sender']) if ($(id)) $(id).closest('label')?.remove();
  webhookBox.append(
    makeInput(fieldLabel('Webhook 出站地址'), 'sms-endpoint', 'text', 'https://…'),
    makeInput(fieldLabel('Webhook 出站密钥', 'sms-token-state'), 'sms-token', 'password', '留空则沿用'),
    makeInput(fieldLabel('短信入站密钥', 'sms-inbound-token-state'), 'sms-inbound-token', 'password', '留空则沿用'),
    makeInput(fieldLabel('允许的入站号码（留空不限）'), 'sms-inbound-sender', 'text'),
  );
  notify.after(webhookBox);
  Object.assign(controls, { 'sms-endpoint': 'smsEndpoint', 'sms-token': 'smsToken', 'sms-inbound-token': 'smsInboundToken', 'sms-inbound-sender': 'smsInboundSender' });
  Object.assign(secretControls, { 'sms-token': 'SmsToken', 'sms-inbound-token': 'SmsInboundToken' });
  document.addEventListener('click', (event) => { if (!event.target.closest('.custom-select')) closeSelectMenus(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSelectMenus(); });
  window.addEventListener('scroll', (event) => { if (!event.target?.closest?.('.select-menu')) closeSelectMenus(); }, true);
  window.addEventListener('resize', () => closeSelectMenus());
  controls['image-engine-select'] = 'imageEngine';
  controls['notify-provider'] = 'smsProvider';
  for (const [id, fieldName] of Object.entries(clearFields)) {
    const target = input(id);
    if (!target) continue;
    const button = el('button', '清除密钥', 'btn ghost secret-clear');
    button.type = 'button'; button.id = `clear-${id}`; button.hidden = true;
    button.onclick = async () => {
      if (!saved[`has${secretControls[id]}`] || !(await uiConfirm('只清除已保存的这条密钥，其他配置不变。确定清除？'))) return;
      try {
        await api('/api/settings', { method: 'PUT', body: { [`clear${fieldName[0].toUpperCase()}${fieldName.slice(1)}`]: true } });
        saved = (await api('/api/settings')).settings; render(); toast('密钥已清除。');
      } catch (error) { toast(error.message, true); }
    };
    const row = el('div', undefined, 'secret-row');
    target.before(row); row.append(target, button);
  }
  for (const [id, fieldName] of Object.entries(controls)) if (fieldName) input(id).addEventListener('input', dirty);
  // 页面里直接写死的原生 <select> 也统一挂自绘下拉，禁止浏览器系统浮窗。
  for (const node of document.querySelectorAll('select:not(.select-native-hidden)')) mountSelectWidget(node);
}
// 密钥已保存时用占位小黑点提示；value 仍为空，留空提交继续走“沿用已保存密钥”，不会把占位点当密钥保存。
const SECRET_DOTS_PLACEHOLDER = '••••••••••••';
const SECRET_EMPTY_PLACEHOLDER = '留空则沿用已保存密钥';
function syncSecretPlaceholders() {
  if (!saved) return;
  for (const [id, suffix] of Object.entries(secretControls)) {
    const node = $(id);
    if (!node) continue;
    node.placeholder = saved[`has${suffix}`] ? SECRET_DOTS_PLACEHOLDER : SECRET_EMPTY_PLACEHOLDER;
  }
}
function secretState(id, suffix) {
  const node = $(`${id}-state`);
  if (node) node.textContent = saved[`has${suffix}`] ? '已保存' : '';
}
export async function loadRuntimeSettings(force = false) {
  if (!force && (settingsDirty() || saving)) return;
  if (!saved || force) saved = (await api('/api/settings')).settings;
  render();
  savedVersion = version;
  updateBars();
}
function render() {
  rendering = true;
  for (const [id, definition] of Object.entries(controls)) {
    if (!definition || !input(id)) continue;
    const name = Array.isArray(definition) ? definition[0] : definition;
    if (secretControls[id]) input(id).value = '';
    else input(id)[input(id).type === 'checkbox' ? 'checked' : 'value'] = Array.isArray(definition) ? definition[1](saved[name]) : saved[name] ?? '';
  }
  const current = window.__lifeState;
  if (current) { $('persona-name').textContent = current.state.name; $('persona-relationship').textContent = current.state.relationshipName; }
  for (const [id, suffix] of Object.entries(secretControls)) { secretState(id, suffix); const button = $(`clear-${id}`); if (button) button.hidden = !saved[`has${suffix}`]; }
  syncSecretPlaceholders();
  for (const [id, suffix] of [['primary-channel-pill', 'ModelApiKey'], ['fallback-channel-pill', 'FallbackApiKey']]) $(id).textContent = saved[`has${suffix}`] ? '密钥已保存' : '密钥未保存';
  const fallbackReady = Boolean(saved.fallbackBaseUrl && saved.fallbackModelName && saved.hasFallbackApiKey);
  $('fallback-on').checked = fallbackReady;
  $('fallback-on').disabled = true;
  $('fallback-on').nextElementSibling.textContent = fallbackReady ? '已启用' : '未启用';
  $('image-nai-fields').hidden = saved.imageEngine !== 'nai';
  $('image-gpt-fields').hidden = saved.imageEngine !== 'gpt';
  $('notify-provider').value = saved.smsProvider || 'webhook';
  $('image-engine-select').value = saved.imageEngine || 'gpt';
  syncProviderFields();
  const webdavReady = Boolean(saved.webdavUrl && saved.webdavUser && saved.hasWebdavPassword);
  $('webdav-ready-pill').textContent = webdavReady ? '自动备份已就绪' : '待补全地址与凭据';
  const embedReady = Boolean(saved.embeddingBaseUrl && saved.embeddingModel && saved.hasEmbeddingApiKey);
  const vectorPill = $('vector-mode-pill');
  if (vectorPill) vectorPill.textContent = embedReady ? '远端语义向量' : '本地向量（零外部请求）';
  $('sys-nav-models-state').textContent = saved.hasModelApiKey && saved.modelName ? '主模型已配置' : '模型待配置';
  $('sys-nav-backup-state').textContent = webdavReady ? 'WebDAV 已配置' : 'WebDAV 未配置';
  for (const node of selectWidgets.keys()) syncSelectWidget(node);
  rendering = false;
}
function patch() {
  const body = {};
  for (const [id, definition] of Object.entries(controls)) {
    if (!definition || !input(id) || input(id).disabled) continue;
    const name = Array.isArray(definition) ? definition[0] : definition;
    const value = valueOf(id, definition);
    if (secretControls[id]) { if (value) body[name] = value; }
    // 非密钥文本字段一律提交真实值：清空必填项时交给后端 400 明确报错，绝不静默丢弃让用户误以为已保存。
    else if (value !== '' || optional.has(name) || clearable.has(name) || typeof value === 'string') body[name] = value;
  }
  delete body.personaName; delete body.relationshipName;
  return body;
}
async function save() {
  if (saving || !settingsDirty()) return false;
  for (const root of [$('view-persona'), $('view-system')]) {
    const invalid = [...root.querySelectorAll('input, textarea, select')].find((node) => !node.closest('[hidden]') && !node.checkValidity());
    if (!invalid) continue;
    const label = invalid.closest('label')?.querySelector('span')?.textContent || invalid.id || '配置项';
    toast(`${label}：${invalid.validationMessage || '值无效，请检查后再保存。'}`, true);
    invalid.classList.add('invalid-flash');
    invalid.scrollIntoView({ block: 'center', behavior: 'smooth' });
    invalid.focus({ preventScroll: true });
    setTimeout(() => invalid.classList.remove('invalid-flash'), 2000);
    return false;
  }
  saving = true; updateBars();
  const requestedVersion = version;
  try {
    const body = patch();
    const previousSandboxEnabled = saved?.sandboxEnabled;
    await api('/api/settings', { method: 'PUT', body });
    saved = (await api('/api/settings')).settings;
    if (saved.sandboxEnabled !== previousSandboxEnabled) window.dispatchEvent(new CustomEvent('atri:sandbox-toggled'));
    if (version === requestedVersion) { savedVersion = version; render(); toast('已保存，下一轮思考生效。'); }
    else { savedVersion = requestedVersion; for (const id of Object.keys(secretControls)) if (input(id).value === (body[controls[id]] || '')) input(id).value = ''; toast('已保存提交时的修改；期间的新编辑仍未保存。'); }
    return true;
  } catch (error) { toast(error.message, true); return false; }
  finally { saving = false; syncSecretPlaceholders(); updateBars(); }
}
export function discardUnsavedChanges() { version = savedVersion; saving = false; if (saved) render(); updateBars(); }
export async function confirmDiscardSettings() {
  if (saving) { toast('正在保存，请稍候。', true); return false; }
  if (!settingsDirty()) return true;
  if (!(await uiConfirm('还有未保存的配置，确定放弃吗？'))) return false;
  discardUnsavedChanges(); return true;
}
async function modelRequest(fallback, models) {
  const prefix = fallback ? 'fallback' : 'primary';
  const button = $(fallback ? models ? 'fetch-models-fallback' : 'test-llm-fallback' : models ? 'fetch-models' : 'test-llm');
  button.disabled = true;
  try {
    const typedBaseUrl = input(`${prefix}-url`).value.trim();
    const body = { channel: fallback ? 'fallback' : 'primary', ...(typedBaseUrl ? { baseUrl: typedBaseUrl } : {}), model: input(`${prefix}-model`).value.trim(), apiKey: input(`${prefix}-key`).value, ...(!models && !fallback ? { reasoningEffort: input('primary-reasoning-effort').value } : {}) };
    const data = await api(`/api/settings/${models ? 'models' : 'test-model'}`, { method: 'POST', body });
    if (models) {
      showModelSuggestions(input(`${prefix}-model`), data.models || []);
      toast(`读取到 ${data.models.length} 个模型。`);
    } else toast(`连接与角色均正常：${data.model} · ${data.latencyMs} ms`);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}
function showModelSuggestions(inputNode, models) {
  const wrap = inputNode.closest('.model-input-wrap') || (() => {
    const box = el('div', undefined, 'model-input-wrap');
    inputNode.before(box); box.append(inputNode);
    return box;
  })();
  let panel = wrap.querySelector('.model-suggest');
  if (!panel) {
    panel = el('div', undefined, 'model-suggest');
    panel.hidden = true;
    wrap.append(panel);
    inputNode.addEventListener('input', () => inputNode.renderModelSuggestions?.());
    inputNode.addEventListener('focus', () => inputNode.renderModelSuggestions?.());
    inputNode.addEventListener('blur', () => setTimeout(() => { panel.hidden = true; }, 150));
  }
  const render = () => {
    const query = inputNode.value.trim().toLowerCase();
    const matched = query ? models.filter((name) => name.toLowerCase().includes(query)) : models;
    // 全部渲染，配合内部滚动一次滑到底；不再截断 60 条或塞“共 X 个”假尾行。
    panel.replaceChildren();
    for (const name of matched) {
      const item = el('button', name, 'model-suggest-item');
      item.type = 'button';
      item.onmousedown = (event) => event.preventDefault();
      item.onclick = () => {
        inputNode.value = name;
        inputNode.dispatchEvent(new Event('input', { bubbles: true }));
        panel.hidden = true;
      };
      panel.append(item);
    }
    panel.hidden = matched.length === 0;
  };
  inputNode.renderModelSuggestions = render;
  render();
}
export function bindRuntimeSettings() {
  if (bound) return; bound = true;
  prepareControls();
  for (const id of ['save-persona', 'save-persona-float', 'save-system-float']) $(id).onclick = () => void save();
  for (const id of ['discard-persona', 'discard-system']) $(id).onclick = () => void confirmDiscardSettings();
  $('fetch-models').onclick = () => void modelRequest(false, true);
  $('test-llm').onclick = () => void modelRequest(false, false);
  $('fetch-models-fallback').onclick = () => void modelRequest(true, true);
  $('test-llm-fallback').onclick = () => void modelRequest(true, false);
  $('image-engine-select').onchange = () => { dirty(); $('image-nai-fields').hidden = $('image-engine-select').value !== 'nai'; $('image-gpt-fields').hidden = $('image-engine-select').value !== 'gpt'; };
  $('notify-provider').onchange = () => { dirty(); syncProviderFields(); };
  $('sandbox-advanced-toggle').onclick = () => {
    const open = $('sandbox-advanced').hidden;
    $('sandbox-advanced').hidden = !open;
    $('sandbox-advanced-toggle').setAttribute('aria-expanded', String(open));
    const narrow = window.matchMedia('(max-width: 640px)').matches;
    $('sandbox-advanced-toggle').textContent = open ? (narrow ? '收起' : '收起容量设置') : (narrow ? '容量' : '容量设置');
  };
  window.addEventListener('resize', () => {
    const narrow = window.matchMedia('(max-width: 640px)').matches;
    const open = !$('sandbox-advanced').hidden;
    $('sandbox-advanced-toggle').textContent = open ? (narrow ? '收起' : '收起容量设置') : (narrow ? '容量' : '容量设置');
  });
  $('backup-now').onclick = async () => { const button = $('backup-now'); button.disabled = true; try { const data = await api('/api/webdav/backup', { method: 'POST', body: {} }); toast('数据库和文件已备份。'); $('backup-state').textContent = backupText(data.backup); } catch (error) { toast(error.message, true); } finally { button.disabled = false; } };
  window.addEventListener('beforeunload', (event) => { if (settingsDirty()) { event.preventDefault(); event.returnValue = ''; } });
}
export function backupText(backup) {
  return backup.running ? '正在备份…' : backup.lastSuccessAt ? `最近成功：${new Date(backup.lastSuccessAt).toLocaleString('zh-CN')} · 保留最近 30 份${backup.pruneError ? ` · 轮转告警：${backup.pruneError}` : ''}` : backup.lastError ? `最近失败：${backup.lastError}` : '尚未备份过。';
}
