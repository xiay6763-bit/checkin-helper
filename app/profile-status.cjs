'use strict';
const { beijingClock } = require('./core.cjs');
const { DEFAULT_QUOTA_PER_UNIT, quotaToBalance } = require('./balance.cjs');

// Observe only the profile's own fresh status/user GETs. Never issue a check-in request
// or persist headers, response bodies, calendar entries or account identifiers.
async function watchProfileToday(connection, origin, userId, { onActivity } = {}) {
  let current, value, active = true;
  let quotaPerUnit = DEFAULT_QUOTA_PER_UNIT;
  let latestSelf = null;
  const tracked = new Map();
  const postCheckins = new Set();
  const notifyActivity = () => {
    if (!active) return;
    try {
      onActivity?.();
    } catch {}
  };
  const headerValue = (headers, name) =>
    Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];
  const readJsonBody = async (requestId) => {
    const r = await connection.call('Network.getResponseBody', { requestId }, 3000);
    if (!active || r.body.length > 262144) return null;
    return JSON.parse(r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body);
  };
  const endpoint = (url, pathname) => {
    try {
      const u = new URL(url);
      return u.origin === origin && u.pathname === pathname && !u.username && !u.password;
    } catch { return false; }
  };
  const stop = connection.onProtocolEvent(async (method, p) => {
    if (method === 'Network.requestWillBeSent') {
      if (p.request.method === 'POST' && !p.redirectResponse && ['Fetch', 'XHR'].includes(p.type) && endpoint(p.request.url, '/api/user/checkin')) {
        postCheckins.add(p.requestId);
        return;
      }
      if (p.requestId === current?.id || (p.request.method === 'GET' && endpoint(p.request.url, '/api/user/checkin'))) {
        current = value = undefined;
        if (p.redirectResponse || p.request.method !== 'GET' || !endpoint(p.request.url, '/api/user/checkin')) return;
        const page = new URL(p.documentURL);
        if (page.origin !== origin || !/^\/profile\/?$/.test(page.pathname) || !['Fetch', 'XHR'].includes(p.type)) return;
        const uid = headerValue(p.request.headers, 'new-api-user');
        if (uid !== undefined && Number(uid) !== userId) return;
        const day = beijingClock().day, month = new URL(p.request.url).searchParams.get('month');
        if (month && month !== day.slice(0, 7)) return;
        current = { id: p.requestId, frame: p.frameId, loader: p.loaderId, day };
        return;
      }
      tracked.delete(p.requestId);
      if (p.redirectResponse || p.request.method !== 'GET' || !['Fetch', 'XHR'].includes(p.type)) return;
      let page;
      try { page = new URL(p.documentURL); } catch { return; }
      if (page.origin !== origin) return;
      if (endpoint(p.request.url, '/api/user/self')) {
        const uid = headerValue(p.request.headers, 'new-api-user');
        if (userId && uid !== undefined && Number(uid) !== userId) return;
        tracked.set(p.requestId, { kind: 'self', url: p.request.url });
      } else if (endpoint(p.request.url, '/api/status')) {
        tracked.set(p.requestId, { kind: 'status', url: p.request.url });
      }
      return;
    }
    if (postCheckins.has(p.requestId)) {
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        postCheckins.delete(p.requestId);
        if (method === 'Network.loadingFinished') notifyActivity();
      }
      return;
    }
    const req = current;
    if (req && p.requestId === req.id) {
      if (method === 'Network.requestServedFromCache' || method === 'Network.loadingFailed') { current = value = undefined; return; }
      if (method === 'Network.responseReceived') {
        const r = p.response;
        req.valid = endpoint(r.url, '/api/user/checkin') && r.status === 200 && /json/i.test(r.mimeType) && !r.fromDiskCache && !r.fromServiceWorker && !r.fromPrefetchCache;
      }
      if (method !== 'Network.loadingFinished' || !req.valid) return;
      try {
        const json = await readJsonBody(req.id);
        if (!json || current !== req) return;
        if (json.success === true && json.data?.enabled === true && typeof json.data.stats?.checked_in_today === 'boolean')
          value = json.data.stats.checked_in_today;
      } catch { /* Unknown is not permission to replay. */ }
      notifyActivity();
      return;
    }
    const aux = tracked.get(p.requestId);
    if (!aux) return;
    if (method === 'Network.requestServedFromCache' || method === 'Network.loadingFailed') { tracked.delete(p.requestId); return; }
    if (method === 'Network.responseReceived') {
      const r = p.response;
      const pathname = aux.kind === 'self' ? '/api/user/self' : '/api/status';
      const allowCache = aux.kind === 'status';
      aux.valid = endpoint(r.url, pathname) && r.status === 200 && /json/i.test(r.mimeType) &&
        (allowCache || (!r.fromDiskCache && !r.fromServiceWorker && !r.fromPrefetchCache));
      return;
    }
    if (method !== 'Network.loadingFinished') return;
    tracked.delete(p.requestId);
    if (!aux.valid) return;
    try {
      const json = await readJsonBody(p.requestId);
      if (json?.success !== true || !json.data || typeof json.data !== 'object' || Array.isArray(json.data)) return;
      if (aux.kind === 'status') {
        const unit = Number(json.data.quota_per_unit);
        if (Number.isFinite(unit) && unit > 0) quotaPerUnit = unit;
      } else if (aux.kind === 'self') {
        const id = Number(json.data.id), quota = Number(json.data.quota);
        if (Number.isInteger(id) && id > 0 && Number.isFinite(quota) && quota >= 0) {
          latestSelf = { userId: id, quota, at: Date.now() };
          notifyActivity();
        }
      }
    } catch { /* Best-effort balance observation; never disrupt check-in. */ }
  });
  const close = () => { active = false; tracked.clear(); postCheckins.clear(); stop(); };
  try {
    await connection.call('Network.enable', { maxPostDataSize: 0, maxResourceBufferSize: 262144, maxTotalBufferSize: 1048576 }, 5000);
  } catch { close(); }
  return {
    close,
    read(nav) {
      return active && nav.frameId && nav.loaderId && current?.frame === nav.frameId && current.loader === nav.loaderId &&
        current.day === beijingClock().day ? value : undefined;
    },
    readBalance(expectedUserId, { afterClickAt = 0 } = {}) {
      if (!active || !latestSelf || !Number.isInteger(Number(expectedUserId)) || latestSelf.userId !== Number(expectedUserId))
        return { balance: null, fresh: false };
      const balance = quotaToBalance(latestSelf.quota, quotaPerUnit);
      return { balance, fresh: balance !== null && (afterClickAt <= 0 || latestSelf.at >= afterClickAt) };
    },
  };
}
module.exports = { watchProfileToday };
