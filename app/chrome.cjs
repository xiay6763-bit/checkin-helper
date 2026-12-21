'use strict';
const {
  SITE,
  siteFor,
  sitePolicy,
  usesProfileCheckin,
  checkinEndpointFor,
  classifyResponse,
} = require('./core.cjs');
const { loginRewardEndpoint, isAllowedVerificationEndpoint } = require('./login-reward.cjs');
const { balanceFromSelfResponse, normalizeBalance } = require('./balance.cjs');
const { watchProfileToday } = require('./profile-status.cjs');
const { readProfile, prepareProfilePage, waitForProfileBalance, runProfileCheck } = require('./anyrouter-profile.cjs');
const { pageRequestScript } = require('./page-request.cjs');
const { responseProvider } = require('./oauth-login.cjs');
const { syncWebsiteSession } = require('./website-session.cjs');
const { CdpConnection, exportSessionFromConnection } = require('./chrome-connection.cjs');
const {
  findChrome,
  findEdge,
  resolveBrowser,
  detectInstalledBrowsers,
  browserSpec,
  browserLabel,
  missingBrowserError,
} = require('./browser-discovery.cjs');
const { throwIfAborted, networkFailure, abortError } = require('./network.cjs');
const {
  throwIfBlocked,
  readStatusDocumentScript,
  loadLoginConfig,
  loadLoginConfigInBackground,
  waitForConsolePage,
  waitForDocumentOrigin,
  waitForConsoleReload,
  showMaximized,
  readQuotaPerUnit,
} = require('./chrome-page-flow.cjs');
const { autoReloginFlow, manualReloginFlow } = require('./chrome-relogin.cjs');
const { ChromeRuntime, profilePath, chromeArguments } = require('./chrome-runtime.cjs');

const LOGIN_CONFIG_TTL_MS = 5 * 60 * 1000;

