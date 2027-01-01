import { $, el, api, toast, confirmButton } from './core.js';

let refreshState = async () => {};
export async function refreshStickers() {
  const { stickers } = await api('/api/stickers');
  const grid = $('sticker-grid');
  grid.replaceChildren();
  const enabled = stickers.filter((item) => !item.disabled).length;
  if ($('sticker-count')) $('sticker-count').textContent = `已启用 ${enabled} / ${stickers.length}`;
  if (!stickers.length) return grid.append(el('p', '还没有可用表情。', 'empty'));
  for (const sticker of stickers) {
    const card = el('article', undefined, `sticker-card${sticker.disabled ? ' disabled' : ''}`);
    const image = el('img'); image.src = `/api/stickers/${encodeURIComponent(sticker.slug)}/image`; image.alt = sticker.description; image.loading = 'lazy';
    card.append(image, el('strong', sticker.code), el('p', sticker.description, 'hint'));
    const actions = el('div', undefined, 'sticker-actions');
    const toggle = el('button', sticker.disabled ? '启用' : '停用', 'btn ghost small'); toggle.type = 'button';
    toggle.onclick = async () => { toggle.disabled = true; try { await api(`/api/stickers/${encodeURIComponent(sticker.slug)}/${sticker.disabled ? 'enable' : 'disable'}`, { method: 'POST', body: {} }); await refreshStickers(); await refreshState(); } catch (error) { toast(error.message, true); } finally { toggle.disabled = false; } };
    actions.append(toggle);
    if (sticker.custom) actions.append(confirmButton('删除', '确认删除？', async () => { await api(`/api/stickers/${encodeURIComponent(sticker.slug)}`, { method: 'DELETE' }); await refreshStickers(); await refreshState(); }));
    card.append(actions);
    grid.append(card);
  }
}
export function bindStickers(onChanged = async () => {}) {
  refreshState = onChanged;
  $('add-sticker').onclick = async () => {
    const file = $('sticker-file').files[0];
    if (!file) return toast('先选择一张图片。', true);
    if (file.size > 3 * 1024 * 1024) return toast('图片不能超过 3 MB。', true);
    const button = $('add-sticker'); button.disabled = true;
    try {
      const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('图片读取失败')); reader.readAsDataURL(file); });
      const result = await api('/api/stickers', { method: 'POST', body: { slug: $('sticker-slug').value.trim(), description: $('sticker-desc').value.trim(), tags: $('sticker-tags').value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean), base64 } });
      toast(result.duplicate ? '图片已存在，沿用原表情。' : `表情 ${result.code} 已加入。`);
      for (const id of ['sticker-slug', 'sticker-desc', 'sticker-tags', 'sticker-file']) $(id).value = '';
      await refreshStickers(); await refreshState();
    } catch (error) { toast(error.message, true); } finally { button.disabled = false; }
  };
}
