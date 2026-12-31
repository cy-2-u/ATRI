import { api, confirmButton, timeText } from './js/core.js';

const list = document.getElementById('notes');
const lightbox = document.getElementById('lightbox');
const image = lightbox.querySelector('img');
lightbox.addEventListener('click', () => { lightbox.hidden = true; image.removeAttribute('src'); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { lightbox.hidden = true; image.removeAttribute('src'); } });

async function refresh() {
  if (document.hidden) return;
  try {
    const query = document.getElementById('work-query').value.trim();
    const state = query ? await api(`/api/works?q=${encodeURIComponent(query)}`) : await api('/api/state');
    list.replaceChildren();
    if (!state.artworks.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '她还没有留下画作。';
      list.append(empty);
      return;
    }
    for (const artwork of state.artworks) {
      let hash = 0;
      for (const char of artwork.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
      const item = document.createElement('li');
      item.className = 'her';
      item.dataset.tone = ['a', 'b', 'c'][hash % 3];
      item.style.setProperty('--tilt', `${((hash >> 4) % 31) / 10 - 1.5}deg`);
      item.append(artwork.title);
      const picture = document.createElement('img');
      picture.src = `/api/works/${encodeURIComponent(artwork.id)}`;
      picture.alt = artwork.title;
      picture.loading = 'lazy';
      picture.onclick = () => { image.src = picture.src; lightbox.hidden = false; };
      item.append(picture);
      const hint = document.createElement('span');
      hint.className = 'save-hint';
      hint.textContent = '点开可看原图';
      const time = document.createElement('time');
      time.textContent = timeText(artwork.createdAt);
      item.append(hint, time);
      item.append(confirmButton('删除作品', '确认永久删除这幅画和对应文件？', async () => {
        await api(`/api/works/${encodeURIComponent(artwork.id)}`, { method: 'DELETE' });
        await refresh();
      }));
      list.append(item);
    }
  } catch {
    list.replaceChildren();
    const item = document.createElement('li');
    item.className = 'empty';
    item.textContent = '作品墙暂时没能打开，请重新登录后再试。';
    list.append(item);
  }
}

document.getElementById('work-search').addEventListener('submit', (event) => { event.preventDefault(); void refresh(); });
void refresh();
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
