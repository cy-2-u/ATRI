import { $, el, api, empty, timeText, MOOD_LABELS, toast, uiConfirm } from './core.js';

let chatSignature = null;
let lastState = null;
let loginPoll = 0;

export async function refreshStatus() {
  const [state, eventData, memories, stickerData] = await Promise.all([
    api('/api/state'),
    api('/api/events'),
    api('/api/memories'),
    api('/api/stickers').catch(() => ({ stickers: [] })),
  ]);
  lastState = { ...state, stickers: stickerData.stickers || [] };
  renderState(lastState, eventData.events, eventData.deliveries || [], eventData.conversation);
  renderMemories(memories.memories);
  refreshIssueBadge(state.issueCounts);
  return { ...state, events: eventData.events, memories: memories.memories };
}

function renderState(data, events, deliveries = [], conversation) {
  const self = data.state;
  $('chat-head-name').textContent = self.name;
  const latestWorld = [...events].reverse().find((event) => event.kind === 'world_day');
  $('chat-head-sub').textContent = latestWorld ? '身边的生活仍在继续' : '在这里，过自己的日子';
  $('chat-head-state').textContent = MOOD_LABELS[self.mood.emotion] || self.mood.emotion;
  const box = $('self-chips');
  const expandedLabels = new Set([...box.querySelectorAll('.her-card.expanded .her-card-label')].map((n) => n.textContent));
  box.replaceChildren();
  const makeCard = (label, brief) => {
    const card = el('div', undefined, `her-card${expandedLabels.has(label) ? ' expanded' : ''}`);
    const head = el('div', undefined, 'her-card-head');
    head.append(el('span', label, 'her-card-label'), el('span', brief, 'her-card-brief'));
    card.append(head);
    card.addEventListener('click', () => card.classList.toggle('expanded'));
    return card;
  };
  const heart = data.heart;
  if (heart && (heart.urge > 0.35 || heart.pout > 0.2 || heart.hoursSinceContact < 0.5)) {
    const moodNote = heart.pout > 0.45 ? `连续主动找了你 ${heart.unreciprocatedTurns} 次还没被接住，有点小情绪` : heart.pout > 0.2 ? '上次主动找你还没得到回应，有点在意' : heart.urge > 0.62 ? '挺想找你说话的' : heart.urge > 0.35 ? '有点惦记你' : '刚说过话，心里踏实';
    const heartCard = makeCard('此刻心思', heart.pout > 0.2 ? '有点委屈' : heart.urge > 0.5 ? '想念你' : '踏实');
    heartCard.classList.add('heart-note-card');
    heartCard.append(el('p', moodNote, 'her-prose'));
    box.append(heartCard);
  }
  const mood = makeCard('心里', `${MOOD_LABELS[self.mood.emotion] || self.mood.emotion} ${Math.round(self.mood.intensity * 100)}%`);
  mood.append(el('p', self.mood.reason || '心里挺平静的。', 'her-prose'));
  const bar = el('div', undefined, 'mood-bar');
  const fill = el('div', undefined, 'mood-fill');
  fill.style.width = `${Math.round(self.mood.intensity * 100)}%`;
  bar.append(fill);
  mood.append(bar);
  const layers = Object.entries(heart?.feelings || {}).filter(([, layer]) => layer && layer.intensity >= 0.04).sort((a, b) => b[1].intensity - a[1].intensity);
  if (layers.length > 1) {
    const chips = el('div', undefined, 'feeling-chips');
    for (const [emotion, layer] of layers.slice(0, 4)) chips.append(el('span', `${MOOD_LABELS[emotion] || emotion} ${Math.round(layer.intensity * 100)}%`, 'feeling-chip'));
    mood.append(chips);
  }
  box.append(mood);
  const doing = makeCard('正在过', '自己的日常');
  doing.append(el('p', latestWorld?.content || '今天还没有观察到新的环境。', 'her-prose'));
  const socialRows = (data.recentLife || []).filter((event) => event.kind === 'social').slice(-2);
  for (const row of socialRows) doing.append(el('p', row.content, 'mood-because social-snippet'));
  box.append(doing);
  const unsaidList = data.unsaid || [];
  if (unsaidList.length) {
    const unsaidCard = makeCard('没说出口的话', `${unsaidList.length} 条`);
    for (const item of unsaidList.slice(0, 3)) unsaidCard.append(el('p', `「${item.text}」`, 'her-prose unsaid-line'));
    unsaidCard.append(el('p', '门暂时关着或没发出去的话会先留在心里，不会硬撞也不会偷偷改发别的渠道。', 'mood-because'));
    box.append(unsaidCard);
  }
  const needs = makeCard('需要', `亲近 ${Math.round(self.needs.connection * 100)}%`);
  const names = { connection: '亲近', curiosity: '好奇', autonomy: '自主', rest: '休息' };
  for (const [key, value] of Object.entries(self.needs)) needs.append(el('p', `${names[key] || key} ${Math.round(value * 100)}%`, 'mood-because'));
  box.append(needs);
  const relation = makeCard('牵挂', `在意 ${Math.round(self.closeness * 100)}%`);
  const targetText = data.notes?.topics ? `最近聊：${data.notes.topics.slice(0, 60)}` : '';
  relation.append(el('p', `熟悉度 ${Math.round(self.closeness * 100)}% · 记住 ${data.memoryCount} 件事${targetText ? `\n${targetText}` : ''}`, 'her-prose'));
  box.append(relation);
  $('connection-text').textContent = data.modelConfigured ? '她在生活里' : '模型尚未配置';
  renderMessages(conversation || events, deliveries, self.name);
}

