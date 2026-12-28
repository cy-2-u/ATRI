import { $, el, enc, api, empty, timeText, MOOD_LABELS, confirmButton, toast } from './core.js';

let chatSig = '';
let selfSig = '';
let lastStatus = null;
let bubblesBySlug = new Map();

export async function warmStickers() {
  try {
    const list = await api('/api/stickers');
    bubblesBySlug = new Map(list.map((s) => [s.slug, s]));
  } catch {
    /* ignore */
  }
}

export async function refreshStatus() {
  const st = await api('/api/status');
  lastStatus = st;
  renderChatHead(st);
  renderSelfSidebar(st);
  await Promise.all([refreshMessages(), refreshIssues()]);
  return st;
}

function renderChatHead(st) {
  const life = st.life || {};
  const moods = st.mood || [];
  const sub = $('chat-head-sub');
  if (sub)
    sub.textContent = [life.place, life.sleeping ? '睡着中' : '醒着'].filter(Boolean).join(' · ');
  const pill = $('chat-head-state');
  if (pill) {
    pill.textContent = life.sleeping
      ? '睡着啦'
      : moods[0]
        ? MOOD_LABELS[moods[0].kind] || '此刻'
        : '很平静';
    pill.classList.toggle('resting', Boolean(life.sleeping));
  }
}

function renderSelfSidebar(st) {
  const life = st.life || {};
  const moods = st.mood || [];
  const self = st.self || {};
  const ws = st.worriesSummary || { total: 0 };
  const sig = JSON.stringify({ a: self.activity, m: moods, w: ws, l: life });
  if (sig === selfSig) return;
  selfSig = sig;
  const box = $('self-chips');
  if (!box) return;
  box.replaceChildren();

  // 顶部右侧小摘要只给紧凑布局看；完整句子仍在卡片正文里（桌面端与展开态可读）。
  const makeCard = (label, brief) => {
    const card = el('div', undefined, 'her-card');
    const head = el('div', undefined, 'her-card-head');
    head.append(el('span', label, 'her-card-label'));
    if (brief) head.append(el('span', brief, 'her-card-brief'));
    card.append(head);
    // 手机端小卡默认两行收起，点一下展开看全文，再点收回
    card.addEventListener('click', () => card.classList.toggle('expanded'));
    return card;
  };

  const topMood = moods[0];
  const topLv = topMood ? (topMood.intensity ?? 0.5) : 0;
  const topStage = topLv >= 0.62 ? '正浓' : topLv >= 0.32 ? '淡了些' : '剩一点尾巴';
  const moodCard = makeCard(
    '心里',
    topMood ? `${MOOD_LABELS[topMood.kind] || topMood.kind} · ${topStage}` : '',
  );
  if (moods.length) {
    for (const m of moods) {
      const row = el('div', undefined, `mood-row mood-${m.kind}`);
      const head = el('div', undefined, 'mood-head');
      const lv = m.intensity ?? 0.5;
      const stage = lv >= 0.62 ? '正浓' : lv >= 0.32 ? '淡了些' : '剩一点尾巴';
      head.append(
        el('span', MOOD_LABELS[m.kind] || m.kind, 'mood-name'),
        el('span', `${stage} · ${m.leftMin || 15} 分钟`, 'mood-left'),
      );
      const bar = el('div', undefined, 'mood-bar');
      const fill = el('div', undefined, 'mood-fill');
      fill.style.width = `${Math.max(8, Math.round(lv * 100))}%`;
      bar.append(fill);
      row.append(head, bar);
      if (m.because) row.append(el('p', m.because, 'mood-because'));
      moodCard.append(row);
    }
  } else {
    moodCard.append(
      el('p', life.sleeping ? '呼吸匀匀地睡着，梦里在整理今天。' : '心里挺平静的。', 'her-prose'),
    );
  }
  box.append(moodCard);

  const doing = makeCard(life.sleeping ? '作息' : '正在过', life.place || '');
  doing.append(
    el(
      'p',
      life.sleeping
        ? '这会儿在睡觉'
        : life.activity || (self.pursuit ? `在追：${self.pursuit}` : '发会儿呆，过自己的日子'),
      'her-prose',
    ),
  );
  if (life.schedule) doing.append(el('p', life.schedule, 'mood-because'));
  if (life.nearby?.length)
    doing.append(el('p', `身边有：${life.nearby.join('、')}`, 'mood-because'));
  box.append(doing);

  const rel = makeCard(
    '牵挂',
    `在意 ${Math.round((life.closeness ?? self.closeness ?? 0.5) * 100)}% · ${ws.total || 0} 件`,
  );
  rel.append(
    el(
      'p',
      `在意他的程度 ${Math.round((life.closeness ?? self.closeness ?? 0.5) * 100)}% · 挂着 ${ws.total || 0} 件心事`,
      'her-prose',
    ),
  );
  for (const u of life.unsaid || []) rel.append(el('p', `没说出口：${u}`, 'mood-because'));
  box.append(rel);

  if (life.friendLines?.length) {
    const f = makeCard('身边的人', `${life.friendLines.length} 位`);
    for (const l of life.friendLines) f.append(el('p', `${l.who}：${l.text}`, 'her-prose'));
    box.append(f);
  }
}

