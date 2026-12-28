import { $, el, enc, api, empty, toast, confirmButton } from './core.js';

let sig = '';
export async function refreshStickers(force = false) {
  const list = await api('/api/stickers').catch(() => []);
  const s = JSON.stringify(list.map((x) => [x.slug, x.code, x.disabled, x.description]));
  if (!force && s === sig) return;
  sig = s;
  const grid = $('sticker-grid');
  if (!grid) return;
  grid.replaceChildren();
  if (!list.length) return empty(grid, '目录为空。');
  for (const st of list) {
    const card = el('div', undefined, 'sticker-card' + (st.disabled ? ' disabled' : ''));
    const img = el('img', undefined, 'sticker-img');
    img.src = `/assets/stickers/${enc(st.file)}`;
    img.alt = st.description;
    img.loading = 'lazy';
    card.append(img, el('p', `代号「${st.code || st.slug}」：${st.description}`, 'sticker-desc'));
    const actions = el('div', undefined, 'actions');
    const toggle = el('button', st.disabled ? '启用' : '停用', 'btn ghost small');
    toggle.type = 'button';
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        await api(`/api/stickers/${enc(st.slug)}/${st.disabled ? 'enable' : 'disable'}`, {
          method: 'POST',
        });
        await refreshStickers(true);
      } catch (e) {
        toast(e.message, true);
      } finally {
        toggle.disabled = false;
      }
    };
    actions.append(toggle);
    if (st.file.startsWith('custom/')) {
      actions.append(
        confirmButton('删除', '确认删除？', async () => {
          await api(`/api/stickers/${enc(st.slug)}`, { method: 'DELETE' });
          refreshStickers(true);
        }),
      );
    }
    card.append(actions);
    grid.append(card);
  }
}

export function bindStickers(refreshAll) {
  $('add-sticker')?.addEventListener('click', async () => {
    const file = $('sticker-file').files?.[0];
    if (!file) return toast('先选一张图片', true);
    if (file.size > 3 * 1024 * 1024) return toast('图片不能超过 3MB', true);
    const base64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    const addBtn = $('add-sticker');
    if (addBtn) addBtn.disabled = true;
    try {
      await api('/api/stickers', {
        method: 'POST',
        body: {
          slug: $('sticker-slug').value.trim(),
          description: $('sticker-desc').value.trim(),
          tags: $('sticker-tags')
            .value.split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean),
          base64,
        },
      });
      $('sticker-slug').value = '';
      $('sticker-desc').value = '';
      $('sticker-tags').value = '';
      $('sticker-file').value = '';
      toast('表情已上传');
      refreshStickers(true);
      refreshAll?.();
    } catch (e) {
      toast(e.message, true);
    } finally {
      if (addBtn) addBtn.disabled = false;
    }
  });
}
