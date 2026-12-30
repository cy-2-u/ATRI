const $ = (selector) => document.querySelector(selector);
const loginScreen = $('#login-screen');
const app = $('#app');
const loginForm = $('#login-form');
const loginError = $('#login-error');
const setupHint = $('#setup-hint');
const passwordInput = $('#password');
const chatForm = $('#chat-form');
const messageInput = $('#message');
const sendButton = $('#send-button');
const toastElement = $('#toast');

const emotionNames = {
  calm: '平静', joy: '开心', curious: '好奇', tender: '柔软', lonely: '想念',
  sad: '低落', angry: '有点生气', anxious: '不安', tired: '累了',
};
const needNames = { connection: '亲近', curiosity: '好奇', autonomy: '自主', rest: '休息' };
const kindNames = {
  preference: '偏好', promise: '承诺', event: '经历', boundary: '边界', other: '记忆',
};
let toastTimer;
let refreshing = false;
let refreshPromise;
let tiebaSettingsTask = Promise.resolve();

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent || '';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (label) button.textContent = label;
  } else {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    if (button.dataset.idleLabel !== undefined) {
      button.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
  }
}

async function api(path, options = {}) {
  const method = options.method || 'GET';
  const headers = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-life-request'] = '1';
  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') showLogin();
  if (!response.ok) throw new Error(data.error || '这次没能办成。');
  return data;
}

function showLogin(configured = true) {
  app.classList.add('hidden');
  loginScreen.classList.remove('hidden');
  setupHint.classList.toggle('hidden', configured);
  if (configured) passwordInput.focus();
}

function showApp() {
  loginScreen.classList.add('hidden');
  app.classList.remove('hidden');
  messageInput.focus();
}

function showToast(message) {
  toastElement.textContent = message;
  toastElement.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastElement.classList.remove('visible'), 3_200);
}

