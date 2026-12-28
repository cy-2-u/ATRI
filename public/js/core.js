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
