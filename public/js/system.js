import { $, el, enc, api, empty, timeText, toast, uiConfirm, uiPrompt, confirmButton, formatBytes, formatTokens } from './core.js';
import { loadRuntimeSettings, backupText } from './settings.js';

let state;
let section = 'models';
let currentPath = '.';
let editorDirty = false;
let sandboxStartBtn = null;

async function allowEditorSwitch() {
  if (!editorDirty) return true;
  if (!(await uiConfirm('当前文件有未保存的修改，确定放弃吗？'))) return false;
  editorDirty = false; return true;
}
export function syncSandboxToggleLabel() {
  const button = $('sandbox-advanced-toggle');
  const box = $('sandbox-advanced');
  if (!button || !box) return;
  const narrow = window.matchMedia('(max-width: 640px)').matches;
  const open = !box.hidden;
  button.textContent = open ? (narrow ? '收起' : '收起容量设置') : (narrow ? '容量' : '容量设置');
}
export async function refreshSystem(data) {
  if (data) state = data; else state = await api('/api/state');
  await loadRuntimeSettings();
  const [usage, calls, backup, tieba] = await Promise.all([api('/api/usage?days=7'), api('/api/llm-calls'), api('/api/webdav/status'), api('/api/tieba/status')]);
  renderStatus(usage.days, calls);
  renderChannels(calls.health);
  renderTieba(tieba);
  renderVectorStatus();
  $('backup-state').textContent = backupText(backup.backup);
  // 后台 6 秒轮询只刷新统计与状态文案，不重建沙箱文件树（避免打断目录浏览和编辑器未保存内容）。
  if (section === 'sandbox') {
    const info = state.sandbox;
    $('sandbox-state').textContent = info.enabled ? `${info.isolation.network} · ${info.usage.files} 个文件 · ${formatBytes(info.usage.bytes)}` : '沙箱未启用；启用并保存后可浏览文件与运行隔离命令。';
    $('sys-nav-sandbox-state').textContent = info.enabled ? `${info.usage.files} 个文件` : '未启用';
    $('sandbox-toolbar').hidden = !info.enabled;
    $('sandbox-body').hidden = !info.enabled;
    if (sandboxStartBtn) sandboxStartBtn.disabled = !info.enabled;
  }
  syncSandboxToggleLabel();
}
function renderStatus(rawDays, callData) {
  const day = state.usage24h;
  const byDay = new Map((rawDays || []).map((row) => [row.day || row.date, row]));
  const days = Array.from({ length: 7 }, (_, index) => {
    const d = new Date(Date.now() - (6 - index) * 86_400_000);
    const key = new Intl.DateTimeFormat('en-CA', { timeZone: state.settings?.timeZone || state.timeZone || 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    return byDay.get(key) || { day: key, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  });
  $('usage-kpis').textContent = `24 小时：${day.calls} 次调用 · 输入 ${formatTokens(day.inputTokens)} · 输出 ${formatTokens(day.outputTokens)} tokens`;
  const maxTokens = Math.max(1, ...days.map((row) => Number(row.totalTokens) || 0));
  $('usage-chart').replaceChildren(...days.map((row) => {
    const item = el('div', undefined, 'usage-day');
    const value = Number(row.totalTokens) || 0;
    const label = String(row.day || row.date || '').slice(5);
    const bar = el('i', undefined, 'usage-day-bar');
    bar.style.height = `${Math.max(3, Math.round((value / maxTokens) * 76))}px`;
    item.title = `${row.day || row.date}：${row.calls || 0} 次调用 · 入 ${formatTokens(row.inputTokens)} / 出 ${formatTokens(row.outputTokens)} tokens`;
    item.append(el('strong', formatTokens(value)), bar, el('span', label));
    return item;
  }));
  const deeds = $('deeds-panel'); deeds.replaceChildren();
  if (!state.recentLife.length) empty(deeds, '还没有新的生活记录。');
  for (const event of [...state.recentLife].slice(-12).reverse()) { const card = el('article', undefined, 'entry'); card.append(el('div', event.content, 'entry-body'), el('p', timeText(event.createdAt), 'entry-time')); deeds.append(card); }
  $('footprint-panel').replaceChildren(...callData.calls.filter((call) => !call.ok).slice(0, 30).map((call) => { const card = el('article', undefined, 'entry failure-entry'); card.append(el('div', call.detail || '模型调用失败', 'entry-body'), el('p', `${call.model} · ${timeText(call.at)}`, 'entry-time')); return card; }));
  if (!callData.calls.some((call) => !call.ok)) empty($('footprint-panel'), '近期没有失败的模型调用。');
  $('live-kpis').textContent = !callData.health?.configured ? '主模型尚未配置' : `主模型${callData.health.cooling ? '正在故障冷却' : '可用'}${callData.health.failures ? ` · 连续故障 ${callData.health.failures} 次` : ''}`;
  const live = $('live-list'); live.replaceChildren();
  if (!callData.calls.length) empty(live, '还没有模型调用记录。');
  for (const call of callData.calls) {
    const card = el('article', undefined, `entry live-call-item${call.ok ? '' : ' failed'}`);
    card.append(el('div', `${call.channel === 'fallback' ? '备用' : '主模型'} · ${call.model} · ${call.ok ? '成功' : '失败'}${call.truncated ? ' · 截断' : ''}`, 'entry-body'));
    card.append(el('p', `${call.purpose} · ${call.latencyMs} ms · ${formatTokens(call.totalTokens)} tokens · ${call.finishReason || '无结束原因'} · ${timeText(call.at)}`, 'entry-time'));
    if (call.detail) card.append(el('p', call.detail, 'hint'));
    live.append(card);
  }
}
function renderChannels(health) {
  const box = $('channel-health'); box.replaceChildren();
  const rows = [
    { name: '微信', configured: Boolean(state.wechatConfigured), detail: (on) => on ? '通道已接入' : '尚未扫码接入' },
    { name: '短信 / 通知', configured: Boolean(state.smsConfigured), detail: (on) => on ? '通道已配置' : '尚未配置' },
    { name: '主模型', configured: Boolean(state.modelConfigured), detail: (on) => health?.cooling ? '故障冷却中' : on ? '密钥已保存' : '尚未配置完整' },
  ];
  for (const row of rows) {
    const card = el('div', undefined, 'channel-health-card');
    const head = el('div', undefined, 'channel-health-head');
    head.append(el('strong', row.name), el('span', row.configured ? '已配置' : '未配置', `channel-state-tag ${row.configured ? 'ok' : 'idle'}`));
    card.append(head, el('p', row.detail(row.configured), 'channel-health-nums'));
    box.append(card);
  }
}
export function bindSystem() {
  for (const button of document.querySelectorAll('[data-sys]')) button.onclick = async () => {
    if (section === 'sandbox' && !(await allowEditorSwitch())) return;
    section = button.dataset.sys;
    for (const item of document.querySelectorAll('[data-sys]')) item.classList.toggle('selected', item === button);
    for (const panel of document.querySelectorAll('[data-sys-panel]')) { panel.hidden = panel.dataset.sysPanel !== section; panel.classList.toggle('selected', !panel.hidden); }
    const views = $('views');
    if (views) views.scrollTop = 0;
    if (section === 'sandbox') await loadSandbox().catch((error) => toast(error.message, true));
  };
  $('live-refresh').onclick = () => void refreshSystem().catch((error) => toast(error.message, true));
  const group = document.querySelector('.sandbox-actions-group');
  for (const action of ['start', 'stop']) {
    const button = el('button', action === 'start' ? '启动环境' : '停止环境', 'btn ghost small');
    button.id = `sandbox-${action}`; button.type = 'button';
    if (group) group.insertBefore(button, $('sandbox-advanced-toggle'));
    else $('sandbox-advanced-toggle').before(button);
    if (action === 'start') { sandboxStartBtn = button; button.disabled = true; }
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await api(`/api/sandbox/${action}`, { method: 'POST', body: {} });
        state.sandbox.command = result.status;
        toast(action === 'start' ? '隔离命令环境已就绪。' : '命令已停止，工作区文件保留。');
        await refreshSystem();
      } catch (error) { toast(error.message, true); } finally { button.disabled = false; }
    };
  }
  bindSandbox();
  $('tieba-on').onchange = () => void tiebaSetting('enabled', $('tieba-on').checked);
  $('tieba-reply').onchange = () => void tiebaSetting('replyEnabled', $('tieba-reply').checked);
  $('tieba-daily-limit').onchange = () => {
    const inputNode = $('tieba-daily-limit');
    const value = Number(inputNode.value);
    if (!Number.isInteger(value) || value < 0 || value > 50) {
      toast('每日回帖次数必须是 0–50 的整数。', true);
      inputNode.value = String(state?.tieba?.dailyReplyLimit ?? lastTiebaLimit);
      return;
    }
    void tiebaSetting('dailyReplyLimit', value);
  };
  $('tieba-bduss').onchange = async () => { const cookie = $('tieba-bduss').value; if (!cookie) return; try { const result = await api('/api/tieba/credential', { method: 'POST', body: { cookie } }); renderTieba(result.status); toast('贴吧凭证已加密保存。'); } catch (error) { toast(error.message, true); } finally { $('tieba-bduss').value = ''; } };
}
let lastTiebaLimit = 2;
async function tiebaSetting(key, value) {
  try {
    const result = await api('/api/tieba/settings', { method: 'POST', body: { [key]: value } });
    renderTieba(result.status, key === 'dailyReplyLimit');
    toast(key === 'dailyReplyLimit' ? `每日回帖上限已设为 ${result.status.dailyReplyLimit} 次。` : '贴吧开关已生效。');
  } catch (error) { toast(error.message, true); await refreshSystem(); }
}
function renderTieba(status, forceLimit = false) {
  $('tieba-on').checked = Boolean(status.enabled);
  $('tieba-reply').checked = Boolean(status.replyEnabled);
  $('tieba-bduss-state').textContent = status.configured ? '已保存' : '';
  $('tieba-bduss').placeholder = status.configured ? '••••••••••••' : '';
  $('tieba-bduss').title = status.detail || '贴吧凭证只加密保存，不会回显。';
  const limit = Number(status.dailyReplyLimit ?? 2);
  lastTiebaLimit = limit;
  const limitInput = $('tieba-daily-limit');
  if (forceLimit || document.activeElement !== limitInput) limitInput.value = String(limit);
  $('tieba-quota-text').textContent = `今日已回 ${status.todayReplies ?? 0} / ${limit} 条${limit === 0 ? '（已禁止回帖）' : ''}`;
}
function renderVectorStatus() {
  const info = state?.vectors;
  const text = $('vector-status-text');
  if (!info || !text) return;
  text.textContent = `当前模式：${info.mode === 'remote' ? '远端语义向量 + 本地向量双保险' : '本地哈希语义向量'} · 已向量化 ${info.vectorized} / ${info.activeMemories} 条活跃记忆${info.pending > 0 ? ` · 后台待补齐 ${info.pending} 条` : ''}${info.lastError ? ` · 最近提示：${info.lastError}` : ''}`;
}
async function loadSandbox(query = '') {
  if (!(await allowEditorSwitch())) return;
  const info = state.sandbox;
  $('sandbox-state').textContent = info.enabled ? `${info.isolation.network} · ${info.usage.files} 个文件 · ${formatBytes(info.usage.bytes)}` : '沙箱未启用；启用并保存后可浏览文件与运行隔离命令。';
  $('sandbox-toolbar').hidden = !info.enabled;
  $('sandbox-body').hidden = !info.enabled;
  if (sandboxStartBtn) sandboxStartBtn.disabled = !info.enabled;
  $('sys-nav-sandbox-state').textContent = info.enabled ? `${info.usage.files} 个文件` : '未启用';
  $('sandbox-search').disabled = !info.enabled;
  if (!info.enabled) { empty($('sandbox-files'), '沙箱未启用。'); empty($('sandbox-file-preview'), '文件预览与编辑区'); return; }
  const result = await api(query ? `/api/sandbox/search?q=${enc(query)}` : `/api/sandbox/files?path=${enc(currentPath)}`);
  currentPath = result.path;
  const crumb = $('sandbox-crumb'); crumb.replaceChildren();
  const root = el('button', '根目录', 'crumb-btn'); root.type = 'button'; root.onclick = () => { currentPath = '.'; void loadSandbox(); }; crumb.append(root);
  if (currentPath !== '.') { const up = el('button', '返回上级', 'crumb-btn'); up.type = 'button'; up.onclick = () => { currentPath = currentPath.split('/').slice(0, -1).join('/') || '.'; void loadSandbox(); }; crumb.append(up); }
  const list = $('sandbox-files'); list.replaceChildren();
  if (result.truncated) list.append(el('p', '文件较多，列表只显示前 500 项；请输入关键词搜索定位。', 'hint'));
  if (!result.entries.length) empty(list, query ? '没有匹配的文件。' : '这个目录是空的。');
  for (const entry of result.entries) {
    const path = query ? entry.path : currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
    const button = el('button', `${entry.kind === 'directory' ? '▸' : '·'} ${query ? path : entry.name}${entry.kind === 'file' ? ` · ${formatBytes(entry.size)}` : ''}`, 'sandbox-file-row');
    button.type = 'button';
    button.onclick = () => entry.kind === 'directory' ? (currentPath = path, $('sandbox-search').value = '', void loadSandbox().catch((error) => toast(error.message, true))) : void openFile(path);
    list.append(button);
  }
}
async function deleteEntry(path) {
  try {
    await api('/api/sandbox/delete', { method: 'POST', body: { path } });
  } catch (error) {
    if (!/目录非空/.test(error instanceof Error ? error.message : '')) throw error;
    if (!(await uiConfirm(`文件夹「${path}」不是空的，确定连同里面的内容一起删除吗？此操作不可撤销。`))) return false;
    await api('/api/sandbox/delete', { method: 'POST', body: { path, recursive: true } });
  }
  editorDirty = false;
  return true;
}
function appendDownloadAction(preview, path) {
  const download = el('a', '下载原文件', 'btn ghost small'); download.href = `/api/sandbox/raw?path=${enc(path)}&download=1`;
  const actions = el('div', undefined, 'actions'); actions.append(download); preview.append(actions);
}
async function openFile(path) {
  if (!(await allowEditorSwitch())) return;
  const preview = $('sandbox-file-preview');
  empty(preview, '正在读取文件…');
  try {
    if (/\.(png|jpe?g|gif|webp)$/i.test(path)) {
      const head = el('div', undefined, 'sandbox-preview-head'); head.append(el('h3', path));
      const image = el('img'); image.src = `/api/sandbox/raw?path=${enc(path)}`; image.alt = path;
      image.onerror = () => { toast('图片加载失败，可能已超过预览大小限制。', true); };
      preview.replaceChildren(head, image);
    } else {
      const data = await api(`/api/sandbox/file?path=${enc(path)}`);
      const head = el('div', undefined, 'sandbox-preview-head'); head.append(el('h3', data.path));
      preview.replaceChildren(head);
      // 含 NUL 或大量控制字符的二进制文件只提供下载，不按 utf8 覆盖写坏原文件。
      const sample = data.content.slice(0, 8192);
      // eslint-disable-next-line no-control-regex
      const binary = sample.includes('\u0000') || (sample.replace(/[\t\n\r\x20-\x7e\u0080-\uffff]/g, '').length > sample.length * 0.1);
      if (binary) preview.append(el('p', '这是二进制或非文本文件，为避免损坏原文件不提供在线编辑，请下载查看。', 'hint'));
      else {
        const textarea = el('textarea', undefined, 'sandbox-editor'); textarea.value = data.content; textarea.rows = 18;
        textarea.oninput = () => { editorDirty = true; };
        const save = el('button', '保存文件', 'btn primary small'); save.type = 'button';
        save.onclick = async () => { save.disabled = true; try { await api('/api/sandbox/file', { method: 'PUT', body: { path, content: textarea.value } }); editorDirty = false; toast('文件已保存。'); } catch (error) { toast(error.message, true); } finally { save.disabled = false; } };
        const actions = el('div', undefined, 'actions'); actions.append(save);
        preview.append(textarea, actions);
      }
    }
    const download = el('a', '下载原文件', 'btn ghost small'); download.href = `/api/sandbox/raw?path=${enc(path)}&download=1`;
    const remove = confirmButton('删除', '确认删除？', async () => {
      if (!(await deleteEntry(path))) return;
      await refreshSandboxList(); empty(preview, '已删除。');
    });
    const actions = el('div', undefined, 'actions'); actions.append(download, remove); preview.append(actions);
  } catch (error) {
    editorDirty = false;
    // 大于在线预览上限（2 MB）或二进制不可读文本时，仍给出真实下载入口，不只写一句“请下载”。
    empty(preview, `无法在线预览：${error.message}`);
    appendDownloadAction(preview, path);
    toast(error.message, true);
  }
}
async function refreshSandboxList() {
  const query = $('sandbox-search').value.trim();
  try { await loadSandbox(query); } catch (error) { toast(error.message, true); }
}
function bindSandbox() {
  window.addEventListener('atri:sandbox-toggled', () => {
    void (async () => {
      await refreshSystem();
      if (section === 'sandbox') await refreshSandboxList();
    })().catch((error) => toast(error.message, true));
  });
  $('sandbox-refresh').onclick = async () => {
    try { await refreshSystem(); await refreshSandboxList(); toast('工作区文件列表已刷新。'); }
    catch (error) { toast(error.message, true); }
  };
  $('sandbox-collapse-all').onclick = () => { currentPath = '.'; $('sandbox-search').value = ''; void loadSandbox(); };
  $('sandbox-search').onchange = () => void loadSandbox($('sandbox-search').value.trim()).catch((error) => toast(error.message, true));
  $('sandbox-new-folder').onclick = async () => { const name = await uiPrompt('新文件夹名称'); if (!name) return; try { await api('/api/sandbox/mkdir', { method: 'POST', body: { path: currentPath === '.' ? name : `${currentPath}/${name}` } }); await refreshSandboxList(); } catch (error) { toast(error.message, true); } };
  $('sandbox-new-file').onclick = async () => { const name = await uiPrompt('新文件名称'); if (!name) return; try { const path = currentPath === '.' ? name : `${currentPath}/${name}`; await api('/api/sandbox/file', { method: 'PUT', body: { path, content: '' } }); editorDirty = false; await refreshSandboxList(); await openFile(path); } catch (error) { toast(error.message, true); } };
  $('sandbox-upload-btn').onclick = () => $('sandbox-upload-input').click();
  $('sandbox-upload-input').onchange = async () => { for (const file of $('sandbox-upload-input').files) { if (file.size > 8 * 1024 * 1024) { toast(`${file.name} 超过 8 MB，未上传。`, true); continue; } try { const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file); }); await api('/api/sandbox/file', { method: 'PUT', body: { path: currentPath === '.' ? file.name : `${currentPath}/${file.name}`, base64 } }); } catch (error) { toast(error.message, true); } } $('sandbox-upload-input').value = ''; await refreshSandboxList(); };
}
