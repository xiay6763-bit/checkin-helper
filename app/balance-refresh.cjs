'use strict';
const { normalizeBalance } = require('./balance.cjs');
const { networkFailure } = require('./network.cjs');

const balanceQueueKey = (id) => `balance:${id}`;

function createBalanceRefresh({
  getState,
  isQuitting,
  queue,
  canStart,
  canStartAccount = null,
  apiSessions,
  chromeProfiles,
  checkinModeFor,
  siteFor,
  classifyResponse,
  cooling,
  pauseRequests = () => {},
  recordRiskSignal = () => {},
  saveState,
  publish,
}) {
  let batch = null;
  const singles = new Map();

  async function readAccountBalanceSilently(account, signal) {
    if (checkinModeFor(account) === 'profile') {
      if (typeof chromeProfiles.readProfileBalance !== 'function') return { balance: null, status: 'unsupported' };
      return chromeProfiles.readProfileBalance(account, {
        signal,
        canContinue: () => !isQuitting() && !signal.aborted,
      });
    }
    const inspectCheck = (check) => {
      if (!check || check.needsLogin) return { balance: null, status: 'login' };
      const self = classifyResponse(check.self, 'self', { quotaPerUnit: check.quotaPerUnit });
      if (self.status === 'authenticated') {
        if (account.siteUserId && Number(account.siteUserId) !== self.userId) return { balance: null, status: 'login' };
        const balance = typeof self.balance === 'number' ? self.balance : null;
        return { balance, status: balance !== null ? 'ok' : 'empty' };
      }
      return {
        balance: null,
        status: self.status,
        retryAfter: check.self?.retryAfter,
        connectionFailure: self.connectionFailure === true,
      };
    };
    const check = await apiSessions.check(account, { fresh: true, signal }).catch(() => null);
    if (check) {
      try {
        const outcome = inspectCheck(check);
        if (outcome.status !== 'login') return { ...outcome, pacing: 'light' };
      } finally {
        await check.close?.();
      }
    }
    if (signal.aborted || isQuitting() || typeof chromeProfiles.check !== 'function')
      return { balance: null, status: 'login' };
    let browserCheck = null;
    try {
      browserCheck = await chromeProfiles.check(account, { signal });
      return inspectCheck(browserCheck);
    } catch (error) {
      if (signal.aborted) return { balance: null, status: 'cancelled' };
      const failure = networkFailure(error, 'GET');
      return { balance: null, status: 'network', connectionFailure: failure.connectionFailure === true };
    } finally {
      await browserCheck?.close?.();
    }
  }

  function state() {
    if (batch) {
      return {
        accountId: undefined,
        activeIds: [...batch.activeIds],
        done: batch.done,
        total: batch.total,
        updated: batch.updated,
        stopping: batch.controller.signal.aborted,
      };
    }
    if (!singles.size) return null;
    const singleIds = [...singles.keys()];
    const activeIds = [...singles.values()].filter((run) => run.running).map((run) => run.accountId);
    const stopping = [...singles.values()].every((run) => run.controller.signal.aborted);
    return {
      accountId: singleIds.length === 1 ? singleIds[0] : undefined,
      single: true,
      singleIds,
      activeIds,
      done: 0,
      total: singleIds.length,
      updated: 0,
      stopping,
    };
  }

  function stop() {
    if (!batch && !singles.size) return;
    if (batch) {
      batch.controller.abort();
      for (const account of getState().accounts) queue.cancel(balanceQueueKey(account.id));
    }
    for (const run of singles.values()) {
      run.controller.abort();
      queue.cancel(balanceQueueKey(run.accountId));
    }
    if (!isQuitting()) publish();
  }

  function saveBalance(account, outcome) {
    const balance = normalizeBalance(outcome.balance);
    if (balance === null || outcome.status !== 'ok') return false;
    const previous = { balance: account.balance, balanceUpdatedAt: account.balanceUpdatedAt };
    account.balance = balance;
    account.balanceUpdatedAt = new Date().toISOString();
    try {
      saveState();
      return true;
    } catch {
      Object.assign(account, previous);
      return false;
    }
  }

  async function runAccountRefresh(account, { site, controller, canRead, onActiveChange, onSiteFailure, onUpdated }) {
    try {
      await queue.run(
        balanceQueueKey(account.id),
        async ({ setPacing } = {}) => {
          onActiveChange(true);
          publish();
          try {
            const outcome = await readAccountBalanceSilently(account, controller.signal);
            if (outcome?.pacing) setPacing?.(outcome.pacing);
            if (!canRead()) return;
            if (['rateLimited', 'blocked'].includes(outcome.status)) {
              pauseRequests(account, outcome.retryAfter);
              onSiteFailure?.(site);
              return;
            }
            if (outcome.status === 'challenge') {
              recordRiskSignal(account);
              onSiteFailure?.(site);
              return;
            }
            if (outcome.connectionFailure) {
              onSiteFailure?.(site);
              return;
            }
            if (saveBalance(account, outcome)) onUpdated();
          } finally {
            onActiveChange(false);
          }
        },
        { group: site, shouldRun: canRead },
      );
    } catch {
      // A failed balance read leaves the previous amount and check-in result intact.
    }
  }

  async function refreshSingle(target) {
    if (batch)
      return { busy: true, done: batch.done, total: batch.total, updated: batch.updated };
    if (singles.has(target.id))
      return { busy: true, done: 0, total: 1, updated: 0 };
    if (canStartAccount) canStartAccount(target);
    else canStart();
    const controller = new AbortController();
    let finishRun;
    const settled = new Promise((resolve) => {
      finishRun = resolve;
    });
    const run = {
      controller,
      accountId: target.id,
      running: false,
      settled,
    };
    singles.set(target.id, run);
    publish();
    let updated = 0;
    const site = siteFor(target);
    const canRead = () =>
      !isQuitting() &&
      !controller.signal.aborted &&
      getState().accounts.includes(target) &&
      !cooling(target);
    try {
      await runAccountRefresh(target, {
        site,
        controller,
        canRead,
        onActiveChange: (active) => {
          run.running = active;
        },
        onUpdated: () => {
          updated = 1;
        },
      });
    } finally {
      if (singles.get(target.id) === run) singles.delete(target.id);
      finishRun();
      publish();
    }
    return {
      total: 1,
      updated,
      skipped: 1 - updated,
      ...(controller.signal.aborted ? { stopped: true } : {}),
    };
  }

  async function refresh(target = null) {
    if (target) return refreshSingle(target);
    if (batch)
      return { busy: true, done: batch.done, total: batch.total, updated: batch.updated };
    if (singles.size)
      return { busy: true, done: 0, total: singles.size, updated: 0 };
    canStart();
    const accounts = [...getState().accounts];
    if (!accounts.length) return { total: 0, updated: 0, skipped: 0 };
    const controller = new AbortController();
    const skippedSites = new Set();
    let finishRefresh;
    const settled = new Promise((resolve) => {
      finishRefresh = resolve;
    });
    const run = {
      controller,
      activeIds: new Set(),
      total: accounts.length,
      done: 0,
      updated: 0,
      settled,
    };
    batch = run;
    try {
      const tasks = accounts.map(async (account) => {
        const site = siteFor(account);
        const canRead = () =>
          !isQuitting() &&
          !controller.signal.aborted &&
          getState().accounts.includes(account) &&
          !skippedSites.has(site) &&
          !cooling(account);
        try {
          await runAccountRefresh(account, {
            site,
            controller,
            canRead,
            onActiveChange: (active) => {
              if (active) run.activeIds.add(account.id);
              else run.activeIds.delete(account.id);
            },
            onSiteFailure: (failedSite) => {
              skippedSites.add(failedSite);
            },
            onUpdated: () => {
              run.updated++;
            },
          });
        } finally {
          run.done++;
          publish();
        }
      });
      publish();
      await Promise.all(tasks);
      return {
        total: run.total,
        updated: run.updated,
        skipped: run.total - run.updated,
        ...(controller.signal.aborted ? { stopped: true } : {}),
      };
    } finally {
      if (batch === run) batch = null;
      finishRefresh();
      publish();
    }
  }

  return {
    get active() {
      return !!batch || singles.size > 0;
    },
    get batchActive() {
      return !!batch;
    },
    isRefreshing(id) {
      return !!batch || singles.has(id);
    },
    get settled() {
      const pending = [
        ...(batch ? [batch.settled] : []),
        ...[...singles.values()].map((run) => run.settled),
      ];
      return pending.length ? Promise.allSettled(pending) : null;
    },
    state,
    refresh,
    stop,
  };
}

module.exports = { balanceQueueKey, createBalanceRefresh };
