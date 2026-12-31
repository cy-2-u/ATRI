import { $, el } from './core.js';

export function fillPersona(data) {
  const state = data.state;
  $('persona-name').textContent = state.name;
  $('persona-relationship').textContent = state.relationshipName;
  $('persona-closeness').textContent = `与你的熟悉度 ${Math.round(state.closeness * 100)}%`;
  const box = $('persona-text');
  box.replaceChildren();
  const persona = data.persona || '';
  if (!persona) box.append(el('p', '她的人格来自稳定的核心边界、持续状态和真实相处，没有额外旧版描述。', 'entry-body'));
  else for (const paragraph of persona.split(/\n{2,}/)) box.append(el('p', paragraph, 'entry-body'));
  $('persona-rhythm').textContent = `自主思考最短间隔 ${Math.round(data.autonomousIntervalMs / 60000)} 分钟；时区 ${data.timeZone}。08:00 前不进行自主思考。`;
}
