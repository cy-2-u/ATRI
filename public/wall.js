/* 朋友圈 · 拉取渲染、点赞评论与提交；4 秒轮询跟控制台同一节奏。
 * 图片点击走页内灯箱（不跳新标签），灯箱里长按即可保存。
 * 未登录时页面只有一把登录框：登录成功后刷新即见。 */

const list = document.getElementById('notes');
const form = document.getElementById('post'); // 只有登录后才有：能看的人就能发
const signedIn = Boolean(form);
const box = form?.querySelector('#text');
const button = form?.querySelector('button');
const signin = document.getElementById('signin');
// 灯箱只有登录后才有：未登录的页面连便签列表都不渲染。
const lightbox = signedIn ? document.getElementById('lightbox') : null;
const lightImg = lightbox?.querySelector('img');

// 时间按她和他的时区显示（服务端写入 body data-tz），不是浏览器本地。
const tz = document.body.dataset.tz || 'Asia/Shanghai';
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: tz,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const hmFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: tz,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const mdFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: tz, month: 'long', day: 'numeric' });
const timeText = (at) => {
  const date = new Date(at);
  const hm = hmFmt.format(date);
  return dayFmt.format(date) === dayFmt.format(new Date())
    ? `今天 ${hm}`
    : `${mdFmt.format(date)} ${hm}`;
};
const who = (from) => (from === 'her' ? '她' : '他');

const closeLightbox = () => {
  lightbox.hidden = true;
  // 置空字符串会让 src 解析回文档 URL：浏览器拿 HTML 当图片解码报错。
  lightImg.removeAttribute('src');
};
if (lightbox) {
  lightbox.addEventListener('click', closeLightbox);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !lightbox.hidden) closeLightbox();
  });
}

// 轮询重画墙：输入框里打着字的评论不能被冲掉——按便签 id 存草稿并复用输入框，
// 点赞/评论只更新反应区，不重建整张便签（焦点与输入法候选都保得住）。
const drafts = new Map();
const draftOf = (note) => drafts.get(note.id) ?? '';

async function act(url, payload) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      if (res.status === 401) {
        location.reload();
        return undefined;
      }
      const body = await res.json().catch(() => ({}));
      alert(body.error ?? '没成功，稍后再试');
      return undefined;
    }
    return await res.json();
  } catch {
    alert('网络断了，这次没发出去，稍后再试一下');
    return undefined;
  }
}

function fillReactions(foot, note) {
  const sig = JSON.stringify([note.likes ?? [], note.comments ?? []]);
  if (foot.dataset.sig === sig) return;
  foot.dataset.sig = sig;
  foot.replaceChildren();
  if (note.likes?.length) {
    const likes = document.createElement('span');
    likes.className = 'likes';
    likes.textContent = `${note.likes.map(who).join('、')} 赞过`;
    foot.append(likes);
  }
  for (const item of note.comments ?? []) {
    const row = document.createElement('p');
    row.className = 'comment';
    row.textContent = `${who(item.from)}：${item.text}`;
    foot.append(row);
  }
}

function makeActions(note) {
  const bar = document.createElement('div');
  bar.className = 'actions';
  const like = document.createElement('button');
  like.type = 'button';
  like.className = 'like';
  like.onclick = async () => {
    like.disabled = true;
    try {
      const fresh = await act(`/api/wall/${encodeURIComponent(note.id)}/like`, {
        on: like.dataset.liked !== '1',
      });
      if (fresh) await refresh();
    } finally {
      like.disabled = false;
    }
  };
  const input = document.createElement('input');
  input.maxLength = 300;
  input.placeholder = '评论一句…';
  input.setAttribute('aria-label', '评论');
  input.value = draftOf(note);
  input.oninput = () => drafts.set(note.id, input.value);
  const send = document.createElement('button');
  send.type = 'button';
  send.textContent = '回';
  send.onclick = async () => {
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    try {
      if (await act(`/api/wall/${encodeURIComponent(note.id)}/comment`, { text })) {
        drafts.delete(note.id);
        await refresh();
      }
    } finally {
      send.disabled = false;
    }
  };
  bar.append(like, input, send);
  return { bar, like, input };
}

function paintLike(like, note) {
  const liked = Boolean(note.likes?.includes('him'));
  like.dataset.liked = liked ? '1' : '0';
  like.classList.toggle('on', liked);
  like.setAttribute('aria-pressed', String(liked));
  like.textContent = liked ? '♥ 已赞' : '♡ 赞';
}

/** 便签的静态骨架（正文、图、时间、反应区、操作条）。同一张便签只在
 *  文字/图片/作者/时间变化时重建（正常不会），反应区与点赞状态原地更新。 */
