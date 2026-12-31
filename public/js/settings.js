import { $, api, toast, uiConfirm } from './core.js';

const fields = [
  'modelBaseUrl', 'modelName', 'modelApiKey', 'modelTimeoutMs', 'maxTokens', 'maxToolRounds',
  'personaName', 'relationshipName', 'timeZone', 'autonomousEnabled', 'autonomousIntervalMs', 'wakeTime', 'sleepTime', 'diaryTime',
  'imageEngine', 'imageBaseUrl', 'imageModel', 'imageApiKey', 'naiBaseUrl', 'naiModel', 'naiSteps',
  'naiApiKey', 'webSearchApiKey', 'smsEndpoint', 'smsToken', 'smsInboundToken', 'smsInboundSender',
  'sandboxEnabled', 'sandboxNetwork', 'sandboxSizeLimitBytes', 'sandboxTimeoutMs',
];
const secrets = ['modelApiKey', 'imageApiKey', 'naiApiKey', 'webSearchApiKey', 'smsToken', 'smsInboundToken'];
let saved = null;
let version = 0;
let savedVersion = 0;
let saving = false;

export const settingsDirty = () => version !== savedVersion;
const markDirty = () => { version++; updateBar(); };
function updateBar() {
  $('settings-save-bar').hidden = !settingsDirty() && !saving;
  $('settings-dirty').textContent = saving ? '正在保存并应用…' : '有未保存的改动';
}

export async function loadRuntimeSettings(force = false) {
  if ((settingsDirty() || saving) && !force) return;
  const data = await api('/api/settings');
  saved = data.settings;
  for (const name of fields) {
    const input = $(`cfg-${name}`);
    if (input.type === 'checkbox') input.checked = Boolean(saved[name]);
    else if (name === 'autonomousIntervalMs') input.value = Math.round(saved[name] / 60000);
    else if (name === 'sandboxSizeLimitBytes') input.value = Math.round(saved[name] / 1048576);
    else if (name === 'sandboxTimeoutMs') input.value = Math.round(saved[name] / 1000);
    else if (!secrets.includes(name)) input.value = saved[name] ?? '';
    else input.value = '';
    const clear = $(`clear-${name}`);
    if (clear) clear.checked = false;
  }
  for (const name of secrets) {
    const has = saved[`has${name[0].toUpperCase()}${name.slice(1)}`];
    $(`secret-${name}`).textContent = has ? '已保存密钥；留空沿用。' : '尚未保存密钥。';
  }
  $('settings-model-state').textContent = saved.hasModelApiKey && saved.modelName ? '已配置' : '待配置';
  $('sandbox-deployment').textContent = data.deployment.sandboxMessage;
  $('settings-secret-protection').textContent = `${saved.secretProtection}${data.deployment.secretKeyConfigured ? '（使用独立 SETTINGS_KEY）' : ''}`;
  savedVersion = version;
  updateBar();
}

function patch() {
  const body = {};
  for (const name of fields) {
    const input = $(`cfg-${name}`);
    if (input.type === 'checkbox') body[name] = input.checked;
    else if (input.type === 'number') body[name] = name === 'autonomousIntervalMs' ? Number(input.value) * 60000
      : name === 'sandboxSizeLimitBytes' ? Number(input.value) * 1048576
        : name === 'sandboxTimeoutMs' ? Number(input.value) * 1000 : Number(input.value);
    else if (input.value.trim() !== '') body[name] = input.value.trim();
    else if (!secrets.includes(name) && ['modelName', 'imageBaseUrl', 'imageModel', 'naiBaseUrl', 'naiModel', 'smsEndpoint', 'smsInboundSender'].includes(name)) body[name] = '';
  }
  for (const name of secrets) if ($(`clear-${name}`).checked) body[`clear${name[0].toUpperCase()}${name.slice(1)}`] = true;
  return body;
}

async function save() {
  if (saving) return false;
  if (!$('runtime-settings').reportValidity()) return false;
  saving = true;
  const requestVersion = version;
  updateBar();
  const request = patch();
  try {
    await api('/api/settings', { method: 'PUT', body: request });
    if (version === requestVersion) {
      await loadRuntimeSettings(true);
      savedVersion = version;
      toast('配置已保存；下一轮模型、工具和生活循环使用新值。');
    } else {
      // 只清掉已提交且之后没被再次编辑的密钥，绝不清掉在途新输入。
      for (const name of secrets) {
        if ($(`cfg-${name}`).value === (request[name] ?? '')) $(`cfg-${name}`).value = '';
      }
      toast('已保存提交时的配置；保存期间的新编辑仍未保存。');
    }
    updateBar();
    return true;
  } catch (error) { toast(error.message, true); return false; }
  finally { saving = false; updateBar(); }
}

export async function confirmDiscardSettings() {
  if (saving) { toast('配置正在保存，请等结果返回后再离开。', true); return false; }
  if (!settingsDirty()) return true;
  return uiConfirm('基础配置还有未保存的改动，确定放弃吗？');
}

async function modelRequest(path) {
  const result = $('model-test-result');
  const button = $(path.endsWith('models') ? 'fetch-models' : 'test-model');
  button.disabled = true;
  result.textContent = path.endsWith('models') ? '正在读取模型列表…' : '正在验证模型响应与工具调用…';
  try {
    const data = await api(path, { method: 'POST', body: {
      baseUrl: $('cfg-modelBaseUrl').value.trim(), model: $('cfg-modelName').value.trim(), apiKey: $('cfg-modelApiKey').value,
    } });
    if (data.models) {
      $('model-options').replaceChildren(...data.models.map((name) => {
        const option = document.createElement('option'); option.value = name; return option;
      }));
      result.textContent = `已读取 ${data.models.length} 个模型，可在模型名称输入框选择；这只证明列表可用，仍需连接测试。`;
    } else result.textContent = `连接成功：${data.model} · ${data.latencyMs} ms · 工具调用结构有效。`;
  } catch (error) { result.textContent = error.message; toast(error.message, true); }
  finally { button.disabled = false; }
}

export function bindRuntimeSettings() {
  $('runtime-settings').addEventListener('input', markDirty);
  $('runtime-settings').addEventListener('change', markDirty);
  $('runtime-settings').addEventListener('submit', (event) => { event.preventDefault(); void save(); });
  $('settings-discard').addEventListener('click', () => {
    if (!settingsDirty()) return;
    void confirmDiscardSettings().then((ok) => { if (ok) return loadRuntimeSettings(true); });
  });
  $('fetch-models').addEventListener('click', () => void modelRequest('/api/settings/models'));
  $('test-model').addEventListener('click', () => void modelRequest('/api/settings/test-model'));
  window.addEventListener('beforeunload', (event) => {
    if (!settingsDirty()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}
