export const $ = (id) => document.getElementById(id);
export const enc = encodeURIComponent;

export function el(tag, text, className) {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = String(text);
  if (className) n.className = className;
  return n;
}

export function empty(node, msg) {
  node.replaceChildren(el('p', msg, 'empty'));
}

let toastTimer = 0;
export function toast(msg, isError = false) {
  const box = $('notice');
  if (!box) return;
  box.textContent = msg;
  box.classList.toggle('error', Boolean(isError));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(
    () => {
      box.hidden = true;
    },
    isError ? 9000 : 4500,
  );
}

export async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && path !== '/api/login') {
    window.dispatchEvent(new CustomEvent('atri:unauthorized'));
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 120) };
  }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/** 应用内自定义弹窗（不弹浏览器默认 prompt/confirm，返回 Promise） */
function openModal(build) {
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
      mask.remove();
      resolve(value);
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        close(null);
      }
    };
    mask.addEventListener('click', (ev) => {
      if (ev.target === mask) close(null);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    const focusEl = build(card, close);
    (focusEl || card.querySelector('button'))?.focus();
  });
}

export function uiConfirm(
  message,
  { okLabel = '确定', cancelLabel = '取消', title = '确认一下' } = {},
) {
  return openModal((card, close) => {
    const h = el('h3', title, 'modal-title');
    const p = el('p', message, 'hint');
    p.style.margin = '0';
    p.style.whiteSpace = 'pre-wrap';
    const actions = el('div', undefined, 'modal-actions');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    const cancel = el('button', cancelLabel, 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => close(null);
    const ok = el('button', okLabel, 'btn primary');
    ok.type = 'button';
    ok.onclick = () => close(true);
    actions.append(cancel, ok);
    card.append(h, p, actions);
    return ok;
  }).then((v) => v === true);
}

export function uiPrompt(message, { defaultValue = '', title = '请输入', placeholder = '' } = {}) {
  return openModal((card, close) => {
    const h = el('h3', title, 'modal-title');
    const p = el('p', message, 'hint');
    p.style.margin = '0';
    const input = el('input', undefined, 'modal-input');
    input.type = 'text';
    input.value = defaultValue || '';
    input.placeholder = placeholder;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        close(input.value.trim() || null);
      }
    };
    const actions = el('div', undefined, 'modal-actions');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    const cancel = el('button', '取消', 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => close(null);
    const ok = el('button', '确定', 'btn primary');
    ok.type = 'button';
    ok.onclick = () => close(input.value.trim() || null);
    actions.append(cancel, ok);
    card.append(h, p, input, actions);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
    return input;
  });
}

export function uiPickModel(models, current = '') {
  return openModal((card, close) => {
    card.classList.add('model-pick-card');
    const h = el('h3', `选择模型（共 ${models.length} 个）`, 'modal-title');
    const input = el('input', undefined, 'modal-input');
    input.type = 'text';
    input.placeholder = current ? `当前：${current}（输入关键词筛选）` : '搜索或输入模型名称…';
    input.value = '';
    const list = el('div', undefined, 'model-pick-list');
    const render = () => {
      const q = input.value.trim().toLowerCase();
      const hits = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
      list.replaceChildren();
      if (!hits.length) {
        list.append(
          el('p', '没有匹配的模型，可直接把输入框里的名字作为模型名。', 'hint model-pick-empty'),
        );
        return;
      }
      for (const m of hits.slice(0, 200)) {
        const item = el('button', m, 'model-pick-item' + (m === current ? ' selected' : ''));
        item.type = 'button';
        item.title = m;
        item.onclick = () => close(m);
        list.append(item);
      }
      if (hits.length > 200)
        list.append(
          el('p', `其余 ${hits.length - 200} 个结果请用搜索缩小范围`, 'hint model-pick-empty'),
        );
    };
    input.oninput = render;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const typed = input.value.trim();
        const first = list.querySelector('.model-pick-item');
        if (typed && models.includes(typed)) close(typed);
        else if (first) close(first.textContent);
        else if (typed) close(typed);
      }
    };
    render();
    const actions = el('div', undefined, 'modal-actions');
    actions.style.display = 'flex';
    actions.style.justifyContent = 'space-between';
    actions.style.gap = '8px';
    const hint = el('span', '点击列表直接选用；也可输入自定义名称', 'hint');
    hint.style.fontSize = '12px';
    const btns = el('div', undefined, 'actions');
    btns.style.display = 'flex';
    btns.style.gap = '8px';
    const cancel = el('button', '取消', 'btn ghost');
    cancel.type = 'button';
    cancel.onclick = () => close(null);
    const ok = el('button', '用输入的名称', 'btn primary');
    ok.type = 'button';
    ok.onclick = () => {
      const v = input.value.trim();
      if (v) close(v);
      else close(list.querySelector('.model-pick-item')?.textContent || current || null);
    };
    btns.append(cancel, ok);
    actions.append(hint, btns);
    card.append(h, input, list, actions);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
    return input;
  });
}

export function timeText(at) {
  if (!at) return '';
  return new Date(at).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function confirmButton(label, confirmLabel, action) {
  const btn = el('button', label, 'btn ghost small');
  btn.type = 'button';
  let armed = false;
  let timer = 0;
  btn.onclick = async () => {
    if (!armed) {
      armed = true;
      btn.textContent = confirmLabel;
      timer = setTimeout(() => {
        armed = false;
        btn.textContent = label;
      }, 3500);
      return;
    }
    clearTimeout(timer);
    armed = false;
    btn.textContent = label;
    try {
      await action();
    } catch (e) {
      toast(e.message || String(e), true);
    }
  };
  return btn;
}

/** 与原版视觉一致的自定义下拉 */
export function createDropdown(hostId, options, onchange) {
  const host = $(hostId);
  if (!host)
    return {
      get value() {
        return '';
      },
      set() {},
    };
  const dd = el('div', undefined, 'dropdown');
  const toggle = el('button', undefined, 'dropdown-toggle');
  toggle.type = 'button';
  const label = el('span', '', 'dropdown-label');
  const caret = el('span', undefined, 'dropdown-caret');
  toggle.append(label, caret);
  const menu = el('div', undefined, 'dropdown-menu');
  menu.hidden = true;
  dd.append(toggle, menu);
  host.replaceChildren(dd);
  let value = options[0]?.value ?? '';

  const set = (v) => {
    value = v;
    const opt = options.find((o) => o.value === v);
    label.textContent = opt ? opt.label : v;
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
      dd.classList.remove('open');
      if (changed) {
        onchange?.(opt.value);
        if (host.closest('#view-system'))
          window.dispatchEvent(new CustomEvent('atri:sys-dirty', { detail: { id: hostId } }));
      }
    };
    menu.append(btn);
  }
  toggle.onclick = (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    dd.classList.toggle('open', !menu.hidden);
  };
  document.addEventListener('click', () => {
    menu.hidden = true;
    dd.classList.remove('open');
  });
  set(value);
  return {
    get value() {
      return value;
    },
    set,
  };
}

export const MOOD_LABELS = {
  pout: '在赌气',
  angry: '有点生气',
  hurt: '有点委屈',
  jealous: '有点吃醋',
  shy: '害羞嘴硬',
  happy: '心情很好',
  excited: '很兴奋',
  down: '有点低落',
};