/** 表情代号优先精确匹配 slug/code（忽略大小写），找不到时返回 undefined 退化为文字标签。 */
function findStickerSlug(stickers, code) {
  const q = String(code || '').trim().toLowerCase();
  if (!q) return undefined;
  const hit = (stickers || []).find((s) => !s.disabled && (String(s.code || '').toLowerCase() === q || String(s.slug || '').toLowerCase() === q));
  return hit?.slug;
}

function appendBubbleContent(bubble, content) {
  const stickerMatch = String(content).trim().match(/^\[表情[：:]\s*([^\]]+)\]$/);
  if (stickerMatch) {
    const code = stickerMatch[1].trim();
    const slug = findStickerSlug(lastState?.stickers, code);
    if (slug) {
      const img = el('img', undefined, 'bubble-sticker');
      img.src = `/api/stickers/${encodeURIComponent(slug)}/image`;
      img.alt = code;
      img.loading = 'lazy';
      bubble.append(img);
      return bubble;
    }
  }
  bubble.textContent = content;
  return bubble;
}

function renderMessages(events, deliveries, name) {
  // 对方来信（user / user_wechat / user_sms）与网页回复（无 channel 标记的 assistant）来自事件流；
  // 微信/短信出站统一以投递账本为准（含工具主动消息、表情与图片），账本清理后也不让摘要重复冒出。
  const items = events
    .filter((event) => {
      if (event.kind === 'user' || event.kind === 'user_wechat' || event.kind === 'user_sms') return true;
      if (event.kind !== 'assistant') return false;
      if (event.channel) return false;
      // 兼容未带 channel 标记的旧数据：紧随投递账本的 assistant 历史只是同一批出站消息的摘要，不重复展示。
      const dup = deliveries.some((d) => (d.status === 'sent' || d.status === 'unknown') && Math.abs(d.createdAt - event.createdAt) <= 60_000);
      return !dup;
    })
    .map((event) => ({ id: `e${event.id}`, sortAt: event.createdAt, tie: 0, kind: event.kind, content: event.content, createdAt: event.createdAt }));
  for (const d of deliveries) {
    if (d.status !== 'sent' && d.status !== 'unknown') continue;
    items.push({
      id: `d${d.id}`,
      sortAt: d.createdAt,
      tie: 1,
      kind: d.channel === 'sms' ? 'deliver_sms' : 'deliver_wechat',
      content: d.text.startsWith('[表情] ') ? d.text.replace(/^\[表情\]\s*/, '[表情：') + ']' : d.text,
      createdAt: d.updatedAt || d.createdAt,
    });
  }
  items.sort((a, b) => a.sortAt - b.sortAt || a.tie - b.tie);
  const signature = items.map((item) => item.id).join(',');
  const box = $('chat-messages');
  if (signature === chatSignature) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  chatSignature = signature;
  box.replaceChildren();
  if (!items.length) {
    box.append(el('p', `${name}今天醒着。她会在微信或短信里和你说话，这里只记录真实发生的交流。`, 'empty'));
    return;
  }
  for (const item of items) {
    const mine = item.kind !== 'assistant' && item.kind !== 'deliver_wechat' && item.kind !== 'deliver_sms';
    const wrap = el('div', undefined, `msg ${mine ? 'mine' : 'her'}`);
    wrap.append(appendBubbleContent(el('div', undefined, 'bubble'), item.content));
    const channel = item.kind === 'user_wechat' || item.kind === 'deliver_wechat' ? '微信 · ' : item.kind === 'user_sms' || item.kind === 'deliver_sms' ? '短信 · ' : '';
    wrap.append(el('div', `${channel}${timeText(item.createdAt)}`, 'bubble-meta'));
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

export function markIssuesSeen() {
  // 红点表示“现实里仍未处理的事项数”，人工核对清除后才消失，不用本地已读状态伪造清零。
}
export function refreshIssueBadge(counts) {
  const c = counts || lastState?.issueCounts || { inbound: 0, thoughts: 0, deliveries: lastState?.deliveries?.unresolved?.length || 0 };
  const count = typeof c === 'number' ? c : (c.inbound || 0) + (c.thoughts || 0) + (c.deliveries || 0);
  $('issues-count').hidden = count === 0;
  $('issues-count').textContent = String(count);
}
export function resetIssuesList() {
  $('issues-list').dataset.full = '';
}

export function bindChatDrawers() {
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
    const loggedIn = Boolean(status.status && !['未接入', '未登录', 'offline', 'disconnected', 'logged_out'].includes(status.status));
    const logoutButton = $('wechat-logout');
    if (logoutButton) { logoutButton.hidden = !loggedIn; logoutButton.disabled = !loggedIn; }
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
