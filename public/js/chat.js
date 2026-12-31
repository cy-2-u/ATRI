import { $, el, enc, api, empty, timeText, MOOD_LABELS, confirmButton, toast, uiConfirm } from './core.js';

let chatSignature = '';
let lastState = null;
let loginPoll = 0;

export async function refreshStatus() {
  const [state, eventData, memories] = await Promise.all([api('/api/state'), api('/api/events'), api('/api/memories')]);
  lastState = state;
  renderState(state, eventData.events);
  renderMemories(memories.memories);
  await refreshIssues(state.deliveries.unresolved);
  return { ...state, events: eventData.events, memories: memories.memories };
}

function renderState(data, events) {
  const self = data.state;
  $('chat-head-name').textContent = self.name;
  const latestWorld = [...events].reverse().find((event) => event.kind === 'world_day');
  $('chat-head-sub').textContent = latestWorld ? '身边的生活仍在继续' : '在这里，过自己的日子';
  $('chat-head-state').textContent = MOOD_LABELS[self.mood.emotion] || self.mood.emotion;
  const box = $('self-chips');
  box.replaceChildren();
  const makeCard = (label, brief) => {
    const card = el('div', undefined, 'her-card');
    const head = el('div', undefined, 'her-card-head');
    head.append(el('span', label, 'her-card-label'), el('span', brief, 'her-card-brief'));
    card.append(head);
    card.addEventListener('click', () => card.classList.toggle('expanded'));
    return card;
  };
  const mood = makeCard('心里', `${Math.round(self.mood.intensity * 100)}%`);
  mood.append(el('p', self.mood.reason || '心里挺平静的。', 'her-prose'));
  const bar = el('div', undefined, 'mood-bar');
  const fill = el('div', undefined, 'mood-fill');
  fill.style.width = `${Math.round(self.mood.intensity * 100)}%`;
  bar.append(fill);
  mood.append(bar);
  box.append(mood);
  const doing = makeCard('正在过', '自己的日常');
  doing.append(el('p', latestWorld?.content || '今天还没有观察到新的环境。', 'her-prose'));
  box.append(doing);
  const needs = makeCard('需要', `亲近 ${Math.round(self.needs.connection * 100)}%`);
  const names = { connection: '亲近', curiosity: '好奇', autonomy: '自主', rest: '休息' };
  for (const [key, value] of Object.entries(self.needs)) needs.append(el('p', `${names[key] || key} ${Math.round(value * 100)}%`, 'mood-because'));
  box.append(needs);
  const relation = makeCard('牵挂', `在意 ${Math.round(self.closeness * 100)}%`);
  relation.append(el('p', `熟悉度 ${Math.round(self.closeness * 100)}% · 记住 ${data.memoryCount} 件事`, 'her-prose'));
  box.append(relation);
  $('connection-text').textContent = data.modelConfigured ? '她在生活里' : '模型尚未配置';
  renderMessages(events, self.name);
}

function renderMessages(events, name) {
  const rows = events.filter((event) => ['user', 'user_wechat', 'user_sms', 'assistant'].includes(event.kind));
  const signature = rows.map((event) => event.id).join(',');
  const box = $('chat-messages');
  if (signature === chatSignature) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  chatSignature = signature;
  box.replaceChildren();
  if (!rows.length) {
    box.append(el('p', `${name}今天醒着。随便说点什么，不必先想好话题。`, 'empty'));
    return;
  }
  for (const event of rows) {
    const mine = event.kind !== 'assistant';
    const wrap = el('div', undefined, `msg ${mine ? 'mine' : 'her'}`);
    wrap.append(el('div', event.content, 'bubble'));
    const channel = event.kind === 'user_wechat' ? '微信 · ' : event.kind === 'user_sms' ? '短信 · ' : '';
    wrap.append(el('div', `${channel}${timeText(event.createdAt)}`, 'bubble-meta'));
    box.append(wrap);
  }
  if (nearBottom || !box.dataset.scrolled) {
    box.dataset.scrolled = '1';
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  }
}

function renderMemories(memories) {
  const relation = [...$('self-chips').children].at(-1);
  if (relation) relation.title = memories.map((memory) => memory.body).join('\n');
}

