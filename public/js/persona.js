import { $, api, toast } from './core.js';

export function hhmm(min) {
  const m = (((Number(min) || 0) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function parseHm(str, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  return h < 24 && mm < 60 ? h * 60 + mm : fallback;
}

let lastSavedSnap = '';

function snapshot() {
  return JSON.stringify([
    $('persona-text')?.value ?? '',
    Boolean($('heartbeat')?.checked),
    $('closeness')?.value ?? '',
    $('sleep-start')?.value ?? '',
    $('sleep-end')?.value ?? '',
    $('diary-hour')?.value ?? '',
    $('timezone')?.value ?? '',
    $('turn-timeout')?.value ?? '',
    $('debounce')?.value ?? '',
  ]);
}

export const personaIsDirty = () => Boolean(lastSavedSnap) && snapshot() !== lastSavedSnap;

export function discardPersonaEdits(cfg) {
  if (cfg) fillPersona(cfg);
}

export function fillPersona(cfg) {
  $('persona-text').value = cfg.persona || '';
  $('heartbeat').checked = Boolean(cfg.heartbeat);
  $('closeness').value = cfg.closeness ?? 50;
  $('sleep-start').value = hhmm(cfg.sleepStart ?? 60);
  $('sleep-end').value = hhmm(cfg.sleepEnd ?? 420);
  $('diary-hour').value = cfg.diaryHour ?? 3;
  $('timezone').value = cfg.timezone || 'Asia/Shanghai';
  $('turn-timeout').value = cfg.turnTimeoutMs || 360000;
  $('debounce').value = cfg.debounceMs ?? 800;
  lastSavedSnap = snapshot();
}

export function bindPersona(refreshFn) {
  $('save-persona')?.addEventListener('click', async () => {
    const turnTimeoutMs = Number($('turn-timeout').value);
    if (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs < 60_000 || turnTimeoutMs > 900_000) {
      toast('单轮思考超时需在 60000–900000 ms（60–900 秒）之间', true);
      return;
    }
    const btn = $('save-persona');
    const sentSnap = snapshot();
    if (btn) {
      btn.disabled = true;
      btn.textContent = '保存中…';
    }
    try {
      const body = {
        persona: $('persona-text').value,
        heartbeat: $('heartbeat').checked,
        closeness: Number($('closeness').value),
        sleepStart: parseHm($('sleep-start').value, 60),
        sleepEnd: parseHm($('sleep-end').value, 420),
        diaryHour: Number($('diary-hour').value),
        timezone: $('timezone').value.trim(),
        turnTimeoutMs,
        debounceMs: Number($('debounce').value),
      };
      await api('/api/config', { method: 'PUT', body });
      // 只把已提交那一刻的快照记为已保存：请求在途时的新编辑仍保留脏标记
      lastSavedSnap = sentSnap;
      toast(
        snapshot() === lastSavedSnap
          ? '人设与节律已保存'
          : '已保存刚才提交的修改，当前还有未保存的新编辑',
      );
      refreshFn?.();
    } catch (e) {
      toast(`保存失败：${e.message}`, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '保存人设与节律';
      }
    }
  });
}
