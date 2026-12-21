'use strict';

/**
 * Create account result recording, deduplicated log appending, and error normalization helpers.
 */
function createAccountRecords({
  getState,
  crypto,
  Date,
  siteFor,
  beijingClock,
  safeMessage,
  checkinMessage,
  normalizeBalance,
  isAllowedVerificationEndpoint,
  networkFailure,
  protection,
  diagnosticLog,
  saveState,
  publish,
}) {
  function appendLog(account, result, now, operation = 'checkin') {
    const state = getState();
    if (!state.accounts.includes(account)) return;
    const last = state.logs.at(-1);
    if (
      !(
        last?.accountId === account.id &&
        (last.operation || 'checkin') === operation &&
        last.status === result.status &&
        last.message === result.message &&
        Date.now() - Date.parse(last.at) < 3000
      )
    ) {
      state.logs.push({
        id: crypto.randomUUID(),
        accountId: account.id,
        name: account.name,
        siteUrl: siteFor(account),
        status: result.status,
        message: result.message,
        at: now,
        operation,
      });
      state.logs = state.logs.slice(-100);
      if (!['success', 'already', 'idle', 'running'].includes(result.status)) {
        diagnosticLog?.warn(`account.${operation}.${result.status}`, result.message, {
          account: account.id.slice(0, 8),
          site: siteFor(account),
          status: result.status,
        });
      }
    }
    saveState();
    publish();
  }

  function record(account, result) {
    const state = getState();
    if (!state.accounts.includes(account)) return;
    const now = new Date().toISOString();
    if (['rateLimited', 'blocked'].includes(result.status)) protection.pauseRequests(account, result.retryAfter);
    else if (result.status === 'challenge' || result.verificationRequired === true)
      protection.recordRiskSignal(account, { persist: false });
    if (result.uncertainSubmission) account.uncertainSubmission = true;
    else if (['success', 'already'].includes(result.status)) delete account.uncertainSubmission;
    account.status = result.status;
    account.message = result.message;
    account.lastAttempt = now;
    if (result.status === 'unknown' && result.verificationRequired === true) account.verificationRequired = true;
    else delete account.verificationRequired;
    if (
      (result.status === 'challenge' || account.verificationRequired) &&
      isAllowedVerificationEndpoint(result.verificationEndpoint)
    )
      account.verificationEndpoint = result.verificationEndpoint;
    else delete account.verificationEndpoint;
    if (result.username) account.username = result.username;
    if (['linuxdo', 'github'].includes(result.loginProvider)) account.loginProvider = result.loginProvider;
    const balance = normalizeBalance(result.balance);
    if (balance !== null) {
      account.balance = balance;
      account.balanceUpdatedAt = now;
    }
    if (['success', 'already'].includes(result.status)) {
      account.lastSuccessDay = result.confirmedDay || beijingClock().day;
      protection.clearSite(account);
    }
    appendLog(account, result, now);
  }

  function errorResult(error) {
    if (error.code === 'WEBSITE_SESSION_UNAVAILABLE')
      return { status: error.status, message: safeMessage(error.message), retryAfter: error.retryAfter };
    if (error.code === 'RATE_LIMITED')
      return {
        status: 'rateLimited',
        message: checkinMessage('rateLimited'),
        retryAfter: error.retryAfter,
      };
    if (error.code === 'ACCESS_BLOCKED')
      return {
        status: 'blocked',
        message: checkinMessage('blocked'),
        retryAfter: error.retryAfter,
      };
    const failure = networkFailure(error);
    return {
      status: ['LOGIN_CONFIG_UNAVAILABLE', 'LOGIN_PAGE_UNAVAILABLE'].includes(error.code)
        ? 'challenge'
        : failure.connectionFailure
          ? 'network'
          : 'error',
      message: safeMessage(error.message),
    };
  }

  return { record, appendLog, errorResult };
}

module.exports = { createAccountRecords };
