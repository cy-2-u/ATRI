/** 管理页：她的一切。轮询用快照差分（不变不重绘），破坏性操作双击确认。 */

const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
/** 周期心事的说法（与材料里一致）。 */
const RECURRING = { day: '每天', week: '每周', month: '每月', year: '每年' };

const loadSandboxExpanded = () => {
  try {
    const raw = JSON.parse(localStorage.getItem('sandboxExpanded') ?? '["."]');
    const set = new Set(Array.isArray(raw) ? raw.filter((p) => typeof p === 'string') : []);
    set.add('.');
    return set;
  } catch {
    return new Set(['.']);
  }
};
const saveSandboxExpanded = (set) => {
  try {
    localStorage.setItem('sandboxExpanded', JSON.stringify([...set]));
  } catch {
    /* 隐身模式写不进就只在内存里记 */
  }
};
let authenticated = false,
  currentTab = 'chat',
  journalSub = 'diary',
  configCache = null,
  statusSeq = 0,
  chatSnapshot = '',
  journalSnapshot = '',
  stickersSnapshot = '',
  sandboxMetaSnapshot = '',
  usageSnapshot = '',
  footprintSnapshot = '',
  channelHealthSnapshot = '',
  issuesSnapshot = '',
  sandboxQuery = '',
  sandboxSelectedFile = '',
  sandboxCurrentDir = '.',
  sysSection = localStorage.getItem('sysSection') || 'models',
  pollTimer = 0,
  pollTick = null,
  pollVisibleBound = false,
  loginWatch = 0,
  loginWatchToken = 0;
