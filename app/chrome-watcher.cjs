'use strict';
const { browserLabel } = require('./browser-discovery.cjs');

function createChromeWatcher({
  getState,
  isQuitting,
  Date,
  chromeProfiles,
  loginCredentials,
  enrollment,
  queue,
  isAccountBusy,
  chromeLoginWatches,
  apiSessions,
  isProfileCheckin = () => false,
  supportsPasswordLogin = () => false,
  siteFor,
  completedToday,
  cooling,
  autoPaused,
  enqueueCheck,
  saveState,
  publish,
  safeMessage,
}) {
  let watchingChrome = false;

  async function watchChromeLogin() {
    if (isQuitting() || watchingChrome) return;
    watchingChrome = true;
    const state = getState();
    try {
      for (const draft of [...enrollment.draftAccounts.values()]) {
        if (
          draft.cancelled ||
          draft.stage === 'opening' ||
          draft.stage === 'verifying' ||
          Date.now() < (draft.nextVerifyAt || 0)
        )
          continue;
        if (cooling(draft)) {
          await enrollment.failDraft(draft, '这个站点的访问已暂停，请等待后重试。');
          continue;
        }
        let candidate;
        try {
          candidate = await chromeProfiles.loginStatus(draft);
        } catch {
          continue;
        }
        if (!enrollment.isActive(draft)) continue;
        if (!candidate) {
          await enrollment.failDraft(draft, `${browserLabel(draft.browser)} 窗口已关闭，登录未完成。`);
          continue;
        }
        if (!candidate.ready) {
          draft.lastVerifyMarker = '';
          continue;
        }
        if (!candidate.marker || candidate.marker === draft.lastVerifyMarker) continue;
        draft.lastVerifyMarker = candidate.marker;
        draft.stage = 'verifying';
        draft.message = '正在确认登录状态…';
        publish();
        const task = queue.run(draft.id, () => enrollment.verifyDraft(draft), {
          group: siteFor(draft),
        });
        task.then(
          (committed) => {
            if (committed && !isQuitting() && !autoPaused(draft)) void enqueueCheck(draft.id, 'login', true);
            publish();
          },
          (error) => {
            void enrollment.failDraft(draft, safeMessage(error.message));
          },
        );
      }
      if (enrollment.draftAccounts.size) return;
      const candidates = [];
      for (const [id, marker] of [...chromeLoginWatches]) {
        const account = state.accounts.find((a) => a.id === id);
        if (!account || completedToday(account)) {
          if (account) chromeProfiles.stopRememberingLogin?.(account);
          chromeLoginWatches.delete(id);
          continue;
        }
        if (cooling(account) || autoPaused(account)) continue;
        if (isAccountBusy(id)) continue;
        candidates.push({ id, marker, account });
      }
      const probes = await Promise.allSettled(
        candidates.map(async (item) => ({
          ...item,
          result: await chromeProfiles.loginStatus(item.account),
        })),
      );
      for (const settled of probes) {
        if (settled.status !== 'fulfilled') continue;
        const { id, marker, account, result } = settled.value;
        if (isQuitting() || !chromeLoginWatches.has(id) || completedToday(account) || isAccountBusy(id)) continue;
        if (cooling(account) || autoPaused(account)) continue;
        try {
          if (!result) {
            chromeProfiles.stopRememberingLogin?.(account);
            chromeLoginWatches.delete(id);
          } else if (!result.ready) chromeLoginWatches.set(id, '');
          else if (result.marker && result.marker !== marker) {
            if (isProfileCheckin(account) && (account.profileLoginRequired || account.uncertainSubmission)) {
              // Only the user's visible, authenticated profile unlocks a legacy account.
              // A hidden task or an old API snapshot must never clear this gate.
              if (
                !Number.isSafeInteger(result.userId) ||
                result.userId <= 0 ||
                (account.siteUserId && account.siteUserId !== result.userId)
              ) {
                chromeLoginWatches.set(id, result.marker);
                account.status = 'login';
                account.message = '个人资料用户 ID 与此账号不符，请切回原账号。';
                saveState();
                publish();
                continue;
              }
              account.siteUserId = result.userId;
              delete account.profileLoginRequired;
              account.status = account.uncertainSubmission ? 'unknown' : 'idle';
              account.message = account.uncertainSubmission ? '账号已确认，正在复查上次结果…' : '账号已确认，正在核对签到…';
              saveState();
              publish();
            }
            if (
              loginCredentials &&
              supportsPasswordLogin(account) &&
              Number.isInteger(account.siteUserId) &&
              account.siteUserId > 0
            ) {
              const credentials = await chromeProfiles
                .takeRememberedLogin?.(account, account.siteUserId)
                .catch(() => null);
              if (credentials) {
                try {
                  loginCredentials.save(account, credentials);
                } catch {}
              }
            }
            chromeLoginWatches.delete(id);
            if (!isProfileCheckin(account)) apiSessions.invalidate(account);
            void enqueueCheck(id, 'login', !result.verificationCompleted);
          }
        } catch {}
      }
    } finally {
      watchingChrome = false;
    }
  }

  return { watchChromeLogin };
}

module.exports = { createChromeWatcher };