function timeLabel(timestamp) {
  const date = new Date(timestamp);
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

function dateLabel(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(timestamp);
}

function formatTokens(value) {
  return new Intl.NumberFormat('zh-CN').format(value || 0);
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function renderSandbox(sandbox) {
  const state = $('#sandbox-state');
  const note = $('#sandbox-note');
  const network = $('#sandbox-network');
  const usage = $('#sandbox-usage');
  if (!sandbox) {
    state.textContent = '未知';
    note.textContent = '还没有拿到她的手的状态。';
    network.textContent = '网络：未知';
    usage.textContent = '工作目录：未知';
    return;
  }
  const isolation = sandbox.isolation || {};
  state.textContent = sandbox.enabled ? (isolation.level === 'persistent-workshop' ? '已隔离' : '已开关') : '未启用';
  state.classList.toggle('ready', sandbox.enabled && isolation.level === 'persistent-workshop');
  note.textContent = isolation.note || '沙箱状态没有说明。';
  network.textContent = `网络：${isolation.network || '未知'}`;
  const files = Number(sandbox.usage?.files) || 0;
  usage.textContent = `工作目录：${files} 个文件 · ${formatBytes(sandbox.usage?.bytes)}`;
}

function channelLabel(kind) {
  if (kind === 'user_wechat') return '微信';
  if (kind === 'user_sms') return '短信';
  if (kind === 'user') return '生活空间';
  return '';
}

function makeMessage(event, state) {
  const own = event.kind === 'user' || event.kind === 'user_wechat' || event.kind === 'user_sms';
  const row = document.createElement('article');
  row.className = `message-row${own ? ' mine' : ''}`;
  const avatar = document.createElement('span');
  avatar.className = 'message-avatar';
  avatar.textContent = own ? '你' : state.name.slice(0, 1);
  const body = document.createElement('div');
  body.className = 'message-body';
  const meta = document.createElement('div');
  meta.className = 'message-meta';
  const channel = channelLabel(event.kind);
  if (channel) {
    const badge = document.createElement('span');
    badge.className = 'channel-badge';
    badge.textContent = channel;
    meta.append(badge);
  }
  const time = document.createElement('time');
  time.className = 'message-time';
  time.dateTime = new Date(event.createdAt).toISOString();
  time.textContent = timeLabel(event.createdAt);
  meta.append(time);
  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  bubble.textContent = event.content;
  body.append(bubble, meta);
  row.append(avatar, body);
  return row;
}

function renderChat(events, state) {
  const list = $('#chat-list');
  list.replaceChildren();
  const messages = events.filter((event) => ['user', 'user_wechat', 'user_sms', 'assistant'].includes(event.kind));
  if (!messages.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    const title = document.createElement('strong');
    title.textContent = `${state.name}今天醒着。`;
    const copy = document.createElement('span');
    copy.textContent = '她有自己的心情和节奏。先不用想好要说什么，随便聊一句就好。';
    empty.append(title, copy);
    list.append(empty);
    return;
  }
  for (const event of messages) list.append(makeMessage(event, state));
  list.scrollTop = list.scrollHeight;
}

function renderState(data) {
  const { state } = data;
  const emotion = emotionNames[state.mood.emotion] || state.mood.emotion;
  $('#mood-name').textContent = emotion;
  $('#mood-level').textContent = `${Math.round(state.mood.intensity * 100)}%`;
  $('#mood-reason').textContent = state.mood.reason || '她还没给这份心情起名字。';
  $('#presence').textContent = state.mood.emotion === 'tired' ? '在慢慢歇一会儿' : '有自己的生活';
  $('#model-state').textContent = data.modelConfigured ? '' : '模型还没接好：配置后她才能回应';
  $('#memory-count').textContent = String(data.memoryCount);

  const needs = $('#need-list');
  needs.replaceChildren();
  for (const [key, value] of Object.entries(state.needs)) {
    const row = document.createElement('div');
    row.className = 'need-row';
    const name = document.createElement('span');
    name.textContent = needNames[key] || key;
    const track = document.createElement('div');
    track.className = 'need-track';
    const fill = document.createElement('div');
    fill.className = 'need-fill';
    fill.style.width = `${Math.round(value * 100)}%`;
    track.append(fill);
    const amount = document.createElement('span');
    amount.className = 'need-value';
    amount.textContent = `${Math.round(value * 100)}%`;
    row.append(name, track, amount);
    needs.append(row);
  }

  const usage = data.usage24h;
  $('#token-usage').textContent = `${formatTokens(usage.totalTokens)} tokens`;
  $('#token-subline').textContent = `${usage.calls} 次调用 · 累计 ${formatTokens(data.usageAll.totalTokens)} tokens`;
  $('#chat-list').setAttribute('aria-label', `和${state.name}的对话`);
  renderSandbox(data.sandbox);
}

function renderMemories(memories) {
  const list = $('#memory-list');
  list.replaceChildren();
  $('#memory-empty').classList.toggle('hidden', memories.length > 0);
  for (const memory of memories) {
    const card = document.createElement('article');
    card.className = 'memory-card';
    const text = document.createElement('p');
    text.textContent = memory.body;
    const meta = document.createElement('div');
    meta.className = 'memory-meta';
    const kind = document.createElement('span');
    kind.className = 'memory-kind';
    kind.textContent = kindNames[memory.kind] || '记忆';
    const date = document.createElement('time');
    date.textContent = dateLabel(memory.createdAt);
    const strength = document.createElement('span');
    strength.textContent = `清晰度 ${Math.round(memory.score * 100)}%`;
    meta.append(kind, date, strength);
    const forget = document.createElement('button');
    forget.className = 'forget-button';
    forget.type = 'button';
    forget.textContent = '×';
    forget.setAttribute('aria-label', `永久删除记忆：${memory.body}`);
    forget.addEventListener('click', async () => {
      if (forget.disabled || !window.confirm('这条记忆会从数据库中永久删除；聊天记录不会一起删除。继续吗？')) return;
      setBusy(forget, true, '…');
      try {
        await api(`/api/memories/${encodeURIComponent(memory.id)}`, { method: 'DELETE' });
        showToast('这条记忆已经删掉了。');
        await refresh();
      } catch (error) {
        showToast(error.message);
      } finally {
        setBusy(forget, false);
      }
    });
    card.append(text, meta, forget);
    list.append(card);
  }
}

function renderArtworks(artworks) {
  const list = $('#work-list');
  list.replaceChildren();
  $('#work-empty').classList.toggle('hidden', artworks.length > 0);
  for (const artwork of artworks) {
    const card = document.createElement('article');
    card.className = 'work-card';
    const image = document.createElement('img');
    image.src = `/api/works/${encodeURIComponent(artwork.id)}`;
    image.alt = artwork.title;
    image.loading = 'lazy';
    const title = document.createElement('p');
    title.textContent = artwork.title;
    card.append(image, title);
    list.append(card);
  }
}

const deliveryStatusNames = {
  pending: '等待执行', sending: '发送中', sent: '已确认发出', failed: '未发出', unknown: '结果未知', unsaid: '没有发送',
};

function renderDeliveries(deliveries) {
  const recent = Array.isArray(deliveries?.recent) ? deliveries.recent : [];
  const unresolved = Array.isArray(deliveries?.unresolved) ? deliveries.unresolved : [];
  const list = $('#delivery-list');
  list.replaceChildren();
  $('#delivery-count').textContent = String(unresolved.length);
  $('#delivery-empty').classList.toggle('hidden', recent.length > 0);
  for (const delivery of recent.slice(0, 8)) {
    const item = document.createElement('article');
    item.className = `delivery-item delivery-${delivery.status}`;
    const heading = document.createElement('div');
    heading.className = 'delivery-heading';
    const channel = document.createElement('strong');
    channel.textContent = delivery.channel === 'wechat' ? '微信' : '短信';
    const status = document.createElement('span');
    status.textContent = deliveryStatusNames[delivery.status] || delivery.status;
    heading.append(channel, status);
    const text = document.createElement('p');
    text.textContent = delivery.text;
    const detail = document.createElement('small');
    detail.textContent = delivery.detail || `记录于 ${timeLabel(delivery.updatedAt)}`;
    item.append(heading, text, detail);
    if (delivery.status === 'unknown' || delivery.status === 'failed') {
      const actions = document.createElement('div');
      actions.className = 'delivery-actions';
      for (const [status, label] of [['sent', '确认已发'], ['failed', '确认未发']] ) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button button-soft';
        button.textContent = label;
        button.addEventListener('click', async () => {
          if (button.disabled) return;
          setBusy(button, true, '记录中…');
          try {
            await api(`/api/deliveries/${encodeURIComponent(delivery.id)}/resolve`, { method: 'POST', body: { status } });
            showToast('只更新现实记录，不会自动重发。');
            await refresh();
          } catch (error) {
            showToast(error.message);
          } finally {
            setBusy(button, false);
          }
        });
        actions.append(button);
      }
      item.append(actions);
    }
    list.append(item);
  }
}

function renderFeed(events) {
  const selected = events.filter((event) => ['thought', 'reminder', 'push_sent'].includes(event.kind)).slice(-8).reverse();
  const list = $('#life-feed');
  list.replaceChildren();
  $('#feed-empty').classList.toggle('hidden', selected.length > 0);
  for (const event of selected) {
    const item = document.createElement('div');
    item.className = 'feed-item';
    const marker = document.createElement('span');
    marker.className = 'feed-marker';
    const copy = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = event.kind === 'thought' ? `她想了一会儿 · ${timeLabel(event.createdAt)}`
      : event.kind === 'reminder' ? `她想起一件事 · ${timeLabel(event.createdAt)}`
        : `她主动联系了你 · ${timeLabel(event.createdAt)}`;
    const text = document.createElement('span');
    text.textContent = event.content;
    copy.append(title, text);
    item.append(marker, copy);
    list.append(item);
  }
}

const tiebaStatusNames = {
  not_configured: '未配置', configured: '已配置', connected: '已登录', expired: '登录过期',
  verification_required: '需要人工验证', blocked: '风控熔断', error: '异常',
};
let selectedTiebaForum = '';

function renderTieba(status) {
  const value = status || {};
  const state = $('#tieba-state');
  const connected = value.status === 'connected';
  state.textContent = tiebaStatusNames[value.status] || '未配置';
  state.classList.toggle('ready', connected);
  $('#tieba-note').textContent = value.detail
    || (value.status === 'verification_required' ? '贴吧要求人工验证：请在手机或浏览器完成验证后再检查，不会自动识别验证码。'
      : value.blockedUntil > Date.now() ? `平台风控熔断至 ${new Date(value.blockedUntil).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}。`
        : value.configured ? '登录态已加密保存；写操作仍需单独打开。' : '她可以浏览公开内容；账号写操作需要你明确打开。');
  $('#tieba-enabled').checked = value.enabled === true;
  $('#tieba-reply-enabled').checked = value.replyEnabled === true;
}

function renderTiebaThreads(threads) {
  const list = $('#tieba-thread-list');
  list.replaceChildren();
  for (const thread of Array.isArray(threads) ? threads : []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tieba-thread';
    const title = document.createElement('strong');
    title.textContent = thread.title || '无标题';
    const detail = document.createElement('small');
    detail.textContent = `${thread.author || '匿名'} · ${thread.replies || 0} 回复 · tid=${thread.tid}`;
    const excerpt = document.createElement('span');
    excerpt.textContent = thread.excerpt || '';
    button.append(title, detail, excerpt);
    button.addEventListener('click', () => void loadTiebaThread(thread.tid, button));
    list.append(button);
  }
}

function renderTiebaFloors(tid, floors) {
  const list = $('#tieba-floor-list');
  list.replaceChildren();
  for (const floor of Array.isArray(floors) ? floors : []) {
    const article = document.createElement('article');
    article.className = 'tieba-floor';
    const heading = document.createElement('strong');
    heading.textContent = `${floor.floor || '?'}楼 · ${floor.author || '匿名'}`;
    const meta = document.createElement('small');
    meta.textContent = `pid=${floor.pid}`;
    const text = document.createElement('span');
    text.textContent = floor.content || '';
    const choose = document.createElement('button');
    choose.type = 'button';
    choose.className = 'button button-soft';
    choose.textContent = '选这层回复';
    choose.addEventListener('click', () => {
      $('#tieba-action-form').classList.remove('hidden');
      $('#tieba-action-tid').value = tid;
      $('#tieba-action-pid').value = floor.pid || '';
      $('#tieba-action-kind').value = 'reply';
      $('#tieba-action-text').focus();
    });
    article.append(heading, meta, text, choose);
    list.append(article);
  }
}

async function loadTiebaThread(tid, button) {
  if (button?.disabled) return;
  setBusy(button, true, '读取中…');
  try {
    const data = await api(`/api/tieba/read?tid=${encodeURIComponent(tid)}&limit=30`);
    renderTiebaFloors(data.tid, data.floors);
    $('#tieba-action-form').classList.remove('hidden');
    $('#tieba-action-tid').value = tid;
    $('#tieba-action-pid').value = '';
    showToast('楼层读到了；要回复哪一层由你明确选择。');
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
}

async function refreshTiebaNotices() {
  try {
    const data = await api('/api/tieba/notices');
    const list = $('#tieba-notice-list');
    list.replaceChildren();
    for (const notice of Array.isArray(data.notices) ? data.notices : []) {
      const item = document.createElement('article');
      item.className = 'tieba-notice';
      const heading = document.createElement('strong');
      heading.textContent = `${notice.kind === 'reply' ? '回复' : '点赞'} · ${notice.who || '有人'}`;
      const meta = document.createElement('small');
      meta.textContent = `${notice.forum || '贴吧'} · ${notice.title || ''}`;
      const text = document.createElement('span');
      text.textContent = notice.content || notice.quote || '';
      item.append(heading, meta, text);
      list.append(item);
    }
    if (!data.notices?.length) showToast('消息中心没有新的回复或点赞。');
  } catch (error) {
    showToast(error.message);
  }
}

async function refresh() {
  if (app.classList.contains('hidden')) return;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    refreshing = true;
    app.setAttribute('aria-busy', 'true');
    try {
      const [state, events, memoryData, tiebaStatus] = await Promise.all([
        api('/api/state'), api('/api/events'), api('/api/memories'), api('/api/tieba/status'),
      ]);
      renderState(state);
      renderChat(events.events, state.state);
      renderMemories(memoryData.memories);
      renderArtworks(state.artworks);
      renderDeliveries(state.deliveries);
      renderFeed(events.events);
      renderTieba(tiebaStatus);
      $('#refresh-state').textContent = '';
      $('#refresh-button').classList.add('hidden');
    } catch (error) {
      $('#refresh-state').textContent = '暂时加载失败';
      $('#refresh-button').classList.remove('hidden');
      showToast(`刷新失败：${error.message}`);
      throw error;
    } finally {
      refreshing = false;
      app.removeAttribute('aria-busy');
      refreshPromise = undefined;
    }
  })();
  return refreshPromise;
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = loginForm.querySelector('button[type="submit"]');
  if (button?.disabled) return;
  loginError.textContent = '';
  setBusy(button, true, '打开中…');
  try {
    await api('/api/login', { method: 'POST', body: { password: passwordInput.value } });
    passwordInput.value = '';
    showApp();
    await refresh();
  } catch (error) {
    showLogin(true);
    loginError.textContent = error.message;
  } finally {
    setBusy(button, false);
  }
});

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = messageInput.value.trim();
  if (!text || sendButton.disabled) return;
  sendButton.disabled = true;
  messageInput.value = '';
  try {
    await api('/api/chat', { method: 'POST', body: { text } });
    await refresh();
  } catch (error) {
    messageInput.value = text;
    showToast(error.message);
  } finally {
    sendButton.disabled = false;
    messageInput.focus();
  }
});

messageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    chatForm.requestSubmit();
  }
});

$('#think-button').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  const before = button.textContent;
  button.textContent = '她在想……';
  try {
    const result = await api('/api/think', { method: 'POST', body: {} });
    showToast(result.text ? '她刚刚有了一段自己的时间。' : '她现在没什么想说的。');
    await refresh();
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
    button.textContent = before;
  }
});

$('#logout-button').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  setBusy(button, true, '退出中…');
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } finally {
    setBusy(button, false);
    showLogin(true);
  }
});

$('#refresh-button').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  setBusy(button, true, '加载中…');
  try {
    await refresh();
  } catch {
    // refresh 已经显示局部错误态。
  } finally {
    setBusy(button, false);
  }
});

$('#tieba-credential-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const input = $('#tieba-cookie');
  const cookie = input.value.trim();
  if (!cookie || button?.disabled) return;
  setBusy(button, true, '保存中…');
  try {
    const result = await api('/api/tieba/credential', { method: 'POST', body: { cookie } });
    input.value = '';
    renderTieba(result.status);
    showToast('贴吧登录态已加密保存。');
  } catch (error) {
    input.value = '';
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
});

$('#tieba-check').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  setBusy(button, true, '检查中…');
  try {
    const result = await api('/api/tieba/check', { method: 'POST', body: {} });
    renderTieba(result.status);
    showToast(result.status.status === 'connected' ? '贴吧登录检查通过。' : '贴吧登录检查没有通过。');
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
});