function eventBubbleView(r, stickers) {
  const kind = r.kind;
  let text = '';
  let slug = '';
  const mediaPaths = [];
  try {
    if (kind === 'received') {
      const p = JSON.parse(r.content);
      if (p && typeof p === 'object') {
        text = p.text || '';
        if (Array.isArray(p.media)) {
          for (const m of p.media.slice(0, 6)) {
            if (m?.path) mediaPaths.push('/api/chat-media/' + String(m.path).split('/').pop());
          }
        }
      } else text = r.content;
    } else {
      const p = JSON.parse(r.content);
      if (p.type === 'text') text = p.text || '';
      else if (p.type === 'sticker') slug = p.slug || '';
      else if (p.type === 'image') {
        text = '';
        mediaPaths.push('sandbox:' + (p.path || ''));
      }
    }
  } catch {
    text = r.content;
  }

  const wrap = el('div', undefined, `msg ${kind === 'received' ? 'mine' : 'her'}`);
  if (slug) {
    const s = stickers.get(slug);
    const b = el('div', undefined, 'bubble');
    if (s) {
      const img = el('img', undefined, 'sticker-img');
      img.src = `/assets/stickers/${enc(s.file)}`;
      img.alt = s.description || slug;
      b.append(img);
    } else b.textContent = `[表情 ${slug}]`;
    wrap.append(b);
  } else if (mediaPaths.length) {
    for (const mp of mediaPaths) {
      const isSandbox = mp.startsWith('sandbox:');
      const b = el('div', undefined, 'bubble bubble-image');
      const img = el('img', undefined, 'bubble-img');
      img.src = isSandbox ? `/api/sandbox/raw?path=${enc(mp.slice(8))}` : mp;
      img.alt = isSandbox ? '她发的图片' : '图片';
      img.loading = 'lazy';
      b.append(img);
      wrap.append(b);
    }
    if (text && text !== '[图片]') wrap.append(el('div', text, 'bubble'));
  } else {
    wrap.append(el('div', text, 'bubble'));
  }
  wrap.append(el('div', timeText(r.created_at), 'bubble-meta'));
  return wrap;
}

export async function refreshMessages() {
  const box = $('chat-messages');
  if (!box) return;
  const rows = await api('/api/events?kinds=received,said&limit=160').catch(() => null);
  if (!rows) return;
  rows.sort((a, b) => a.created_at - b.created_at || a.seq - b.seq);
  const sig = JSON.stringify(rows.map((r) => r.id)) + [...bubblesBySlug.keys()].length;
  if (sig === chatSig) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  chatSig = sig;
  box.replaceChildren();
  for (const r of rows) box.append(eventBubbleView(r, bubblesBySlug));
  if (nearBottom || !box.dataset.scrolled) {
    box.dataset.scrolled = '1';
    // 瞬时定位到底部（首次打开与切回都立即到底，不慢慢滚）
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
    });
    box.scrollTop = box.scrollHeight;
  }
}

export function jumpToBottom() {
  const box = $('chat-messages');
  if (box) box.scrollTop = box.scrollHeight;
}

let lastIssues = [];

const issueKey = (it) => `${it.id}:${it.status}:${it.last_error || ''}`;

