import { $, api, toast, empty, uiConfirm } from './core.js';
import {
  refreshStatus,
  refreshMessages,
  bindChatDrawers,
  refreshWechatDrawer,
  warmStickers,
  refreshIssues,
  markIssuesSeen,
} from './chat.js';
import { bindJournalTabs, refreshJournal, prefetchJournal, setJournalSub } from './journal.js';
import { fillPersona, bindPersona, personaIsDirty, discardPersonaEdits } from './persona.js';
import { bindStickers, refreshStickers } from './stickers.js';
import {
  isSystemDirty,
  fillSystem,
  bindSystem,
  refreshChannelHealth,
  loadLiveCalls,
  refreshStatusPanel,
  discardSystemEdits,
} from './system.js';
import { closeWechatPolling } from './chat.js';

let currentTab = 'chat';
let authenticated = false;
let pollTimer = 0;
let configCache = null;

async function loadConfig() {
  configCache = await api('/api/config');
  fillPersona(configCache);
  fillSystem(configCache);
  return configCache;
}

async function switchTab(tab) {
  const alreadyShown = tab === currentTab && !$(`view-${tab}`)?.hidden;
  if (alreadyShown) return;
  if (currentTab === 'system' && isSystemDirty()) {
    if (!(await uiConfirm('系统页还有未保存的修改，确定放弃并离开？', { okLabel: '放弃并离开' })))
      return;
    await discardSystemEdits().catch(() => undefined);
  }
  if (currentTab === 'persona' && personaIsDirty()) {
    if (
      !(await uiConfirm('人设与节律还有未保存的修改，确定放弃并离开？', { okLabel: '放弃并离开' }))
    )
      return;
    discardPersonaEdits(configCache || (await api('/api/config')));
  }
  currentTab = tab;
  for (const b of document.querySelectorAll('#nav .nav-item')) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const v of document.querySelectorAll('#views .view')) v.hidden = v.id !== 'view-' + tab;
  // 切页时把视图滚动位置复位到顶，避免从长页切过来停在半空中
  $(`view-${tab}`)?.scrollTo({ top: 0 });
  if (tab === 'chat') {
    // 切回对话只拉新数据，不强行滚到底——保留他往上翻聊天记录的位置
    refreshStatus().catch(() => undefined);
  } else if (tab === 'journal') {
    refreshJournal(false);
  } else if (tab === 'stickers') {
    refreshStickers(true);
  } else if (tab === 'persona') {
    if (!personaIsDirty()) {
      configCache = await api('/api/config').catch(() => configCache);
      if (configCache) discardPersonaEdits(configCache);
    }
  } else if (tab === 'system') {
    refreshChannelHealth();
    if (document.querySelector('[data-sys-panel="live"]')?.classList.contains('selected'))
      loadLiveCalls();
    // 切回系统页时也刷新运行状态（用量/失败记录），不只首次加载
    refreshStatusPanel();
  }
}

function bindDrawers() {
  const closeAll = () => {
    for (const d of document.querySelectorAll('.drawer')) d.hidden = true;
    closeWechatPolling();
  };
  for (const btn of document.querySelectorAll('[data-drawer]')) {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.drawer);
      const wasOpen = target && !target.hidden;
      closeAll();
      if (target && !wasOpen) {
        target.hidden = false;
        if (target.id === 'drawer-connection') refreshWechatDrawer();
        if (target.id === 'drawer-issues') refreshIssues();
      } else if (wasOpen && target?.id === 'drawer-issues') {
        markIssuesSeen();
        refreshIssues();
      }
    });
  }
  for (const d of document.querySelectorAll('.drawer')) {
    d.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) {
        d.hidden = true;
        if (d.id === 'drawer-issues') {
          markIssuesSeen();
          refreshIssues();
        }
      }
    });
  }
  document.addEventListener('click', (e) => {
    for (const d of document.querySelectorAll('.drawer')) {
      if (!d.hidden && !d.contains(e.target) && !e.target.closest('[data-drawer]')) {
        d.hidden = true;
        if (d.id === 'drawer-issues') {
          markIssuesSeen();
          refreshIssues();
        }
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAll();
  });
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!authenticated || document.hidden) return;
    try {
      if (currentTab === 'chat') await refreshStatus();
      if (currentTab === 'journal') await refreshJournal(false);
      if (currentTab === 'system') {
        const livePanel = document.querySelector('[data-sys-panel="live"]');
        if (livePanel?.classList.contains('selected')) loadLiveCalls();
        else refreshChannelHealth();
      }
    } catch (e) {
      if (String(e.message).includes('401')) showLogin();
    }
  }, 4000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && authenticated) {
      if (currentTab === 'chat') refreshStatus().catch(() => undefined);
    }
  });
}

function showLogin() {
  authenticated = false;
  clearInterval(pollTimer);
  $('login').hidden = false;
  $('dashboard').hidden = true;
}

async function showDashboard() {
  authenticated = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  if (!bubblesWarmed) {
    bubblesWarmed = true;
    await warmStickers();
  }
  await loadConfig();
  switchTab('chat');
  prefetchJournal();
  startPolling();
}

let bubblesWarmed = false;

async function init() {
  bindDrawers();
  bindChatDrawers();
  bindJournalTabs();
  bindPersona(() => {
    api('/api/config').then((c) => {
      configCache = c;
    });
  });
  bindStickers(() => warmStickers().then(() => refreshMessages()));
  bindSystem(async () => {
    configCache = await api('/api/config').catch(() => configCache);
  });

  for (const b of document.querySelectorAll('#nav .nav-item[data-tab]')) {
    b.addEventListener('click', () => {
      if (b.dataset.tab) switchTab(b.dataset.tab).catch(() => undefined);
    });
  }
  for (const b of document.querySelectorAll('a[data-wall], #wall-link')) {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      window.open('/wall', '_blank');
    });
  }

  $('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/login', { method: 'POST', body: { password: $('password').value } });
      $('password').value = '';
      await showDashboard();
    } catch (err) {
      toast(err.message || '登录失败', true);
    }
  });
  $('logout')?.addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => undefined);
    showLogin();
  });
  window.addEventListener('atri:unauthorized', () => {
    if (authenticated) showLogin();
  });

  try {
    await api('/api/config');
    await showDashboard();
  } catch {
    showLogin();
  }
}

init();
