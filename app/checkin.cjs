'use strict';
const { classifyResponse, checkinModeFor, usesLoginReward, beijingClock, PROFILE_LOGIN_MESSAGE } = require('./core.cjs');
const { classifyLoginReward, loginRewardEndpoint } = require('./login-reward.cjs');
const { responseProvider } = require('./oauth-login.cjs');
const { networkFailure, throwIfAborted, waitForRetry } = require('./network.cjs');
const fallbackStatuses = new Set(['login', 'challenge']);
const needsBrowser = (result) => fallbackStatuses.has(result.status) || result.verificationRequired === true;

function pendingVerification(result) {
  if (result.status !== 'challenge') return result;
  return {
    ...result,
    status: 'unknown',
    verificationRequired: true,
    message: '请打开 Chrome 验证后重试。',
  };
}

class CheckinService {
  constructor(
    api,
    chrome,
    {
      now = () => new Date(),
      getCredentials = () => null,
      sleep = waitForRetry,
      retryDelays = [5000, 15000, 30000],
      rewardRetryDelays = [1500, 3500],
    } = {},
  ) {
    this.api = api;
    this.chrome = chrome;
    this.now = now;
    this.getCredentials = getCredentials;
    this.sleep = sleep;
    this.retryDelays = retryDelays;
    this.rewardRetryDelays = rewardRetryDelays;
  }
  async capture(account, background, signal, selfResponse = null, check = null) {
    let snapshot = null;
    if (typeof check?.exportSession === 'function') {
      snapshot = await check.exportSession().catch(() => null);
    }
    if (!snapshot) {
      snapshot = await this.chrome.exportSession(account, {
        background,
        signal,
      });
    }
    return snapshot ? this.api.import(account, snapshot, selfResponse) : false;
  }
  async evaluate(
    account,
    check,
    canContinue,
    onConfirmed = null,
    onResult = () => {},
    onMutation = () => {},
    { afterRelogin = false, onProgress = () => {}, signal, keepAliveWhen = null } = {},
  ) {
    let keptAlive = false;
    const finish = (value) => {
      if (value && canContinue() && typeof keepAliveWhen === 'function' && keepAliveWhen(value)) {
        keptAlive = true;
      }
      return value;
    };
    try {
      if (check.needsLogin)
        return finish({
          status: 'login',
          message: '请在 Chrome 完成登录。',
        });
      const self = {
        ...classifyResponse(check.self, 'self', { quotaPerUnit: check.quotaPerUnit }),
        retryAfter: check.self?.retryAfter,
      };
      const rewardCanConfirmIdentity =
        usesLoginReward(account) &&
        self.status === 'challenge' &&
        Number.isSafeInteger(account.siteUserId) &&
        account.siteUserId > 0 &&
        typeof check.loginReward === 'function';
      if (self.status !== 'authenticated' && !rewardCanConfirmIdentity)
        return finish({ ...self, ...(self.status === 'challenge' ? { verificationEndpoint: '/api/user/self' } : {}) });
      if (self.status === 'authenticated' && account.siteUserId && Number(account.siteUserId) !== self.userId) {
        return finish({
          status: 'login',
          identityMismatch: true,
          message: '浏览器登录的账号与已保存账号不一致，请切回原账号。',
        });
      }
      if (!canContinue()) return null;
      let result,
        rewardRetried = false;
      if (usesLoginReward(account)) {
        const userId = rewardCanConfirmIdentity ? account.siteUserId : self.userId;
        for (let attempt = 0; ; attempt++) {
          const now = this.now();
          const response = await check.loginReward(userId, now);
          if (!canContinue()) return null;
          result = { ...classifyLoginReward(response, userId, now), retryAfter: response.retryAfter };
          // Only an authenticated, same-account reward entry proves success if
          // /self is challenged. Empty or unrelated records never permit login.
          if (rewardCanConfirmIdentity) {
            if (!['already', 'rateLimited', 'blocked'].includes(result.status))
              result = { ...self, verificationEndpoint: '/api/user/self' };
            if (result.status === 'already') result.userId = userId;
            break;
          }
          result = {
            ...result,
            ...(result.status === 'challenge' ? { verificationEndpoint: loginRewardEndpoint(now) } : {}),
            username: self.username,
            userId,
          };
          if (
            result.status !== 'pending' ||
            !(afterRelogin || check.autoRelogin) ||
            attempt >= this.rewardRetryDelays.length ||
            !canContinue()
          ) break;
          rewardRetried = true;
          onProgress('登录完成，正在等待更新签到记录…');
          await this.sleep(this.rewardRetryDelays[attempt], signal);
          if (!canContinue()) return null;
        }
        result = pendingVerification(result);
      } else {
        onMutation('submission');
        const response = await check.submit(self.userId);
        result = {
          ...classifyResponse(response),
          retryAfter: response.retryAfter,
          username: self.username,
          userId: self.userId,
        };
      }
      const provider = responseProvider(check.self) || check.loginProvider;
      if (provider) result.loginProvider = provider;
      const confirmed = ['success', 'already'].includes(result.status) && canContinue();
      let verifiedSelf = self.status === 'authenticated' ? check.self : null;
      if (confirmed) {
        let balance = self.status === 'authenticated' && typeof self.balance === 'number' ? self.balance : null;
        const needsRefresh =
          !rewardCanConfirmIdentity &&
          typeof check.refreshSelf === 'function' &&
          (balance === null || result.status === 'success' || (rewardRetried && (afterRelogin || check.autoRelogin)));
        if (needsRefresh) {
          try {
            const latestSelf = await check.refreshSelf(result.userId);
            const latestIdentity = classifyResponse(latestSelf, 'self', { quotaPerUnit: check.quotaPerUnit });
            if (latestIdentity.status === 'authenticated' && latestIdentity.userId === result.userId) {
              verifiedSelf = latestSelf;
              if (typeof latestIdentity.balance === 'number') balance = latestIdentity.balance;
            }
          } catch {}
        }
        if (balance !== null) result.balance = balance;
        onResult(result);
      }
      if (
        onConfirmed &&
        (['success', 'already'].includes(result.status) || check.autoRelogin) &&
        canContinue()
      ) {
        // Preserve refreshed cookies before the temporary background browser exits.
        // A cache failure must not discard a result already confirmed by the site.
        try {
          await onConfirmed(verifiedSelf);
        } catch {}
      }
      return finish(result);
    } finally {
      if (!keptAlive) await check.close?.();
    }
  }
  beginRelogin(onProgress) {
    const message = '请点击「打开 Chrome」重新登录签到。';
    onProgress(message);
    return {
      result: { status: 'login', message },
      watch: false,
      needsRelogin: true,
      marker: '',
    };
  }
  async automaticRelogin(
    account,
    { onProgress, canContinue, onResult, signal, onMutation, detachClose = false, reusedPage = null },
  ) {
    let handedToAutoRelogin = false;
    try {
      if (!canContinue()) return { result: null };
      onProgress('正在后台自动重新登录…');
      let credentials;
      try {
        credentials = this.getCredentials(account);
      } catch {
        return {
          result: {
            status: 'login',
            message: '已保存的登录密码无法读取，请点击「打开 Chrome」重新登录。',
          },
          watch: false,
        };
      }
      this.api.invalidate(account);
      onMutation?.('login');
      handedToAutoRelogin = true;
      const attempt = await this.chrome.autoRelogin(account, {
        onProgress,
        canContinue,
        credentials,
        signal,
        detachClose,
        ...(reusedPage ? { reusedPage } : {}),
      });
      if (Object.hasOwn(attempt, 'result')) return attempt;
      if (!canContinue()) {
        await attempt.close?.();
        return { result: null };
      }
      const result = await this.evaluate(
        account,
        attempt,
        canContinue,
        (verifiedSelf) => this.capture(account, false, signal, verifiedSelf, attempt),
        onResult,
        onMutation,
        { afterRelogin: true, onProgress, signal },
      );
      const outcome = await this.finish(
        account,
        { result },
        {
          afterRelogin: true,
          onProgress,
          canContinue,
          onResult,
          signal,
          onMutation,
        },
      );
      return { ...outcome, autoRelogin: attempt.autoRelogin };
    } finally {
      if (!handedToAutoRelogin) await reusedPage?.page?.connection.close?.();
    }
  }
  async finish(
    account,
    outcome,
    { afterRelogin, onProgress, canContinue, onResult, signal, onMutation, detachClose = false, takePage = null },
  ) {
    if (!canContinue()) return { result: null };
    if (usesLoginReward(account) && outcome.result?.status === 'pending') {
      if (!afterRelogin && checkinModeFor(account) === 'relogin')
        return this.chrome.autoRelogin
          ? this.automaticRelogin(
              {
                ...account,
                ...(outcome.result.loginProvider ? { loginProvider: outcome.result.loginProvider } : {}),
              },
              {
                onProgress,
                canContinue,
                onResult,
                signal,
                onMutation,
                detachClose,
                reusedPage: takePage?.() || null,
              },
            )
          : this.beginRelogin(onProgress);
      return {
        result: {
          ...outcome.result,
          status: 'unknown',
          message: '暂未查到今日记录，稍后重试。',
        },
      };
    }
    return outcome;
  }
  async run(account, options = {}) {
    options = {
      ...options,
      afterRelogin:
        options.afterRelogin ||
        (usesLoginReward(account) && account.lastReloginDay === beijingClock(this.now()).day),
    };
    const { signal, canContinue = () => true, onProgress = () => {} } = options;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      if (!canContinue()) return { result: null };
      let mutation = '',
        outcome;
      try {
        outcome = await this.attempt(account, {
          ...options,
          onMutation: (kind) => {
            mutation = kind;
            options.onMutation?.(kind);
          },
        });
      } catch (error) {
        throwIfAborted(signal);
        const failure = networkFailure(error, mutation === 'submission' ? 'POST' : 'GET');
        if (!failure.connectionFailure && !failure.uncertainSubmission) throw error;
        outcome = { result: classifyResponse(failure) };
      }
      const result = outcome.result;
      if (!result?.retryable || (mutation && !result.notSent) || attempt >= this.retryDelays.length || !canContinue())
        return outcome;
      const wait = this.retryDelays[attempt];
      onProgress(`网络连接失败，${wait / 1000} 秒后重试（${attempt + 1}/${this.retryDelays.length}）…`);
      await this.sleep(wait, signal);
      await this.api.reconnect?.(account);
    }
  }
  async attempt(
    account,
    {
      onProgress = () => {},
      canContinue = () => true,
      afterRelogin = false,
      onResult = () => {},
      onPrewarmReady = null,
      detachClose = false,
      signal,
      onMutation,
      profileReadOnly = false,
    } = {},
  ) {
    if (!canContinue()) return { result: null };
    const options = {
      onProgress,
      canContinue,
      afterRelogin,
      onResult,
      onPrewarmReady,
      detachClose,
      signal,
      onMutation,
    };
    if (checkinModeFor(account) === 'profile') {
      if (account.profileLoginRequired)
        return { result: { status: 'login', message: PROFILE_LOGIN_MESSAGE }, pacing: 'none' };
      onProgress('正在检查个人资料签到…');
      return { result: await this.chrome.checkProfile(account, { ...options, profileReadOnly }) };
    }
    if (checkinModeFor(account) === 'relogin' && !afterRelogin && !usesLoginReward(account)) {
      return { ...this.beginRelogin(onProgress), pacing: 'none' };
    }
    onProgress(usesLoginReward(account) ? '正在核对今日签到记录…' : '正在后台签到…');
    let check = await this.api.check(account, { signal });
    let usedChrome = false;
    if (!check && canContinue()) {
      onProgress('正在读取 Chrome 登录状态…');
      // Migration reads only this profile's site cookies, without loading a page.
      // An unavailable/locked profile may still be recovered by its normal window.
      usedChrome = true;
      try {
        await this.capture(account, true, signal);
      } catch {}
      if (canContinue()) check = await this.api.check(account, { signal });
    }
    if (!canContinue()) {
      await check?.close?.();
      return { result: null };
    }
    if (check) {
      const result = await this.evaluate(account, check, canContinue, null, onResult, onMutation, options);
      if (!result || !needsBrowser(result) || result.identityMismatch) {
        const finished = await this.finish(account, { result }, options);
        if (!finished.autoRelogin && !finished.needsRelogin && !usedChrome) {
          return { ...finished, pacing: 'light' };
        }
        return finished;
      }
      this.api.invalidate(account);
    }
    if (!canContinue()) return { result: null };
    onProgress('正在后台确认登录状态…');
    check = await this.chrome.check(account, { signal, detachClose });
    if (!canContinue()) {
      await check.close?.();
      return { result: null };
    }
    const canReuseForRelogin =
      usesLoginReward(account) &&
      checkinModeFor(account) === 'relogin' &&
      !afterRelogin &&
      typeof this.chrome.autoRelogin === 'function' &&
      typeof check.takePage === 'function';
    let handoffCheck = null;
    const result = await this.evaluate(
      account,
      check,
      canContinue,
      (verifiedSelf) => this.capture(account, false, signal, verifiedSelf, check),
      onResult,
      onMutation,
      {
        afterRelogin,
        onProgress,
        signal,
        keepAliveWhen: (evaluated) => {
          const keep =
            canReuseForRelogin &&
            !evaluated.identityMismatch &&
            (evaluated.status === 'login' || evaluated.status === 'pending');
          if (keep) handoffCheck = check;
          return keep;
        },
      },
    );
    try {
      if (
        usesLoginReward(account) &&
        checkinModeFor(account) === 'relogin' &&
        !afterRelogin &&
        result?.status === 'login' &&
        !result.identityMismatch &&
        this.chrome.autoRelogin
      ) {
        const reusedPage = handoffCheck?.takePage?.() || null;
        if (reusedPage) {
          reusedPage.checkedSelfStatus = 'login';
          handoffCheck = null;
        }
        return await this.automaticRelogin(account, {
          onProgress,
          canContinue,
          onResult,
          signal,
          onMutation,
          detachClose,
          reusedPage,
        });
      }
      if (result && fallbackStatuses.has(result.status) && !result.identityMismatch && !result.verificationEndpoint) {
        result.message =
          result.status === 'challenge'
            ? '需要网页验证，请点击「打开 Chrome」完成后重试。'
            : '登录已过期，请点击「打开 Chrome」重新登录。';
      }
      const watch = !!result && needsBrowser(result);
      const hint = watch ? await this.chrome.loginStatus(account).catch(() => null) : null;
      const takePage = handoffCheck
        ? () => {
            const taken = handoffCheck?.takePage?.() || null;
            if (taken) {
              taken.checkedSelfStatus = 'authenticated';
              handoffCheck = null;
            }
            return taken;
          }
        : null;
      return await this.finish(account, { result, watch, marker: hint?.marker || '' }, { ...options, takePage });
    } finally {
      await handoffCheck?.close?.();
    }
  }
}

module.exports = { CheckinService };
