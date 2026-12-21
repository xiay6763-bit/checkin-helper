'use strict';
const crypto = require('node:crypto');
const { safeMessage, siteFor, normalizeSiteUrl, checkinModeFor, supportsPasswordLogin } = require('./core.cjs');
const { normalizeBalance } = require('./balance.cjs');
const { coerceBrowserId, browserSpec, missingBrowserError } = require('./browser-discovery.cjs');

function createAccountEnrollment({
  getState,
  isQuitting,
  now,
  chromeProfiles,
  loginCredentials,
  queue,
  chromeLoginWatches,
  findChrome,
  resolveBrowser,
  prepareManualRetry,
  cooling,
  saveState,
  publish,
  pauseRequests,
  errorResult,
}) {
  const draftAccounts = new Map(),
    draftOpenTasks = new Map();
  let addOutcome = null;
  const isActive = (draft) => !isQuitting() && !draft.cancelled && draftAccounts.get(draft.id) === draft;
  const labelFor = (draft) => browserSpec(draft?.browser || 'chrome').label;
  async function failDraft(draft, message) {
    if (draftAccounts.get(draft.id) !== draft) return;
    draft.cancelled = true;
    draftAccounts.delete(draft.id);
    chromeLoginWatches.delete(draft.id);
    let cleanupFailed = false;
    try {
      await chromeProfiles.remove(draft);
    } catch {
      cleanupFailed = true;
    }
    const reason = safeMessage(message, 160);
    addOutcome = {
      id: draft.id,
      ok: false,
      message: cleanupFailed ? `${reason} 如有临时 ${labelFor(draft)} 窗口残留，请手动关闭。` : reason,
    };
    publish();
  }
  async function commitDraft(draft, result, credentials = null) {
    const state = getState();
    if (!isActive(draft)) return false;
    if (state.accounts.some((a) => siteFor(a) === siteFor(draft) && a.siteUserId === result.userId)) {
      await failDraft(draft, `该账号已存在，请直接点击「打开 ${labelFor(draft)}」重新登录。`);
      return false;
    }
    const account = {
      id: draft.id,
      name: draft.name,
      siteUrl: siteFor(draft),
      checkinMode: checkinModeFor(draft),
      browser: coerceBrowserId(draft.browser),
      status: 'idle',
      message: '',
      username: safeMessage(result.username, 60),
      siteUserId: result.userId,
    };
    if (['linuxdo', 'github'].includes(result.loginProvider)) account.loginProvider = result.loginProvider;
    const balance = normalizeBalance(result.balance);
    if (balance !== null) {
      account.balance = balance;
      account.balanceUpdatedAt = new Date().toISOString();
    }
    try {
      if (credentials) loginCredentials.save(account, credentials);
      state.accounts.push(account);
      try {
        saveState();
      } catch (error) {
        state.accounts = state.accounts.filter((a) => a !== account);
        throw error;
      }
    } catch {
      try {
        loginCredentials.remove(account);
      } catch {}
      await failDraft(draft, '账号或加密密码保存失败，请重试。');
      return false;
    }
    const message = credentials
      ? '账号已添加，登录密码已加密保存。'
      : draft.rememberPassword
        ? '账号已添加，登录会话已保存。'
        : '账号已添加。';
    draftAccounts.delete(draft.id);
    addOutcome = { id: draft.id, ok: true, message };
    publish();
    return true;
  }
  async function verifyDraft(draft) {
    if (!isActive(draft)) return false;
    if (cooling(draft)) {
      await failDraft(draft, '这个站点的访问已暂停，请等待后重试。');
      return false;
    }
    let result;
    try {
      result = await chromeProfiles.verifyLogin(draft);
    } catch (error) {
      result = error.code === 'BROWSER_UNRESPONSIVE' ? { status: 'network' } : errorResult(error);
    }
    if (!isActive(draft)) return false;
    if (result.status === 'authenticated' && Number.isInteger(result.userId) && result.userId > 0) {
      let credentials = null;
      if (draft.rememberPassword) credentials = await chromeProfiles.takeRememberedLogin(draft, result.userId);
      return commitDraft(draft, result, credentials);
    }
    if (result.status === 'network') {
      draft.stage = 'login';
      draft.verifyFailures = (draft.verifyFailures || 0) + 1;
      draft.message = '连接失败，请检查网络后重试。';
      if (draft.verifyFailures <= 3) {
        draft.lastVerifyMarker = '';
        draft.nextVerifyAt = now() + 5000;
      }
      publish();
      return false;
    }
    if (['rateLimited', 'blocked'].includes(result.status)) pauseRequests(draft, result.retryAfter);
    if (['login', 'challenge'].includes(result.status)) {
      draft.stage = 'login';
      const label = labelFor(draft);
      draft.message =
        result.status === 'challenge' ? `请在 ${label} 完成网页验证和登录。` : `请在 ${label} 完成登录。`;
      publish();
      return false;
    }
    await failDraft(draft, result.message || '官网未能确认登录，请检查网络后重试。');
    return false;
  }

  async function add(value) {
    const state = getState();

    const name = safeMessage(value?.name, 40);
    if (!name) throw new Error('请输入账号备注。');
    const siteUrl = normalizeSiteUrl(value?.siteUrl),
      checkinMode = checkinModeFor({
        siteUrl,
        checkinMode: value?.checkinMode,
      });
    const preference = coerceBrowserId(state.settings?.browser);
    const resolved =
      typeof resolveBrowser === 'function'
        ? resolveBrowser(preference)
        : findChrome?.()
          ? { ...browserSpec('chrome'), executable: findChrome() }
          : null;
    const browserLabelText = resolved?.label || browserSpec(preference).label;
    if (value?.credentials) throw new Error(`请在 ${browserLabelText} 官网登录后添加账号。`);
    const rememberPassword = supportsPasswordLogin({ siteUrl, checkinMode });
    if (state.accounts.length >= 100) throw new Error('最多支持 100 个账号。');
    if (!resolved) throw new Error(missingBrowserError(preference));
    if (isQuitting()) throw new Error('软件正在退出，本次未添加账号。');
    if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
    prepareManualRetry([{ siteUrl }]);
    const draft = {
      id: crypto.randomUUID(),
      name,
      siteUrl,
      checkinMode,
      browser: resolved.id,
      rememberPassword,
      stage: 'opening',
      message: `等待打开 ${resolved.label}…`,
      cancelled: false,
      lastVerifyMarker: '',
    };
    addOutcome = null;
    draftAccounts.set(draft.id, draft);
    publish();
    try {
      const openingTask = queue.run(
        draft.id,
        async () => {
          if (isQuitting() || draft.cancelled || cooling(draft)) throw new Error('本次打开已取消或暂停。');
          await chromeProfiles.open(
            draft,
            (message) => {
              if (!isActive(draft)) return;
              draft.message = message;
              publish();
            },
            { rememberPassword },
          );
        },
        { group: siteFor(draft) },
      );
      draftOpenTasks.set(draft.id, { draft, task: openingTask });
      await openingTask;
      if (!isActive(draft)) throw new Error('本次添加已取消。');
      if (cooling(draft)) throw new Error('这个站点的访问已暂停，请稍后重试。');
      draft.stage = 'login';
      draft.message = rememberPassword
        ? `请在 ${resolved.label} 登录，密码或授权会自动保存。`
        : draft.checkinMode === 'profile'
          ? '请登录并进入「个人资料」以确认添加。'
          : `请在 ${resolved.label} 完成登录，确认后自动添加。`;
      publish();
      return { id: draft.id, pending: true };
    } catch (error) {
      const result = errorResult(error);
      if (['rateLimited', 'blocked'].includes(result.status)) pauseRequests(draft, result.retryAfter);
      if (draftAccounts.get(draft.id) === draft) await failDraft(draft, result.message);
      else if (draft.cancelled) {
        try {
          await chromeProfiles.remove(draft);
        } catch {}
      }
      throw new Error(addOutcome?.id === draft.id ? addOutcome.message : '本次未添加账号。');
    } finally {
      draftOpenTasks.delete(draft.id);
      publish();
    }
  }

  async function cancel(id) {
    const draft = draftAccounts.get(id);
    if (!draft) return { cancelled: false };
    await failDraft(draft, '已取消添加，登录未完成。');
    return { cancelled: true };
  }
  return {
    draftAccounts,
    draftOpenTasks,
    isActive,
    failDraft,
    verifyDraft,
    add,
    cancel,
    get outcome() {
      return addOutcome;
    },
  };
}
module.exports = { createAccountEnrollment };