/** 沙箱目录树缓存：path -> { entries, truncated }；treeExpanded 存展开的目录相对路径。 */
const sandboxTree = new Map();
const sandboxTreeInflight = new Map();
const treeExpanded = loadSandboxExpanded();
/** 最近一次 /api/deliveries 结果：打开抽屉时据此写已读指纹。 */
let lastIssues = [];

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function show(message, error = false) {
  const toast = $('notice');
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.hidden = false;
  clearTimeout(show.timer);
  show.timer = setTimeout(
    () => {
      toast.hidden = true;
    },
    error ? 12000 : 5000,
  );
}
function empty(node, message) {
  node.replaceChildren(el('p', message, 'empty'));
}
function stopLoginWatch() {
  loginWatchToken++;
  clearTimeout(loginWatch);
  loginWatch = 0;
}
function clearSessionUi() {
  authenticated = false;
  configCache = null;
  fillPersonaForm.done = false;
  fillSystemForm.done = false;
  markSystemClean();
  sandboxPreviewData = null;
  sandboxSelectedFile = '';
  sandboxExplorerInitialized = false;
  sandboxTree.clear();
  sandboxTreeInflight.clear();
  stopLoginWatch();
  clearInterval(pollTimer);
  pollTimer = 0;
  pollTick = null;
  for (const drawer of document.querySelectorAll('.drawer')) drawer.hidden = true;
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (response.status === 401 && authenticated) {
    clearSessionUi();
    $('dashboard').hidden = true;
    $('login').hidden = false;
    throw new Error('登录已过期，请重新进入');
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error || `请求失败（HTTP ${response.status}）`);
  return json;
}
async function perform(action, node) {
  try {
    if (node) node.disabled = true;
    await action();
  } catch (error) {
    show(error?.message || String(error), true);
  } finally {
    if (node) node.disabled = false;
  }
}
function confirmButton(label, message, handler, classes = 'ghost small danger') {
  const node = el('button', label, 'btn ' + classes);
  node.type = 'button';
  node.onclick = async () => {
    if (node.dataset.armed !== '1') {
      node.dataset.armed = '1';
      node.textContent = message;
      node.classList.add('armed');
      setTimeout(() => {
        if (node.isConnected) {
          node.dataset.armed = '';
          node.textContent = label;
          node.classList.remove('armed');
        }
      }, 3000);
      return;
    }
    node.dataset.armed = '';
    node.textContent = label;
    node.classList.remove('armed');
    await perform(handler, node);
  };
  return node;
}
function usageDayLine(label, totals, isTotal) {
  const line = el('div', undefined, 'usage-day' + (isTotal ? ' usage-total' : ''));
  const nums = (value) => value.toLocaleString('zh-CN');
  line.append(
    el('span', label, 'usage-day-label'),
    el(
      'span',
      `${totals.calls} 次调用 · 输入 ${nums(totals.input)} · 输出 ${nums(totals.output)}${totals.cached ? ` · 缓存命中 ${nums(totals.cached)}` : ''}`,
      'usage-day-count',
    ),
  );
  return line;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function grandTotalCache(usage) {
  const input = usage
    .filter((r) => !r.purpose.endsWith(':failed'))
    .reduce((s, r) => s + r.input, 0);
  const cached = usage
    .filter((r) => !r.purpose.endsWith(':failed'))
    .reduce((s, r) => s + r.cached, 0);
  return input ? Math.round((cached / input) * 100) : 0;
}
function timeText(at) {
  if (!at) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: configCache?.timezone || 'Asia/Shanghai',
  }).format(new Date(at));
}
function hmTime(at) {
  if (!at) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: configCache?.timezone || 'Asia/Shanghai',
  }).format(new Date(at));
}
// 微信 ID 是 40+ 字符不可读串：保留两端，两个联系人仍可区分，title 里有全名。
function shortAddress(address) {
  if (!address || address.length <= 22) return address;
  return address.slice(0, 11) + '…' + address.slice(-8);
}
// 入睡/醒来从纯分钟改成 HH:MM：人读的是钟点不是分钟数。
const minutesToHM = (minutes) =>
  `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const hmToMinutes = (value) => {
  const text = String(value).trim();
  // 清空不是 00:00：静默把入睡改到午夜比报错更糟。
  if (!text) throw new Error('时间不能为空（HH:MM）');
  const parsed = /^(\d{1,2}):(\d{1,2})$/.exec(text);
  if (parsed) {
    const minutes = Number(parsed[1]) * 60 + Number(parsed[2]);
    if (Number(parsed[1]) > 23 || Number(parsed[2]) > 59 || minutes > 1439)
      throw new Error('时间无效（HH:MM，00:00–23:59）');
    return minutes;
  }
  const minutes = Number(text);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1439)
    throw new Error('时间无效（HH:MM 或分钟 0–1439）');
  return minutes;
};
let stickerCatalog = [];
let stickerCatalogAt = 0;

function bubbleText(content, isShe) {
  return bubbleParts(content, isShe).text;
}

/** 把一条消息解析成「文字 + 可直接渲染的图片列表」：不再把图片/表情只显示成 [image]。 */
function bubbleParts(content, isShe) {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === 'object') {
      // 她发出的 Bubble：{ type: 'text'|'sticker'|'image', text?, slug?, path? }
      if ('type' in parsed) {
        if (parsed.type === 'text') return { text: String(parsed.text ?? ''), images: [] };
        const images = [];
        if (typeof parsed.path === 'string' && parsed.path)
          images.push({
            src: `/api/sandbox/raw?path=${enc(parsed.path)}`,
            alt: parsed.type === 'sticker' ? '表情' : '图片',
          });
        else if (parsed.type === 'sticker' && parsed.slug) {
          const item = stickerCatalog.find((s) => s.slug === parsed.slug);
          if (item)
            images.push({
              src: `/assets/stickers/${enc(item.file)}`,
              alt: item.description || '表情',
            });
        }
        const label = parsed.type === 'sticker' ? '表情' : '图片';
        return {
          text: String(
            parsed.text ||
              (images.length ? '' : `[${label}${parsed.slug ? '：' + parsed.slug : ''}]`),
          ),
          images,
        };
      }
      // 他发来的图文：{ text, media: [{ path: 'media/xxx.jpg', mime }] }
      if (Array.isArray(parsed.media)) {
        const images = parsed.media
          .filter((m) => m && typeof m.path === 'string' && m.path.startsWith('media/'))
          .map((m) => ({
            src: `/api/chat-media/${enc(m.path.slice('media/'.length))}`,
            alt: '他发来的图片',
          }));
        return { text: String(parsed.text || (images.length ? '' : '[图片]')), images };
      }
    }
  } catch {
    /* 纯文本 */
  }
  return {
    text: isShe ? content : content.replace(/^data:[\w./+-]+;base64,[\w+/=]+$/s, '[图片数据]'),
    images: [],
  };
}

// ---------- 登录 ----------

$('login-form').onsubmit = async (event) => {
  event.preventDefault();
  await perform(async () => {
    await api('/api/login', { method: 'POST', body: { password: $('password').value } });
    authenticated = true;
    configCache = null;
    fillPersonaForm.done = false;
    fillSystemForm.done = false;
    $('login').hidden = true;
    $('dashboard').hidden = false;
    // 五个视图初始都是 hidden：不点亮当前 tab，登录后就是一个空壳面板。
    selectTab(currentTab);
    startPolling();
  }, $('login-form').querySelector('button'));
};
$('logout').onclick = async () => {
  await perform(async () => {
    await api('/api/logout', { method: 'POST' });
    clearSessionUi();
    $('dashboard').hidden = true;
    $('login').hidden = false;
  });
};

// ---------- 导航 ----------

for (const tab of document.querySelectorAll('#nav .nav-item')) {
  // 墙的入口是外链（无 data-tab）：新标签打开，本页不切视图。
  tab.onclick = () => {
    if (tab.dataset.tab) selectTab(tab.dataset.tab);
  };
}
function selectTab(name, force = false) {
  if (!force && name !== currentTab && systemDirtyIds.size > 0 && currentTab === 'system') {
    const leave = window.confirm(
      `系统页还有 ${systemDirtyIds.size} 处未保存的修改。\n「确定」放弃这些修改并离开，「取消」留在系统页继续改。`,
    );
    if (!leave) return;
    markSystemClean();
  }
  currentTab = name;
  for (const item of document.querySelectorAll('#nav .nav-item')) {
    const selected = item.dataset.tab === name;
    item.classList.toggle('selected', selected);
    item.setAttribute('aria-selected', String(selected));
  }
  for (const view of document.querySelectorAll('#views .view'))
    view.hidden = view.id !== `view-${name}`;
  chatSnapshot =
    journalSnapshot =
    stickersSnapshot =
    sandboxMetaSnapshot =
    usageSnapshot =
    footprintSnapshot =
    channelHealthSnapshot =
      '';
  refreshCurrent();
}
for (const sub of document.querySelectorAll('#view-journal .subtab')) {
  sub.onclick = () => {
    journalSub = sub.dataset.journal;
    for (const item of document.querySelectorAll('#view-journal .subtab')) {
      const selected = item === sub;
      item.classList.toggle('selected', selected);
      item.setAttribute('aria-selected', String(selected));
    }
    refreshJournal().catch((error) => show(error?.message || String(error), true));
  };
}

// ---------- 抽屉 ----------

// 非阻塞侧板：点开关在开/合间切换，点面板外任意处收起，Esc 全收。
// 全页遮罩是对话框的做法——这两块是随手瞟一眼的侧板，遮住页面反而碍事。
for (const opener of document.querySelectorAll('[data-drawer]')) {
  opener.onclick = (event) => {
    event.stopPropagation();
    const drawer = $(opener.dataset.drawer);
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) {
      // 打开待办抽屉即视为"看过"：refreshDrawers 拉到最新件后把整批
      // 记进已读指纹，红点立刻消失，列表与裁决按钮保留。
      if (opener.dataset.drawer === 'drawer-issues') markIssuesSeen();
      refreshDrawers();
    }
  };
}
document.addEventListener('click', (event) => {
  for (const drawer of document.querySelectorAll('.drawer')) {
    if (!drawer.hidden && !drawer.contains(event.target)) drawer.hidden = true;
  }
});
for (const closer of document.querySelectorAll('[data-close]')) {
  closer.onclick = () => (closer.closest('.drawer').hidden = true);
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape')
    for (const drawer of document.querySelectorAll('.drawer')) drawer.hidden = true;
});

// ---------- 轮询：快照差分，不变不重绘 ----------

function startPolling() {
  clearInterval(pollTimer);
  pollTick = async () => {
    if (document.hidden) return;
    const results = await refreshCurrent();
    // 断线可见：网络层失败（非登录过期）显示横幅，恢复即撤——
    // 空白页不解释自己是失职。
    const offline = results.some(
      (r) =>
        r.status === 'rejected' &&
        !(r.reason instanceof Error && r.reason.message.includes('登录已过期')),
    );
    const banner = $('offline-banner');
    if (banner) banner.hidden = !offline;
  };
  if (!pollVisibleBound) {
    pollVisibleBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && authenticated && pollTick) pollTick();
    });
  }
  pollTick();
  pollTimer = setInterval(pollTick, 4000);
}
function refreshCurrent() {
  return Promise.allSettled([
    refreshStatus(),
    currentTab === 'chat' ? refreshChat() : Promise.resolve(),
    currentTab === 'journal' ? refreshJournal() : Promise.resolve(),
    currentTab === 'persona' ? refreshPersona() : Promise.resolve(),
    currentTab === 'stickers' ? refreshStickers() : Promise.resolve(),
    currentTab === 'system' ? refreshSystem() : Promise.resolve(),
  ]);
}
// 人设表单只填一次（进入页时），轮询不回写：别覆盖正在编辑的值。
async function refreshPersona() {
  const config = configCache ?? (await api('/api/config'));
  configCache = config;
  if (!fillPersonaForm.done) fillPersonaForm(config);
}
async function refreshStatus() {
  const seq = ++statusSeq;
  const status = await api('/api/status');
  if (seq !== statusSeq) return;
  // 人设全文不该每 4 秒拖一遍：config 走缓存，保存配置时置空重拉。
  const config = configCache ?? (await api('/api/config'));
  configCache = config;
  // 连接状态
  const wechat = status.wechat ?? {};
  const connected = Boolean(wechat.status && /已连接/.test(wechat.status));
  // "未登录"在管理面板语境里读作管理员未登录——加主语，一眼分清
  // 这是她的连接态，不是你的登录态。
  $('connection-text').textContent = wechat.status ? `她 · ${wechat.status}` : '她 · 未上线';
  const pill = $('connection');
  const dot = pill.querySelector('.pill-dot');
  pill.classList.toggle('online', connected);
  dot?.classList.toggle('warn', !connected);
  // 待办：红点只对"没见过的新告警"亮。打开过抽屉的件记进已读指纹
  // （id+status，失败原因变了算新告警重新亮）；关标签后指纹清零，
  // 回来重亮一次——回来扫一眼是合理频率。裁决按钮仍在抽屉里。
  const issues = await api('/api/deliveries').catch(() => []);
  lastIssues = issues;
  if (drawerIssuesOpen()) markIssuesSeen();
  const issuesSig = JSON.stringify(issues);
  if (issuesSig !== issuesSnapshot) {
    issuesSnapshot = issuesSig;
    renderIssues(issues);
  }
  const seen = new Set(issuesSeen());
  const unseen = issues.filter((env) => !seen.has(issueKey(env)));
  const count = $('issues-count');
  count.hidden = !unseen.length;
  count.textContent = String(unseen.length);
  // 渲染层异常只记控制台：DOM 出错不是断网，绝不能连累「连接中断」横幅或侧栏其余卡片。
  if (currentTab === 'chat') {
    try {
      renderSelfChips(status, config);
    } catch (error) {
      console.error('renderSelfChips failed', error);
    }
  }
  if (currentTab === 'system') {
    try {
      renderChannelHealth(status);
    } catch (error) {
      console.error('renderChannelHealth failed', error);
    }
    if (sysSection === 'status')
      renderFootprint(status).catch((error) => console.error('renderFootprint failed', error));
  }
}

/** 已读指纹读取：损坏/不支持（隐身模式配额）时退化为全未读，红点多亮
 *  一次无害，轮询不能因此挂掉。localStorage 跨会话：上次看过的告警
 *  重开页面不再报警，新告警才亮。 */
function issueKey(env) {
  return `${env.id}:${env.status}:${env.lastError ?? ''}`;
}
function issuesSeen() {
  try {
    const raw = JSON.parse(localStorage.getItem('issuesSeen') ?? '[]');
    return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** 待办抽屉开着 = 用户正在看：把当前整批件记进已读指纹。 */
function drawerIssuesOpen() {
  return !$('drawer-issues').hidden;
}
function markIssuesSeen() {
  if (!lastIssues.length) return;
  try {
    localStorage.setItem('issuesSeen', JSON.stringify(lastIssues.map(issueKey)));
  } catch {
    /* 写不进去就让红点常亮：告警比安静安全 */
  }
}

const MOOD_LABELS = {
  pout: '在赌气',
  angry: '有点生气',
  hurt: '有点委屈',
  jealous: '有点吃醋',
  shy: '脸有点红',
  happy: '心情很好',
  excited: '很兴奋',
  down: '有点低落',
};

/** 「她此刻」只放她的生活：心绪、在做的事、在哪、最近做过什么、挂念谁。
 *  渠道成功率、Token、思考轮、工具成败这类运维指标一律不进这里。 */
function renderSelfChips(status, config) {
  const chips = $('self-chips');
  const self = status.self ?? {};
  const life = status.life ?? {};
  const moods = status.mood ?? [];
  const ws = status.worriesSummary ?? { total: 0 };
  const sig = JSON.stringify({
    a: self.activity,
    p: self.pursuit,
    m: moods,
    w: ws,
    l: life,
  });
  const subEl = $('chat-head-sub');
  if (subEl) {
    const bits = [life.place, life.sleeping ? '睡着中' : '醒着'].filter(Boolean);
    subEl.textContent = bits.join(' · ');
  }
  const stateEl = $('chat-head-state');
  if (stateEl) {
    stateEl.textContent = life.sleeping
      ? '睡着啦'
      : moods[0]
        ? MOOD_LABELS[moods[0].kind] || '此刻'
        : '很平静';
    stateEl.classList.toggle('resting', Boolean(life.sleeping));
  }
  if (chips.dataset.sig === sig) return;
  chips.dataset.sig = sig;
  chips.replaceChildren();

  // 心绪：没有挂着的心情时也给一句安静的人间话，而不是空面板。
  const moodCard = el('div', undefined, 'her-card');
  moodCard.append(el('span', '心里', 'her-card-label'));
  if (moods.length) {
    for (const m of moods) {
      const row = el('div', undefined, `mood-row mood-${m.kind}`);
      const head = el('div', undefined, 'mood-head');
      head.append(
        el('span', MOOD_LABELS[m.kind] ?? m.kind, 'mood-name'),
        el('span', m.leftMin > 0 ? `再过 ${m.leftMin} 分钟淡一点` : '快散了', 'mood-left'),
      );
      const bar = el('div', undefined, 'mood-bar');
      const fill = el('div', undefined, 'mood-fill');
      fill.style.width = `${Math.max(12, Math.round((m.intensity ?? 0.5) * 100))}%`;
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
  chips.append(moodCard);

  // 正在过：做的事、在追的东西、在哪里上课/没课。
  const doingCard = el('div', undefined, 'her-card');
  doingCard.append(
    el('span', life.sleeping ? '作息' : '正在过', 'her-card-label'),
    el(
      'p',
      life.sleeping ? '这会儿在她的睡眠时间里。' : self.activity || '悠闲地待着，没赶什么事。',
      'her-prose',
    ),
  );
  if (!life.sleeping && self.pursuit)
    doingCard.append(el('p', `最近在追：${self.pursuit}`, 'her-subline'));
  const whereBits = [life.place, life.schedule].filter(Boolean);
  if (whereBits.length) doingCard.append(el('p', whereBits.join(' · '), 'her-subline'));
  if (life.nearby?.length)
    doingCard.append(el('p', `身边有：${life.nearby.slice(0, 4).join('、')}`, 'her-subline'));
  chips.append(doingCard);

  // 挂念：快到点的约定与还没说出口的话。
  const worriesText = life.unsaid ?? [];
  const nextDue = ws.nextDueAt;
  if (ws.total || worriesText.length) {
    const card = el('div', undefined, 'her-card');
    card.append(el('span', '挂念', 'her-card-label'));
    if (nextDue !== undefined)
      card.append(
        el(
          'p',
          nextDue <= Date.now()
            ? '有件事到了时间，惦记着要跟你说。'
            : `惦记着 ${hmTime(nextDue)} 的约定`,
          'her-prose',
        ),
      );
    for (const text of worriesText.slice(0, 2)) card.append(el('p', `「${text}」`, 'her-quote'));
    chips.append(card);
  }

  // 刚刚的生活：做过的小事 + 身边的人找过她的话。
  const recent = life.recent ?? [];
  const friends = life.friendLines ?? [];
  if (recent.length || friends.length) {
    const card = el('div', undefined, 'her-card');
    card.append(el('span', '刚刚的生活', 'her-card-label'));
    for (const item of recent.slice(0, 2))
      card.append(el('p', `${item.text}（${hmTime(item.at)}）`, 'her-subline'));
    for (const f of friends.slice(0, 2))
      card.append(el('p', `${f.who}找她说话：「${f.text}」`, 'her-quote'));
    chips.append(card);
  }

  const rhythm = el(
    'p',
    `夜里 ${minutesToHM(config.sleepStart ?? 60)} 睡 · ${minutesToHM(config.sleepEnd ?? 420)} 醒`,
    'her-footnote',
  );
  chips.append(rhythm);
}

async function refreshChat() {
  if (Date.now() - stickerCatalogAt > 60_000)
    stickerCatalog = await api('/api/stickers').catch(() => stickerCatalog);
  stickerCatalogAt = Date.now();
  // 只拉对话本身：全量 events 会把日记、心事、failure 的内容每 4 秒拖一遍。
  const events = await api('/api/events?kinds=received,said');
  const visible = events.filter((e) => e.kind === 'received' || e.kind === 'said');
  const sig = JSON.stringify(visible.map((e) => [e.id, e.kind, e.content]));
  if (sig === chatSnapshot) return;
  // 空快照 = 首次打开或刚切回对话页：直接落在最下面，最新消息是第一眼。
  const firstRender = chatSnapshot === '';
  chatSnapshot = sig;
  const list = $('chat-messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  list.replaceChildren();
  let lastDay = '';
  for (const event of visible) {
    const day = new Intl.DateTimeFormat('zh-CN', {
      timeZone: configCache?.timezone || 'Asia/Shanghai',
      month: 'long',
      day: 'numeric',
    }).format(new Date(event.created_at));
    if (day !== lastDay) {
      lastDay = day;
      list.append(el('div', day, 'date-sep'));
    }
    const she = event.kind === 'said';
    // 消息结构 = .msg（方向与宽度）> .bubble（底色圆角）+ 时间戳——
    // 此前把方向类压在 bubble 上、缺 .msg 层，气泡底色与左右对齐全丢。
    const msg = el('div', undefined, 'msg ' + (she ? 'her' : 'mine'));
    const parts = bubbleParts(event.content, she);
    for (const img of parts.images) {
      const wrap = el('div', undefined, 'bubble bubble-image');
      const image = el('img', undefined, 'bubble-img');
      image.loading = 'lazy';
      image.src = img.src;
      image.alt = img.alt;
      image.title = '点击在新标签页查看原图';
      image.onclick = () => window.open(img.src, '_blank', 'noopener');
      image.onerror = () => {
        wrap.classList.remove('bubble-image');
        wrap.classList.add('bubble');
        wrap.textContent = `[${img.alt}（文件已清理）]`;
      };
      wrap.append(image);
      msg.append(wrap);
    }
    if (parts.text) {
      const bubble = el('div', undefined, 'bubble');
      bubble.append(el('div', parts.text, 'bubble-text'));
      msg.append(bubble);
    }
    msg.append(el('div', timeText(event.created_at), 'bubble-meta'));
    list.append(msg);
  }
  if (!visible.length)
    empty(
      list,
      '还没有对话。她的第一句话会出现在这里——这里只读：她聊天的对象在微信那头，不在管理页里。',
    );
  if (nearBottom || firstRender) {
    // 关掉 smooth 瞬移到底：smooth 从顶部滑到底要几百毫秒，图片异步加载撑高后还会停在半路。
    list.style.scrollBehavior = 'auto';
    const stickBottom = () => {
      list.scrollTop = list.scrollHeight;
    };
    stickBottom();
    requestAnimationFrame(() => {
      stickBottom();
      if (firstRender) setTimeout(stickBottom, 120);
    });
    for (const img of list.querySelectorAll('img')) {
      if (!img.complete) img.addEventListener('load', stickBottom, { once: true });
    }
  }
}

function entryDate(at) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: configCache?.timezone || 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(new Date(at));
}

// 内心分区缓存：切过的分页连同构建好的 DOM 一起留在内存里，再切回去零等待直接挂载；
// 同时后台预取其余两个分区并轮询静默刷新，首次切换也尽量不等接口。
const journalCache = new Map();
const journalInflight = new Map();
let journalSeq = 0;
let journalPrefetched = false;

function fetchJournalData(sub) {
  if (journalInflight.has(sub)) return journalInflight.get(sub);
  const p = (async () => {
    if (sub === 'diary') {
      const events = await api('/api/events?kinds=diary');
      return events
        .sort((a, b) => b.created_at - a.created_at)
        .map((e) => {
          let content = e.content,
            emotion = null;
          try {
            const parsed = JSON.parse(e.content);
            content = parsed.content;
            emotion = parsed.emotion;
          } catch {
            /* 原样 */
          }
          return {
            id: e.id,
            at: e.created_at,
            title: entryDate(e.created_at),
            body: content,
            badge:
              emotion !== null && Math.abs(emotion) >= 0.2
                ? emotion > 0
                  ? '开心的'
                  : '难过的'
                : '',
          };
        });
    }
    if (sub === 'memories') {
      const memories = await api('/api/memories');
      return memories
        .filter((m) => m.status === 'active')
        .map((m) => ({
          id: m.id,
          at: m.createdAt,
          title: `${m.kind === 'stated' ? '他说的' : m.kind === 'identity' ? '我是谁' : '我的理解'} · 清晰度 ${(m.detail * 100).toFixed(0)}%${m.pinned ? ' · 钉住' : ''}`,
          body: m.detail >= 0.75 ? m.content : m.gist,
          badge: m.detail < 0.5 ? '细节已模糊' : '',
        }));
    }
    return api('/api/worries');
  })().finally(() => journalInflight.delete(sub));
  journalInflight.set(sub, p);
  return p;
}

function buildJournalNodes(sub, data) {
  const nodes = [];
  if (sub === 'thoughts') {
    const worries = data;
    if (!worries.length) {
      empty({ replaceChildren: (n) => nodes.push(n) }, '她此刻没有挂着的心事或约定。');
      return { sig: 'thoughts:' + JSON.stringify(worries), nodes };
    }
    const timed = worries.filter((w) => w.dueAt).sort((a, b) => a.dueAt - b.dueAt);
    const plain = worries.filter((w) => !w.dueAt).sort((a, b) => b.at - a.at);
    const fmtLeft = (due) => {
      const diff = due - Date.now();
      const abs = Math.abs(diff);
      const d = Math.floor(abs / 86400000);
      const h = Math.floor((abs % 86400000) / 3600000);
      const m = Math.floor((abs % 3600000) / 60000);
      const text = d
        ? `${d} 天${h ? ` ${h} 小时` : ''}`
        : h
          ? `${h} 小时${m ? ` ${m} 分` : ''}`
          : `${Math.max(1, m)} 分钟`;
      return diff >= 0 ? `${text}后` : `已到 ${text}`;
    };
    if (timed.length) {
      nodes.push(el('h3', `约定与到点牵挂（${timed.length}）`, 'journal-section-title'));
      const rail = el('div', undefined, 'promise-rail');
      for (const w of timed) {
        const overdue = w.dueAt <= Date.now();
        const card = el('div', undefined, 'promise-card' + (overdue ? ' overdue' : ''));
        const head = el('div', undefined, 'promise-time');
        head.append(
          el('strong', hmTime(w.dueAt)),
          el('span', fmtLeft(w.dueAt), 'promise-countdown'),
          w.recurring ? el('span', RECURRING[w.recurring], 'tag') : '',
        );
        card.append(
          head,
          el('p', w.content, 'promise-body'),
          el(
            'div',
            `${new Date(w.dueAt).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} · ${w.unsaid ? '想说还没说出口' : '答应过的事'}`,
            'entry-time',
          ),
        );
        rail.append(card);
      }
      nodes.push(rail);
    }
    if (plain.length) {
      nodes.push(el('h3', `心里没说出口的话（${plain.length}）`, 'journal-section-title'));
      const grid = el('div', undefined, 'muse-grid');
      for (const w of plain) {
        const card = el('div', undefined, 'muse-card');
        card.append(
          el('p', w.content, 'muse-body'),
          el('div', `${w.unsaid ? '没能说出口 · ' : ''}记于 ${timeText(w.at)}`, 'entry-time'),
        );
        grid.append(card);
      }
      nodes.push(grid);
    }
    return { sig: 'thoughts:' + JSON.stringify(worries), nodes };
  }
  if (!data.length)
    nodes.push(
      el(
        'p',
        {
          diary: '夜深时她会自己写日记。',
          memories: '还没有记下的东西。',
        }[sub],
        'empty',
      ),
    );
  for (const item of data) {
    const entry = el('div', undefined, 'row entry');
    const head = el('div', undefined, 'entry-date');
    head.append(el('span', item.title));
    if (item.badge) head.append(el('span', item.badge, 'tag'));
    entry.append(
      head,
      el('div', item.body, 'entry-body'),
      el('div', timeText(item.at), 'entry-time'),
    );
    nodes.push(entry);
  }
  const sig = sub + ':' + JSON.stringify(data.map((i) => [i.id, i.title, i.body, i.badge]));
  return { sig, nodes };
}

function prefetchJournalSubs() {
  if (journalPrefetched) return;
  journalPrefetched = true;
  for (const sub of ['memories', 'thoughts']) {
    setTimeout(() => {
      fetchJournalData(sub)
        .then((data) => {
          if (!journalCache.has(sub))
            journalCache.set(sub, { ...buildJournalNodes(sub, data), renderedAt: Date.now() });
        })
        .catch(() => {});
    }, 600);
  }
}

async function refreshJournal() {
  prefetchJournalSubs();
  const sub = journalSub;
  const list = $('journal-list');
  const seq = ++journalSeq;
  journalSnapshot = sub;
  const cached = journalCache.get(sub);
  // 有缓存立即上屏（切页秒开）；首次访问该分页先清掉上一页内容并给明确加载反馈。
  if (cached) list.replaceChildren(...cached.nodes);
  else list.replaceChildren(el('p', '正在翻这一页…', 'empty journal-loading'));
  let data;
  try {
    data = await fetchJournalData(sub);
  } catch (error) {
    if (!cached && seq === journalSeq && journalSub === sub)
      empty(list, `读取失败：${error?.message || error}（4 秒后自动重试）`);
    return;
  }
  const built = buildJournalNodes(sub, data);
  const prev = journalCache.get(sub);
  const next = { ...built, renderedAt: Date.now() };
  journalCache.set(sub, next);
  if (seq !== journalSeq || journalSub !== sub || currentTab !== 'journal') return;
  const staleCountdown = sub === 'thoughts' && Date.now() - (prev?.renderedAt || 0) > 30_000;
  if (!cached || (prev && prev.sig !== built.sig) || staleCountdown)
    list.replaceChildren(...built.nodes);
}

async function refreshStickers() {
  const stickers = await api('/api/stickers');
  const sig = JSON.stringify(stickers.map((s) => [s.slug, s.disabled]));
  if (sig === stickersSnapshot) return;
  stickersSnapshot = sig;
  const grid = $('sticker-grid');
  grid.replaceChildren();
  if (!stickers.length) empty(grid, '目录为空。');
  for (const sticker of stickers) {
    const card = el('div', undefined, 'sticker-card' + (sticker.disabled ? ' disabled' : ''));
    const img = el('img', undefined, 'sticker-img');
    img.src = `/assets/stickers/${enc(sticker.file)}`;
    img.alt = sticker.description;
    img.loading = 'lazy';
    img.onerror = () => img.replaceWith(el('p', '（自定义文件）', 'hint'));
    card.append(img, el('p', sticker.description, 'sticker-desc'));
    const actions = el('div', undefined, 'actions');
    actions.append(
      sticker.disabled
        ? Object.assign(el('button', '启用', 'btn ghost small'), {
            type: 'button',
            onclick: () =>
              perform(() =>
                api(`/api/stickers/${enc(sticker.slug)}/enable`, { method: 'POST' }),
              ).then(refreshStickers),
          })
        : Object.assign(el('button', '停用', 'btn ghost small'), {
            type: 'button',
            onclick: () =>
              perform(() =>
                api(`/api/stickers/${enc(sticker.slug)}/disable`, { method: 'POST' }),
              ).then(refreshStickers),
          }),
    );
    if (sticker.file.startsWith('custom/'))
      actions.append(
        confirmButton('删除', '确认删除？', async () => {
          await api(`/api/stickers/${enc(sticker.slug)}`, { method: 'DELETE' });
          await refreshStickers();
        }),
      );
    card.append(actions);
    grid.append(card);
  }
}

$('add-sticker').onclick = () =>
  perform(async () => {
    const file = $('sticker-file').files[0];
    if (!file) throw new Error('请选择一张图片');
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
    await api('/api/stickers', {
      method: 'POST',
      body: {
        slug: $('sticker-slug').value.trim(),
        description: $('sticker-desc').value.trim(),
        tags: $('sticker-tags')
          .value.split(/[,，]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
        base64,
      },
    });
    $('sticker-slug').value = $('sticker-desc').value = $('sticker-tags').value = '';
    $('sticker-file').value = '';
    stickersSnapshot = '';
    await refreshStickers();
    show('表情已添加');
  });

// ---------- 人设 ----------

function fillPersonaForm(config) {
  fillPersonaForm.done = true;
  $('persona-text').value = config.persona ?? '';
  $('heartbeat').checked = Boolean(config.heartbeat);
  $('closeness').value = config.closeness ?? 50;
  $('sleep-start').value = minutesToHM(config.sleepStart ?? 60);
  $('sleep-end').value = minutesToHM(config.sleepEnd ?? 420);
  $('diary-hour').value = config.diaryHour ?? 3;
  $('timezone').value = config.timezone ?? 'Asia/Shanghai';
  $('turn-timeout').value = config.turnTimeoutMs ?? 180000;
  $('debounce').value = config.debounceMs ?? 800;
}
$('save-persona').onclick = () =>
  perform(async () => {
    await api('/api/config', {
      method: 'PUT',
      body: {
        persona: $('persona-text').value,
        heartbeat: $('heartbeat').checked,
        closeness: Number($('closeness').value),
        sleepStart: hmToMinutes($('sleep-start').value),
        sleepEnd: hmToMinutes($('sleep-end').value),
        diaryHour: Number($('diary-hour').value),
        timezone: $('timezone').value.trim(),
        turnTimeoutMs: Number($('turn-timeout').value),
        debounceMs: Number($('debounce').value),
      },
    });
    configCache = null;
    show('已保存。她在下一拍读到新的人设与节律。');
  });

// ---------- 系统 ----------

// 手绘下拉：CSS 早已备好 .dropdown-* 全套，JS 组件缺席——补上通用实现。
// 值落在 host.dataset.value；选项由调用方给。
function createDropdown(id, options) {
  const host = $(id);
  host.innerHTML =
    '<div class="dropdown">' +
    '<button type="button" class="dropdown-toggle">' +
    '<span class="dropdown-label"></span><i class="dropdown-caret"></i>' +
    '</button><div class="dropdown-menu" hidden></div></div>';
  const dropdown = host.querySelector('.dropdown');
  const toggle = host.querySelector('.dropdown-toggle');
  const label = host.querySelector('.dropdown-label');
  const menu = host.querySelector('.dropdown-menu');
  let value = options[0].value;
  const api = {
    get value() {
      return value;
    },
    set value(v) {
      set(v);
    },
  };
  const set = (v) => {
    value = v;
    const opt = options.find((o) => o.value === v);
    label.textContent = opt.label;
    host.dataset.value = v;
    for (const btn of menu.children) btn.classList.toggle('selected', btn.dataset.value === v);
  };
  for (const opt of options) {
    const btn = el('button', opt.label, 'dropdown-option');
    btn.type = 'button';
    btn.dataset.value = opt.value;
    btn.onclick = () => {
      const changed = value !== opt.value;
      set(opt.value);
      menu.hidden = true;
      dropdown.classList.remove('open');
      if (changed && typeof api.onchange === 'function') api.onchange();
      if (changed && host.closest('#view-system')) markSystemDirty(host.id);
    };
    menu.append(btn);
  }
  toggle.onclick = () => {
    menu.hidden = !menu.hidden;
    dropdown.classList.toggle('open', !menu.hidden);
  };
  document.addEventListener('click', (event) => {
    if (!host.contains(event.target)) {
      menu.hidden = true;
      dropdown.classList.remove('open');
    }
  });
  set(value);
  return api;
}
const FORMAT_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'responses', label: 'OpenAI Responses' },
];
const primaryFormat = createDropdown('primary-format', FORMAT_OPTIONS);
const fallbackFormat = createDropdown('fallback-format', FORMAT_OPTIONS);
const IMAGE_ENGINE_OPTIONS = [
  { value: 'gpt', label: 'GPT（自然语言提示）' },
  { value: 'nai', label: 'NAI（danbooru tag）' },
];
const imageEngine = createDropdown('image-engine', IMAGE_ENGINE_OPTIONS);
const NOTIFY_CHANNEL_OPTIONS = [
  { value: 'none', label: '不启用（她发不出短信）' },
  { value: 'timelynotify', label: 'timelynotify 设备推送（手机通知）' },
];
const notifyChannel = createDropdown('notify-channel', NOTIFY_CHANNEL_OPTIONS);

function fillSystemForm(config) {
  // 轮询每 4 秒到系统页就会走到这里：无守卫的重填会把正在输入的密钥
  // 清空、正在改的地址覆盖回旧值——表单只在进面板后填一次。
  if (fillSystemForm.done) return;
  fillSystemForm.done = true;
  const primary = config.primary ?? {};
  primaryFormat.value = primary.format ?? 'openai';
  $('primary-model').value = primary.model ?? '';
  $('primary-url').value = primary.baseUrl ?? '';
  $('primary-key').value = '';
  $('primary-key-state').textContent = primary.hasApiKey ? '（已保存）' : '（未设置）';
  // 已存的密钥不回填明文，但也不能是空白——占位点告诉用户"这里有钥匙"。
  $('primary-key').placeholder = primary.hasApiKey ? '••••••••' : '';
  $('primary-vision').checked = Boolean(primary.vision);
  $('primary-temp').value = primary.temperature ?? '';
  $('primary-timeout').value = primary.timeoutMs ?? 45000;
  $('primary-max-tokens').value = primary.maxTokens ?? 3000;
  // 界面按「尝试次数」展示（含最后一次备用）：存储里的 retries 是额外重试数。
  $('primary-retries').value = (primary.retries ?? 2) + 1;
  const fallback = config.fallback;
  $('fallback-on').checked = Boolean(fallback);
  $('fallback-fields').hidden = !fallback;
  if (fallback) {
    fallbackFormat.value = fallback.format ?? 'openai';
    $('fallback-model').value = fallback.model ?? '';
    $('fallback-url').value = fallback.baseUrl ?? '';
    $('fallback-key').value = '';
    $('fallback-key-state').textContent = fallback.hasApiKey ? '（已保存）' : '（未设置）';
    $('fallback-key').placeholder = fallback.hasApiKey ? '••••••••' : '';
    $('fallback-vision').checked = Boolean(fallback.vision);
    $('fallback-temp').value = fallback.temperature ?? '';
    $('fallback-timeout').value = fallback.timeoutMs ?? 45000;
    $('fallback-max-tokens').value = fallback.maxTokens ?? 3000;
    $('fallback-retries').value = (fallback.retries ?? 2) + 1;
  } else {
    // 备用渠道已关闭时别留上一套值，切回启用不该继承别人的配置。
    fallbackFormat.value = 'openai';
    $('fallback-model').value = '';
    $('fallback-url').value = '';
    $('fallback-key').value = '';
    $('fallback-key-state').textContent = '（未设置）';
    $('fallback-key').placeholder = '';
    $('fallback-vision').checked = false;
    $('fallback-temp').value = '';
    $('fallback-timeout').value = 45000;
    $('fallback-max-tokens').value = 3000;
    $('fallback-retries').value = 3;
  }
  $('web-key').value = '';
  $('web-key-state').textContent = config.hasWebSearchKey ? '（已保存）' : '（未设置）';
  $('web-key').placeholder = config.hasWebSearchKey ? '••••••••' : '';
  const embedding = config.embedding;
  $('embedding-on').checked = Boolean(embedding);
  $('embedding-fields').hidden = !embedding;
  $('embedding-model').value = embedding?.model ?? '';
  $('embedding-url').value = embedding?.baseUrl ?? '';
  $('embedding-key').value = '';
  $('embedding-key-state').textContent = embedding?.hasApiKey ? '（已保存）' : '（未设置）';
  $('embedding-key').placeholder = embedding?.hasApiKey ? '••••••••' : '';
  const image = config.image;
  $('image-on').checked = Boolean(image);
  $('image-fields').hidden = !image;
  imageEngine.value = image?.engine === 'nai' ? 'nai' : 'gpt';
  $('image-gpt-fields').hidden = imageEngine.value !== 'gpt';
  $('image-nai-fields').hidden = imageEngine.value !== 'nai';
  $('image-model').value = image?.model ?? '';
  $('image-url').value = image?.baseUrl ?? '';
  $('image-key').value = '';
  $('image-key-state').textContent = image?.hasApiKey ? '（已保存）' : '（未设置）';
  $('image-key').placeholder = image?.hasApiKey ? '••••••••' : '';
  $('image-nai-model').value = image?.nai?.model ?? 'nai-diffusion-4-5-full';
  $('image-nai-steps').value = image?.nai?.steps ?? 28;
  $('image-nai-url').value = image?.nai?.baseUrl ?? '';
  $('image-nai-key').value = '';
  $('image-nai-key-state').textContent = image?.nai?.hasApiKey ? '（已保存）' : '（未设置）';
  $('image-nai-key').placeholder = image?.nai?.hasApiKey ? '••••••••' : '';
  const webdav = config.webdav;
  $('webdav-on').checked = Boolean(webdav);
  $('webdav-fields').hidden = !webdav;
  $('webdav-url').value = webdav?.url ?? '';
  $('webdav-user').value = webdav?.user ?? '';
  $('webdav-password').value = '';
  $('webdav-password-state').textContent = webdav?.hasPassword ? '（已保存）' : '（未设置）';
  $('webdav-password').placeholder = webdav?.hasPassword ? '••••••••' : '';
  const sandbox = config.sandbox ?? {};
  $('sandbox-on').checked = Boolean(sandbox.enabled);
  $('sandbox-net').checked = Boolean(sandbox.network);
  $('sandbox-size').value = sandbox.sizeLimitMb ?? 512;
  $('sandbox-memory').value = sandbox.memoryLimitMb ?? 2048;
  // 她的世界（贴吧）：BDUSS 不回显明文，占位点表示"这里有钥匙"。
  const tieba = config.tieba ?? {};
  $('tieba-on').checked = Boolean(tieba.enabled);
  $('tieba-reply').checked = Boolean(tieba.replyEnabled);
  $('tieba-bduss').value = '';
  $('tieba-bduss-state').textContent = tieba.hasBduss ? '（已保存）' : '（未设置）';
  $('tieba-bduss').placeholder = tieba.hasBduss ? '留空保持已存' : '';
  const notify = config.notify ?? {};
  notifyChannel.value = notify.channel === 'timelynotify' ? 'timelynotify' : 'none';
  $('notify-fields').hidden = notifyChannel.value === 'none';
  $('notify-key').value = '';
  $('notify-key-state').textContent = notify.hasDeviceKey ? '（已保存）' : '（未设置）';
  $('notify-key').placeholder = notify.hasDeviceKey ? '••••••••' : '';
  $('notify-url').value = notify.url ?? '';
  $('notify-title').value = notify.title ?? '';
}
$('fallback-on').onchange = () => {
  $('fallback-fields').hidden = !$('fallback-on').checked;
};
$('embedding-on').onchange = () => {
  $('embedding-fields').hidden = !$('embedding-on').checked;
};
$('image-on').onchange = () => {
  $('image-fields').hidden = !$('image-on').checked;
};
// 引擎切换：两套字段组显隐（配置各存一套，切换零重填）。
const syncImageFields = () => {
  $('image-gpt-fields').hidden = imageEngine.value !== 'gpt';
  $('image-nai-fields').hidden = imageEngine.value !== 'nai';
};
imageEngine.onchange = syncImageFields;
$('webdav-on').onchange = () => {
  $('webdav-fields').hidden = !$('webdav-on').checked;
};
notifyChannel.onchange = () => {
  $('notify-fields').hidden = notifyChannel.value === 'none';
};

const saveSystemConfig = () =>
  perform(async () => {
    const primary = {
      format: primaryFormat.value,
      model: $('primary-model').value.trim(),
      baseUrl: $('primary-url').value.trim(),
      vision: $('primary-vision').checked,
      timeoutMs: Number($('primary-timeout').value),
      maxTokens: Number($('primary-max-tokens').value),
      inputTokens: configCache?.primary?.inputTokens ?? 256000,
      retries: Math.max(0, Math.round(Number($('primary-retries').value)) - 1),
    };
    if ($('primary-temp').value !== '') primary.temperature = Number($('primary-temp').value);
    if ($('primary-key').value.trim()) primary.apiKey = $('primary-key').value.trim();
    const body = {
      primary,
      sandbox: {
        enabled: $('sandbox-on').checked,
        network: $('sandbox-net').checked,
        sizeLimitMb: Number($('sandbox-size').value),
        memoryLimitMb: Number($('sandbox-memory').value),
        timeoutMs: configCache?.sandbox?.timeoutMs ?? 600000,
      },
    };
    if ($('fallback-on').checked) {
      const fallback = {
        format: fallbackFormat.value,
        model: $('fallback-model').value.trim(),
        baseUrl: $('fallback-url').value.trim(),
        vision: $('fallback-vision').checked,
        timeoutMs: Number($('fallback-timeout').value),
        maxTokens: Number($('fallback-max-tokens').value),
        inputTokens: primary.inputTokens,
        retries: Math.max(0, Math.round(Number($('fallback-retries').value)) - 1),
      };
      if ($('fallback-temp').value !== '') fallback.temperature = Number($('fallback-temp').value);
      if ($('fallback-key').value.trim()) fallback.apiKey = $('fallback-key').value.trim();
      body.fallback = fallback;
    } else body.fallback = null;
    if ($('web-key').value.trim()) body.webSearchKey = $('web-key').value.trim();
    if (!$('embedding-on').checked) body.embedding = null;
    else {
      // 勾着"启用"却没给模型：不静默吞掉，直接说明缺什么。
      const model = $('embedding-model').value.trim();
      if (!model) throw new Error('启用向量搜索需要填写向量模型');
      body.embedding = {
        model,
        // 留空复用主渠道：先取旧向量地址，再退主渠道地址，都没有才交给
        // 后端报错——标签说的"留空复用"要真的成立。
        baseUrl:
          $('embedding-url').value.trim() ||
          configCache?.embedding?.baseUrl ||
          configCache?.primary?.baseUrl ||
          '',
        ...($('embedding-key').value.trim() ? { apiKey: $('embedding-key').value.trim() } : {}),
      };
    }
    if (!$('image-on').checked) body.image = null;
    else {
      const engine = imageEngine.value === 'nai' ? 'nai' : 'gpt';
      const naiModel = $('image-nai-model').value.trim();
      const naiKey = $('image-nai-key').value.trim();
      const image = { engine };
      const model = $('image-model').value.trim();
      const baseUrl = $('image-url').value.trim();
      const key = $('image-key').value.trim();
      if (engine === 'nai') {
        // NAI 走自己的凭据组；GPT 旧字段隐藏时可能为空，不拿它当门槛。
        if (!naiModel) throw new Error('NAI 画图需要填写画图模型');
        if (!naiKey && !configCache?.image?.nai?.hasApiKey)
          throw new Error('NAI 画图需要填写画图密钥');
        if (model) image.model = model;
        if (baseUrl) image.baseUrl = baseUrl;
        if (key) image.apiKey = key;
        image.nai = {
          model: naiModel,
          baseUrl: $('image-nai-url').value.trim() || configCache?.image?.nai?.baseUrl || '',
          steps: Math.min(28, Math.max(1, Number($('image-nai-steps').value) || 28)),
          ...(naiKey ? { apiKey: naiKey } : {}),
        };
      } else {
        if (!model) throw new Error('启用画笔需要填写画图模型');
        image.model = model;
        image.baseUrl =
          baseUrl || configCache?.image?.baseUrl || configCache?.primary?.baseUrl || '';
        if (key) image.apiKey = key;
        // NAI 子配置：填了模型+密钥才算配（空 = 后端保持旧值/忽略）。
        if (naiModel && (naiKey || configCache?.image?.nai?.hasApiKey)) {
          image.nai = {
            model: naiModel,
            baseUrl: $('image-nai-url').value.trim() || configCache?.image?.nai?.baseUrl || '',
            steps: Math.min(28, Math.max(1, Number($('image-nai-steps').value) || 28)),
            ...(naiKey ? { apiKey: naiKey } : {}),
          };
        }
      }
      body.image = image;
    }
    // WebDAV：开关关 = 关闭备份；开着沿用旧值（密码留空保持已存的）。
    if (!$('webdav-on').checked) body.webdav = null;
    else {
      const webdavUrl = $('webdav-url').value.trim();
      if (!webdavUrl && !configCache?.webdav?.url) throw new Error('启用备份需要填写 WebDAV 地址');
      body.webdav = {
        url: webdavUrl || configCache?.webdav?.url || '',
        user: $('webdav-user').value.trim() || configCache?.webdav?.user || '',
        ...($('webdav-password').value.trim()
          ? { password: $('webdav-password').value.trim() }
          : {}),
      };
    }
    // 她的世界（贴吧）：恒提交（enabled 是常驻开关不是可 null 的可选段），
    // BDUSS 留空 = 保持已存的。
    body.tieba = {
      enabled: $('tieba-on').checked,
      replyEnabled: $('tieba-reply').checked,
      ...($('tieba-bduss').value.trim() ? { bduss: $('tieba-bduss').value.trim() } : {}),
    };
    body.notify = {
      channel: notifyChannel.value,
      ...($('notify-key').value.trim() ? { deviceKey: $('notify-key').value.trim() } : {}),
      url: $('notify-url').value.trim() || configCache?.notify?.url || '',
      title: $('notify-title').value.trim() || configCache?.notify?.title || '',
    };
    await api('/api/config', { method: 'PUT', body });
    configCache = null;
    // 保存后的重填与刚提交的值一致（协议下拉会回到"自动"），且解禁下一次
    // 填充让密钥状态行等反映新配置。
    fillSystemForm.done = false;
    await refreshSystem();
    markSystemClean();
    show('系统配置已保存');
  });

$('save-system-float').onclick = saveSystemConfig;
$('discard-system').onclick = async () => {
  await perform(async () => {
    configCache = null;
    fillSystemForm.done = false;
    await refreshSystem();
    markSystemClean();
    show('已放弃未保存的修改');
  });
};

// ---------- 渠道体检（v5 时代的按钮回归） ----------
// 探针失败随 200 返回 {ok:false,error}——诊断信息就是产出，不走报错兜底。

// 渠道体检一键双测：服务端并行跑连通 + system 哨兵，toast 两行齐报。
const probeReport = (result, label) => {
  if (!result.ok) throw new Error(result.error);
  const p = result.persona;
  const personaLine =
    p.ok === false && p.error
      ? `角色探测失败：${p.error}`
      : p.ok
        ? '角色生效'
        : '角色不生效：该渠道丢弃了 system 提示，人设无法工作，建议更换渠道或模型';
  show(`${label}：${result.model} · 延迟 ${result.latencyMs} ms；${personaLine}`, !p.ok);
};
$('test-llm').onclick = () =>
  perform(async () => {
    probeReport(await api('/api/test-llm', { method: 'POST' }), '模型连通正常');
  }, $('test-llm'));
// 备用渠道的体检按钮：同一个端点带 channel 参数，测它自己的路与凭据。
$('test-llm-fallback').onclick = () =>
  perform(async () => {
    probeReport(
      await api('/api/test-llm', { method: 'POST', body: { channel: 'fallback' } }),
      '备用渠道连通正常',
    );
  }, $('test-llm-fallback'));
$('test-embedding').onclick = () =>
  perform(async () => {
    const result = await api('/api/test-embedding', { method: 'POST' });
    if (!result.ok) throw new Error(result.error);
    show(`向量连通正常：${result.model} · 维度 ${result.dims} · 延迟 ${result.latencyMs} ms`);
  }, $('test-embedding'));

// ---------- WebDAV 备份 ----------
// 备份状态跟系统表单一起刷；"立即备份"绕过每日闸门当场跑一轮。

function backupStateText(state) {
  if (!state?.configured) return '';
  if (state.error) return `上次失败（${state.failedAt ?? ''}）：${state.error}`;
  if (state.at) return `上次备份：${state.at}`;
  return '尚未备份过';
}
function renderBackupState(state) {
  $('backup-state').textContent = backupStateText(state);
}
$('backup-now').onclick = () =>
  perform(async () => {
    const state = await api('/api/backup', { method: 'POST' });
    if (state.ok === false) throw new Error(state.error || '备份失败');
    renderBackupState(state);
    show(`备份完成：atri-backup/${state.at}`);
  }, $('backup-now'));

// 拉取模型列表（v5 回归）：面板可筛选，点选填入模型框。主/备渠道各拉
// 各的列表（凭据不同），面板挂在对应输入框下方，点选回填对应框。
let fetchedModels = null;
let modelTargetInput = 'primary-model';
// 拉取用当前表单值（未保存也能拉）：密钥留空 = 后端沿用已保存的那把。
const fetchModels = (channel) => {
  const primary = channel === 'primary';
  const body = {
    channel,
    format: (primary ? primaryFormat : fallbackFormat).value,
    baseUrl: $(primary ? 'primary-url' : 'fallback-url').value.trim(),
    apiKey: $(primary ? 'primary-key' : 'fallback-key').value.trim(),
  };
  if (!body.baseUrl) throw new Error(primary ? '请先填写渠道地址' : '请先填写备用渠道地址');
  return api('/api/models', { method: 'POST', body });
};
$('fetch-models').onclick = () =>
  perform(async () => {
    const { models } = await fetchModels('primary');
    if (!models.length) throw new Error('渠道返回了空模型列表');
    fetchedModels = models;
    modelTargetInput = 'primary-model';
    renderModelSuggestions();
    $('model-suggestions').hidden = false;
  }, $('fetch-models'));
$('fetch-models-fallback').onclick = () =>
  perform(async () => {
    const { models } = await fetchModels('fallback');
    if (!models.length) throw new Error('渠道返回了空模型列表');
    fetchedModels = models;
    modelTargetInput = 'fallback-model';
    renderModelSuggestions();
    $('model-suggestions').hidden = false;
  }, $('fetch-models-fallback'));
function ensureModelPanel() {
  if ($('model-suggestions')) return;
  const panel = document.createElement('div');
  panel.id = 'model-suggestions';
  panel.className = 'model-suggestions';
  panel.hidden = true;
  panel.innerHTML =
    '<div class="model-suggestions-head">' +
    '<input id="model-filter" type="search" placeholder="筛选模型名…" />' +
    '<button type="button" class="btn ghost small" id="model-filter-close">收起</button>' +
    '</div><div class="model-suggestions-list" id="model-suggestions-list"></div>';
  $('primary-model').closest('.field-with-action').after(panel);
  $('model-filter').oninput = () => renderModelSuggestions();
  $('model-filter-close').onclick = () => {
    panel.hidden = true;
  };
}
function renderModelSuggestions() {
  ensureModelPanel();
  const panel = $('model-suggestions');
  const input = $(modelTargetInput);
  // 面板跟着目标输入框走：备用渠道的列表挂到备用模型框下面。
  input.closest('.field-with-action').after(panel);
  const models = fetchedModels ?? [];
  const query = ($('model-filter').value || '').trim().toLowerCase();
  const filtered = query ? models.filter((m) => m.toLowerCase().includes(query)) : models;
  const list = $('model-suggestions-list');
  list.replaceChildren();
  if (!filtered.length) {
    list.append(el('p', '没有匹配的模型。', 'model-suggestion-empty'));
    return;
  }
  for (const model of filtered) {
    const item = el(
      'button',
      model,
      'model-suggestion-item' + (model === input.value ? ' current' : ''),
    );
    item.type = 'button';
    item.title = model;
    item.onclick = () => {
      input.value = model;
      panel.hidden = true;
      markSystemDirty(input.id);
    };
    list.append(item);
  }
}

// ---------- 运维看板：渠道健康与运行足迹（只在系统页渲染） ----------

function channelStateText(c) {
  const now = Date.now();
  if (!c) return { text: '未启用', cls: 'idle' };
  if (c.cooldownUntil > now) return { text: `冷却至 ${hmTime(c.cooldownUntil)}`, cls: 'cool' };
  if (c.failures) return { text: `连错 ${c.failures} 次`, cls: 'warn' };
  return { text: '正常', cls: 'ok' };
}
function renderChannelHealth(status) {
  const c = status.channel ?? {};
  const hch = status.health?.channel ?? {
    primaryOk: 0,
    primaryFailed: 0,
    fallbackOk: 0,
    fallbackFailed: 0,
  };
  const sig = JSON.stringify({ c, hch });
  if (sig === channelHealthSnapshot) return;
  channelHealthSnapshot = sig;

  // 配置卡标题旁的实时状态灯：改配置的地方一眼看见渠道死活。
  const pState = channelStateText(c);
  $('primary-channel-pill').replaceChildren(
    Object.assign(el('span', undefined, `channel-dot ${pState.cls}`), {}),
    el('span', pState.text, 'channel-pill-text'),
  );
  const hasFb = hch.fallbackOk + hch.fallbackFailed > 0 || Boolean(configCache?.fallback);
  $('fallback-channel-pill').replaceChildren(
    Object.assign(el('span', undefined, `channel-dot ${hasFb ? 'ok' : 'idle'}`), {}),
    el('span', hasFb ? '已启用' : '未启用', 'channel-pill-text'),
  );

  const box = $('channel-health');
  box.replaceChildren();
  const makeRow = (title, st, ok, failed, lastError) => {
    const attempts = ok + failed;
    const rate = attempts ? Math.round((ok / attempts) * 100) : null;
    const card = el('div', undefined, 'channel-health-card');
    const head = el('div', undefined, 'channel-health-head');
    head.append(el('strong', title), el('span', st.text, `channel-state-tag ${st.cls}`));
    card.append(
      head,
      el(
        'p',
        rate !== null
          ? `成功率 ${rate}%（成功 ${ok} · 失败 ${failed}）`
          : '近 24 小时还没有请求记录',
        'channel-health-nums',
      ),
    );
    if (st.cls === 'cool' && lastError) card.append(el('p', lastError, 'channel-health-err'));
    return card;
  };
  box.append(
    makeRow('主渠道', pState, hch.primaryOk, hch.primaryFailed, c.lastError),
    makeRow(
      '备用承接',
      c.cooldownUntil > Date.now()
        ? channelStateText({ failures: 0, cooldownUntil: 0 })
        : { text: '待命', cls: 'idle' },
      hch.fallbackOk,
      hch.fallbackFailed,
    ),
  );
}

async function renderFootprint() {
  const box = $('footprint-panel');
  if (!box) return;
  const events = await api('/api/events?kinds=failure&limit=60').catch(() => []);
  const sig = JSON.stringify(events.map((e) => e.id + e.content));
  if (sig !== footprintSnapshot || !box.querySelector('#failure-list')) {
    footprintSnapshot = sig;
    box.replaceChildren(buildFailureSection());
  }
  failureState.events = events;
  renderFailureList();
}

/** 失败记录：像文件列表一样可收可展——整块可折叠、每条可单点展开看全文、支持筛选。 */
const failureState = {
  events: [],
  open: false,
  expanded: new Set(),
  query: '',
};

function failureDetail(e) {
  let text = e.content;
  let source = '';
  try {
    const p = JSON.parse(e.content);
    source = typeof p.kind === 'string' ? p.kind : typeof p.tool === 'string' ? p.tool : '';
    text = p.error || p.message || p.content || JSON.stringify(p);
  } catch {
    /* 原文 */
  }
  return { source: source || '记录', text: String(text) };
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
    list.append(el('p', q ? '没有匹配的错误。' : '最近没有失败记录。', 'sandbox-empty-hint'));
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

// ---------- 沙箱文件浏览器：可收（折叠树）+ 列（列表/多列）+ 筛选 ----------

const sandboxChildPath = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);
const sandboxParentDir = (path) => {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '.' : path.slice(0, idx);
};
const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const MEDIA_EXTS = /\.(mp3|wav|ogg|mp4|webm)$/i;

function fetchSandboxDir(path, force = false) {
  if (!force && sandboxTree.has(path)) return Promise.resolve(sandboxTree.get(path));
  if (sandboxTreeInflight.has(path)) return sandboxTreeInflight.get(path);
  const req = api(`/api/sandbox/files?path=${enc(path)}`)
    .then((data) => {
      sandboxTree.set(path, {
        entries: data.entries || [],
        truncated: Boolean(data.truncated),
      });
      return sandboxTree.get(path);
    })
    .finally(() => sandboxTreeInflight.delete(path));
  sandboxTreeInflight.set(path, req);
  return req;
}

function saveExpandedNow() {
  treeExpanded.add('.');
  saveSandboxExpanded(treeExpanded);
}

async function toggleSandboxDir(path, forceOpen) {
  const open = forceOpen ?? !treeExpanded.has(path);
  if (open) {
    treeExpanded.add(path);
    saveExpandedNow();
    renderSandboxTree();
    try {
      await fetchSandboxDir(path, false);
    } catch (error) {
      treeExpanded.delete(path);
      saveExpandedNow();
      show(error?.message || String(error), true);
    }
  } else {
    treeExpanded.delete(path);
    saveExpandedNow();
  }
  renderSandboxTree();
}

async function selectSandboxDir(path, expand = true) {
  if (sandboxPreviewData?.dirty && path !== sandboxSelectedFile) {
    const ok = window.confirm('当前文件有未保存修改，切换目录会保留右侧编辑，确定继续吗？');
    if (!ok) return;
  }
  sandboxCurrentDir = path;
  if (expand && path !== '.') {
    let cur = path;
    while (cur && cur !== '.') {
      treeExpanded.add(cur);
      const parent = sandboxParentDir(cur);
      cur = parent === cur ? '.' : parent;
    }
    treeExpanded.add('.');
    saveExpandedNow();
    // 逐层懒加载展开路径，保证面包屑点过去就能看到子目录。
    const segs = path.split('/');
    let prefix = '';
    for (const seg of segs) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      await fetchSandboxDir(prefix, false).catch(() => {});
    }
  } else {
    await fetchSandboxDir(path, true).catch(() => {});
  }
  renderSandboxCrumb();
  renderSandboxTree();
  renderSandboxPlaceholder();
}

function renderSandboxCrumb() {
  const box = $('sandbox-crumb');
  if (!box) return;
  box.replaceChildren();
  const addCrumb = (label, path) => {
    const btn = el('button', label, 'crumb-btn' + (path === sandboxCurrentDir ? ' current' : ''));
    btn.type = 'button';
    btn.dataset.crumb = path;
    btn.onclick = () => selectSandboxDir(path);
    box.append(btn);
  };
  addCrumb('工作目录', '.');
  if (sandboxCurrentDir && sandboxCurrentDir !== '.') {
    let prefix = '';
    for (const seg of sandboxCurrentDir.split('/')) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      box.append(el('span', '/', 'crumb-sep'));
      addCrumb(seg, prefix);
    }
  }
}

function makeSandboxIcon(kind, name = '') {
  const span = el('span', undefined, `file-glyph ${kind}`);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  const path = document.createElementNS(ns, 'path');
  let d = 'M6 3h8l4 4v14H6zM14 3v4h4';
  if (kind === 'dir') d = 'M3 6h6l2 2h10v11H3z';
  else if (IMAGE_EXTS.test(name)) d = 'M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4';
  path.setAttribute('d', d);
  svg.append(path);
  span.append(svg);
  return span;
}

/** 目录树：文件夹前有 ▸/▾ 箭头——点一下就地展开/收起子项，文件夹名点击作为当前目录。 */
function renderSandboxTree() {
  const rootNode = $('sandbox-files');
  if (!rootNode) return;
  const query = sandboxQuery.trim().toLowerCase();
  const snapshot = JSON.stringify([
    [...sandboxTree.entries()],
    [...treeExpanded].sort(),
    query,
    sandboxSelectedFile,
    sandboxCurrentDir,
    rootNode.dataset.enabled === '1',
  ]);
  if (snapshot === rootNode.dataset.sig) return;
  rootNode.dataset.sig = snapshot;
  rootNode.replaceChildren();
  if (rootNode.dataset.enabled !== '1') return;

  // 搜索模式：在已加载目录中匹配并平铺路径，方便直接点文件。
  if (query) {
    const matches = [];
    for (const [dir, data] of sandboxTree.entries()) {
      for (const item of data.entries) {
        const full = sandboxChildPath(dir, item.name);
        if (item.name.toLowerCase().includes(query) || full.toLowerCase().includes(query))
          matches.push({ full, dir, item });
      }
    }
    matches.sort((a, b) =>
      a.item.kind === b.item.kind ? a.full.localeCompare(b.full) : a.item.kind === 'dir' ? -1 : 1,
    );
    rootNode.append(
      el('p', `命中 ${matches.length} 项（在已展开的目录中）`, 'sandbox-search-count'),
    );
    if (!matches.length) {
      rootNode.append(el('p', '已加载目录里没找到。先展开对应文件夹再筛。', 'sandbox-empty-hint'));
      return;
    }
    for (const { full, dir, item } of matches.slice(0, 200)) {
      const row = el(
        'div',
        undefined,
        'tree-item file-leaf' + (full === sandboxSelectedFile ? ' selected' : ''),
      );
      const btn = el('button', undefined, 'tree-label');
      btn.type = 'button';
      btn.title = full;
      btn.append(makeSandboxIcon(item.kind, item.name), el('span', item.name, 'file-name'));
      btn.onclick = () => {
        sandboxCurrentDir = dir === '.' ? '.' : dir;
        if (item.kind === 'dir') {
          selectSandboxDir(full);
        } else {
          renderSandboxCrumb();
          openSandboxFile(full);
        }
      };
      row.append(btn, el('span', dir === '.' ? '' : dir, 'tree-subpath'));
      rootNode.append(row);
    }
    return;
  }

  const renderLevel = (dir, depth) => {
    const frag = document.createDocumentFragment();
    const data = sandboxTree.get(dir);
    if (!data) return frag;
    for (const item of data.entries) {
      const full = sandboxChildPath(dir, item.name);
      if (item.kind === 'dir') {
        const open = treeExpanded.has(full);
        const row = el(
          'div',
          undefined,
          'tree-item dir-item' +
            (sandboxCurrentDir === full ? ' current-dir' : '') +
            (open ? ' open' : ''),
        );
        row.style.paddingLeft = `${depth * 14 + 4}px`;
        const chev = el('button', open ? '▾' : '▸', 'tree-chevron');
        chev.type = 'button';
        chev.title = open ? '收起文件夹' : '展开文件夹';
        chev.setAttribute('aria-expanded', String(open));
        chev.setAttribute('aria-label', (open ? '收起 ' : '展开 ') + item.name);
        chev.onclick = (e) => {
          e.stopPropagation();
          toggleSandboxDir(full);
        };
        const main = el('button', undefined, 'tree-label');
        main.type = 'button';
        main.title = full;
        main.append(makeSandboxIcon('dir'), el('span', item.name, 'file-name'));
        main.onclick = () => {
          toggleSandboxDir(full);
          sandboxCurrentDir = full;
          renderSandboxCrumb();
        };
        row.onclick = (e) => {
          if (e.target === row) main.click();
        };
        row.append(chev, main);
        frag.append(row);
        if (open) frag.append(renderLevel(full, depth + 1));
      } else {
        const row = el(
          'div',
          undefined,
          'tree-item file-leaf' + (full === sandboxSelectedFile ? ' selected' : ''),
        );
        row.style.paddingLeft = `${depth * 14 + 26}px`;
        const main = el('button', undefined, 'tree-label');
        main.type = 'button';
        main.title = full;
        main.append(makeSandboxIcon(item.kind, item.name), el('span', item.name, 'file-name'));
        main.onclick = () => {
          sandboxCurrentDir = dir;
          renderSandboxCrumb();
          openSandboxFile(full);
        };
        row.append(main);
        if (item.kind === 'file' && item.size)
          row.append(el('span', formatBytes(item.size), 'file-size'));
        frag.append(row);
      }
    }
    return frag;
  };

  const rootData = sandboxTree.get('.');
  const rootWrap = el('div', undefined, 'tree-root-row');
  const rootBtn = el('button', '工作目录', 'tree-root-btn');
  rootBtn.type = 'button';
  rootBtn.onclick = () => selectSandboxDir('.', false);
  rootWrap.append(makeSandboxIcon('dir'), rootBtn);
  rootNode.append(rootWrap);
  if (rootData) {
    rootNode.append(renderLevel('.', 0));
    if (rootData.truncated)
      rootNode.append(el('p', '目录超过 200 项，仅显示前 200 项。', 'sandbox-empty-hint'));
  } else {
    rootNode.append(el('p', '读取中…', 'sandbox-empty-hint'));
  }
}

function confirmDialog(title, placeholder, initialValue = '') {
  return new Promise((resolve) => {
    const overlay = el('div', undefined, 'modal-mask');
    const box = el('div', undefined, 'modal-card');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const input = el('input', undefined, 'modal-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.value = initialValue;
    const done = (val) => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done(null);
      } else if (e.key === 'Enter' && input.value.trim()) {
        e.preventDefault();
        done(input.value.trim());
      }
    };
    document.addEventListener('keydown', onKey, true);
    const cancel = el('button', '取消', 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => done(null);
    const ok = el('button', '确定', 'btn primary');
    ok.type = 'button';
    ok.onclick = () => input.value.trim() && done(input.value.trim());
    const actions = el('div', undefined, 'actions modal-actions');
    actions.append(cancel, ok);
    box.append(el('h3', title, 'modal-title'), input, actions);
    overlay.append(box);
    overlay.onclick = (e) => {
      if (e.target === overlay) done(null);
    };
    document.body.append(overlay);
    input.focus();
    input.select();
  });
}

function cleanRelativeName(name) {
  const cleaned = name
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned.split('/').includes('..'))
    throw new Error('名字不合法，不要包含 ..');
  return cleaned;
}

async function afterSandboxMutate(changedDir) {
  await fetchSandboxDir('.', true).catch(() => {});
  const dirsToReload = new Set([changedDir || '.', '.']);
  for (const d of treeExpanded) if (dirsToReload.has(d) || changedDir === '.') dirsToReload.add(d);
  await Promise.all([...dirsToReload].map((d) => fetchSandboxDir(d, true).catch(() => {})));
  renderSandboxCrumb();
  renderSandboxTree();
}

async function createSandboxFolder() {
  const name = await confirmDialog(
    `在 ${sandboxCurrentDir === '.' ? '工作目录' : sandboxCurrentDir} 下新建文件夹`,
    '文件夹名称，如 notes 或 2026/旅行',
  );
  if (!name) return;
  try {
    const rel = cleanRelativeName(name);
    const full =
      sandboxCurrentDir === '.' && !rel.startsWith('.')
        ? rel
        : sandboxChildPath(sandboxCurrentDir, rel);
    await api('/api/sandbox/mkdir', { method: 'POST', body: { path: full } });
    const parent = sandboxParentDir(full);
    treeExpanded.add(parent === full ? '.' : parent);
    saveExpandedNow();
    await afterSandboxMutate(sandboxParentDir(full));
    show('文件夹已建好');
  } catch (error) {
    show(error?.message || '新建失败', true);
  }
}

async function createSandboxFile() {
  const name = await confirmDialog(
    `在 ${sandboxCurrentDir === '.' ? '工作目录' : sandboxCurrentDir} 下新建文件`,
    '文件名，如 note.md',
    'untitled.txt',
  );
  if (!name) return;
  try {
    const rel = cleanRelativeName(name);
    const full =
      sandboxCurrentDir === '.' && !rel.includes('/')
        ? rel
        : sandboxChildPath(sandboxCurrentDir, rel);
    await api('/api/sandbox/file', { method: 'PUT', body: { path: full, content: '' } });
    sandboxCurrentDir = sandboxParentDir(full);
    treeExpanded.add(sandboxCurrentDir);
    saveExpandedNow();
    await afterSandboxMutate(sandboxCurrentDir);
    await openSandboxFile(full);
    show('文件已创建');
  } catch (error) {
    show(error?.message || '创建失败', true);
  }
}

async function uploadSandboxFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  let okCount = 0;
  for (const file of files) {
    try {
      const relName = cleanRelativeName(file.name);
      const full =
        sandboxCurrentDir === '.' ? relName : sandboxChildPath(sandboxCurrentDir, relName);
      const bytes = await file.arrayBuffer();
      let binary = '';
      const chunk = 0x8000;
      const u8 = new Uint8Array(bytes);
      for (let i = 0; i < u8.length; i += chunk)
        binary += String.fromCharCode(...u8.subarray(i, i + chunk));
      await api('/api/sandbox/file', {
        method: 'PUT',
        body: { path: full, base64: btoa(binary) },
      });
      okCount++;
    } catch (error) {
      show(`${file.name} 上传失败：${error?.message || error}`, true);
    }
  }
  await afterSandboxMutate(sandboxCurrentDir);
  if (okCount)
    show(
      `已上传 ${okCount} 个文件到 ${sandboxCurrentDir === '.' ? '工作目录' : sandboxCurrentDir}`,
    );
}

let sandboxPreviewData = null;

function isDirtySandboxEditor() {
  return Boolean(sandboxPreviewData?.dirty);
}

async function openSandboxFile(fullPath) {
  if (isDirtySandboxEditor()) {
    const saveFirst = window.confirm(
      '当前文件有未保存的修改。点「确定」先保存再打开，点「取消」放弃修改打开新文件。',
    );
    if (saveFirst) await saveSandboxEditor();
  }
  await perform(async () => {
    const isImage = IMAGE_EXTS.test(fullPath);
    const isMedia = MEDIA_EXTS.test(fullPath);
    if (isImage || isMedia) {
      sandboxSelectedFile = fullPath;
      sandboxPreviewData = { path: fullPath, kind: isImage ? 'image' : 'media', dirty: false };
      renderSandboxFilePane();
    } else {
      const data = await api(`/api/sandbox/file?path=${enc(fullPath)}`);
      sandboxSelectedFile = fullPath;
      sandboxPreviewData = {
        path: fullPath,
        kind: 'text',
        content: data.content,
        original: data.content,
        truncated: data.truncated,
        dirty: false,
        editing: false,
      };
      renderSandboxFilePane();
    }
    renderSandboxTree();
  });
}

function downloadSandboxFile(fullPath) {
  const a = document.createElement('a');
  a.href = `/api/sandbox/raw?path=${enc(fullPath)}&download=1`;
  a.download = fullPath.split('/').pop() || 'file';
  document.body.append(a);
  a.click();
  a.remove();
}

async function saveSandboxEditor() {
  if (!sandboxPreviewData || sandboxPreviewData.kind !== 'text') return;
  const editor = $('sandbox-editor');
  const value = editor ? editor.value : sandboxPreviewData.content;
  await api('/api/sandbox/file', {
    method: 'PUT',
    body: { path: sandboxPreviewData.path, content: value },
  });
  sandboxPreviewData.content = value;
  sandboxPreviewData.original = value;
  sandboxPreviewData.dirty = false;
  await afterSandboxMutate(sandboxParentDir(sandboxPreviewData.path));
  renderSandboxFilePane();
  show('已保存');
}

function renderSandboxPlaceholder() {
  const box = $('sandbox-file-preview');
  if (!box || sandboxSelectedFile) return;
  box.replaceChildren();
  const emptyWrap = el('div', undefined, 'sandbox-empty-pane');
  emptyWrap.append(
    el('p', '点左边文件即可预览和编辑；点文件夹左侧箭头可展开/收起。', 'hint'),
    el(
      'p',
      `当前目录：${sandboxCurrentDir === '.' ? '工作目录' : sandboxCurrentDir}`,
      'sandbox-path',
    ),
  );
  const actions = el('div', undefined, 'actions');
  const nf = el('button', '在此新建文件', 'btn ghost small');
  nf.type = 'button';
  nf.onclick = () => createSandboxFile();
  const nd = el('button', '新建文件夹', 'btn ghost small');
  nd.type = 'button';
  nd.onclick = () => createSandboxFolder();
  actions.append(nf, nd);
  emptyWrap.append(actions);
  box.append(emptyWrap);
}

function renderSandboxFilePane() {
  const box = $('sandbox-file-preview');
  const data = sandboxPreviewData;
  if (!box || !data) {
    if (box) box.replaceChildren();
    renderSandboxPlaceholder();
    return;
  }
  box.replaceChildren();
  box.dataset.filePath = data.path;
  const head = el('div', undefined, 'sandbox-preview-head');
  head.append(el('span', data.path, 'sandbox-path'));

  const btnBar = el('div', undefined, 'sandbox-preview-actions');
  const downloadBtn = el('button', '下载', 'btn ghost small');
  downloadBtn.type = 'button';
  downloadBtn.onclick = () => downloadSandboxFile(data.path);
  btnBar.append(downloadBtn);

  const delBtn = confirmButton('删除', '再点一次确认删除', async () => {
    try {
      await api('/api/sandbox/delete', {
        method: 'POST',
        body: { path: data.path, recursive: false },
      });
      sandboxSelectedFile = '';
      sandboxPreviewData = null;
      await afterSandboxMutate(sandboxParentDir(data.path));
      renderSandboxFilePane();
      show('已删除');
    } catch (error) {
      show(error?.message || '删除失败（目录非空时后端会拒绝）', true);
    }
  });
  btnBar.append(delBtn);

  if (data.kind === 'text') {
    const editBtn = el('button', data.editing ? '取消编辑' : '编辑', 'btn ghost small');
    editBtn.type = 'button';
    editBtn.onclick = () => {
      data.editing = !data.editing;
      data.content = $('sandbox-editor') ? $('sandbox-editor').value : data.content;
      data.dirty = false;
      renderSandboxFilePane();
    };
    const saveBtn = el('button', '保存', 'btn primary small');
    saveBtn.type = 'button';
    saveBtn.disabled = !data.dirty && !data.editing;
    saveBtn.id = 'sandbox-save-file';
    saveBtn.onclick = () =>
      perform(async () => {
        await saveSandboxEditor();
      }, saveBtn);
    btnBar.prepend(saveBtn);
    if (!data.editing) btnBar.prepend(editBtn);
    else head.append(el('span', data.dirty ? '未保存' : '编辑中', 'sandbox-dirty-tag'));
  }
  head.append(btnBar);
  box.append(head);

  if (data.kind === 'image') {
    const wrap = el('div', undefined, 'sandbox-image-wrap');
    const img = el('img', undefined, 'sandbox-image');
    img.src = `/api/sandbox/raw?path=${enc(data.path)}&t=${Date.now()}`;
    img.alt = data.path;
    wrap.append(img);
    box.append(wrap);
    return;
  }
  if (data.kind === 'media') {
    const tag = `\\.${data.path.split('.').pop()}`.match(/mp4|webm/) ? 'video' : 'audio';
    const media = document.createElement(tag);
    media.controls = true;
    media.className = 'sandbox-media';
    media.src = `/api/sandbox/raw?path=${enc(data.path)}`;
    box.append(media);
    return;
  }
  if (data.truncated)
    box.append(el('p', '文件较长，仅显示前 20 万字符（下载可看完整文件）。', 'hint'));
  if (data.editing) {
    const editor = el('textarea', undefined, 'sandbox-editor');
    editor.id = 'sandbox-editor';
    editor.value = data.content;
    editor.spellcheck = false;
    editor.oninput = () => {
      data.content = editor.value;
      data.dirty = editor.value !== data.original;
      const saveBtn = $('sandbox-save-file');
      if (saveBtn) saveBtn.disabled = !data.dirty;
      const tag = box.querySelector('.sandbox-dirty-tag');
      if (tag) tag.textContent = data.dirty ? '未保存' : '已同步';
    };
    editor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveSandboxEditor().catch((err) => show(err?.message || '保存失败', true));
      }
    });
    box.append(editor);
  } else {
    box.append(el('pre', data.content || '（空文件）', 'sandbox-preview-body'));
  }
}

$('sandbox-collapse-all').onclick = () => {
  treeExpanded.clear();
  treeExpanded.add('.');
  saveExpandedNow();
  renderSandboxTree();
};
$('sandbox-refresh').onclick = async () => {
  sandboxTree.clear();
  await fetchSandboxDir('.', true).catch(() => {});
  for (const dir of treeExpanded) if (dir !== '.') await fetchSandboxDir(dir, true).catch(() => {});
  if (sandboxSelectedFile && !sandboxPreviewData?.dirty) {
    await openSandboxFile(sandboxSelectedFile);
    return;
  }
  renderSandboxCrumb();
  renderSandboxTree();
  show('文件列表已刷新');
};
$('sandbox-new-folder').onclick = () => createSandboxFolder();
$('sandbox-new-file').onclick = () => createSandboxFile();
$('sandbox-upload-btn').onclick = () => $('sandbox-upload-input').click();
$('sandbox-upload-input').onchange = async (e) => {
  const files = e.target.files;
  e.target.value = '';
  await uploadSandboxFiles(files);
};
$('sandbox-advanced-toggle').onclick = () => {
  const panel = $('sandbox-advanced');
  panel.hidden = !panel.hidden;
  $('sandbox-advanced-toggle').setAttribute('aria-expanded', String(!panel.hidden));
  $('sandbox-advanced-toggle').textContent = panel.hidden ? '容量与内存限制 ▾' : '收起容量限制 ▴';
};
$('sandbox-search').oninput = (event) => {
  sandboxQuery = event.target.value;
  renderSandboxTree();
};

// 拖文件进文件管理器直接上传到当前目录。
const sandboxCard = document.querySelector('.sandbox-card');
if (sandboxCard) {
  sandboxCard.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      sandboxCard.classList.add('drag-over');
    }
  });
  sandboxCard.addEventListener('dragleave', () => sandboxCard.classList.remove('drag-over'));
  sandboxCard.addEventListener('drop', (e) => {
    sandboxCard.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      uploadSandboxFiles(e.dataTransfer.files);
    }
  });
}

let sandboxExplorerEnabled = false;
let sandboxExplorerInitialized = false;
async function refreshSandboxExplorer(sandbox) {
  const enabled = Boolean(sandbox?.enabled);
  const rootNode = $('sandbox-files');
  const toolbar = $('sandbox-toolbar');
  toolbar.hidden = !enabled;
  $('sandbox-body').classList.toggle('disabled', !enabled);
  if (sandboxExplorerEnabled !== enabled) {
    sandboxExplorerEnabled = enabled;
    rootNode.dataset.enabled = enabled ? '1' : '0';
    rootNode.dataset.sig = '';
    if (!enabled) {
      rootNode.replaceChildren(
        el('p', '未启用沙箱——勾选上方「启用沙箱」并保存。', 'sandbox-empty-hint'),
      );
      $('sandbox-file-preview').replaceChildren(el('p', '沙箱未启用。', 'sandbox-empty-hint'));
      return;
    }
  }
  if (!enabled) return;
  if (!sandboxExplorerInitialized) {
    sandboxExplorerInitialized = true;
    await fetchSandboxDir('.', true).catch(() => {});
    renderSandboxCrumb();
    renderSandboxPlaceholder();
  }
  renderSandboxTree();
}
// ---------- 系统设置台：左侧分区导航 + 顶部搜索 + 未保存提醒 ----------

const SYS_SECTION_LABELS = {
  models: '模型渠道',
  sandbox: '文件与沙箱',
  senses: '感官与世界',
  backup: '备份与恢复',
  status: '运行状态',
};

function setSystemSection(name) {
  if (!SYS_SECTION_LABELS[name]) name = 'models';
  sysSection = name;
  try {
    localStorage.setItem('sysSection', name);
  } catch {}
  for (const item of document.querySelectorAll('.sys-nav-item'))
    item.classList.toggle('selected', item.dataset.sys === name);
  for (const panel of document.querySelectorAll('[data-sys-panel]')) {
    const match = panel.dataset.sysPanel === name;
    panel.hidden = !match;
    panel.classList.toggle('selected', match);
  }
  const sub = $('system-intro-sub');
  if (sub)
    sub.textContent =
      name === 'sandbox'
        ? '点文件夹或左侧箭头展开/收起，点文件右侧直接预览、编辑和保存。'
        : name === 'status'
          ? '运行状态 · 这一页只看运行情况，无需保存。'
          : `${SYS_SECTION_LABELS[name]} · 改完会出现底部保存条，或按 Ctrl+S 保存。`;
  if (name === 'status') {
    footprintSnapshot = '';
    renderFootprint().catch((e) => console.error('renderFootprint failed', e));
  }
}

for (const item of document.querySelectorAll('.sys-nav-item'))
  item.onclick = () => {
    $('system-search').value = '';
    clearSystemSearchFilter();
    setSystemSection(item.dataset.sys);
  };

function clearSystemSearchFilter() {
  for (const field of document.querySelectorAll('#view-system .sys-search-hit'))
    field.classList.remove('sys-search-hit');
}

$('system-search').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  clearSystemSearchFilter();
  if (!q) {
    setSystemSection(sysSection);
    return;
  }
  let firstPanel = null;
  let firstField = null;
  let hits = 0;
  for (const panel of document.querySelectorAll('[data-sys-panel]')) {
    if (panel.dataset.sysPanel === 'sandbox' || panel.dataset.sysPanel === 'status') continue;
    for (const field of panel.querySelectorAll('.field')) {
      // 只跳过自己所在字段组被折叠隐藏的项（整个面板本来就是 hidden 切换的，不能按面板判隐藏）。
      let group = field.parentElement;
      let groupHidden = false;
      while (group && group !== panel) {
        if (group.hidden) {
          groupHidden = true;
          break;
        }
        group = group.parentElement;
      }
      if (groupHidden) continue;
      const text = field.textContent.toLowerCase();
      const input = field.querySelector('input, textarea');
      if (
        text.includes(q) ||
        String(input?.placeholder || '')
          .toLowerCase()
          .includes(q)
      ) {
        hits++;
        field.classList.add('sys-search-hit');
        if (!firstPanel) {
          firstPanel = panel.dataset.sysPanel;
          firstField = input || field;
        }
        let node = field.parentElement;
        while (node && node !== panel) {
          if (node.tagName === 'DETAILS') node.open = true;
          node = node.parentElement;
        }
      }
    }
  }
  const sub = $('system-intro-sub');
  if (firstPanel) {
    setSystemSection(firstPanel);
    if (sub) sub.textContent = `搜索「${q}」：找到 ${hits} 项相关设置（清空搜索框返回）`;
    if (firstField && firstField.focus) setTimeout(() => firstField.focus(), 0);
  } else if (sub) {
    sub.textContent = `没有找到与「${q}」相关的设置项。`;
  }
});

// 未保存追踪：平时不出现保存按钮，有改动时才亮出吸底保存条。
const systemDirtyIds = new Set();
const SYSTEM_NON_CONFIG_IDS = new Set(['sandbox-search', 'sandbox-editor', 'system-search']);
function markSystemDirty(id) {
  if (id && !SYSTEM_NON_CONFIG_IDS.has(id)) systemDirtyIds.add(id);
  const bar = $('system-savebar');
  const count = systemDirtyIds.size;
  if (bar) bar.hidden = count === 0;
  const hint = $('save-system-hint');
  if (hint) hint.textContent = count ? `有 ${count} 处未保存的修改` : '有未保存的修改';
}
function markSystemClean() {
  systemDirtyIds.clear();
  const bar = $('system-savebar');
  if (bar) bar.hidden = true;
}
for (const panel of document.querySelectorAll('[data-sys-panel]')) {
  panel.addEventListener('input', (e) => {
    if (e.target.type === 'checkbox' || e.target.type === 'radio') return;
    markSystemDirty(e.target.id);
  });
  panel.addEventListener('change', (e) => markSystemDirty(e.target.id));
}
window.addEventListener('beforeunload', (event) => {
  if (!systemDirtyIds.size) return;
  event.preventDefault();
  event.returnValue = '';
});
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
  if (currentTab !== 'system' || !authenticated) return;
  event.preventDefault();
  saveSystemConfig();
});

if (!SYS_SECTION_LABELS[sysSection]) sysSection = 'models';

let usageCache = null;
let usageInflight = null;

function renderUsage(usage) {
  const usageSig = JSON.stringify(usage);
  if (usageSig === usageSnapshot) return;
  usageSnapshot = usageSig;
  const grid = $('usage-grid');
  grid.replaceChildren();
  const byDay = new Map();
  for (const row of usage) {
    const totals = byDay.get(row.day) ?? { calls: 0, input: 0, output: 0, cached: 0 };
    totals.calls += row.calls;
    totals.input += row.input;
    totals.output += row.output;
    totals.cached += row.cached;
    byDay.set(row.day, totals);
  }
  if (!byDay.size) {
    empty(grid, '还没有模型调用。');
    $('usage-kpis').textContent = '';
    $('usage-chart').replaceChildren();
    return;
  }
  const grand = { calls: 0, input: 0, output: 0, cached: 0 };
  const sorted = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const mainOk = usage.filter((r) => r.purpose === 'primary').reduce((s, r) => s + r.calls, 0);
  const mainFail = usage
    .filter((r) => r.purpose === 'primary:failed')
    .reduce((s, r) => s + r.calls, 0);
  const fbOk = usage.filter((r) => r.purpose === 'fallback').reduce((s, r) => s + r.calls, 0);
  const cacheRate = grandTotalCache(usage);
  $('usage-kpis').textContent =
    `7 天主渠道成功 ${mainOk} 次（失败 ${mainFail}） · 备用成功 ${fbOk} 次` +
    (cacheRate ? ` · 前缀缓存命中 ${cacheRate}%` : '');
  const chart = $('usage-chart');
  chart.replaceChildren();
  const maxIn = Math.max(...sorted.map(([, t]) => t.input), 1);
  for (const [day, totals] of sorted) {
    const col = el('div', undefined, 'usage-col');
    const barWrap = el('div', undefined, 'usage-bar-wrap');
    const bar = el('div', undefined, 'usage-bar');
    bar.style.height = `${Math.max(4, Math.round((totals.input / maxIn) * 100))}%`;
    bar.title = `${day}：输入 ${totals.input.toLocaleString('zh-CN')} tokens`;
    barWrap.append(bar);
    col.append(barWrap, el('span', day.slice(5).slice(3) + '日', 'usage-col-label'));
    col.title = `${day} · ${totals.calls} 次调用 · 输入 ${(totals.input / 10000).toFixed(1)} 万 tokens`;
    chart.append(col);
  }
  for (const [day, totals] of [...sorted].reverse()) {
    grid.append(usageDayLine(day.slice(5).replace('-', '/'), totals, false));
  }
  for (const totals of byDay.values()) {
    grand.calls += totals.calls;
    grand.input += totals.input;
    grand.output += totals.output;
    grand.cached += totals.cached;
  }
  grid.append(usageDayLine('合计', grand, true));
}

// 模型用量独立拉取并缓存：不排在沙箱目录扫描/备份状态后面串行等，
// 进系统页后就后台预热；进「运行状态」先秒显缓存，再后台静默更新。
function refreshUsage() {
  if (usageCache) renderUsage(usageCache);
  else if (!usageSnapshot) empty($('usage-grid'), '正在统计模型用量…');
  if (usageInflight) return usageInflight;
  usageInflight = api('/api/usage?days=7')
    .then((usage) => {
      usageCache = usage;
      if (currentTab === 'system') renderUsage(usage);
    })
    .catch(() => {
      if (!usageCache) empty($('usage-grid'), '模型用量暂时读取失败，稍候自动重试。');
    })
    .finally(() => {
      usageInflight = null;
    });
  return usageInflight;
}

async function refreshSystem() {
  const config = configCache ?? (await api('/api/config'));
  configCache = config;
  const wasDone = fillSystemForm.done;
  fillSystemForm(config);
  if (!wasDone) {
    setSystemSection(sysSection);
    markSystemClean();
  }
  // 用量预热：进系统页就并发拉一次，不必等用户切到「运行状态」。
  void refreshUsage();
  api('/api/backup')
    .catch(() => null)
    .then((b) => {
      renderBackupState(b);
      const backupText = $('backup-state')?.textContent || '';
      $('sys-nav-backup-state').textContent = !config.webdav
        ? '未开启 WebDAV'
        : backupText.startsWith('上次备份')
          ? '已备份 · ' + backupText.slice(5, 15)
          : '已开启 WebDAV';
    });
  api('/api/sandbox')
    .then(async (sandbox) => {
      if (!sandbox) return;
      const state = sandbox.enabled
        ? `${sandbox.usage.files} 个文件 · ${(sandbox.usage.bytes / 1024 / 1024).toFixed(1)} MB · ${sandbox.network}`
        : '沙箱未启用（勾选「启用沙箱」并保存后，她才能跑命令）';
      if (state !== sandboxMetaSnapshot) {
        sandboxMetaSnapshot = state;
        $('sandbox-state').textContent = state;
      }
      $('sys-nav-sandbox-state').textContent = sandbox.enabled
        ? `${sandbox.usage.files} 个文件`
        : '未启用';
      await refreshSandboxExplorer(sandbox);
    })
    .catch(() => {});
  if (sysSection === 'senses') {
    const embeddings = await api('/api/embeddings').catch(() => null);
    $('embeddings-state').textContent = embeddings?.model
      ? `语义召回：${embeddings.model}，待补向量 ${embeddings.pending} 条`
      : '语义召回未启用——词面召回在工作。';
  }
  if (sysSection !== 'status') return;
  await refreshUsage();
}

// ---------- 抽屉渲染 ----------

function renderIssues(issues) {
  const list = $('issues-list');
  list.replaceChildren();
  if (!issues.length) {
    empty(list, '没有待处理的事项。发送结果未知时会停在这里等确认。');
    return;
  }
  for (const envelope of issues) {
    const row = el('div', undefined, 'entry');
    row.append(
      el(
        'div',
        bubbleText(
          envelope.part.text ??
            (envelope.part.slug ? `[表情]` : `[图片 ${envelope.part.path ?? ''}]`),
          true,
        ),
        'entry-body',
      ),
      el(
        'div',
        `${envelope.status === 'failed' ? '发送失败' : '发送结果未知'}${
          envelope.lastError ? ` · ${envelope.lastError}` : ''
        } · ${timeText(envelope.created_at)}`,
        'entry-time',
      ),
    );
    // 已判死的件没有"可能已发出"的歧义，只留一个撤回入口；unknown 才
    // 需要人工二选一。
    if (envelope.status !== 'failed') {
      const actions = el('div', undefined, 'actions');
      actions.append(
        Object.assign(el('button', '确认已送达', 'btn ghost small'), {
          type: 'button',
          onclick: () =>
            perform(async () => {
              await api(`/api/deliveries/${enc(envelope.id)}/resolve`, {
                method: 'POST',
                body: { status: 'sent' },
              });
              issuesSnapshot = '';
              await refreshStatus();
            }),
        }),
        confirmButton('确认失败', '确认失败？', async () => {
          await api(`/api/deliveries/${enc(envelope.id)}/resolve`, {
            method: 'POST',
            body: { status: 'failed' },
          });
          issuesSnapshot = '';
          await refreshStatus();
        }),
      );
      row.append(actions);
    }
    list.append(row);
  }
}

async function refreshDrawers() {
  const status = await api('/api/wechat/status').catch(() => null);
  if (status) {
    const row = $('wechat-status');
    const head = el('div', undefined, 'row-title');
    head.append(
      el(
        'span',
        `状态：${status.status}${status.error ? `（${status.error}）` : ''}${status.lastPollAt ? ` · 最近轮询 ${timeText(status.lastPollAt)}` : ''}`,
      ),
    );
    row.replaceChildren(head);
    const qr = $('wechat-qr');
    qr.replaceChildren();
    // 没二维码就整框藏起：白底圆角的空壳悬在状态行下面，看着像一个坏掉的输入框。
    qr.hidden = !status.qrData;
    if (status.qrData) {
      const img = el('img');
      img.alt = '微信扫码';
      img.src = status.qrData;
      qr.append(img);
    }
  }
  const contacts = await api('/api/wechat/contacts').catch(() => []);
  const list = $('contact-list');
  list.replaceChildren();
  if (!contacts.length) {
    empty(list, '还没有联系人出现。让 TA 给这个账号发一条消息。');
    return;
  }
  // 她只属于一个人：这里不是联系人列表，是一张关系卡——敲门中是等待，
  // 已绑定是名分。
  for (const contact of contacts) {
    const card = el(
      'div',
      undefined,
      'row contact-card' + (contact.approved ? ' contact-bound' : ''),
    );
    const head = el('div', undefined, 'row-title');
    const dot = el('span', undefined, 'contact-dot' + (contact.approved ? ' ok' : ''));
    const name = el('span', shortAddress(contact.address));
    name.title = contact.address;
    head.append(dot, name, el('span', contact.approved ? '已绑定' : '敲门中', 'tag'));
    card.append(head);
    card.append(
      el(
        'p',
        contact.approved
          ? '她只属于这一个人——对话、记忆与心事，都只与你进行。'
          : '有人来找她说话。批准后，她的世界就只有这一个人。',
        'contact-note',
      ),
    );
    if (!contact.approved) {
      const actions = el('div', undefined, 'actions');
      const approve = el('button', '允许使用', 'btn primary small');
      approve.type = 'button';
      approve.onclick = () =>
        perform(async () => {
          await api('/api/wechat/approve', { method: 'POST', body: { address: contact.address } });
          await refreshDrawers();
          show('已绑定。她会在十分钟内开口。');
        }, approve);
      actions.append(approve);
      card.append(actions);
    }
    list.append(card);
  }
}

$('wechat-login').onclick = () =>
  perform(async () => {
    stopLoginWatch();
    await api('/api/wechat/login', { method: 'POST' });
    show('二维码生成中，几秒后刷新这里。');
    // 扫码窗口 5 分钟：人走了或一直没扫就停轮询，别让观察者永远空转。
    // 递归 setTimeout + 令牌换代：单飞不重叠，登出/重登/401 立刻作废旧链。
    const started = Date.now();
    const token = loginWatchToken;
    const watch = async () => {
      if (token !== loginWatchToken || !authenticated) return;
      if (Date.now() - started > 5 * 60_000) return stopLoginWatch();
      const status = await api('/api/wechat/status').catch(() => null);
      if (token !== loginWatchToken || !authenticated) return;
      if (!status) return stopLoginWatch();
      if (status.status === '已连接') {
        stopLoginWatch();
        await refreshDrawers();
        show('她上线了。');
        return;
      }
      if (status.status?.includes('过期') || status.status?.includes('失败')) {
        await refreshDrawers();
        if (token === loginWatchToken) stopLoginWatch();
        return;
      }
      await refreshDrawers();
      if (token === loginWatchToken && authenticated) loginWatch = setTimeout(watch, 4000);
    };
    loginWatch = setTimeout(watch, 3000);
  });
$('wechat-logout').onclick = () =>
  perform(async () => {
    await api('/api/wechat/logout', { method: 'POST' });
    await refreshDrawers();
  });

// ---------- 启动与断线可见性 ----------

// 会话还活着就直接进面板：刷新/重开页面不该让人重输密码。
void (async () => {
  try {
    configCache = await api('/api/config');
    authenticated = true;
    fillPersonaForm.done = false;
    fillSystemForm.done = false;
    $('login').hidden = true;
    $('dashboard').hidden = false;
    selectTab(currentTab);
    startPolling();
  } catch {
    /* 未登录：停留登录页 */
  }
})();