$('#tieba-clear').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled || !window.confirm('清除贴吧登录态后，需要重新录入；继续吗？')) return;
  setBusy(button, true, '清除中…');
  try {
    const result = await api('/api/tieba/credential', { method: 'DELETE' });
    renderTieba(result.status);
    showToast('贴吧登录态已清除。');
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
});

async function sendTiebaSettings() {
  const enabled = $('#tieba-enabled');
  const replyEnabled = $('#tieba-reply-enabled');
  enabled.disabled = true;
  replyEnabled.disabled = true;
  try {
    const result = await api('/api/tieba/settings', {
      method: 'POST',
      body: { enabled: enabled.checked, replyEnabled: replyEnabled.checked },
    });
    renderTieba(result.status);
  } catch (error) {
    showToast(error.message);
    await refresh().catch(() => {});
  } finally {
    enabled.disabled = false;
    replyEnabled.disabled = false;
  }
}

function updateTiebaSettings() {
  tiebaSettingsTask = tiebaSettingsTask.catch(() => {}).then(sendTiebaSettings);
  return tiebaSettingsTask;
}

$('#tieba-enabled').addEventListener('change', () => void updateTiebaSettings());
$('#tieba-reply-enabled').addEventListener('change', () => void updateTiebaSettings());

$('#tieba-browse-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const forum = $('#tieba-forum').value.trim();
  if (!forum || button?.disabled) return;
  selectedTiebaForum = forum;
  setBusy(button, true, '浏览中…');
  try {
    const data = await api(`/api/tieba/browse?forum=${encodeURIComponent(forum)}`);
    renderTiebaThreads(data.threads);
    showToast(`读到了 ${data.threads.length} 个主题。`);
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
});

