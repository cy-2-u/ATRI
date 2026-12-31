import { $ } from './core.js';

export function fillPersona(data) {
  const state = data.state;
  $('persona-name').textContent = state.name;
  $('persona-relationship').textContent = state.relationshipName;
  $('persona-closeness').textContent = `与你的熟悉度 ${Math.round(state.closeness * 100)}%`;
  $('persona-text').textContent = '有自己的心情、兴趣、边界和生活；会记住重要的事，也会忘记。她不扮演过去，只从现在的相遇继续长大。';
  $('persona-rhythm').textContent = `自主思考${data.autonomousEnabled ? '已开启' : '已暂停'}，最短间隔 ${Math.round(data.autonomousIntervalMs / 60000)} 分钟；时区 ${data.timeZone}。醒来 ${data.wakeTime}，入睡 ${data.sleepTime}，每日日记 ${data.diaryTime}；可在系统 → 基础配置修改。`;
}
