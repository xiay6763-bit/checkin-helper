'use strict';
const { SITE, RATE_LIMIT_RE, BLOCKED_RE, checkinMessage } = require('./core.cjs');
const { CdpConnection, createHiddenTarget } = require('./chrome-connection.cjs');
const { throwIfAborted, waitForRetry } = require('./network.cjs');

const FATAL_CODES = new Set(['RATE_LIMITED', 'ACCESS_BLOCKED', 'OPEN_CANCELLED', 'CDP_CLOSED']);
const CANCEL_OR_CLOSED = new Set(['OPEN_CANCELLED', 'CDP_CLOSED']);

async function throwIfBlocked(connection, origin = SITE) {
  const status = await connection.evaluate(`(() => {
    if(location.origin !== ${JSON.stringify(origin)}) return null;
    const text=document.body?.innerText || '';
    if(${RATE_LIMIT_RE.toString()}.test(text)) return 'RATE_LIMITED';
    if(${BLOCKED_RE.toString()}.test(text)) return 'ACCESS_BLOCKED';
    return null;
  })()`);
  if (status) {
    const error = new Error(checkinMessage(status === 'RATE_LIMITED' ? 'rateLimited' : 'blocked'));
    error.code = status;
    throw error;
  }
}

function readStatusDocumentScript(origin, { previousTime = undefined, requireComplete = true } = {}) {
  const checks = [
    `location.origin !== ${JSON.stringify(origin)}`,
    `location.pathname !== '/api/status'`,
    ...(requireComplete ? [`document.readyState !== 'complete'`] : []),
    ...(previousTime !== undefined ? [`performance.timeOrigin === ${JSON.stringify(previousTime)}`] : []),
  ];
  return `(() => {
    if (${checks.join(' || ')}) return null;
    try {
      const json = JSON.parse(document.body?.innerText || '');
      if (json.success !== true || !json.data || typeof json.data !== 'object' || Array.isArray(json.data)) return null;
      const status = JSON.stringify(json.data);
      localStorage.setItem('status', status);
      return status;
    } catch {
      return null;
    }
  })()`;
}

async function loadLoginConfig(connection, origin = SITE, timeout = 25000, signal = connection.signal) {
  // Load the public configuration as an ordinary browser document. A verification
  // document received by an XHR cannot execute the site's own JavaScript.
  // The login page reads this public cache when choosing its initial form. Prime
  // it before loading the app so a fresh profile does not default to email only.
  throwIfAborted(signal);
  await throwIfBlocked(connection, origin);
  const cached = await connection.evaluate(readStatusDocumentScript(origin));
  if (cached) return cached;
  const previousTime = await connection.evaluate('performance.timeOrigin').catch((error) => {
    if (CANCEL_OR_CLOSED.has(error?.code)) throw error;
    return null;
  });
  await connection.call('Page.navigate', { url: `${origin}/api/status` });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await throwIfBlocked(connection, origin).catch((error) => {
      if (FATAL_CODES.has(error?.code)) throw error;
    });
    try {
      const status = await connection.evaluate(readStatusDocumentScript(origin, { previousTime }));
      if (status) return status;
    } catch (error) {
      if (CANCEL_OR_CLOSED.has(error?.code)) throw error;
    }
    await waitForRetry(60, signal);
  }
  const error = new Error('官网登录配置未能加载。请在此账号窗口完成网页验证，然后回到助手点打开 / 登录重试。');
  error.code = 'LOGIN_CONFIG_UNAVAILABLE';
  throw error;
}

async function loadLoginConfigInBackground(
  page,
  origin = SITE,
  timeout = 25000,
  connect = CdpConnection.connect,
  hiddenTargets = new Set(),
  signal,
) {
  // Share this profile's public config and cookies without navigating its visible tab.
  const target = await createHiddenTarget(page.runtime, {
    connect,
    hiddenTargets,
    signal,
    label: '后台登录配置',
  });
  try {
    return await loadLoginConfig(target.connection, origin, timeout, signal);
  } finally {
    await target.connection.close();
  }
}

async function waitForConsolePage(connection, origin = SITE, previousTime = null, timeout = 20000, signal = connection.signal) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      await throwIfBlocked(connection, origin);
      const ready = await connection.evaluate(`(() => {
        if (location.origin !== ${JSON.stringify(origin)} || !/^\\/(?:login|console)(?:\\/|$)/.test(location.pathname) ||
            document.readyState !== 'complete' || (performance.timeOrigin === ${JSON.stringify(previousTime)})) return false;
        if (document.querySelector('#challenge-running, #challenge-form')) return false;
        return !!document.body?.innerText.trim() && !!document.querySelector('button, input, form, main');
      })()`);
      if (ready) return;
    } catch (error) {
      if (FATAL_CODES.has(error?.code)) throw error;
    }
    await waitForRetry(100, signal);
  }
  const error = new Error('官网登录页面未能加载完成，请检查代理或完成网页验证后重试。');
  error.code = 'LOGIN_PAGE_UNAVAILABLE';
  throw error;
}

async function waitForDocumentOrigin(connection, origin, timeout = 20000, signal = connection.signal) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const state = await connection.evaluate(
        '({origin:location.origin, url:location.href, ready:document.readyState})',
      );
      if (state.origin === origin && state.ready === 'complete') return state.origin;
      if (/^https?:/.test(state.url) && state.origin !== origin && state.ready === 'complete') return state.origin;
    } catch (error) {
      if (CANCEL_OR_CLOSED.has(error?.code)) throw error;
    }
    await waitForRetry(100, signal);
  }
  throw new Error('官网页面仍未加载完成，请检查网络后重试。');
}

async function waitForConsoleReload(connection, origin, previousTime, maxAttempts = 60, signal = connection.signal) {
  const deadline = Date.now() + maxAttempts * 300;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const ready = await connection.evaluate(
        `performance.timeOrigin !== ${JSON.stringify(previousTime)} && location.origin === ${JSON.stringify(origin)} && document.readyState === 'complete'`,
      );
      if (ready) return;
    } catch (error) {
      if (CANCEL_OR_CLOSED.has(error?.code)) throw error;
    }
    await waitForRetry(100, signal);
  }
  throw new Error('Chrome 网页加载超时。');
}

async function showMaximized(page) {
  const params = page.info?.id ? { targetId: page.info.id } : {};
  const { windowId, bounds } = await page.connection.call('Browser.getWindowForTarget', params);
  if (!Number.isInteger(windowId)) throw new Error('无法找到此账号的 Chrome 窗口，请关闭后重新打开。');
  if (bounds?.windowState === 'fullscreen') {
    await page.connection.call('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'normal' },
    });
  }
  await page.connection.call('Browser.setWindowBounds', {
    windowId,
    bounds: { windowState: 'maximized' },
  });
  await page.connection.call('Page.bringToFront');
}

function readQuotaPerUnit(connection) {
  return connection
    .evaluate(`(() => {
      try {
        const s = JSON.parse(localStorage.getItem('status') || '{}');
        return Number(s.quota_per_unit) > 0 ? Number(s.quota_per_unit) : null;
      } catch { return null; }
    })()`)
    .catch(() => null);
}

module.exports = {
  throwIfBlocked,
  readStatusDocumentScript,
  loadLoginConfig,
  loadLoginConfigInBackground,
  waitForConsolePage,
  waitForDocumentOrigin,
  waitForConsoleReload,
  showMaximized,
  readQuotaPerUnit,
};
