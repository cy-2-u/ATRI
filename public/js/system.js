import { $, el, enc, api, empty, timeText, toast, uiConfirm, uiPrompt, confirmButton, formatBytes, formatTokens } from './core.js';
import { loadRuntimeSettings } from './settings.js';

let state = null;
let section = 'status';
let currentPath = '.';
let tiebaForum = '';
let editorDirty = false;

async function allowEditorSwitch() {
  if (!editorDirty) return true;
  if (await uiConfirm('当前文件有未保存的修改，确定放弃吗？')) { editorDirty = false; return true; }
  return false;
}

export async function refreshSystem(data) {
  if (data) state = data;
  else state = await api('/api/state');
  renderStatus();
  renderDeliveries();
  if (section === 'sandbox') await loadSandbox();
  if (section === 'settings') await loadRuntimeSettings();
}

function renderStatus() {
  const { usage24h: day, usageAll: all, state: self } = state;
  $('usage-kpis').textContent = `近 24 小时 ${day.calls} 次调用 · 输入 ${formatTokens(day.inputTokens)} · 输出 ${formatTokens(day.outputTokens)} tokens；累计 ${formatTokens(all.totalTokens)} tokens。`;
  const details = $('status-details');
  details.replaceChildren();
  const isolation = state.sandbox.isolation;
  const rows = [
    ['模型', state.modelConfigured ? '已配置' : '未配置'],
    ['人格', `${self.name} · 称呼 ${self.relationshipName}`],
    ['记忆', `${state.memoryCount} 条有效 · ${state.forgottenCount} 条已遗忘`],
    ['沙箱', state.sandbox.enabled ? `${isolation.level} · ${isolation.note}` : '未启用'],
    ['作品', `${state.artworks.length} 幅作品`],
  ];
  for (const [name, value] of rows) details.append(el('p', `${name}：${value}`, 'entry-body'));
  const deeds = $('deeds-panel');
  deeds.replaceChildren();
  const events = (state.recentLife || []).slice(-12).reverse();
  if (!events.length) empty(deeds, '还没有新的生活片段。');
  for (const event of events) deeds.append(el('article', `${event.content}`, 'entry'), el('p', timeText(event.createdAt), 'entry-time'));
}

function renderDeliveries() {
  const box = $('delivery-list');
  box.replaceChildren();
  const rows = state.deliveries.recent;
  if (!rows.length) return empty(box, '还没有出站投递。');
  for (const item of rows) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', item.text, 'entry-body'));
    card.append(el('div', `${item.channel === 'wechat' ? '微信' : '短信'} · ${item.status} · ${item.detail || '没有补充说明'} · ${timeText(item.updatedAt)}`, 'entry-time'));
    box.append(card);
  }
  const health = $('channel-health');
  health.replaceChildren();
  for (const [name, enabled] of [['微信', state.wechatConfigured], ['短信', state.smsConfigured]]) {
    const card = el('div', undefined, 'channel-health-card');
    card.append(el('strong', name), el('p', enabled ? '已配置，是否使用由她决定' : '未配置，不会发送', 'channel-health-nums'));
    health.append(card);
  }
}

export function bindSystem() {
  for (const button of document.querySelectorAll('[data-sys]')) {
    button.addEventListener('click', async () => {
      section = button.dataset.sys;
      if (section !== 'sandbox' && !(await allowEditorSwitch())) return;
      for (const item of document.querySelectorAll('[data-sys]')) item.classList.toggle('selected', item === button);
      for (const panel of document.querySelectorAll('[data-sys-panel]')) {
        const on = panel.dataset.sysPanel === section;
        panel.hidden = !on;
        panel.classList.toggle('selected', on);
      }
      if (section === 'sandbox') await loadSandbox().catch((error) => toast(error.message, true));
      if (section === 'settings') await loadRuntimeSettings().catch((error) => toast(error.message, true));
    });
  }
  bindSandbox();
  bindTieba();
}