function buildNote(note) {
  const item = document.createElement('li');
  item.className = note.from;
  item.dataset.id = note.id;
  // 便签的性格来自 id：底色三选一、歪斜 ±1.5°——确定性派生，刷新不变。
  let hash = 0;
  for (const ch of note.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  item.dataset.tone = ['a', 'b', 'c'][hash % 3];
  item.style.setProperty('--tilt', `${((hash >> 4) % 31) / 10 - 1.5}deg`);
  if (note.text) item.append(note.text);
  if (note.image) {
    const img = document.createElement('img');
    // 小时级缓存戳：URL 稳定（轮询不重下），但服务器端原位换图后最多一小时
    // 必换新 URL——绕开一切陈旧缓存层，包括 no-cache 管不住的极端环境。
    const hour = Math.floor(Date.now() / 3_600_000);
    img.src = `/api/wall/images/${encodeURIComponent(note.image)}?v=${hour}`;
    img.alt = '朋友圈里的图片';
    // 不用 loading="lazy"：懒加载帧在滚动进入视口时才开始解码，动画图
    // 会出现"先冻结后补播"的观感，且与灯箱预加载逻辑互相打架。
    img.onclick = () => {
      lightImg.src = img.src;
      lightbox.hidden = false;
    };
    item.append(img);
    const saveHint = document.createElement('span');
    saveHint.className = 'save-hint';
    saveHint.textContent = '点开可存图';
    item.append(saveHint);
  } else if (note.imageExpired) {
    // 图库满了会清掉最老的图：便签还在，图标成过期（原图她的工作目录里还有）。
    const gone = document.createElement('span');
    gone.className = 'save-hint expired';
    gone.textContent = '图片已过期';
    item.append(gone);
  }
  const time = document.createElement('time');
  time.textContent = `${who(note.from)} · ${timeText(note.at)}`;
  item.append(time);
  const foot = document.createElement('div');
  foot.className = 'reactions';
  fillReactions(foot, note);
  item.append(foot);
  let like;
  if (signedIn) {
    const action = makeActions(note);
    like = action.like;
    paintLike(like, note);
    item.append(action.bar);
  }
  return { item, foot, like };
}

const nodes = new Map(); // note.id → { el, sig, foot, like }

function render(notes) {
  const ordered = [...notes].reverse();
  const emptyNode = list.querySelector('.empty');
  if (!ordered.length) {
    for (const entry of nodes.values()) entry.el.remove();
    nodes.clear();
    if (!emptyNode) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '还没有人发过，发第一条吧。';
      list.append(empty);
    }
    return;
  }
  if (emptyNode) emptyNode.remove();
  const ids = new Set(ordered.map((note) => note.id));
  for (const [id, entry] of nodes)
    if (!ids.has(id)) {
      entry.el.remove();
      nodes.delete(id);
    }
  const desired = [];
  for (const note of ordered) {
    const sig = JSON.stringify([
      note.text,
      note.image,
      Boolean(note.imageExpired),
      note.at,
      note.from,
    ]);
    let entry = nodes.get(note.id);
    if (!entry || entry.sig !== sig) {
      const built = buildNote(note);
      if (entry) entry.el.replaceWith(built.item);
      entry = { el: built.item, sig, foot: built.foot, like: built.like };
      nodes.set(note.id, entry);
    } else {
      fillReactions(entry.foot, note);
      if (entry.like) paintLike(entry.like, note);
    }
    desired.push(entry.el);
  }
  // 按新到旧重排；已在位的不动（不打断焦点/滚动）。
  desired.forEach((item, index) => {
    const current = list.children[index];
    if (current !== item) list.insertBefore(item, current ?? null);
  });
}

let refreshing = false;
async function refresh() {
  if (document.hidden || refreshing) return;
  refreshing = true;
  try {
    const res = await fetch('/api/wall');
    if (res.status === 401) {
      location.reload(); // 会话过期：回登录框
      return;
    }
    if (res.ok) render(await res.json());
  } catch {
    /* 网络抖动，下一轮再拉 */
  } finally {
    refreshing = false;
  }
}

if (form)
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = box.value.trim();
    if (!text) return;
    button.disabled = true;
    try {
      if (await act('/api/wall', { text })) {
        box.value = '';
        await refresh();
      }
    } finally {
      button.disabled = false;
    }
  });

if (signin)
  signin.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = signin.querySelector('#signin-error');
    const submit = signin.querySelector('button');
    submit.disabled = true;
    error.hidden = true;
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: signin.querySelector('#password').value }),
      });
      if (res.ok) location.reload();
      else {
        error.textContent = (await res.json().catch(() => ({}))).error ?? '没登上，稍后再试';
        error.hidden = false;
      }
    } finally {
      submit.disabled = false;
    }
  });

if (signedIn) {
  refresh();
  setInterval(refresh, 4000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
}
