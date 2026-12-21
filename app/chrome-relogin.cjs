'use strict';
const { siteFor, classifyResponse } = require('./core.cjs');
const { loginRewardEndpoint } = require('./login-reward.cjs');
const { pageRequestScript } = require('./page-request.cjs');
const { providers, loginProvider, responseProvider, resumeOAuth } = require('./oauth-login.cjs');
const { resumePassword } = require('./password-login.cjs');
const { syncWebsiteSession } = require('./website-session.cjs');
const { loadLoginConfig, waitForConsolePage, showMaximized } = require('./chrome-page-flow.cjs');
const { exportSessionFromConnection } = require('./chrome-connection.cjs');
const { applyJitter, waitForRetry } = require('./network.cjs');

async function autoReloginFlow(
  profiles,
  account,
  {
    canContinue = () => true,
    onProgress = () => {},
    credentials = null,
    signal,
    detachClose = false,
    reusedPage = null,
    stepDelayMs = 700,
    jitterRatio = 0.25,
    random = Math.random,
    sleep = waitForRetry,
  } = {},
) {
  const origin = siteFor(account),
    page = reusedPage?.page || (await profiles.hiddenPage(account, { signal, detachClose }));
  let loggedOut = false,
    handedOff = false,
    selectedProvider = '';
  const pace = async () => {
    if (stepDelayMs > 0) {
      const wait = applyJitter(stepDelayMs, jitterRatio, { floor: 250, random });
      await sleep(wait, signal);
    }
    return canContinue();
  };
  const outcome = (result) => ({
    result: result && {
      ...result,
      ...(selectedProvider ? { loginProvider: selectedProvider } : {}),
    },
    needsRelogin: !loggedOut && !result?.identityMismatch,
    watch: false,
  });
  try {
    if (!canContinue()) return { result: null };
    const config = JSON.parse(await loadLoginConfig(page.connection, origin, 25000, signal));
    const storedUser = await page.connection.evaluate(`(() => {
      if(location.origin!==${JSON.stringify(origin)})return null;
      try {
        const user=JSON.parse(localStorage.getItem('user') || 'null');
        if(!user || typeof user!=='object')return null;
        const id=Number(user.id);
        if(!Number.isSafeInteger(id) || id<=0)return null;
        return {id,linux_do_id:user.linux_do_id,github_id:user.github_id};
      } catch {return null;}
    })()`);
    const savedUserId = Number(account.siteUserId);
    const storedMatchesAccount = Number.isSafeInteger(savedUserId) && savedUserId > 0 && storedUser?.id === savedUserId;
    const storedProvider = storedMatchesAccount ? loginProvider(storedUser) : '';
    let provider = account.loginProvider || storedProvider;
    const hasLoginMethod =
      !!credentials || !!(providers[provider] && config[providers[provider].flag] === true && config[providers[provider].client]);
    const checkedSelfStatus = reusedPage?.checkedSelfStatus || '';
    let shouldLogout = checkedSelfStatus === 'login' ? false : storedMatchesAccount || checkedSelfStatus === 'authenticated';
    // When Chrome's own frontend cache (or an immediately preceding check on this
    // same page) already confirms the state and the login method is ready, skip
    // the redundant pre-logout /api/user/self request; post-login /api/user/self
    // still verifies identity before any confirmation.
    const canSkipPreLogoutSelf =
      checkedSelfStatus === 'login' ||
      ((storedMatchesAccount || checkedSelfStatus === 'authenticated') && hasLoginMethod);
    if (!canSkipPreLogoutSelf) {
      if (!(await pace())) return { result: null };
      const self = await page.connection.evaluate(
        pageRequestScript('/api/user/self', 'GET', account.siteUserId, origin),
      );
      const identity = classifyResponse(self, 'self');
      if (identity.status === 'authenticated' && account.siteUserId && identity.userId !== account.siteUserId) {
        return outcome({
          status: 'login',
          identityMismatch: true,
          message: '浏览器登录的账号与已保存账号不一致，请切回原账号。',
        });
      }
      if (!['authenticated', 'login'].includes(identity.status))
        return outcome({
          ...identity,
          retryAfter: self.retryAfter,
          ...(identity.status === 'challenge' ? { verificationEndpoint: '/api/user/self' } : {}),
        });
      provider = responseProvider(self) || provider;
      shouldLogout = identity.status === 'authenticated';
    }
    selectedProvider = provider;
    const browserLabel = profiles.browserLabel?.() || 'Chrome';
    const spec = providers[provider];
    if (!credentials && (!spec || config[spec.flag] !== true || !config[spec.client])) {
      return outcome({
        status: 'login',
        message: `请点击「打开 ${browserLabel}」登录，密码登录会自动保存。`,
      });
    }
    if (credentials && config.turnstile_check)
      return outcome({
        status: 'challenge',
        message: `官网已开启登录验证码，请点击「打开 ${browserLabel}」登录。`,
      });
    if (!canContinue()) return { result: null };
    onProgress(
      credentials
        ? '正在后台使用密码登录…'
        : `正在后台复用 ${provider === 'linuxdo' ? 'Linux DO' : 'GitHub'} 登录…`,
    );
    if (shouldLogout) {
      if (!(await pace())) return { result: null };
      const response = await page.connection.evaluate(
        pageRequestScript('/api/user/logout', 'GET', account.siteUserId, origin),
      );
      const result = classifyResponse(response);
      if (!['success', 'login'].includes(result.status))
        return outcome({ ...result, retryAfter: response.retryAfter });
    }
    loggedOut = true;
    await page.connection.evaluate(`if(location.origin===${JSON.stringify(origin)})localStorage.removeItem('user')`);
    if (!(await pace())) return { result: null };
    const login = credentials
      ? await resumePassword(page.connection, account, credentials, config, {
          canContinue,
        })
      : await resumeOAuth(page.connection, account, provider, config, {
          canContinue,
        });
    if (!login || login.status !== 'authenticated') return outcome(login);
    if (!(await pace())) return { result: null };
    const refreshed = await page.connection.evaluate(
      pageRequestScript('/api/user/self', 'GET', account.siteUserId, origin),
    );
    if (credentials && canContinue())
      await syncWebsiteSession(page.connection, account, refreshed).catch(() => false);
    const quotaPerUnit = Number(config?.quota_per_unit) > 0 ? Number(config.quota_per_unit) : undefined;
    handedOff = true;
    let pacedFirstReward = false;
    return {
      self: refreshed,
      autoRelogin: true,
      loginProvider: provider,
      ...(quotaPerUnit ? { quotaPerUnit } : {}),
      refreshSelf: (userId) =>
        page.connection.evaluate(pageRequestScript('/api/user/self', 'GET', userId || account.siteUserId, origin)),
      loginReward: async (userId, now) => {
        if (!pacedFirstReward) {
          pacedFirstReward = true;
          if (!(await pace())) return { error: 'cancelled', cancelled: true };
        }
        return page.connection.evaluate(pageRequestScript(loginRewardEndpoint(now), 'GET', userId, origin));
      },
      exportSession: () => exportSessionFromConnection(page.connection, origin),
      close: () => page.connection.close(),
    };
  } finally {
    if (!handedOff) await page.connection.close();
  }
}