async function loadSandbox(query = '') {
  if (!(await allowEditorSwitch())) return;
  const info = state.sandbox;
  $('sandbox-state').textContent = info.enabled ? `${info.command.state} · ${info.command.detail} · ${info.isolation.network} · ${info.usage.files} 个文件 · ${formatBytes(info.usage.bytes)}` : '工作区已关闭；文件和命令都不会执行。';
  $('sandbox-toolbar').hidden = !info.enabled;
  $('sys-nav-sandbox-state').textContent = info.enabled ? `${info.usage.files} 个文件` : '未启用';
  if (!info.enabled) {
    empty($('sandbox-files'), '她的手现在没有打开。');
    empty($('sandbox-file-preview'), '命令只能在镜像内置隔离命名空间运行，绝不降级为宿主 shell。');
    return;
  }
  const result = await api(query ? `/api/sandbox/search?q=${enc(query)}` : `/api/sandbox/files?path=${enc(currentPath)}`);
  currentPath = result.path;
  const crumb = $('sandbox-crumb');
  crumb.replaceChildren();
  const root = el('button', '全部文件', 'crumb-btn');
  root.onclick = () => { currentPath = '.'; void loadSandbox(); };
  crumb.append(root);
  if (currentPath !== '.') {
    const up = el('button', '返回上级', 'crumb-btn');
    up.onclick = () => { currentPath = currentPath.split('/').slice(0, -1).join('/') || '.'; void loadSandbox(); };
    crumb.append(up);
  }
  const list = $('sandbox-files');
  list.replaceChildren();
  if (!result.entries.length) empty(list, query ? '没有匹配的文件或目录。' : '这个目录是空的。');
  for (const entry of result.entries) {
    const path = query ? entry.path : currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
    const button = el('button', `${entry.kind === 'directory' ? '▸' : '·'} ${query ? path : entry.name}${entry.kind === 'file' ? ` · ${formatBytes(entry.size)}` : ''}`, 'sandbox-file-row');
    button.onclick = () => entry.kind === 'directory' ? (currentPath = path, void loadSandbox()) : void openFile(path);
    list.append(button);
  }
  if (result.truncated) list.append(el('p', query ? '结果过多，仅显示前 500 项。' : '目录过长，仅显示前 200 项。', 'hint'));
}

async function openFile(path) {
  if (!(await allowEditorSwitch())) return;
  const preview = $('sandbox-file-preview');
  const data = await api(`/api/sandbox/file?path=${enc(path)}`);
  preview.replaceChildren(el('h3', data.path));
  if (/\.(png|jpe?g|gif|webp)$/i.test(path)) {
    const image = el('img');
    image.src = `/api/sandbox/raw?path=${enc(path)}`;
    image.alt = path;
    preview.append(image);
  } else {
    const textarea = el('textarea');
    textarea.value = data.content;
    textarea.rows = 18;
    textarea.addEventListener('input', () => { editorDirty = true; });
    preview.append(textarea);
    const save = el('button', '保存文本', 'btn primary small');
    save.onclick = async () => {
      save.disabled = true;
      try { await api('/api/sandbox/file', { method: 'PUT', body: { path, content: textarea.value } }); editorDirty = false; toast('文件已保存。'); }
      catch (error) { toast(error.message, true); } finally { save.disabled = false; }
    };
    preview.append(save);
  }
  const download = el('a', '下载原文件', 'btn ghost small');
  download.href = `/api/sandbox/raw?path=${enc(path)}&download=1`;
  const remove = confirmButton('删除', '确认删除？', async () => {
    await api('/api/sandbox/delete', { method: 'POST', body: { path } });
    await refreshSystem();
    empty(preview, '文件已删除。');
  });
  const actions = el('div', undefined, 'actions');
  actions.append(download, remove);
  preview.append(actions);
}

function bindSandbox() {
  for (const action of ['start', 'stop']) $(`sandbox-${action}`).onclick = async () => {
    if (!(await allowEditorSwitch())) return;
    try {
      const result = await api(`/api/sandbox/${action}`, { method: 'POST', body: {} });
      if (state.sandbox) state.sandbox.command = result.status;
      toast(action === 'start' ? '隔离命令沙箱已就绪。' : '命令已停止，工作区文件保留。');
      await refreshSystem();
    } catch (error) { toast(error.message, true); }
  };
  $('sandbox-refresh').onclick = () => void refreshSystem().catch((error) => toast(error.message, true));
  $('sandbox-search').onclick = async () => {
    if (!(await allowEditorSwitch())) return;
    const query = await uiPrompt('在当前工作区递归查找文件名', { placeholder: '留空查看目录树' });
    if (query === null) return;
    try { await loadSandbox(query); } catch (error) { toast(error.message, true); }
  };
  $('sandbox-new-folder').onclick = async () => {
    const name = await uiPrompt('新文件夹名称');
    if (!name) return;
    try { await api('/api/sandbox/mkdir', { method: 'POST', body: { path: currentPath === '.' ? name : `${currentPath}/${name}` } }); await refreshSystem(); }
    catch (error) { toast(error.message, true); }
  };
  $('sandbox-new-file').onclick = async () => {
    const name = await uiPrompt('新文件名称');
    if (!name) return;
    try { await api('/api/sandbox/file', { method: 'PUT', body: { path: currentPath === '.' ? name : `${currentPath}/${name}`, content: '' } }); await openFile(currentPath === '.' ? name : `${currentPath}/${name}`); }
    catch (error) { toast(error.message, true); }
  };
  $('sandbox-upload-btn').onclick = () => $('sandbox-upload-input').click();
  $('sandbox-upload-input').onchange = async () => {
    for (const file of $('sandbox-upload-input').files) {
      if (file.size > 8 * 1024 * 1024) { toast(`${file.name} 超过 8 MB，未上传。`, true); continue; }
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      try { await api('/api/sandbox/file', { method: 'PUT', body: { path: currentPath === '.' ? file.name : `${currentPath}/${file.name}`, base64 } }); }
      catch (error) { toast(error.message, true); }
    }
    $('sandbox-upload-input').value = '';
    await refreshSystem().catch((error) => toast(error.message, true));
  };
}