$('#tieba-notices').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  setBusy(button, true, '读取中…');
  try {
    await refreshTiebaNotices();
  } finally {
    setBusy(button, false);
  }
});

$('#tieba-action-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button?.disabled) return;
  const action = $('#tieba-action-kind').value;
  const tid = $('#tieba-action-tid').value;
  const pid = $('#tieba-action-pid').value;
  const content = $('#tieba-action-text').value.trim();
  if (action === 'reply' && !content) {
    showToast('回帖正文不能为空。');
    return;
  }
  if (action === 'reply' && !window.confirm('这会向贴吧发出真实回复，确定吗？')) return;
  setBusy(button, true, '执行中…');
  try {
    const body = action === 'reply'
      ? { action, forum: selectedTiebaForum || $('#tieba-forum').value.trim(), tid, quote_pid: pid || undefined, content }
      : action === 'like'
        ? { action, tid, pid: pid || undefined }
        : { action, forum: selectedTiebaForum || $('#tieba-forum').value.trim() };
    const result = await api('/api/tieba/action', { method: 'POST', body });
    showToast(result.text || '贴吧动作完成。');
    if (action === 'reply') $('#tieba-action-text').value = '';
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(button, false);
  }
});

async function boot() {
  try {
    const session = await api('/api/session');
    if (session.authenticated) {
      showApp();
      await refresh();
    } else {
      showLogin(session.configured);
    }
  } catch {
    showLogin(false);
  }
}

void boot();