async function manualReloginFlow(profiles, account, { rememberPassword = false } = {}) {
  const origin = siteFor(account);
  const browserLabel = profiles.browserLabel?.() || 'Chrome';
  await profiles.open(account, undefined, { rememberPassword });
  const page = await profiles.page(account, false);
  if (!page) {
    if (rememberPassword) profiles.stopRememberingLogin?.(account);
    throw new Error(`${browserLabel} 窗口已关闭，请重新打开。`);
  }
  try {
    const response = await page.connection.evaluate(
      pageRequestScript('/api/user/logout', 'GET', account.siteUserId, origin),
    );
    const result = classifyResponse(response);
    if (['rateLimited', 'blocked'].includes(result.status)) {
      const error = new Error(result.message);
      error.code = result.status === 'rateLimited' ? 'RATE_LIMITED' : 'ACCESS_BLOCKED';
      error.retryAfter = response.retryAfter;
      throw error;
    }
    if (!['success', 'login'].includes(result.status)) {
      const hint = await profiles.loginStatus(account);
      return {
        marker: hint?.marker || '',
        message: `请在 ${browserLabel} 中退出并重新登录。`,
      };
    }
    // The site's own logout endpoint only ends this site's session. Provider
    // cookies (GitHub/Linux DO) stay in the independent browser profile.
    await page.connection.evaluate(`if(location.origin===${JSON.stringify(origin)})localStorage.removeItem('user')`);
    const previous = await page.connection.evaluate('performance.timeOrigin');
    const navigation = await page.connection.call('Page.navigate', {
      url: `${origin}/login`,
    });
    if (navigation.errorText) throw new Error(`登录页无法打开：${navigation.errorText}`);
    await waitForConsolePage(page.connection, origin, previous);
    await showMaximized(page);
    return {
      marker: '',
      message: `请在 ${browserLabel} 中重新登录，完成后会自动核对签到。`,
    };
  } catch (error) {
    if (rememberPassword) profiles.stopRememberingLogin?.(account);
    throw error;
  } finally {
    page.connection.close();
  }
}

module.exports = { autoReloginFlow, manualReloginFlow };
