export const $ = (id) => document.getElementById(id);
export const enc = encodeURIComponent;

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

export function empty(node, message) {
  node.replaceChildren(el('p', message, 'empty'));
}

let toastTimer = 0;
export function toast(message, isError = false) {
  const box = $('notice');
  box.textContent = message;
  box.classList.toggle('error', Boolean(isError));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, isError ? 9000 : 4500);
}

export async function api(path, options = {}) {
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
  if (response.status === 401 && path !== '/api/login') window.dispatchEvent(new CustomEvent('atri:unauthorized'));
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export function uiConfirm(message, { okLabel = '确定', cancelLabel = '取消', title = '请确认' } = {}) {
  return openModal((card, close) => {
    const body = el('p', message, 'hint');
    body.style.whiteSpace = 'pre-wrap';
    const actions = el('div', undefined, 'modal-actions');
    const cancel = el('button', cancelLabel, 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => close(null);
    const ok = el('button', okLabel, 'btn primary');
    ok.type = 'button';
    ok.onclick = () => close(true);
    actions.append(cancel, ok);
    card.append(el('h3', title, 'modal-title'), body, actions);
    return ok;
  }).then((value) => value === true);
}

export function uiPrompt(message, { defaultValue = '', title = '请输入', placeholder = '' } = {}) {
  return openModal((card, close) => {
    const input = el('input', undefined, 'modal-input');
    input.type = 'text';
    input.value = defaultValue;
    input.placeholder = placeholder;
    input.onkeydown = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); close(input.value.trim() || null); }
    };
    const actions = el('div', undefined, 'modal-actions');
    const cancel = el('button', '取消', 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => close(null);
    const ok = el('button', '确定', 'btn primary');
    ok.type = 'button';
    ok.onclick = () => close(input.value.trim() || null);
    actions.append(cancel, ok);
    card.append(el('h3', title, 'modal-title'), el('p', message, 'hint'), input, actions);
    setTimeout(() => input.focus(), 0);
    return input;
  });
}

let closeActiveModal = null;
export function closeOpenModal() { closeActiveModal?.(); }

function openModal(build) {
  document.querySelectorAll('.modal-mask').forEach((mask) => mask.remove());
  return new Promise((resolve) => {
    const mask = el('div', undefined, 'modal-mask');
    const card = el('div', undefined, 'modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    mask.append(card);
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      if (closeActiveModal === closeSelf) closeActiveModal = null;
      mask.remove();
      resolve(value);
    };
    const closeSelf = () => close(null);
    closeActiveModal = closeSelf;
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close(null); }
    };
    mask.addEventListener('click', (event) => { if (event.target === mask) close(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    (build(card, close) || card.querySelector('button'))?.focus();
  });
}

export function confirmButton(label, confirmLabel, action) {
  const button = el('button', label, 'btn ghost small');
  button.type = 'button';
  let armed = false;
  let timer = 0;
  button.onclick = async () => {
    if (!armed) {
      armed = true;
      button.classList.add('armed');
      button.textContent = confirmLabel;
      timer = setTimeout(() => { armed = false; button.classList.remove('armed'); button.textContent = label; }, 3500);
      return;
    }
    clearTimeout(timer);
    armed = false;
    button.classList.remove('armed');
    button.textContent = label;
    button.disabled = true;
    try { await action(); } catch (error) { toast(error.message, true); } finally { button.disabled = false; }
  };
  return button;
}

export function timeText(at) {
  if (!at) return '';
  return new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

export const MOOD_LABELS = {
  calm: '平静', joy: '心情很好', curious: '好奇', tender: '柔软', lonely: '想念',
  sad: '有点低落', angry: '有点生气', anxious: '不安', tired: '累了',
};

export function formatTokens(value) {
  return new Intl.NumberFormat('zh-CN').format(Number(value) || 0);
}

export function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
