import { $, el, enc, api, empty, timeText, confirmButton, formatTokens, toast } from './core.js';

let sub = 'diary';
let current = null;

export async function refreshJournal(data) {
  if (data) current = data;
  if (!current) current = await refreshData();
  const box = $('journal-list');
  box.replaceChildren();
  if (sub === 'diary') renderEvents(box, current.events.filter((event) => ['diary', 'legacy_diary', 'legacy_journal'].includes(event.kind)), '她还没有写日记。');
  else if (sub === 'memories') renderMemories(box, current.memories);
  else if (sub === 'thoughts') renderThoughts(box, current.thoughts);
  else renderFootsteps(box, current.events, current);
}

async function refreshData() {
  const [state, events, memories, thoughts] = await Promise.all([
    api('/api/state'), api('/api/events'), api('/api/memories'), api('/api/thoughts'),
  ]);
  return { ...state, events: events.events, memories: memories.memories, thoughts: thoughts.thoughts };
}

function renderEvents(box, events, message) {
  if (!events.length) return empty(box, message);
  for (const event of [...events].reverse()) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', event.content, 'entry-body'), el('div', timeText(event.createdAt), 'entry-time'));
    box.append(card);
  }
}

function renderMemories(box, memories) {
  if (!memories.length) return empty(box, '还没有长期记忆。');
  for (const memory of memories) {
    const card = el('article', undefined, 'entry');
    card.append(el('div', memory.body, 'entry-body'));
    card.append(el('div', `${memory.kind} · 重要度 ${Math.round(memory.importance * 100)}% · 清晰度 ${Math.round(memory.score * 100)}% · ${timeText(memory.createdAt)}`, 'entry-time'));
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
    card.append(el('div', thought.legacy ? `旧版延续 · 未设具体时刻 · 记录于 ${timeText(thought.createdAt)}` : `约定时间 ${timeText(thought.dueAt)}`, 'entry-time'));
    box.append(card);
  }
}

function renderFootsteps(box, events, state) {
  const deeds = events.filter((event) => ['thought', 'world_day', 'feel', 'memory_saved', 'artwork_saved', 'web_search', 'web_open', 'tieba_search', 'tool_result'].includes(event.kind));
  const panel = el('section', undefined, 'journal-panel');
  panel.append(el('h3', '她最近的生活'), el('p', '只展示生活事件与真实执行回执；旧工具协议和失败转储不会冒充她做过的事。', 'hint'));
  if (!deeds.length) panel.append(el('p', '最近还没有新的生活片段。', 'hint'));
  for (const event of [...deeds].reverse().slice(0, 100)) {
    const card = el('article', undefined, 'entry');
    const labels = { thought: '独处思考', world_day: '身边的世界', feel: '心情变化', memory_saved: '记住一件事', artwork_saved: '画了一张画', web_search: '查了公开网页', web_open: '读了公开网页', tieba_search: '看过贴吧', tool_result: '工具回执' };
    card.append(el('div', event.content, 'entry-body'), el('div', `${labels[event.kind] || event.kind} · ${timeText(event.createdAt)}`, 'entry-time'));
    panel.append(card);
  }
  box.append(panel);
  const usage = el('section', undefined, 'journal-panel');
  usage.append(el('h3', '模型用量'), el('p', `近 24 小时 ${state.usage24h.calls} 次 · ${formatTokens(state.usage24h.totalTokens)} tokens；累计 ${formatTokens(state.usageAll.totalTokens)} tokens。`, 'entry-body'));
  box.append(usage);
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
      await refreshJournal().catch((error) => empty($('journal-list'), `读取失败：${error.message}`));
    });
  }
}
