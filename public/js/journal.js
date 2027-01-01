import { $, el, enc, api, empty, timeText, confirmButton, formatTokens, toast } from './core.js';

let sub = 'diary';
let current = null;

export async function refreshJournal(data, { fresh = false } = {}) {
  if (data && !fresh) current = data;
  else current = await refreshData();
  const box = $('journal-list');
  box.replaceChildren();
  if (sub === 'diary') renderEvents(box, current.events.filter((event) => event.kind === 'diary'), '她还没有写下每日日记；每天到了设定的日记时间会自动整理。');
  else if (sub === 'memories') renderMemories(box, current.memories);
  else if (sub === 'thoughts') {
    renderThoughts(box, current.thoughts);
    renderEvents(box, current.events.filter((event) => event.kind === 'thought'), '最近还没有写下独处时的小想法。', '独处随想 · ');
  } else renderFootsteps(box, current.events, current);
}

async function refreshData() {
  const [state, events, memories, thoughts] = await Promise.all([
    api('/api/state'), api('/api/events'), api('/api/memories'), api('/api/thoughts'),
  ]);
  return { ...state, events: events.events, memories: memories.memories, thoughts: thoughts.thoughts };
}

function renderEvents(box, events, message, prefix = '每日日记 · ') {
  if (!events.length) return empty(box, message);
  for (const event of [...events].reverse()) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', event.content, 'entry-body'), el('div', `${prefix}${timeText(event.createdAt)}`, 'entry-time'));
    box.append(card);
  }
}

function renderMemories(box, memories) {
  if (!memories.length) return empty(box, '还没有长期记忆。');
  for (const memory of memories) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', memory.body, 'entry-body'));
    const kindNames = { identity: '自我认识', preference: '喜好习惯', promise: '承诺约定', event: '共同经历', boundary: '相处边界', other: '其他记忆', profile: '你的档案', lesson: '相处经验', self: '自我认知' };
    card.append(el('div', `${kindNames[memory.kind] || memory.kind} · 重要度 ${Math.round(memory.importance * 100)}% · 清晰度 ${Math.round(memory.score * 100)}% · ${timeText(memory.createdAt)}`, 'entry-time'));
    const actions = el('div', undefined, 'actions');
    actions.append(confirmButton('永久删除', '确认删除？', async () => {
      await api(`/api/memories/${enc(memory.id)}`, { method: 'DELETE' });
      toast('这条记忆已经删掉，对话记录仍保留。');
      current = await refreshData();
      await refreshJournal();
    }));
    card.append(actions);
    box.append(card);
  }
}

function renderThoughts(box, thoughts) {
  if (!thoughts.length) return empty(box, '这会儿心里没挂着未了的心事。');
  for (const thought of thoughts) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', thought.thought, 'entry-body'));
    card.append(el('div', `约定时间 ${timeText(thought.dueAt)}${thought.repeat ? ` · ${thought.repeat === 'daily' ? '每天' : thought.repeat === 'weekly' ? '每周' : '每月'}` : ''}`, 'entry-time'));
    const actions = el('div', undefined, 'actions');
    actions.append(confirmButton('放下这件心事', '确认取消提醒？', async () => {
      await api(`/api/thoughts/${enc(thought.id)}`, { method: 'DELETE' });
      toast('这件心事已放下，不会再唤醒她。');
      current = await refreshData();
      await refreshJournal();
    }));
    card.append(actions);
    box.append(card);
  }
}

function renderFootsteps(box, events, state) {
  const deeds = events.filter((event) => ['world_day', 'feel', 'memory_saved', 'artwork', 'web_search', 'web_open', 'tieba_browse', 'tieba_read'].includes(event.kind));
  const card = el('div', undefined, 'card');
  const head = el('div', undefined, 'card-head-row');
  const titleBox = el('div');
  titleBox.append(el('h2', '她最近的生活'), el('p', '只记录真实发生的生活片段。', 'hint card-subhint'));
  head.append(titleBox);
  card.append(head);
  if (!deeds.length) card.append(el('p', '最近还没有新的生活片段。', 'empty empty-inline'));
  const labels = { world_day: '身边的世界', feel: '心情变化', memory_saved: '记住一件事', artwork: '画了一张画', web_search: '查了公开网页', web_open: '读了公开网页', tieba_browse: '浏览了贴吧', tieba_read: '读了贴吧帖子' };
  for (const event of [...deeds].reverse().slice(0, 100)) {
    const item = el('article', undefined, 'entry');
    item.append(el('div', event.content, 'entry-body'), el('div', `${labels[event.kind] || event.kind} · ${timeText(event.createdAt)}`, 'entry-time'));
    card.append(item);
  }
  box.append(card);

  const usageCard = el('div', undefined, 'card');
  usageCard.append(
    el('h2', '模型用量'),
    el('p', `近 24 小时 ${state.usage24h.calls} 次调用 · ${formatTokens(state.usage24h.totalTokens)} tokens；累计 ${formatTokens(state.usageAll.totalTokens)} tokens。`, 'usage-kpis'),
  );
  box.append(usageCard);
}

export function bindJournalTabs() {
  for (const button of document.querySelectorAll('[data-journal]')) {
    button.addEventListener('click', async () => {
      sub = button.dataset.journal;
      for (const item of document.querySelectorAll('[data-journal]')) {
        const on = item === button;
        item.classList.toggle('selected', on);
        item.setAttribute('aria-selected', String(on));
      }
      await refreshJournal(null, { fresh: true }).catch((error) => empty($('journal-list'), `读取失败：${error.message}`));
    });
  }
}