const issueKey = (item) => `${item.id}:${item.status}:${item.detail || ''}`;
function issuesSeen() {
  try { return new Set(JSON.parse(localStorage.getItem('issuesSeen') || '[]')); } catch { return new Set(); }
}
export function markIssuesSeen() {
  try { localStorage.setItem('issuesSeen', JSON.stringify((lastState?.deliveries.unresolved || []).map(issueKey))); } catch { /* 红点继续保留 */ }
}
export async function refreshIssues(items) {
  const list = items || (await api('/api/state')).deliveries.unresolved;
  const seen = issuesSeen();
  const unseen = list.filter((item) => !seen.has(issueKey(item)));
  $('issues-count').hidden = !unseen.length;
  $('issues-count').textContent = String(unseen.length);
  const box = $('issues-list');
  box.replaceChildren();
  if (!list.length) return empty(box, '没有待处理的事项。发送失败或结果不确定时会停在这里。');
  for (const item of list) {
    const card = el('div', undefined, 'entry');
    card.append(el('div', item.text, 'entry-body'));
    card.append(el('div', `${item.channel === 'wechat' ? '微信' : '短信'} · ${item.status === 'failed' ? '发送失败' : '发送结果未知'}${item.detail ? ` · ${item.detail}` : ''} · ${timeText(item.updatedAt)}`, 'entry-time'));
    const row = el('div', undefined, 'actions');
    const statuses = item.status === 'failed' ? ['failed'] : ['sent', 'failed'];
    for (const status of statuses) {
      row.append(confirmButton(status === 'sent' ? '确认已送达' : '确认未送达', '确定这样处理？', async () => {
        await api(`/api/deliveries/${enc(item.id)}/resolve`, { method: 'POST', body: { status } });
        toast('只更新现实记录，不会重发。');
        await refreshStatus();
      }));
    }
    card.append(row);
    box.append(card);
  }
}

export function bindChatDrawers() {
  $('chat-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text || $('chat-send').disabled) return;
    $('chat-send').disabled = true;
    try {
      await api('/api/chat', { method: 'POST', body: { text } });
      input.value = '';
      await refreshStatus();
    } catch (error) { toast(error.message, true); } finally { $('chat-send').disabled = false; input.focus(); }
  });
  $('chat-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('chat-form').requestSubmit(); }
  });
  $('think-now').addEventListener('click', async () => {
    const button = $('think-now');
    button.disabled = true;
    try { await api('/api/think', { method: 'POST', body: {} }); toast('她刚刚有了一段自己的时间。'); await refreshStatus(); }
    catch (error) { toast(error.message, true); } finally { button.disabled = false; }
  });
  $('wechat-login').addEventListener('click', async () => {
    try { await api('/api/wechat/login', { method: 'POST', body: {} }); toast('正在获取二维码…'); await refreshWechatDrawer(); }
    catch (error) { toast(error.message, true); }
  });
  $('wechat-logout').addEventListener('click', async () => {
    if (!(await uiConfirm('退出当前微信登录？'))) return;
    try { await api('/api/wechat/logout', { method: 'POST', body: {} }); await refreshWechatDrawer(); }
    catch (error) { toast(error.message, true); }
  });
}

export function closeWechatPolling() { clearTimeout(loginPoll); loginPoll = 0; }
export async function refreshWechatDrawer() {
  clearTimeout(loginPoll);
  if ($('drawer-connection').hidden) return;
  try {
    const [status, contactData] = await Promise.all([api('/api/wechat/status'), api('/api/wechat/contacts')]);
    $('wechat-status').replaceChildren(el('span', `${status.status || '未接入'}${status.doorClosed ? '（暂时关闭）' : ''}`, 'row-title'));
    const qr = $('wechat-qr');
    const source = status.qrData || '';
    qr.hidden = !source;
    qr.replaceChildren();
    if (source) {
      const image = el('img');
      image.alt = '微信登录二维码';
      image.src = source;
      qr.append(image);
      loginPoll = setTimeout(() => void refreshWechatDrawer(), 2000);
    }
    const list = $('contact-list');
    list.replaceChildren();
    if (!contactData.contacts.length) empty(list, '还没有联系人出现。让 TA 给这个账号发一条消息。');
    for (const contact of contactData.contacts) {
      const card = el('div', undefined, `row contact-card${contact.approved ? ' contact-bound' : ''}`);
      card.append(el('div', contact.address, 'row-title'));
      card.append(el('p', contact.approved ? '已允许联系。' : '有人来找她说话。', 'contact-note'));
      if (!contact.approved) {
        const approve = el('button', '允许使用', 'btn primary small');
        approve.onclick = async () => {
          approve.disabled = true;
          try { await api('/api/wechat/approve', { method: 'POST', body: { address: contact.address } }); await refreshWechatDrawer(); }
          catch (error) { toast(error.message, true); } finally { approve.disabled = false; }
        };
        card.append(approve);
      }
      list.append(card);
    }
  } catch (error) { toast(error.message, true); }
}
