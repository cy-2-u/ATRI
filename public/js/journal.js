import { $, el, api, empty, timeText } from './core.js';

let sub = 'diary';
const cache = new Map();
const inflight = new Map();

export function currentSub() {
  return sub;
}

export function setJournalSub(next) {
  if (sub === next) return;
  sub = next;
  for (const b of document.querySelectorAll('[data-journal]')) {
    const on = b.dataset.journal === sub;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  refreshJournal(false);
}

function fetchJson(key, url) {
  if (inflight.has(key)) return inflight.get(key);
  const p = api(url)
    .then((data) => {
      cache.set(key, data);
      inflight.delete(key);
      return data;
    })
    .catch((e) => {
      inflight.delete(key);
      throw e;
    });
  inflight.set(key, p);
  return p;
}

async function loadJson(key, url, force = false) {
  const cached = cache.get(key);
  // SWR：有缓存先秒显，但永远后台拉新数据（force 或轮询都不再吃永久旧缓存）
  if (cached !== undefined) {
    const p = fetchJson(key, url).catch(() => cached);
    return force ? p : cached;
  }
  return fetchJson(key, url);
}

export async function refreshJournal(force = false) {
  const box = $('journal-list');
  if (!box) return;
  const activeSub = sub;
  try {
    if (sub === 'diary') {
      const had = cache.has('diary');
      const list = await loadJson('diary', '/api/events?kinds=diary&limit=200', force);
      if (sub === activeSub) renderDiary(list);
      if (had && sub === activeSub) {
        fetchJson('diary', '/api/events?kinds=diary&limit=200')
          .then((fresh) => {
            if (sub === activeSub) renderDiary(fresh);
          })
          .catch(() => undefined);
      }
    } else if (sub === 'memories') {
      const had = cache.has('memories');
      const list = await loadJson('memories', '/api/memories', force);
      if (sub === activeSub) renderMemories(list);
      if (had && sub === activeSub) {
        fetchJson('memories', '/api/memories')
          .then((fresh) => {
            if (sub === activeSub) renderMemories(fresh);
          })
          .catch(() => undefined);
      }
    } else if (sub === 'thoughts') {
      const had = cache.has('thoughts');
      const list = await loadJson('thoughts', '/api/worries', force);
      if (sub === activeSub) renderThoughts(list);
      if (had && sub === activeSub) {
        fetchJson('thoughts', '/api/worries')
          .then((fresh) => {
            if (sub === activeSub) renderThoughts(fresh);
          })
          .catch(() => undefined);
      }
    } else {
      const urls = [
        ['events', '/api/events?kinds=muse,social&limit=400'],
        ['ledger', '/api/footprint'],
        ['calls', '/api/llm-calls?limit=40'],
      ];
      const hasCache = cache.has('events');
      const results = await Promise.all(
        urls.map(([k, u]) => loadJson(k, u, force).catch(() => cache.get(k))),
      );
      if (sub === activeSub)
        renderFootsteps(results[0] || [], results[2]?.calls || [], results[1] || []);
      if (hasCache && sub === activeSub) {
        Promise.all(urls.map(([k, u]) => fetchJson(k, u).catch(() => cache.get(k)))).then(
          ([evs, ledger, calls]) => {
            if (sub === activeSub) renderFootsteps(evs || [], calls?.calls || [], ledger || []);
          },
        );
      }
    }
  } catch (e) {
    if (sub === activeSub && !cache.size) empty(box, `读取失败：${e.message}`);
  }
}

function parseObj(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return { content: raw };
  }
}

function renderDiary(rows) {
  const box = $('journal-list');
  box.replaceChildren();
  if (!rows.length) return empty(box, '她还没有写日记。凌晨三点过后，她会记下这一天。');
  for (const r of [...rows].reverse()) {
    const p = parseObj(r.content);
    const card = el('article', undefined, 'entry');
    card.append(el('div', p.content || p.text || r.content, 'entry-body'));
    card.append(
      el(
        'div',
        `${timeText(r.created_at)}${typeof p.emotion === 'number' ? ` · 情绪色彩 ${p.emotion >= 0 ? '+' : ''}${p.emotion.toFixed(2)}` : ''}`,
        'entry-time',
      ),
    );
    box.append(card);
  }
}

function renderMemories(list) {
  const box = $('journal-list');
  box.replaceChildren();
  const active = list.filter((m) => m.status === 'active');
  if (!active.length) return empty(box, '还没有长期记忆。');
  // 按形成时间从新到旧：最近记住的在最上面
  const sorted = [...active].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const m of sorted) {
    const card = el('article', undefined, 'entry');
    const tag = m.kind === 'identity' ? '自我认识' : m.kind === 'stated' ? '他的原话' : '她的印象';
    card.append(el('div', `${m.gist || m.content}`, 'row-title'));
    card.append(el('div', m.content, 'entry-body'));
    card.append(
      el(
        'div',
        `${tag} · 重要度 ${(m.importance * 100) | 0}% · 清晰度 ${(m.detail * 100) | 0}% · ${timeText(m.createdAt)}`,
        'entry-time',
      ),
    );
    box.append(card);
  }
}