function issuesSeen() {
  try {
    const raw = JSON.parse(localStorage.getItem('issuesSeen') || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function markIssuesSeen() {
  try {
    localStorage.setItem('issuesSeen', JSON.stringify(lastIssues.map(issueKey)));
  } catch {
    /* 写不进去就让红点常亮 */
  }
}

function drawerIssuesOpen() {
  const d = $('drawer-issues');
  return Boolean(d && !d.hidden);
}

export async function refreshIssues() {
  const list = await api('/api/deliveries').catch(() => []);
  lastIssues = list;
  if (drawerIssuesOpen()) markIssuesSeen();
  const bell = $('issues-count');
  if (bell) {
    const seen = issuesSeen();
    const unseen = list.filter((it) => !seen.has(issueKey(it)));
    bell.hidden = !unseen.length;
    if (unseen.length) bell.textContent = String(unseen.length);
  }
  renderIssueList(list);
  return list;
}

export function renderIssueList(items = lastIssues) {
  const box = $('issues-list');
  if (!box) return;
  box.replaceChildren();
  if (!items.length) {
    empty(box, '没有待处理的事项。发送失败或结果不确定时会停在这里。');
    return;
  }
  for (const it of items) {
    const card = el('div', undefined, 'entry');
    const part = it.part || {};
    const text =
      part.text ||
      (part.type === 'sticker' || part.slug
        ? `表情${part.slug ? `「${part.slug}」` : ''}`
        : part.path
          ? `图片 ${part.path}`
          : '一条消息');
    card.append(el('div', text, 'entry-body'));
    // failed 与 unknown（v7 写 unknown，兼容旧 uncertain）分开说人话
    const failed = it.status === 'failed';
    const statusLabel = failed ? '发送失败' : '发送结果未知';
    const meta = el(
      'div',
      `${statusLabel}${it.last_error ? ` · ${it.last_error}` : ''} · ${timeText(it.created_at)}`,
      'entry-time issue-meta',
    );
    card.append(meta);
    const row = el('div', undefined, 'actions');
    // 已判死的失败件没有「可能已发出」的歧义，只给「确认未送达」并二次确认；未知件才给二选一
    const statuses = failed ? ['failed'] : ['sent', 'failed'];
    for (const st of statuses) {
      const b = confirmButton(
        st === 'sent' ? '标记已送达' : failed ? '确认未送达' : '确认未送达',
        '确定这样处理？',
        async () => {
          await api(`/api/deliveries/${enc(it.id)}/resolve`, {
            method: 'POST',
            body: { status: st },
          });
          await refreshIssues();
          toast('已处理');
        },
      );
      b.className = 'btn ghost small';
      row.append(b);
    }
    card.append(row);
    box.append(card);
  }
}

export function bindChatDrawers() {
  // 微信扫码登录面板
  $('wechat-login')?.addEventListener('click', async () => {
    try {
      await api('/api/wechat/login', { method: 'POST' });
      toast('正在获取二维码…');
      pollWechatLogin();
    } catch (e) {
      toast(e.message, true);
    }
  });
  $('wechat-logout')?.addEventListener('click', async () => {
    try {
      clearTimeout(loginPoll);
      loginPoll = 0;
      await api('/api/wechat/logout', { method: 'POST' });
      refreshWechatDrawer();
    } catch (e) {
      toast(e.message, true);
    }
  });
}

let loginPoll = 0;
function scheduleLoginPoll(ms = 2000) {
  clearTimeout(loginPoll);
  loginPoll = setTimeout(() => {
    refreshWechatDrawer().catch(() => undefined);
  }, ms);
}
function pollWechatLogin() {
  // 单一定时器循环：由 refreshWechatDrawer 根据抽屉可见与扫码状态决定是否续排
  scheduleLoginPoll(0);
}

export function closeWechatPolling() {
  clearTimeout(loginPoll);
  loginPoll = 0;
}

export async function refreshWechatDrawer() {
  const drawer = $('drawer-connection');
  if (drawer && drawer.hidden) {
    clearTimeout(loginPoll);
    loginPoll = 0;
    return;
  }
  const st = await api('/api/wechat/status').catch(() => null);
  if (!st) return;
  const box = $('wechat-status');
  if (box)
    box.replaceChildren(
      el(
        'span',
        `${st.status}${st.doorClosed ? '（微信门暂时关着）' : ''}${st.lastPollAt ? ' · 轮询正常' : ''}`,
        'row-title',
      ),
    );
  const qr = $('wechat-qr');
  const waitingScan = Boolean(st.qrData) && st.status !== '已连接';
  if (qr) {
    if (waitingScan) {
      qr.hidden = false;
      qr.replaceChildren();
      const img = el('img');
      img.src = st.qrData;
      qr.append(img);
    } else {
      qr.hidden = true;
      qr.replaceChildren();
    }
  }
  // 有待扫码二维码才续排 2 秒轮询；抽屉关闭或已连接就停
  clearTimeout(loginPoll);
  loginPoll = 0;
  if (waitingScan) scheduleLoginPoll(2000);
  const contacts = await api('/api/wechat/contacts').catch(() => []);
  const cl = $('contact-list');
  if (cl) {
    cl.replaceChildren();
    if (!contacts.length) {
      empty(cl, '还没有联系人出现。让 TA 给这个账号发一条消息。');
      return;
    }
    for (const c of contacts) {
      // 微信 ID 是 40+ 字符不可读串：保留两端，title 里有全名
      const short = !c.address
        ? ''
        : c.address.length <= 24
          ? c.address
          : `${c.address.slice(0, 11)}…${c.address.slice(-8)}`;
      const card = el('div', undefined, 'row contact-card' + (c.approved ? ' contact-bound' : ''));
      const head = el('div', undefined, 'row-title');
      head.append(
        el('span', undefined, 'contact-dot' + (c.approved ? ' ok' : '')),
        el('span', short || c.address || '未知'),
        el('span', c.approved ? '已绑定' : '敲门中', 'tag'),
      );
      head.title = c.address || '';
      card.append(head);
      card.append(
        el(
          'p',
          c.approved
            ? '她只属于这一个人——对话、记忆与心事，都只与你进行。'
            : '有人来找她说话。批准后，她的世界就只有这一个人。',
          'contact-note',
        ),
      );
      if (!c.approved) {
        const row = el('div', undefined, 'actions');
        const b = el('button', '允许使用', 'btn primary small');
        b.type = 'button';
        b.onclick = async () => {
          b.disabled = true;
          try {
            await api('/api/wechat/approve', { method: 'POST', body: { address: c.address } });
            toast('已绑定。她会在十分钟内开口。');
            refreshWechatDrawer();
          } catch (e) {
            toast(e.message, true);
          } finally {
            b.disabled = false;
          }
        };
        row.append(b);
        card.append(row);
      }
      cl.append(card);
    }
  }
}
