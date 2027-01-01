import { $, el, api, empty, timeText, toast, uiConfirm } from './core.js';
import { refreshIssueBadge } from './chat.js';

export async function refreshIssues() {
  const box = $('issues-list');
  box.dataset.full = '1';
  box.replaceChildren(el('p', '读取中…', 'hint'));
  try {
    const [issues, deliveries] = await Promise.all([api('/api/inbound/issues'), api('/api/deliveries')]);
    box.replaceChildren();
    const count = issues.inbound.length + issues.thoughts.length + deliveries.unresolved.length;
    refreshIssueBadge({ inbound: issues.inbound.length, thoughts: issues.thoughts.length, deliveries: deliveries.unresolved.length });
    if (!count) empty(box, '没有待核对的现实动作。');
    for (const item of issues.inbound) {
      const card = el('article', undefined, 'entry');
      card.append(el('div', `${item.source === 'sms' ? '短信' : '微信'}入站 · ${item.detail}`, 'entry-body'));
      card.append(el('div', item.text, 'entry-body'));
      const done = el('button', '已核对，不再处理', 'btn ghost small');
      done.onclick = () => void resolve('/api/inbound/resolve', { eventKey: item.eventKey, action: 'done' }, '确认这条入站已人工核对，不再处理？');
      const retry = el('button', '明确重新处理', 'btn ghost small');
      retry.onclick = () => void resolve('/api/inbound/resolve', { eventKey: item.eventKey, action: 'retry' }, '明确重新处理可能再次执行工具或发送消息；确认已核对现实结果，仍要重新处理？');
      done.type = 'button'; retry.type = 'button';
      const row = el('div', undefined, 'actions'); row.append(done, retry); card.append(row);
      box.append(card);
    }
    for (const item of issues.thoughts) {
      const card = el('article', undefined, 'entry');
      card.append(el('div', `提醒待核对：${item.thought}`, 'entry-body'), el('div', timeText(item.dueAt), 'entry-time'));
      const done = el('button', '已处理，完成提醒', 'btn ghost small');
      done.onclick = () => void resolve(`/api/thoughts/${encodeURIComponent(item.id)}/resolve`, { action: 'done' }, '确认提醒已人工处理并完成？');
      const retry = el('button', '明确重新处理', 'btn ghost small');
      retry.onclick = () => void resolve(`/api/thoughts/${encodeURIComponent(item.id)}/resolve`, { action: 'retry' }, '重新处理可能再次执行现实动作；确认已核对，仍要继续？');
      done.type = 'button'; retry.type = 'button';
      const row = el('div', undefined, 'actions'); row.append(done, retry); card.append(row);
      box.append(card);
    }
    for (const item of deliveries.unresolved) {
      const card = el('article', undefined, 'entry');
      card.append(el('div', `${item.channel === 'sms' ? '短信' : '微信'}投递 ${item.status}：${item.text}`, 'entry-body'));
      card.append(el('div', item.detail || '请人工核对真实渠道结果', 'entry-time'));
      const row = el('div', undefined, 'actions');
      for (const [action, label] of [['sent', '确认已送达'], ['failed', '确认未送达'], ['unsaid', '放弃投递']]) {
        const button = el('button', label, 'btn ghost small');
        button.type = 'button';
        button.onclick = () => void resolve(`/api/deliveries/${encodeURIComponent(item.id)}/resolve`, { status: action }, `${label}？这里只更新账本记录，不会重发。`);
        row.append(button);
      }
      card.append(row);
      box.append(card);
    }
  } catch (error) { empty(box, `读取失败：${error.message}`); }
}

async function resolve(path, body, message) {
  if (!(await uiConfirm(message))) return;
  try { await api(path, { method: 'POST', body }); toast('已记录人工决定；未自动重发。'); await refreshIssues(); }
  catch (error) { toast(error.message, true); }
}
