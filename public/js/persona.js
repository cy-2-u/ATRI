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

function syncSavebar() {
  const dirty = personaIsDirty();
  const bar = $('persona-savebar');
  if (bar) bar.hidden = !dirty;
  // 有未保存修改时统一由悬浮保存条负责，卡片里的旧按钮收起，避免双保存入口并存
  $('save-persona')?.classList.toggle('is-covered', dirty);
}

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
  syncSavebar();
}

export function bindPersona(refreshFn) {
  const card = $('save-persona')?.closest('.view');
  card?.addEventListener('input', syncSavebar);
  card?.addEventListener('change', syncSavebar);

  const doSave = async () => {
    const turnTimeoutMs = Number($('turn-timeout').value);
    if (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs < 60_000 || turnTimeoutMs > 900_000) {
      toast('单轮思考超时需在 60000–900000 ms（60–900 秒）之间', true);
      return;
    }
    const btns = [$('save-persona'), $('save-persona-float')].filter(Boolean);
    const sentSnap = snapshot();
    for (const b of btns) b.disabled = true;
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
      for (const b of btns) b.disabled = false;
      syncSavebar();
    }
  };

  $('save-persona')?.addEventListener('click', doSave);
  $('save-persona-float')?.addEventListener('click', doSave);
  $('discard-persona')?.addEventListener('click', () => {
    api('/api/config')
      .then((cfg) => discardPersonaEdits(cfg))
      .catch(() => undefined);
  });
}
