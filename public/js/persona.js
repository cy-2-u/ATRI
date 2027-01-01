import { $ } from './core.js';

export function fillPersona(data) {
  window.__lifeState = data;
  const state = data.state;
  $('persona-name').textContent = state.name;
  $('persona-relationship').textContent = state.relationshipName;
  $('persona-closeness').textContent = `熟悉度 ${Math.round(state.closeness * 100)}% · 随相处自然变化`;
}
