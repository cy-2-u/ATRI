import { $, api, toast } from './core.js';
import { refreshStatus, bindChatDrawers, refreshWechatDrawer, closeWechatPolling, markIssuesSeen } from './chat.js';
import { bindJournalTabs, refreshJournal } from './journal.js';
import { fillPersona } from './persona.js';
import { bindSystem, refreshSystem } from './system.js';
import { bindRuntimeSettings, confirmDiscardSettings } from './settings.js';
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
  if (tab !== currentTab && !(await confirmDiscardSettings())) return;
  currentTab = tab;
  for (const button of document.querySelectorAll('#nav [data-tab]')) {
    const on = button.dataset.tab === tab;
    button.classList.toggle('selected', on);
    button.setAttribute('aria-selected', String(on));
  }
  for (const view of document.querySelectorAll('#views .view')) view.hidden = view.id !== `view-${tab}`;
  if (tab === 'journal') {
    if (!latest && refreshing) latest = await refreshing;
    if (!latest) latest = await refreshStatus();
    await refreshJournal(latest);
    return;
  }
  if (refreshing) await refreshing;
}

function bindDrawers() {
  const closeAll = () => {
    for (const drawer of document.querySelectorAll('.drawer')) drawer.hidden = true;
    closeWechatPolling();
  };
  for (const button of document.querySelectorAll('[data-drawer]')) {
    button.addEventListener('click', () => {
      const target = $(button.dataset.drawer);
      const open = !target.hidden;
      closeAll();
      target.hidden = open;
      if (!open && target.id === 'drawer-connection') void refreshWechatDrawer();
      if (!open && target.id === 'drawer-issues') void refreshIssues().catch(() => undefined);
      if (open && target.id === 'drawer-issues') { markIssuesSeen(); void refreshStatus().catch(() => undefined); }
    });
  }
  for (const drawer of document.querySelectorAll('.drawer')) drawer.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) { drawer.hidden = true; if (drawer.id === 'drawer-issues') markIssuesSeen(); }
  });
  document.addEventListener('click', (event) => {
    for (const drawer of document.querySelectorAll('.drawer')) {
      if (!drawer.hidden && !drawer.contains(event.target) && !event.target.closest('[data-drawer]')) drawer.hidden = true;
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
  for (const button of document.querySelectorAll('#nav [data-tab]')) button.addEventListener('click', () => void switchTab(button.dataset.tab).catch((error) => toast(error.message, true)));
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    $('login-error').textContent = '';
    try {
      await api('/api/login', { method: 'POST', body: { password: $('password').value } });
      $('password').value = '';
      await showDashboard();
    } catch (error) { showLogin(); $('login-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('logout').addEventListener('click', async () => {
    if (!(await confirmDiscardSettings())) return;
    await api('/api/logout', { method: 'POST', body: {} }).catch(() => undefined);
    showLogin();
  });
  $('retry').addEventListener('click', () => void refresh().catch((error) => toast(error.message, true)));
  window.addEventListener('atri:unauthorized', () => { if (authenticated) showLogin(); });
  try {
    const session = await api('/api/session');
    if (session.authenticated) await showDashboard();
    else showLogin(session.configured);
  } catch { showLogin(false); }
}

void init();
