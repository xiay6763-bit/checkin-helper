'use strict';

function createSiteProtection({
  getState,
  siteFor,
  queueTimingForSite = () => null,
  RequestGuard,
  beijingClock,
  completedToday,
  isAccountBusy,
  getDraftAccounts,
  saveState,
  publish,
}) {
  const siteGuards = new Map();

  function pacingMap() {
    const state = getState();
    if (!state.sitePacing || typeof state.sitePacing !== 'object') state.sitePacing = {};
    return state.sitePacing;
  }

  function pacingOffset(accountOrSite) {
    const site = siteFor(accountOrSite);
    const adaptive = queueTimingForSite(site)?.adaptive;
    if (!adaptive) return 0;
    const raw = Number(getState().sitePacing?.[site]?.offsetMs);
    if (!Number.isFinite(raw)) return 0;
    return Math.min(adaptive.maxOffsetMs, Math.max(adaptive.minOffsetMs, Math.round(raw)));
  }

  function recordRiskSignal(accountOrSite, { persist = true } = {}) {
    const site = siteFor(accountOrSite);
    const adaptive = queueTimingForSite(site)?.adaptive;
    if (!adaptive) return 0;
    const current = pacingOffset(site);
    const next = Math.min(adaptive.maxOffsetMs, Math.max(0, current) + adaptive.penaltyMs);
    if (next === current) return next;
    pacingMap()[site] = { offsetMs: next };
    if (persist) saveState();
    return next;
  }

  function recordSmoothRun(accountOrSite) {
    const site = siteFor(accountOrSite);
    const adaptive = queueTimingForSite(site)?.adaptive;
    if (!adaptive) return 0;
    const current = pacingOffset(site);
    const next = Math.max(adaptive.minOffsetMs, current - adaptive.recoveryStepMs);
    if (next === current) return next;
    const map = pacingMap();
    if (next === 0) delete map[site];
    else map[site] = { offsetMs: next };
    saveState();
    return next;
  }

  function guardFor(account) {
    const site = siteFor(account);
    if (!siteGuards.has(site)) {
      const guard = new RequestGuard();
      guard.restore(getState().siteProtection[site]?.cooldownUntil);
      siteGuards.set(site, guard);
    }
    return siteGuards.get(site);
  }

  function cooling(account) {
    return guardFor(account).remainingMs() > 0;
  }

  function autoPaused(account) {
    return getState().siteProtection[siteFor(account)]?.autoPausedDay === beijingClock().day;
  }

  function pauseRequests(account, retryAfter) {
    getState().siteProtection[siteFor(account)] = {
      cooldownUntil: guardFor(account).pause(retryAfter),
      autoPausedDay: beijingClock().day,
    };
    recordRiskSignal(account, { persist: false });
    saveState();
    publish();
  }

  function clearSite(account) {
    delete getState().siteProtection[siteFor(account)];
    guardFor(account).reset();
  }

  function prepareManualRetry(accounts) {
    const state = getState();
    let changed = false;
    for (const site of new Set(accounts.filter((account) => !completedToday(account)).map(siteFor))) {
      const account = { siteUrl: site };
      if (!cooling(account)) continue;
      // Release each idle site once per user action, never for each queued account.
      if (state.accounts.some((item) => siteFor(item) === site && isAccountBusy(item.id))) continue;
      state.siteProtection[site] = {
        ...state.siteProtection[site],
        cooldownUntil: 0,
      };
      guardFor(account).reset();
      changed = true;
    }
    if (changed) saveState();
  }

  function pruneUnusedSites() {
    const state = getState();
    const activeSites = new Set([
      ...state.accounts.map(siteFor),
      ...[...getDraftAccounts().values()].map(siteFor),
    ]);
    for (const site of Object.keys(state.siteProtection)) {
      if (!activeSites.has(site)) delete state.siteProtection[site];
    }
    if (state.sitePacing && typeof state.sitePacing === 'object') {
      for (const site of Object.keys(state.sitePacing)) {
        if (!activeSites.has(site)) delete state.sitePacing[site];
      }
    }
    for (const site of siteGuards.keys()) {
      if (!activeSites.has(site)) siteGuards.delete(site);
    }
  }

  return {
    guardFor,
    cooling,
    autoPaused,
    pauseRequests,
    clearSite,
    prepareManualRetry,
    pruneUnusedSites,
    pacingOffset,
    recordRiskSignal,
    recordSmoothRun,
  };
}

module.exports = { createSiteProtection };
