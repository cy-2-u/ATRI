import { $, api, toast } from './core.js';
import { refreshStatus, bindChatDrawers, refreshWechatDrawer, closeWechatPolling, markIssuesSeen, resetIssuesList } from './chat.js';
import { bindJournalTabs, refreshJournal } from './journal.js';
import { fillPersona } from './persona.js';
import { bindSystem, refreshSystem } from './system.js';
import { bindRuntimeSettings, confirmDiscardSettings, discardUnsavedChanges } from './settings.js';
import { bindStickers, refreshStickers } from './stickers.js';
import { refreshIssues } from './issues.js';

let currentTab = 'chat';
let authenticated = false;
let pollTimer = 0;
let latest = null;
let refreshing = null;

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    latest = await refreshStatus();
    fillPersona(latest);
    await refreshSystem(latest);
    if (currentTab === 'journal') await refreshJournal(latest);
    $('offline-banner').hidden = true;
    return latest;
  })().catch((error) => {
    $('offline-banner').hidden = false;
    throw error;
  }).finally(() => { refreshing = null; });
  return refreshing;
}

async function switchTab(tab) {
  if (tab !== currentTab && !['persona', 'system'].includes(tab) && !(await confirmDiscardSettings())) return;
  currentTab = tab;
  for (const button of document.querySelectorAll('#nav [data-tab]')) {
    const on = button.dataset.tab === tab;
    button.classList.toggle('selected', on);
    button.setAttribute('aria-selected', String(on));
  }
  for (const view of document.querySelectorAll('#views .view')) view.hidden = view.id !== `view-${tab}`;
  if (tab === 'stickers') await refreshStickers();
  if (tab === 'journal') {
    if (!latest && refreshing) latest = await refreshing;
    if (!latest) latest = await refreshStatus();
    await refreshJournal(latest, { fresh: true }).catch((error) => toast(error.message, true));
    return;
  }
  if (refreshing) await refreshing;
}

function bindDrawers() {
  const scrim = document.createElement('div');
  scrim.className = 'drawer-scrim';
  scrim.hidden = true;
  $('dashboard').append(scrim);
  const syncScrim = () => {
    const anyOpen = [...document.querySelectorAll('.drawer')].some((drawer) => !drawer.hidden);
    scrim.hidden = !anyOpen;
  };
  const closeAll = () => {
    for (const drawer of document.querySelectorAll('.drawer')) {
      if (!drawer.hidden && drawer.id === 'drawer-issues') markIssuesSeen();
      drawer.hidden = true;
    }
    closeWechatPolling();
    syncScrim();
  };
  scrim.addEventListener('click', closeAll);
  for (const button of document.querySelectorAll('[data-drawer]')) {
    button.setAttribute('aria-expanded', String(!$(button.dataset.drawer)?.hidden));
    button.addEventListener('click', () => {
      const target = $(button.dataset.drawer);
      if (!target) return;
      const willOpen = target.hidden;
      closeAll();
      target.hidden = !willOpen;
      for (const btn of document.querySelectorAll('[data-drawer]')) btn.setAttribute('aria-expanded', String(willOpen && btn === button));
      syncScrim();
      if (willOpen && target.id === 'drawer-connection') void refreshWechatDrawer();
      if (willOpen && target.id === 'drawer-issues') {
        resetIssuesList();
        void refreshIssues().then(() => { markIssuesSeen(); }).catch(() => undefined);
      }
    });
  }
  for (const drawer of document.querySelectorAll('.drawer')) drawer.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) {
      drawer.hidden = true;
      for (const btn of document.querySelectorAll('[data-drawer]')) btn.setAttribute('aria-expanded', 'false');
      closeWechatPolling();
      syncScrim();
      if (drawer.id === 'drawer-issues') markIssuesSeen();
    }
  });
  document.addEventListener('click', (event) => {
    let changed = false;
    for (const drawer of document.querySelectorAll('.drawer')) {
      if (!drawer.hidden && !drawer.contains(event.target) && !event.target.closest('[data-drawer]')) {
        drawer.hidden = true;
        changed = true;
      }
    }
    if (changed) {
      for (const btn of document.querySelectorAll('[data-drawer]')) btn.setAttribute('aria-expanded', 'false');
      closeWechatPolling();
      syncScrim();
    }
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeAll(); });
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (authenticated && !document.hidden) refresh().catch(() => undefined);
  }, 6000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && authenticated) refresh().catch(() => undefined); });
}

function showLogin(configured = true) {
  authenticated = false;
  clearInterval(pollTimer);
  $('login').hidden = false;
  $('dashboard').hidden = true;
  $('setup-hint').hidden = configured;
  closeWechatPolling();
}

async function showDashboard() {
  authenticated = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  await refresh();
  startPolling();
}

async function init() {
  bindDrawers();
  bindChatDrawers();
  bindJournalTabs();
  bindSystem();
  bindRuntimeSettings();
  bindStickers(() => refreshStatus());
  for (const button of document.querySelectorAll('#nav [data-tab]')) button.addEventListener('click', () => void switchTab(button.dataset.tab).catch((error) => toast(error.message, true)));
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    $('login-error').textContent = '';
    let loggedIn = false;
    try {
      await api('/api/login', { method: 'POST', body: { password: $('password').value } });
      $('password').value = '';
      loggedIn = true;
    } catch (error) { showLogin(); $('login-error').textContent = error.message; }
    if (loggedIn) {
      // 登录已成功；首屏数据拉取失败留在主界面走离线横幅与重试，不能误报成密码错误踢回登录页。
      try { await showDashboard(); } catch (error) { toast(`登录成功，但首页数据加载失败：${error.message}`, true); }
    }
    button.disabled = false;
  });
  $('logout').addEventListener('click', async () => {
    if (!(await confirmDiscardSettings())) return;
    await api('/api/logout', { method: 'POST', body: {} }).catch(() => undefined);
    showLogin();
    discardUnsavedChanges();
  });
  $('retry').addEventListener('click', () => void refresh().catch((error) => toast(error.message, true)));
  window.addEventListener('atri:unauthorized', () => { if (authenticated) showLogin(); });
  let session = null;
  try { session = await api('/api/session'); } catch { showLogin(false); return; }
  if (session.authenticated) {
    try { await showDashboard(); } catch (error) { toast(`会话有效，但首页数据加载失败：${error.message}`, true); }
  } else showLogin(session.configured);
}

void init();
