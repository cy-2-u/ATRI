import { $, api, el, empty, timeText, toast, confirmButton } from './js/core.js';

const drafts = new Map();
const nodes = new Map();
let refreshing = false;
const lightbox = $('lightbox');
const lightImage = lightbox.querySelector('img');
function closeLightbox() { lightbox.hidden = true; lightImage.removeAttribute('src'); }
lightbox.onclick = closeLightbox;
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeLightbox(); });
const who = (value) => value === 'her' ? '她' : '你';
function picture(src, alt) { const image = el('img'); image.src = src; image.alt = alt; image.loading = 'lazy'; image.onclick = () => { lightImage.src = src; lightbox.hidden = false; }; return image; }
function fillReactions(foot, note) {
  const signature = JSON.stringify([note.likes, note.comments]);
  if (foot.dataset.signature === signature) return;
  foot.dataset.signature = signature; foot.replaceChildren();
  if (note.likes.length) foot.append(el('span', `${note.likes.map(who).join('、')}赞过`, 'likes'));
  for (const comment of note.comments) foot.append(el('p', `${who(comment.from)}：${comment.text}`, 'comment'));
}
function buildNote(note) {
  const item = el('li', undefined, note.from); item.dataset.id = note.id;
  let hash = 0; for (const char of note.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  item.dataset.tone = ['a', 'b', 'c'][hash % 3]; item.style.setProperty('--tilt', `${((hash >> 4) % 21) / 10 - 1}deg`);
  if (note.text) item.append(note.text);
  if (note.image) item.append(picture(`/api/wall/images/${encodeURIComponent(note.image)}`, '朋友圈图片'));
  else if (note.imageExpired) item.append(el('span', '图片已过期，文字与互动保留', 'expired'));
  item.append(el('time', `${who(note.from)} · ${timeText(note.at)}`));
  const foot = el('div', undefined, 'reactions'); fillReactions(foot, note); item.append(foot);
  const actions = el('div', undefined, 'actions');
  const like = el('button', undefined, 'like'); like.type = 'button';
  like.onclick = async () => { like.disabled = true; try { await api(`/api/wall/${encodeURIComponent(note.id)}/like`, { method: 'POST', body: { on: !note.likes.includes('him') } }); await refresh(); } catch (error) { toast(error.message, true); } finally { like.disabled = false; } };
  const input = el('input'); input.type = 'text'; input.maxLength = 300;
  input.placeholder = '评论…';
  input.setAttribute('aria-label', '评论'); input.value = drafts.get(note.id) || '';
  input.oninput = () => drafts.set(note.id, input.value);
  input.onkeydown = (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); send.click(); } };
  const send = el('button', '发送', 'comment-send'); send.type = 'button';
  send.onclick = async () => { const text = input.value.trim(); if (!text) return; send.disabled = true; try { await api(`/api/wall/${encodeURIComponent(note.id)}/comment`, { method: 'POST', body: { text } }); drafts.delete(note.id); input.value = ''; await refresh(); } catch (error) { toast(error.message, true); } finally { send.disabled = false; } };
  actions.append(like, input, send); item.append(actions);
  return { item, foot, like };
}
function paintLike(button, note) { const liked = note.likes.includes('him'); button.textContent = liked ? '已赞' : '点赞'; button.classList.toggle('on', liked); button.setAttribute('aria-pressed', String(liked)); button.disabled = note.from === 'him'; button.title = note.from === 'him' ? '自己的便签不能点赞' : ''; }
function render(notes) {
  const list = $('notes');
  if (!notes.length) { nodes.clear(); empty(list, '还没有便签，写下第一张吧。'); return; }
  list.querySelector('.empty')?.remove();
  const desired = [];
  for (const note of notes) {
    const signature = JSON.stringify([note.text, note.image, note.imageExpired, note.at, note.from]);
    let entry = nodes.get(note.id);
    if (!entry || entry.signature !== signature) { const built = buildNote(note); entry?.item.replaceWith(built.item); entry = { ...built, signature }; nodes.set(note.id, entry); }
    else { fillReactions(entry.foot, note); }
    paintLike(entry.like, note); desired.push(entry.item);
  }
  for (const [id, entry] of nodes) if (!notes.some((note) => note.id === id)) { entry.item.remove(); nodes.delete(id); drafts.delete(id); }
  desired.forEach((item, index) => { if (list.children[index] !== item) list.insertBefore(item, list.children[index] || null); });
}
async function refresh() {
  if (document.hidden || refreshing) return;
  refreshing = true;
  try { const data = await api('/api/wall'); render(data.notes); }
  catch (error) { if (!$('notes').children.length) empty($('notes'), error.message); }
  finally { refreshing = false; }
}
let authenticated = false;
window.addEventListener('atri:unauthorized', () => {
  authenticated = false;
  closeLightbox();
  $('wall-login').hidden = false;
  $('wall-content').hidden = true;
  toast('登录已过期，请重新登录。', true);
});
async function boot() {
  try {
    const session = await api('/api/session');
    authenticated = Boolean(session.authenticated);
  } catch { authenticated = false; }
  $('wall-login').hidden = authenticated;
  $('wall-content').hidden = !authenticated;
  if (authenticated) { await refresh(); await refreshWorks().catch((error) => toast(error.message, true)); }
}
$('wall-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/login', { method: 'POST', body: { password: $('wall-password').value } });
    $('wall-password').value = '';
    await boot();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
async function refreshWorks() {
  const query = $('work-query').value.trim();
  const data = await api(`/api/works${query ? `?q=${encodeURIComponent(query)}` : ''}`);
  const list = $('works'); list.replaceChildren();
  if (!data.artworks.length) return empty(list, query ? '没有找到匹配的作品。' : '她还没有留下画作。');
  for (const work of data.artworks) {
    const item = el('li', undefined, 'her');
    item.append(work.title, picture(`/api/works/${encodeURIComponent(work.id)}`, work.title), el('time', timeText(work.createdAt)));
    const actions = el('div', undefined, 'actions');
    actions.append(confirmButton('删除作品', '确认删除？', async () => { await api(`/api/works/${encodeURIComponent(work.id)}`, { method: 'DELETE' }); await refreshWorks(); }));
    item.append(actions);
    list.append(item);
  }
}
$('post').onsubmit = async (event) => {
  event.preventDefault(); const button = event.currentTarget.querySelector('button[type="submit"]'); const file = $('image-file').files[0];
  if (file?.size > 5 * 1024 * 1024) return toast('图片不能超过 5 MB。', true);
  if (!$('text').value.trim() && !file) return toast('写点文字或选一张图片再发布。', true);
  button.disabled = true;
  try {
    let base64;
    if (file) base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file); });
    await api('/api/wall', { method: 'POST', body: { text: $('text').value, ...(base64 ? { base64 } : {}) } });
    $('text').value = ''; $('image-file').value = ''; await refresh();
  } catch (error) { toast(error.message, true); } finally { button.disabled = false; }
};
$('work-search').onsubmit = (event) => { event.preventDefault(); void refreshWorks().catch((error) => toast(error.message, true)); };
void boot();
setInterval(() => { if (authenticated) void refresh(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && authenticated) void refresh(); });