function renderTieba(status) {
  $('tieba-state').textContent = status.status || 'not_configured';
  $('tieba-note').textContent = status.detail || (status.configured ? '登录态已加密保存，不会回显。' : '可以浏览公开内容；账号写操作需明确打开。');
  $('tieba-on').checked = Boolean(status.enabled);
  $('tieba-reply').checked = Boolean(status.replyEnabled);
}

function bindTieba() {
  $('tieba-save').onclick = async () => {
    const cookie = $('tieba-cookie').value;
    if (!cookie) return;
    try { const result = await api('/api/tieba/credential', { method: 'POST', body: { cookie } }); $('tieba-cookie').value = ''; renderTieba(result.status); toast('登录态已加密保存。'); }
    catch (error) { $('tieba-cookie').value = ''; toast(error.message, true); }
  };
  $('tieba-check').onclick = async () => {
    try { const result = await api('/api/tieba/check', { method: 'POST', body: {} }); renderTieba(result.status); }
    catch (error) { toast(error.message, true); }
  };
  $('tieba-clear').onclick = async () => {
    if (!(await uiConfirm('清除贴吧登录态？'))) return;
    try { const result = await api('/api/tieba/credential', { method: 'DELETE' }); renderTieba(result.status); }
    catch (error) { toast(error.message, true); }
  };
  for (const id of ['tieba-on', 'tieba-reply']) $(id).onchange = async () => {
    try { const result = await api('/api/tieba/settings', { method: 'POST', body: { enabled: $('tieba-on').checked, replyEnabled: $('tieba-reply').checked } }); renderTieba(result.status); }
    catch (error) { toast(error.message, true); }
  };
  $('tieba-browse').onsubmit = async (event) => {
    event.preventDefault();
    tiebaForum = $('tieba-forum').value.trim();
    if (!tiebaForum) return;
    try {
      const data = await api(`/api/tieba/browse?forum=${enc(tiebaForum)}`);
      const list = $('tieba-threads');
      list.replaceChildren();
      for (const thread of data.threads) {
        const button = el('button', `${thread.title} · ${thread.author || '匿名'} · ${thread.replies || 0} 回复`, 'entry');
        button.onclick = () => void loadThread(thread.tid);
        list.append(button);
      }
      if (!data.threads.length) empty(list, '没有读到主题。');
    } catch (error) { toast(error.message, true); }
  };
  $('tieba-notices').onclick = async () => {
    try {
      const data = await api('/api/tieba/notices');
      const list = $('tieba-notice-list');
      list.replaceChildren();
      for (const notice of data.notices) list.append(el('article', `${notice.who || '有人'} · ${notice.title || ''}\n${notice.content || notice.quote || ''}`, 'entry'));
      if (!data.notices.length) empty(list, '没有新的回复或点赞。');
    } catch (error) { toast(error.message, true); }
  };
  $('tieba-action').onsubmit = async (event) => {
    event.preventDefault();
    const action = $('tieba-kind').value;
    const content = $('tieba-text').value.trim();
    if (action === 'reply' && !content) return toast('回帖正文不能为空。', true);
    if (action === 'reply' && !(await uiConfirm('这会向贴吧发出真实回复，确定吗？'))) return;
    try {
      const body = action === 'reply' ? { action, forum: tiebaForum, tid: $('tieba-tid').value, quote_pid: $('tieba-pid').value || undefined, content }
        : action === 'like' ? { action, tid: $('tieba-tid').value, pid: $('tieba-pid').value || undefined }
          : { action, forum: tiebaForum };
      const result = await api('/api/tieba/action', { method: 'POST', body });
      toast(result.text || '贴吧动作完成。');
    } catch (error) { toast(error.message, true); }
  };
  api('/api/tieba/status').then(renderTieba).catch(() => undefined);
}

async function loadThread(tid) {
  try {
    const data = await api(`/api/tieba/read?tid=${enc(tid)}&limit=30`);
    const list = $('tieba-floors');
    list.replaceChildren();
    for (const floor of data.floors) {
      const card = el('article', `${floor.floor || '?'}楼 · ${floor.author || '匿名'}\n${floor.content || ''}`, 'entry');
      const choose = el('button', '选择这层', 'btn ghost small');
      choose.onclick = () => { $('tieba-action').hidden = false; $('tieba-tid').value = tid; $('tieba-pid').value = floor.pid || ''; };
      card.append(choose);
      list.append(card);
    }
    $('tieba-action').hidden = false;
    $('tieba-tid').value = tid;
    $('tieba-pid').value = '';
  } catch (error) { toast(error.message, true); }
}