function renderThoughts(list) {
  const box = $('journal-list');
  box.replaceChildren();
  if (!list.length) return empty(box, '这会儿心里没挂着未了的心事。');
  // 有约定时间的按约定先后排，未设时刻的按记录时间从新到旧
  const sorted = [...list].sort((a, b) => {
    if (a.dueAt && b.dueAt) return a.dueAt - b.dueAt;
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return (b.at || 0) - (a.at || 0);
  });
  for (const w of sorted) {
    const card = el('article', undefined, 'entry');
    const tags = [
      w.unsaid ? '没说出口' : '',
      w.recurring ? { day: '每天', week: '每周', month: '每月', year: '每年' }[w.recurring] : '',
    ].filter(Boolean);
    card.append(el('div', w.content, 'entry-body'));
    card.append(
      el(
        'div',
        `${tags.join(' · ')}${tags.length ? ' · ' : ''}${w.dueAt ? `约定时间 ${timeText(w.dueAt)}` : '未设具体时刻'}`,
        'entry-time',
      ),
    );
    box.append(card);
  }
}

function renderFootsteps(events, calls, ledger = []) {
  const box = $('journal-list');
  box.replaceChildren();
  const makeSection = (title, desc) => {
    const panel = el('section', undefined, 'journal-panel');
    const head = el('div', undefined, 'journal-panel-head');
    head.append(el('h3', title), el('p', desc, 'hint'));
    panel.append(head);
    return panel;
  };

  const toolPanel = makeSection(
    `她最近做的事（${ledger.length}）`,
    '真实执行过的工具动作（取色、画画、写日记、查资料、记住事情等）。',
  );
  if (!ledger.length) toolPanel.append(el('p', '最近还没有用工具做过事。', 'hint'));
  for (const t of ledger.slice(0, 25)) {
    const row = el('article', undefined, 'entry');
    row.append(
      el(
        'div',
        `${t.ok ? '✓' : '✗'} ${t.label || t.name}${t.summary ? ` · ${t.summary}` : ''}`.slice(
          0,
          260,
        ),
        'entry-body',
      ),
      el('div', `${t.ok ? '做成了' : '没做成'} · ${timeText(t.at)}`, 'entry-time'),
    );
    toolPanel.append(row);
  }
  box.append(toolPanel);

  const callPanel = makeSection(
    `最近的模型调用（${calls.length}）`,
    '每一次思考、工具往返和截断扩容都会记在这里。',
  );
  if (!calls.length) callPanel.append(el('p', '最近还没有模型调用。', 'hint'));
  for (const c of calls.slice(0, 20)) {
    const row = el('article', undefined, 'entry');
    row.append(
      el(
        'div',
        `${c.ok ? '✓' : '✗'} ${c.purpose} · ${c.channel} · ${(c.latency_ms / 1000).toFixed(1)}s · 输出 ${c.output} tok${c.cached ? `（缓存 ${c.cached}）` : ''}`,
        'entry-body',
      ),
      el(
        'div',
        `${c.ok ? '成功' : '未完成'}${c.finish ? ` · ${c.finish}` : ''}${c.detail ? ` · ${String(c.detail).slice(0, 80)}` : ''} · ${timeText(c.at)}`,
        'entry-time',
      ),
    );
    callPanel.append(row);
  }
  box.append(callPanel);

  if (!events.length) return;
  const eventPanel = makeSection(
    `心声与社交（${events.length}）`,
    '她最近冒出来的念头，以及和别人说的话。',
  );
  for (const r of [...events].reverse().slice(0, 150)) {
    const p = parseObj(r.content);
    const card = el('article', undefined, 'entry');
    let text = '';
    if (r.kind === 'muse') text = `（心声/念头）${p.content || p.text || r.content}`;
    else if (r.kind === 'social')
      text = `${p.dir === 'in' ? '收到' + p.who + '的话' : '对' + p.who + '说'}：${p.text || ''}`;
    else text = p.content || p.text || r.content;
    card.append(
      el('div', text, 'entry-body'),
      el('div', `${r.kind === 'muse' ? '心声' : '社交'} · ${timeText(r.created_at)}`, 'entry-time'),
    );
    eventPanel.append(card);
  }
  box.append(eventPanel);
}

export function bindJournalTabs() {
  for (const b of document.querySelectorAll('[data-journal]')) {
    b.addEventListener('click', () => {
      setJournalSub(b.dataset.journal);
    });
  }
}

/** 预取其余分区，切换时秒开 */
export function prefetchJournal() {
  loadJson('diary', '/api/events?kinds=diary&limit=200').catch(() => undefined);
  loadJson('memories', '/api/memories').catch(() => undefined);
  loadJson('thoughts', '/api/worries').catch(() => undefined);
}
