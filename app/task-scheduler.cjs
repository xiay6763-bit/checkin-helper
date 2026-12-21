'use strict';
const { siteFor, checkinModeFor, usesLoginReward } = require('./core.cjs');
const { TaskRuns } = require('./task-runs.cjs');

function createTaskScheduler({
  getState,
  isQuitting,
  isSmoke,
  Date,
  beijingClock,
  completedToday,
  dueAccounts,
  startupAccounts,
  queue,
  draftAccounts,
  loadingWindows,
  isOpening = (id) => loadingWindows.has(id),
  chromeLoginWatches,
  chromeProfiles = null,
  checkinService,
  apiSessions,
  getAccount,
  cooling,
  autoPaused,
  record,
  recordSmoothRun = () => {},
  prepareManualRetry,
  saveState,
  publish,
  notifyResult,
  errorResult,
}) {
  const activeRuns = new TaskRuns(),
    checkJobs = new Map(),
    stoppedDays = new Map();
  let currentBatch = null;
  function batchState(batch = currentBatch) {
    if (!batch) return null;
    const items = [...batch.items.values()],
      count = (status) => items.filter((item) => item.status === status).length;
    const queued = count('queued'),
      running = count('running'),
      cancelled = count('cancelled'),
      paused = count('paused'),
      networkSkipped = count('networkSkipped'),
      challengeSkipped = count('challengeSkipped');
    return {
      total: items.length,
      queued,
      running,
      networkSkipped,
      challengeSkipped,
      success: count('success'),
      waiting: count('waiting'),
      failed: count('failed'),
      cancelled,
      paused,
      active: queued + running > 0,
      stopRequested: batch.stopRequested,
    };
  }

  function nextRunText() {
    const state = getState();
    if (!state.settings.dailyEnabled) return '';
    const { day, time } = beijingClock(),
      at = state.settings.dailyTime;
    if (time < at) return `下次执行：${day} ${at}`;
    const due = dueAccounts(state.accounts, state.settings).filter((id) => {
      const a = getAccount(id);
      return !cooling(a) && !autoPaused(a);
    });
    if (due.length) {
      if (draftAccounts.size) return '等待新账号登录结束后执行';
      if (batchState()?.active) return '今日任务正在处理';
      if (due.every((id) => chromeLoginWatches.has(id))) return '等待账号完成登录或网页验证';
      return '今日任务待执行（约 30 秒内）';
    }
    const tomorrow = beijingClock(new Date(Date.now() + 86400000)).day;
    return `下次执行：${tomorrow} ${at}`;
  }

  function finishBatch(batch) {
    const info = batchState(batch);
    if (info.active || batch.notified) return;
    batch.notified = true;
    if (!batch.stopRequested) {
      for (const [site, count] of batch.fullSiteCounts || []) {
        if (
          count >= 2 &&
          !batch.riskSites?.has(site) &&
          !batch.networkSites.has(site) &&
          !batch.challengeSites.has(site)
        ) {
          recordSmoothRun(site);
        }
      }
    }
    const details = [
      `已确认 ${info.success} 个`,
      info.waiting ? `${info.waiting} 个待确认或需要登录验证` : '',
      info.failed ? `${info.failed} 个未完成` : '',
      info.paused ? `${info.paused} 个因限流跳过` : '',
      info.networkSkipped ? `${info.networkSkipped} 个因连接失败跳过` : '',
      info.challengeSkipped ? `${info.challengeSkipped} 个因网页验证跳过` : '',
      info.cancelled ? `${info.cancelled} 个已停止` : '',
    ]
      .filter(Boolean)
      .join('，');
    notifyResult(
      info.waiting ? '签到需要处理' : batch.stopRequested ? '签到批次已停止' : '签到任务已结束',
      details + '。',
    );
  }

  async function checkAccount(id, afterRelogin = false, job = null, { setPacing = () => {}, prewarmNext = () => {} } = {}) {
    const account = getAccount(id);
    if (isQuitting() || completedToday(account) || cooling(account)) {
      setPacing('none');
      return;
    }
    account.status = 'running';
    account.message = checkinModeFor(account) === 'profile' ? '正在检查个人资料签到…' : '正在后台签到…';
    publish();
    const run = activeRuns.start(id);
    let confirmed = false;
    try {
      if (job?.refreshConnection) await apiSessions.reconnect(account);
      const outcome = await checkinService.run(account, {
        afterRelogin,
        profileReadOnly: !!account.uncertainSubmission && !job?.sources.has('manual') && !job?.sources.has('login'),
        detachClose: true,
        onPrewarmReady: () => {
          if (!run.cancelled && !isQuitting()) prewarmNext();
        },
        signal: run.controller.signal,
        onMutation: (kind) => {
          if (kind === 'submission') run.submitted = true;
        },
        canContinue: () => !run.cancelled && !isQuitting() && !cooling(account),
        onResult: (result) => {
          if (!run.cancelled && !isQuitting()) {
            confirmed = true;
            record(account, result);
            prewarmNext();
          }
        },
        onProgress: (message) => {
          if (!run.cancelled) {
            account.message = message;
            publish();
          }
        },
      });
      if (run.cancelled) return;
      if (outcome.pacing) setPacing(outcome.pacing);
      if (
        job &&
        (!outcome.pacing || outcome.pacing === 'full') &&
        ['success', 'already'].includes(outcome.result?.status)
      ) {
        const site = siteFor(account);
        job.batch.fullSiteCounts?.set(site, (job.batch.fullSiteCounts.get(site) || 0) + 1);
      }
      if (outcome.result) {
        if (outcome.result.connectionFailure && job) job.batch.networkSites.add(siteFor(account));
        if ((outcome.result.status === 'challenge' || outcome.result.verificationRequired === true) && job) {
          job.batch.challengeSites.add(siteFor(account));
          job.batch.riskSites?.add(siteFor(account));
        }
        if (['rateLimited', 'blocked', 'error', 'unknown'].includes(outcome.result.status) && job) {
          job.batch.riskSites?.add(siteFor(account));
        }
        const prevPendingRelogin = account.pendingRelogin,
          prevSiteUserId = account.siteUserId,
          prevLastReloginDay = account.lastReloginDay;
        if (outcome.needsRelogin) account.pendingRelogin = true;
        else if (
          outcome.needsRelogin === false ||
          outcome.result.identityMismatch ||
          ['success', 'already'].includes(outcome.result.status) ||
          afterRelogin ||
          outcome.autoRelogin
        )
          account.pendingRelogin = false;
        if (outcome.result.userId) account.siteUserId = outcome.result.userId;
        if (
          (outcome.autoRelogin || (afterRelogin && outcome.result.userId)) &&
          !outcome.result.identityMismatch &&
          checkinModeFor(account) === 'relogin'
        )
          account.lastReloginDay = beijingClock().day;
        if (confirmed) {
          if (
            account.pendingRelogin !== prevPendingRelogin ||
            account.siteUserId !== prevSiteUserId ||
            account.lastReloginDay !== prevLastReloginDay
          ) {
            saveState();
          }
          publish();
        } else record(account, outcome.result);
      }
      if (outcome.watch && !job?.batch.stopRequested) chromeLoginWatches.set(id, outcome.marker);
    } catch (error) {
      if (!run.cancelled && !confirmed) record(account, errorResult(error));
    } finally {
      activeRuns.delete(id);
      run.finish();
      if (job?.prewarmed) {
        void chromeProfiles?.closeBackground?.(account, { asyncPrune: true, asyncClose: true }).catch(() => {});
      }
      if (account.status === 'running' && cooling(account)) {
        account.status = 'rateLimited';
        account.message = '该站点已暂停访问。';
        saveState();
      }
      publish();
    }
  }

  function enqueueCheck(id, source = 'manual', afterRelogin = false) {
    const state = getState();
    const account = getAccount(id);
    const explicitRetry = source === 'manual' || source === 'startup';
    if (completedToday(account) || (source !== 'manual' && account.uncertainSubmission && checkinModeFor(account) !== 'profile'))
      return Promise.resolve({ skipped: true });
    if (explicitRetry) {
      stoppedDays.delete(id);
      currentBatch?.networkSites.delete(siteFor(account));
      currentBatch?.challengeSites.delete(siteFor(account));
    }
    if (cooling(account) || (!explicitRetry && autoPaused(account))) return Promise.resolve({ paused: true });
    const existing = checkJobs.get(id);
    if (existing) {
      existing.sources.add(source);
      if (existing.status === 'running' && source === 'daily') {
        account.lastDailyDay = beijingClock().day;
        saveState();
      }
      return queue.pending.get(id);
    }
    if (queue.pending.has(id)) return queue.pending.get(id);
    if (!currentBatch || !batchState().active)
      currentBatch = {
        items: new Map(),
        stopRequested: false,
        notified: false,
        networkSites: new Set(),
        challengeSites: new Set(),
        fullSiteCounts: new Map(),
        riskSites: new Set(),
      };
    const job = {
      id,
      status: 'queued',
      sources: new Set([source]),
      batch: currentBatch,
      refreshConnection: explicitRetry && !!state.siteProtection[siteFor(account)],
    };
    currentBatch.items.set(id, job);
    checkJobs.set(id, job);
    const shouldPrewarmChrome =
      typeof chromeProfiles?.prewarm === 'function' &&
      ((checkinModeFor(account) === 'profile' && !account.profileLoginRequired) ||
        (usesLoginReward(account) &&
          checkinModeFor(account) === 'relogin' &&
          !afterRelogin &&
          account.lastReloginDay !== beijingClock().day));
    const task = queue.run(
      id,
      (controls = {}) => {
        job.status = 'running';
        if (job.sources.has('daily')) account.lastDailyDay = beijingClock().day;
        if (job.sources.has('daily')) saveState();
        return checkAccount(id, afterRelogin, job, controls);
      },
      {
        group: siteFor(account),
        prepare: shouldPrewarmChrome
          ? (signal) => {
              job.prewarmed = true;
              return chromeProfiles.prewarm(account, { signal });
            }
          : null,
        onPrewarmDiscard: shouldPrewarmChrome
          ? () => chromeProfiles?.closeBackground?.(account, { asyncPrune: true, asyncClose: true })
          : null,
        shouldRun: () =>
          !isQuitting() &&
          !job.batch.stopRequested &&
          !job.batch.networkSites.has(siteFor(account)) &&
          !job.batch.challengeSites.has(siteFor(account)) &&
          !completedToday(account) &&
          !cooling(account) &&
          (job.sources.has('manual') || job.sources.has('startup') || !autoPaused(account)),
      },
    );
    const finish = () => {
      checkJobs.delete(id);
      const networkSkipped =
        job.status === 'queued' && job.batch.networkSites.has(siteFor(account)) && !job.batch.stopRequested;
      const challengeSkipped =
        job.status === 'queued' &&
        !networkSkipped &&
        job.batch.challengeSites.has(siteFor(account)) &&
        !job.batch.stopRequested;
      if (networkSkipped) {
        if (job.sources.has('daily')) account.lastDailyDay = beijingClock().day;
        account.status = 'network';
        account.message = '同站点连续连接失败，已跳过本轮。';
        saveState();
      } else if (challengeSkipped) {
        if (job.sources.has('daily')) account.lastDailyDay = beijingClock().day;
        account.status = 'idle';
        account.message = '';
        delete account.verificationRequired;
        delete account.verificationEndpoint;
        saveState();
      }
      job.status = completedToday(account)
        ? 'success'
        : job.batch.stopRequested
          ? 'cancelled'
          : networkSkipped
            ? 'networkSkipped'
            : challengeSkipped
              ? 'challengeSkipped'
              : cooling(account) || (job.status === 'queued' && autoPaused(account))
                ? 'paused'
                : ['login', 'challenge', 'unknown'].includes(account.status)
                  ? 'waiting'
                  : 'failed';
      if (
        job.status === 'waiting' &&
        batchState(job.batch).active &&
        !job.batch.stopRequested &&
        !job.batch.attentionNotified
      ) {
        job.batch.attentionNotified = true;
        notifyResult('账号需要处理', `${account.name}：${account.message}`);
      }
      finishBatch(job.batch);
      publish();
    };
    task.then(finish, finish);
    publish();
    return task;
  }

  function stopBatch() {
    const state = getState();
    if (!currentBatch || !batchState().active) return { stopped: false };
    currentBatch.stopRequested = true;
    const { day, time } = beijingClock();
    for (const job of currentBatch.items.values()) {
      chromeLoginWatches.delete(job.id);
      queue.cancel(job.id);
      stoppedDays.set(job.id, day);
      const run = activeRuns.cancel(job.id);
      const account = state.accounts.find((a) => a.id === job.id);
      if (run && account && !completedToday(account)) {
        if (run.submitted) {
          record(account, {
            status: 'unknown',
            uncertainSubmission: true,
            message: '已停止等待，请先到官网核对签到结果。',
          });
        } else {
          account.status = 'idle';
          account.message = '';
          delete account.verificationRequired;
          delete account.verificationEndpoint;
        }
      }
      // Do not let the next timer tick immediately recreate a stopped batch.
      if (account && state.settings.dailyEnabled && time >= state.settings.dailyTime) account.lastDailyDay = day;
    }
    saveState();
    publish();
    return { stopped: true };
  }

  function scheduleTick() {
    const state = getState();
    if (isQuitting() || isSmoke()) return;
    if (!draftAccounts.size)
      for (const id of dueAccounts(state.accounts, state.settings))
        if (!isOpening(id) && !chromeLoginWatches.has(id)) void enqueueCheck(id, 'daily');
    // Time-dependent UI must refresh even when every site's automatic work is paused.
    publish();
  }

  function startupTick(protectionAtOpen = new Map()) {
    const state = getState();
    if (isQuitting() || isSmoke() || draftAccounts.size) return;
    const accounts = startupAccounts(state.accounts, state.settings)
      .map(getAccount)
      .filter(
        (account) =>
          !isOpening(account.id) &&
          !chromeLoginWatches.has(account.id) &&
          (!(cooling(account) || autoPaused(account)) ||
            protectionAtOpen.get(siteFor(account)) === state.siteProtection[siteFor(account)]),
      );
    // An explicit open starts one fresh attempt. Do not release a newer restriction
    // produced after that open while the startup timer was pending.
    prepareManualRetry(accounts);
    for (const account of accounts) void enqueueCheck(account.id, 'startup');
    publish();
  }

  function resumeTick() {
    const state = getState();
    if (isQuitting() || isSmoke() || draftAccounts.size) return;
    const { day, time } = beijingClock();
    if (!state.settings.startupEnabled && !(state.settings.dailyEnabled && time >= state.settings.dailyTime)) return;
    for (const id of startupAccounts(state.accounts, {
      ...state.settings,
      startupEnabled: true,
    })) {
      if (stoppedDays.get(id) !== day && !isOpening(id) && !chromeLoginWatches.has(id))
        void enqueueCheck(id, 'resume');
    }
    publish();
  }

  function clearAccount(id) {
    stoppedDays.delete(id);
  }

  return {
    activeRuns,
    batchState,
    nextRunText,
    enqueueCheck,
    stopBatch,
    scheduleTick,
    startupTick,
    resumeTick,
    clearAccount,
  };
}
module.exports = { createTaskScheduler };