class ChromeProfiles extends ChromeRuntime {
  async prepareLoginConfig(page, origin = SITE) {
    // Reuse only a config successfully prepared in this running browser, while
    // the shared public cache is unchanged. Never persist this readiness marker.
    const runtime = page.runtime,
      cached = runtime.loginConfig,
      age = Date.now() - (cached?.loadedAt ?? 0);
    if (
      cached &&
      cached.siteUrl === origin &&
      age >= 0 &&
      age < LOGIN_CONFIG_TTL_MS &&
      cached.browserPath === runtime.browserPath &&
      cached.port === runtime.port &&
      cached.proxyKey === runtime.proxyKey
    ) {
      const unchanged = await page.connection
        .evaluate(
          `location.origin === ${JSON.stringify(origin)} && localStorage.getItem('status') === ${JSON.stringify(cached.status)}`,
        )
        .catch(() => false);
      if (unchanged) return true;
    }
    delete runtime.loginConfig;
    const status = await loadLoginConfigInBackground(
      page,
      origin,
      25000,
      this.connectBrowser,
      this.hiddenTargets,
      page.signal,
    );
    runtime.loginConfig = {
      status,
      siteUrl: origin,
      loadedAt: Date.now(),
      browserPath: runtime.browserPath,
      port: runtime.port,
      proxyKey: runtime.proxyKey,
    };
    return false;
  }
  async openInspectOnly(page, account, origin, { syncSession = false } = {}) {
    // Completed accounts may repair the frontend cache using their current
    // Chrome cookies. Restricted sites remain a simple website open.
    await showMaximized(page);
    const previousTime = await page.connection.evaluate('performance.timeOrigin').catch(() => null);
    const navigation = await page.connection.call('Page.navigate', { url: `${origin}/console` });
    if (navigation.errorText) throw new Error(`官网页面无法打开：${navigation.errorText}`);
    if (!syncSession) return;
    await waitForConsolePage(page.connection, origin, previousTime, 10000);
    let synced;
    try {
      synced = await syncWebsiteSession(page.connection, account);
    } catch (error) {
      if (error.code === 'WEBSITE_SESSION_UNAVAILABLE' && error.status === 'challenge') {
        // An XHR challenge cannot display the site's verification UI.
        // Open the official document for the user; a later open still
        // verifies the account with its normal authenticated GET request.
        const verification = await page.connection.call('Page.navigate', { url: `${origin}/api/user/self` });
        if (verification.errorText) throw new Error(`官网验证页面无法打开：${verification.errorText}`);
      }
      throw error;
    }
    if (synced) {
      const restored = await page.connection.call('Page.navigate', { url: `${origin}/console` });
      if (restored.errorText) throw new Error(`官网页面无法打开：${restored.errorText}`);
    }
  }
  async restoreFromStatusPage(page, origin) {
    const restored = await page.connection.call('Page.navigate', { url: `${origin}/` });
    if (restored.errorText) throw new Error(`官网页面无法打开：${restored.errorText}`);
  }
  async openLoginConsole(page, origin, onProgress) {
    await throwIfBlocked(page.connection, origin);
    const consoleReady = await page.connection.evaluate(
      `location.origin === ${JSON.stringify(origin)} && /^\\/console(?:\\/|$)/.test(location.pathname) && document.readyState === 'complete'`,
    );
    if (consoleReady) {
      await waitForConsolePage(page.connection, origin);
      await showMaximized(page);
      return;
    }
    if ((await page.connection.evaluate('location.pathname')) === '/api/status') {
      await this.restoreFromStatusPage(page, origin);
    }
    onProgress('正在准备登录页面…');
    const reused = await this.prepareLoginConfig(page, origin);
    const loginReady =
      reused &&
      (await page.connection.evaluate(
        `location.origin === ${JSON.stringify(origin)} && /^\\/login(?:\\/|$)/.test(location.pathname) && document.readyState === 'complete'`,
      ));
    if (loginReady) {
      await waitForConsolePage(page.connection, origin);
      await showMaximized(page);
      return;
    }
    onProgress('正在加载登录页面…');
    const previousTime = await page.connection.evaluate('performance.timeOrigin');
    const navigation = await page.connection.call('Page.navigate', { url: `${origin}/console` });
    if (navigation.errorText) throw new Error(`官网登录页面无法打开：${navigation.errorText}`);
    await waitForConsolePage(page.connection, origin, previousTime);
    await showMaximized(page);
  }
  async open(
    account,
    onProgress = () => {},
    { rememberPassword = false, inspectOnly = false, syncSession = false, verificationEndpoint } = {},
  ) {
    const origin = siteFor(account);
    const label = this.browserLabel();
    onProgress(`正在打开 ${label}…`);
    const page = await this.page(account);
    if (!page) throw new Error(`未找到此账号的 ${label} 窗口。`);
    try {
      if (usesProfileCheckin(account)) {
        await showMaximized(page);
        const navigation = await page.connection.call('Page.navigate', { url: `${origin}/profile` });
        if (navigation.errorText) throw new Error(`个人资料页无法打开：${navigation.errorText}`);
        return; // The site itself redirects unauthenticated profiles to the new login page.
      }
      if (verificationEndpoint) {
        if (!isAllowedVerificationEndpoint(verificationEndpoint)) throw new Error('不支持的验证页面。');
        await showMaximized(page);
        const navigation = await page.connection.call('Page.navigate', { url: `${origin}${verificationEndpoint}` });
        if (navigation.errorText) throw new Error(`官网验证页面无法打开：${navigation.errorText}`);
        return;
      }
      if (inspectOnly) {
        await this.openInspectOnly(page, account, origin, { syncSession });
        return;
      }
      if (rememberPassword) await this.startRememberingLogin(account, page);
      await this.openLoginConsole(page, origin, onProgress);
    } catch (error) {
      if (rememberPassword) this.stopRememberingLogin(account);
      throw error;
    } finally {
      page.connection.close();
    }
  }
  async loginStatus(account) {
    const origin = siteFor(account);
    const page = await this.page(account, false, { preferConsole: true });
    if (!page) return null;
    page.connection.defaultTimeout = 4000;
    try {
      if (usesProfileCheckin(account)) {
        const view = await readProfile(page.connection, origin);
        if (view.kind === 'profileLink') await page.connection.call('Page.navigate', { url: `${origin}/profile` });
        return view.kind === 'identity'
          ? { ready: true, marker: view.marker, userId: view.userId }
          : { ready: false, marker: '' };
      }
      const hasVerificationEndpoint = isAllowedVerificationEndpoint(account.verificationEndpoint);
      if (hasVerificationEndpoint) {
        const expected = account.verificationEndpoint;
        const matchesEndpoint = expected.includes('?')
          ? `location.pathname + location.search === ${JSON.stringify(expected)}`
          : `location.pathname === ${JSON.stringify(expected)}`;
        const verification = await page.connection.evaluate(`(() => {
          if(location.origin!==${JSON.stringify(origin)} || !(${matchesEndpoint}) || document.readyState!=='complete')return null;
          try {const json=JSON.parse(document.body?.innerText || '');
            return typeof json.success==='boolean' ? {marker:'verification:'+String(performance.timeOrigin)} : null;
          } catch {return null;}
        })()`);
        if (verification) {
          // The document can lack New-Api-User and return an authorization error.
          // JSON only proves the verification page is gone; the full check must
          // still verify the saved identity and today's reward with API headers.
          const navigation = await page.connection.call('Page.navigate', { url: `${origin}/console` });
          if (navigation.errorText) throw new Error(`官网页面无法打开：${navigation.errorText}`);
          return { ready: true, marker: verification.marker, verificationCompleted: true };
        }
      }
      return await page.connection.evaluate(`(() => {
      if (location.origin !== ${JSON.stringify(origin)} || !/^\\/console(?:\\/|$)/.test(location.pathname) || document.readyState !== 'complete') return {ready:false,marker:''};
      let user; try { user = JSON.parse(localStorage.getItem('user') || '{}'); } catch {}
      const id=Number(user?.id),ready=Number.isInteger(id) && id>0;
      return {ready,marker:ready ? String(id)+':'+String(performance.timeOrigin) : ''
        ${hasVerificationEndpoint ? ',verificationCompleted:true' : ''}};
    })()`);
    } finally {
      page.connection.close();
    }
  }
  async verifyLogin(account) {
    const origin = siteFor(account);
    const label = this.browserLabel();
    let page;
    try {
      page = await this.page(account, false, { preferConsole: true });
      if (!page)
        return {
          status: 'login',
          message: `账号 ${label} 窗口已关闭，请重新打开完成登录。`,
        };
      if (usesProfileCheckin(account)) {
        const view = await readProfile(page.connection, origin, account.siteUserId);
        const balance = normalizeBalance(view.balance);
        return view.kind === 'identity'
          ? { status: 'authenticated', userId: view.userId, ...(balance !== null ? { balance } : {}) }
          : {
              status: ['challenge', 'blocked', 'rateLimited'].includes(view.kind) ? view.kind : 'login',
              message: '尚未在个人资料页确认账号，请完成登录并进入「个人资料」。',
            };
      }
      const officialConsole = await page.connection.evaluate(
        `location.origin === ${JSON.stringify(origin)} && /^\\/console(?:\\/|$)/.test(location.pathname) && document.readyState === 'complete'`,
      );
      if (!officialConsole)
        return {
          status: 'login',
          message: `请在此账号的 ${label} 窗口完成网站登录和授权。`,
        };
      await throwIfBlocked(page.connection, origin);
      const response = await page.connection.evaluate(pageRequestScript('/api/user/self', 'GET', null, origin));
      const result = classifyResponse(response, 'self');
      const quotaPerUnit = result.status === 'authenticated' ? await readQuotaPerUnit(page.connection) : null;
      const balance =
        result.status === 'authenticated'
          ? balanceFromSelfResponse(response, { expectedUserId: result.userId, quotaPerUnit })
          : null;
      return {
        ...result,
        ...(balance !== null ? { balance } : {}),
        ...(result.status === 'authenticated' && responseProvider(response)
          ? { loginProvider: responseProvider(response) }
          : {}),
        retryAfter: response.retryAfter || '',
      };
    } catch (error) {
      if (error.code === 'BROWSER_UNRESPONSIVE') throw error;
      if (error.code === 'RATE_LIMITED')
        return {
          status: 'rateLimited',
          message: error.message,
          retryAfter: error.retryAfter || '',
        };
      if (error.code === 'ACCESS_BLOCKED')
        return {
          status: 'blocked',
          message: error.message,
          retryAfter: error.retryAfter || '',
        };
      return classifyResponse({ error: error.message }, 'self');
    } finally {
      page?.connection.close();
    }
  }
  async exportSession(account, { background = false, signal } = {}) {
    const origin = siteFor(account);
    let page;
    try {
      page = await this.page(account, background, { background, signal });
      if (!page) return null;
      // Only request this official origin's cookies; never read provider cookies.
      return await exportSessionFromConnection(page.connection, origin);
    } finally {
      page?.connection.close();
      if (background) await this.closeBackground(account);
    }
  }
  async checkProfile(account, options) {
    const page = await this.hiddenPage(account, {
      signal: options.signal,
      renderIfHeadless: true,
      detachClose: options.detachClose === true,
    });
    let result, observer, visible;
    try {
      const origin = siteFor(account);
      let wakePoll = null;
      observer = await watchProfileToday(page.connection, origin, account.siteUserId, {
        onActivity: () => {
          const wake = wakePoll;
          wakePoll = null;
          wake?.();
        },
      });
      const waitForActivity = (ms, signal) =>
        new Promise((resolve, reject) => {
          throwIfAborted(signal);
          let settled = false;
          const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (wakePoll === onWake) wakePoll = null;
            error ? reject(error) : resolve();
          };
          const onWake = () => finish();
          const onAbort = () => finish(abortError());
          wakePoll = onWake;
          const timer = setTimeout(() => finish(), ms);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      // After a fresh preflight in the temporary page, use the user's current
      // profile tab for the click if it is visible. Never reload or focus it.
      const actionPage = async () => {
        if (page.runtime.background) return null; // our own headless tab renders normally
        const tabs = await this.readEndpoint(page.runtime.port, '/json/list');
        for (const tab of tabs) {
          if (
            tab.type !== 'page' ||
            this.hiddenTargets.has(tab.id) ||
            ![`${origin}/profile`, `${origin}/profile/`].includes(tab.url)
          )
            continue;
          const c = await this.connectBrowser(tab.webSocketDebuggerUrl, page.runtime.port);
          c.signal = options.signal;
          try {
            if (await c.evaluate('!document.hidden')) {
              visible = c;
              return c;
            }
          } finally {
            if (visible !== c) c.close();
          }
        }
        return null;
      };
      result = await runProfileCheck(page.connection, origin, account, {
        ...options,
        readToday: account.uncertainSubmission && account.siteUserId ? observer?.read : undefined,
        readBalance: observer?.readBalance,
        actionPage,
        waitForActivity,
      });
      if (result && ['success', 'already'].includes(result.status) && options.canContinue()) options.onResult(result);
      return result;
    } finally {
      observer?.close();
      visible?.close(); // detach only; never close the user's tab
      try {
        await page.connection.close();
      } catch (error) {
        // Never replace a known result with a cleanup error or replay a click.
        if (!result) throw error;
      }
    }
  }
  async readProfileBalance(account, { signal, canContinue = () => true, timeout = 18000 } = {}) {
    if (account.profileLoginRequired) return { balance: null, status: 'login' };
    const origin = siteFor(account);
    const page = await this.hiddenPage(account, { signal, renderIfHeadless: true });
    let observer;
    try {
      observer = await watchProfileToday(page.connection, origin, account.siteUserId);
      const nav = await prepareProfilePage(page.connection, origin);
      if (nav.errorText) return { balance: null, status: 'network', connectionFailure: true };
      return await waitForProfileBalance(page.connection, origin, {
        expectedUserId: account.siteUserId || null,
        readBalance: observer?.readBalance,
        canContinue,
        signal,
        timeout,
        pollMs: 250,
        domSettleMs: 800,
        identityGraceMs: 2500,
      });
    } catch (error) {
      throwIfAborted(signal);
      const failure = networkFailure(error, 'GET');
      return {
        balance: null,
        status: failure.connectionFailure ? 'network' : 'error',
        connectionFailure: failure.connectionFailure === true,
      };
    } finally {
      observer?.close();
      await page.connection.close().catch(() => {});
    }
  }
  async check(account, { signal, detachClose = false } = {}) {
    const origin = siteFor(account);
    const policy = sitePolicy(account);
    const page = await this.hiddenPage(account, { signal, detachClose });
    try {
      if (policy.fallbackProbePath === '/api/status') {
        // Avoid loading the SPA twice on an AgentRouter fallback. A single /api/status
        // document establishes the origin, WAF cookies and quota_per_unit without SPA bursts.
        const navigation = await page.connection.call('Page.navigate', { url: `${origin}/api/status` });
        if (navigation.errorText) throw new Error(`官网页面无法打开：${navigation.errorText}`);
        const currentOrigin = await waitForDocumentOrigin(page.connection, origin, 20000, signal);
        if (currentOrigin !== origin) return { needsLogin: true, close: () => page.connection.close() };
        await throwIfBlocked(page.connection, origin);
        await page.connection
          .evaluate(readStatusDocumentScript(origin, { requireComplete: false }))
          .catch(() => {});
      } else {
        const navigation = await page.connection.call('Page.navigate', { url: `${origin}/` });
        if (navigation.errorText) throw new Error(`官网页面无法打开：${navigation.errorText}`);
        // Chrome's debugging endpoint is available before its first page finishes
        // navigating. Keep this account's task active until that navigation settles.
        const currentOrigin = await waitForDocumentOrigin(page.connection, origin, 20000, signal);
        if (currentOrigin !== origin) return { needsLogin: true, close: () => page.connection.close() };
        await throwIfBlocked(page.connection, origin);
        const currentPath = await page.connection.evaluate('location.pathname');
        if (currentPath === '/' || currentPath === '/api/status') {
          if (currentPath === '/api/status') await this.restoreFromStatusPage(page, origin);
          await this.prepareLoginConfig(page, origin);
          const previousTime = await page.connection.evaluate('performance.timeOrigin');
          const navigation = await page.connection.call('Page.navigate', { url: `${origin}/console` });
          if (navigation.errorText) throw new Error(`官网登录页面无法打开：${navigation.errorText}`);
          await waitForConsoleReload(page.connection, origin, previousTime, 60, signal);
          await throwIfBlocked(page.connection, origin);
        }
      }
      const self = await page.connection.evaluate(pageRequestScript('/api/user/self', 'GET', account.siteUserId, origin));
      const quotaPerUnit = await readQuotaPerUnit(page.connection);
      let pageTaken = false;
      const takePage = policy.reusesPageForRelogin
        ? () => {
            if (pageTaken) return null;
            pageTaken = true;
            return { page };
          }
        : undefined;
      return {
        self,
        ...(quotaPerUnit ? { quotaPerUnit } : {}),
        ...(takePage ? { takePage } : {}),
        refreshSelf: (userId) =>
          page.connection.evaluate(pageRequestScript('/api/user/self', 'GET', userId || account.siteUserId, origin)),
        submit: (userId) =>
          page.connection.evaluate(pageRequestScript(checkinEndpointFor(account), 'POST', userId, origin)),
        loginReward: (userId, now) =>
          page.connection.evaluate(pageRequestScript(loginRewardEndpoint(now), 'GET', userId, origin)),
        exportSession: () => exportSessionFromConnection(page.connection, origin),
        close: () => (pageTaken ? undefined : page.connection.close()),
      };
    } catch (error) {
      await page.connection.close();
      throw error;
    }
  }
  autoRelogin(account, options) {
    return autoReloginFlow(this, account, options);
  }
  relogin(account, options) {
    return manualReloginFlow(this, account, options);
  }
}

module.exports = {
  ChromeProfiles,
  ChromeRuntime,
  CdpConnection,
  findChrome,
  findEdge,
  resolveBrowser,
  detectInstalledBrowsers,
  browserSpec,
  browserLabel,
  missingBrowserError,
  profilePath,
  chromeArguments,
  loadLoginConfig,
  loadLoginConfigInBackground,
  waitForConsolePage,
};
