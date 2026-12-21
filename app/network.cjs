'use strict';

function abortError() {
  return Object.assign(new Error('任务已停止。'), {
    name: 'AbortError',
    code: 'OPEN_CANCELLED',
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const finish = (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      error ? reject(error) : resolve();
    };
    const cancel = () => finish(abortError());
    const timer = setTimeout(() => finish(), ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// Only transport errors are retryable. A timed-out POST may already have landed.
function networkFailure(error, method = 'GET') {
  const message = String(error?.message || error || '');
  const rawCode = String(error?.cause?.code || error?.code || '');
  const code = /^[A-Z_]+$/.test(rawCode)
    ? rawCode
    : message.match(/\b(?:ERR_[A-Z_]+|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b/)?.[0] || rawCode;
  const cancelled = error?.name === 'AbortError' || code === 'OPEN_CANCELLED';
  const notSent =
    /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ERR_(CONNECTION_REFUSED|NAME_NOT_RESOLVED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|INTERNET_DISCONNECTED))$/.test(
      code,
    );
  const transient =
    notSent ||
    /^(ECONNRESET|ETIMEDOUT|ERR_(CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|TIMED_OUT|NETWORK_CHANGED))$/.test(
      code,
    ) ||
    error?.name === 'TimeoutError';
  const connectionFailure = !cancelled && transient && (method === 'GET' || notSent);
  return {
    error: message,
    cancelled,
    notSent,
    retryable: connectionFailure,
    connectionFailure,
    uncertainSubmission: !cancelled && method !== 'GET' && !notSent,
  };
}

function applyJitter(base, ratio, { floor = 0, random = Math.random } = {}) {
  if (!ratio || base <= 0) return base;
  const raw = Number(random());
  const unit = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  const delta = Math.round(base * ratio * (unit * 2 - 1));
  return Math.max(floor, base + delta);
}

function normalUserAgent(value) {
  return String(value || '')
    .replace(/HeadlessChrome\//g, 'Chrome/')
    .replace(/HeadlessEdg\//g, 'Edg/');
}

function proxyKey(settings) {
  return JSON.stringify([settings.proxyMode, settings.proxyMode === 'custom' ? settings.proxyServer : '']);
}

module.exports = {
  abortError,
  throwIfAborted,
  waitForRetry,
  networkFailure,
  applyJitter,
  normalUserAgent,
  proxyKey,
};
