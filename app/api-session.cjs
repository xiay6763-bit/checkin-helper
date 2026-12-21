'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  siteFor,
  checkinEndpointFor,
  usesApiSession,
  cookieMatchesSite,
  partitionFor,
  classifyResponse,
} = require('./core.cjs');
const { loginRewardEndpoint, isLoginRewardEndpoint } = require('./login-reward.cjs');
const { atomicWriteFile } = require('./atomic-file.cjs');

const { networkFailure, normalUserAgent, proxyKey, throwIfAborted } = require('./network.cjs');
const TRANSIENT_WAF_COOKIE_RE = /^(?:acw_|cdn_sec_tc$|aliyungf_tc$|ssxmod_itna)/i;

// Chromium drops session-only cookies on exit. Keep a Windows-encrypted snapshot
// as well, restoring it once per process without extending server-side validity.
class ApiSessions {
  constructor(dataDir, getSettings, fromPartition, encryption) {
    this.root = path.join(dataDir, 'api-sessions');
    this.getSettings = getSettings;
    this.fromPartition = fromPartition;
    this.encryption = encryption;
    this.sessions = new Map();
  }
  metadataPath(account) {
    partitionFor(account.id);
    return path.join(this.root, `${account.id}.json`);
  }
  metadata(account) {
    try {
      const value = JSON.parse(fs.readFileSync(this.metadataPath(account), 'utf8'));
      if (typeof value.userAgent !== 'string') return null;
      value.userAgent = normalUserAgent(value.userAgent);
      return value.version === 1 &&
        value.siteUrl === siteFor(account) &&
        typeof value.encryptedCookies === 'string'
        ? value
        : null;
    } catch {
      return null;
    }
  }
  async session(account) {
    partitionFor(account.id);
    let entry = this.sessions.get(account.id);
    if (!entry) {
      entry = {
        session: this.fromPartition(`persist:checkin-api-${account.id}`),
        siteUrl: siteFor(account),
        proxyKey: null,
        restored: false,
        persistedKey: '',
      };
      this.sessions.set(account.id, entry);
    }
    if (entry.siteUrl !== siteFor(account)) throw new Error('该账号的网址已改变，请重新添加账号以隔离登录状态。');
    const settings = this.getSettings();
    const key = proxyKey(settings);
    if (entry.proxyKey !== key) {
      const proxy =
        settings.proxyMode === 'custom'
          ? { mode: 'fixed_servers', proxyRules: settings.proxyServer }
          : { mode: settings.proxyMode === 'direct' ? 'direct' : 'system' };
      await entry.session.setProxy(proxy);
      await entry.session.closeAllConnections();
      entry.proxyKey = key;
    }
    return entry.session;
  }
  async import(account, snapshot, selfResponse = null) {
    if (!snapshot?.cookies?.length || !snapshot.userAgent) return false;
    snapshot = { ...snapshot, userAgent: normalUserAgent(snapshot.userAgent) };
    const origin = siteFor(account);
    if (snapshot.siteUrl && snapshot.siteUrl !== origin) return false;
    const cookies = snapshot.cookies.filter(
      (cookie) =>
        cookieMatchesSite(cookie.domain, origin) &&
        !cookie.partitionKey &&
        (cookie.session || cookie.expires < 0 || cookie.expires > Date.now() / 1000),
    );
    if (!cookies.length) return false;
    const session = await this.session(account);
    if (!this.encryption?.isEncryptionAvailable()) throw new Error('系统加密服务不可用，暂时使用 Chrome 签到。');
    // Drop readiness before replacing cookies, so a partial import is never used.
    this.invalidate(account);
    await session.clearStorageData({ storages: ['cookies'] });
    await Promise.all(
      cookies.map((cookie) =>
        session.cookies.set({
          url: origin,
          name: cookie.name,
          value: cookie.value,
          ...(cookie.domain.startsWith('.') ? { domain: cookie.domain } : {}),
          path: cookie.path || '/',
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: { Strict: 'strict', Lax: 'lax', None: 'no_restriction' }[cookie.sameSite] || 'unspecified',
          ...(!cookie.session && cookie.expires > 0 ? { expirationDate: cookie.expires } : {}),
        }),
      ),
    );
    await session.cookies.flushStore();
    session.setUserAgent(snapshot.userAgent);
    await this.persist(account, session, snapshot.userAgent, selfResponse);
    this.sessions.get(account.id).restored = true;
    return true;
  }
  async reconnect(account) {
    const entry = this.sessions.get(account.id);
    if (entry) await entry.session.closeAllConnections();
  }
  cookieDetails(cookie, origin) {
    return {
      url: origin,
      name: cookie.name,
      value: cookie.value,
      ...(!cookie.hostOnly && cookie.domain?.startsWith('.') ? { domain: cookie.domain } : {}),
      path: cookie.path || '/',
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite || 'unspecified',
      ...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}),
    };
  }
  cookieDigest(cookies) {
    const entries = cookies
      .filter((c) => !TRANSIENT_WAF_COOKIE_RE.test(String(c.name || '')))
      .map((c) => JSON.stringify([c.domain, c.path, c.name, c.value]))
      .sort();
    if (!entries.length) return '';
    return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  }
  persistKey(origin, userAgent, cookies, identity) {
    const cookieEntries = cookies
      .map((c) => [
        c.domain || '',
        c.path || '/',
        c.name || '',
        c.value || '',
        !!c.secure,
        !!c.httpOnly,
        c.sameSite || '',
        c.expirationDate || 0,
      ])
      .sort((a, b) => (a[0] === b[0] ? (a[1] === b[1] ? a[2].localeCompare(b[2]) : a[1].localeCompare(b[1])) : a[0].localeCompare(b[0])));
    return JSON.stringify([
      origin,
      userAgent,
      cookieEntries,
      identity ? [identity.userId, identity.username, identity.digest] : null,
    ]);
  }
  async persist(account, session, userAgent, selfResponse = null, classifiedSelf = null) {
    if (!this.encryption?.isEncryptionAvailable()) throw new Error('系统加密服务不可用。');
    const origin = siteFor(account);
    const cookies = (await session.cookies.get({})).filter((cookie) => cookieMatchesSite(cookie.domain, origin));
    const entry = this.sessions.get(account.id),
      digest = this.cookieDigest(cookies);
    const previousIdentity = entry.identity || null;
    if (selfResponse) {
      const identity = classifiedSelf || classifyResponse(selfResponse, 'self');
      entry.identity =
        identity.status === 'authenticated' && (!account.siteUserId || identity.userId === Number(account.siteUserId))
          ? {
              userId: identity.userId,
              username: identity.username,
              verifiedAt: Date.now(),
              digest,
            }
          : null;
    } else if (entry.identity?.digest !== digest) entry.identity = null;
    const nextKey = this.persistKey(origin, userAgent, cookies, entry.identity || null);
    const identityFreshnessBumped =
      selfResponse && entry.identity && (!previousIdentity || Date.now() - previousIdentity.verifiedAt >= 3600000);
    if (entry.persistedKey && entry.persistedKey === nextKey && !identityFreshnessBumped) return;
    const encryptedCookies = this.encryption
      .encryptString(
        JSON.stringify({
          siteUrl: origin,
          cookies,
          identity: entry.identity || null,
        }),
      )
      .toString('base64');
    fs.mkdirSync(this.root, { recursive: true });
    atomicWriteFile(
      this.metadataPath(account),
      JSON.stringify({
        version: 1,
        siteUrl: origin,
        userAgent,
        encryptedCookies,
      }),
      fs,
    );
    entry.persistedKey = nextKey;
  }
  invalidate(account) {
    const entry = this.sessions.get(account.id);
    if (entry) {
      entry.identity = null;
      entry.persistedKey = '';
    }
    fs.rmSync(this.metadataPath(account), { force: true });
  }
  async check(account, { fresh = false, signal } = {}) {
    throwIfAborted(signal);
    if (!usesApiSession(account)) return null; // Profile-only sites never use an API snapshot.
    const metadata = this.metadata(account);
    if (!metadata) return null;
    const session = await this.session(account);
    const entry = this.sessions.get(account.id);
    if (!entry.restored) {
      try {
        if (!this.encryption?.isEncryptionAvailable()) return null;
        const snapshot = JSON.parse(this.encryption.decryptString(Buffer.from(metadata.encryptedCookies, 'base64')));
        const origin = siteFor(account);
        const cookies = snapshot.siteUrl === origin ? snapshot.cookies : null;
        if (!Array.isArray(cookies)) throw new Error('Invalid snapshot');
        await session.clearStorageData({ storages: ['cookies'] });
        const nowSec = Date.now() / 1000;
        await Promise.all(
          cookies
            .filter(
              (cookie) =>
                cookieMatchesSite(cookie.domain, origin) &&
                (!cookie.expirationDate || cookie.expirationDate > nowSec),
            )
            .map((cookie) => session.cookies.set(this.cookieDetails(cookie, origin))),
        );
        entry.identity = snapshot.identity || null;
        entry.restored = true;
      } catch {
        this.invalidate(account);
        return null;
      }
    }
    session.setUserAgent(metadata.userAgent);
    // Trust only a previously verified identity bound to these exact cookies.
    // Re-imports, rotation, expiry and a changed saved user id require verification.
    const identity = entry.identity;
    const cached =
      !fresh &&
      Number.isInteger(identity?.userId) &&
      identity.userId === account.siteUserId &&
      Number.isFinite(identity.verifiedAt) &&
      Date.now() >= identity.verifiedAt &&
      Date.now() - identity.verifiedAt < 7 * 86400000 &&
      identity.digest &&
      identity.digest ===
        this.cookieDigest((await session.cookies.get({})).filter((c) => cookieMatchesSite(c.domain, siteFor(account))));
    const fetchSelf = (userId = account.siteUserId) =>
      this.request(session, '/api/user/self', 'GET', userId, account, metadata.userAgent, signal);
    return {
      self: cached
        ? {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              data: { id: identity.userId, username: identity.username },
            }),
          }
        : await fetchSelf(),
      identityCached: cached,
      refreshSelf: (userId) => fetchSelf(userId || account.siteUserId),
      submit: (userId) =>
        this.request(session, checkinEndpointFor(account), 'POST', userId, account, metadata.userAgent, signal),
      loginReward: (userId, now) =>
        this.request(session, loginRewardEndpoint(now), 'GET', userId, account, metadata.userAgent, signal),
      close() {},
    };
  }
  async request(session, endpoint, method, userId, account, userAgent, signal) {
    if (!(
      isLoginRewardEndpoint(endpoint, method) ||
      (endpoint === '/api/user/self' && method === 'GET') ||
      (endpoint === '/api/user/checkin' && checkinEndpointFor(account) === endpoint && method === 'POST')
    ))
      throw new Error('不支持的接口。');
    const origin = siteFor(account);
    const headers = {
      Accept: 'application/json',
      Referer: isLoginRewardEndpoint(endpoint, method) ? `${origin}/console/log` : `${origin}/console`,
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (Number.isInteger(Number(userId)) && Number(userId) > 0) headers['New-Api-User'] = String(userId);
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    throwIfAborted(signal);
    try {
      const response = await session.fetch(`${origin}${endpoint}`, {
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      const result = {
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        retryAfter: response.headers.get('retry-after') || '',
        body: (await response.text()).slice(0, 200000),
      };
      const isSelf = endpoint === '/api/user/self';
      const classified = classifyResponse(result, isSelf ? 'self' : 'checkin');
      if (['login', 'challenge'].includes(classified.status)) {
        const entry = this.sessions.get(account.id);
        if (entry) entry.identity = null;
      }
      // Preserve any Set-Cookie rotation received from the actual API response.
      await this.persist(account, session, userAgent, isSelf ? result : null, isSelf ? classified : null).catch(() => {
        try {
          this.invalidate(account);
        } catch {}
      });
      return result;
    } catch (error) {
      throwIfAborted(signal);
      return networkFailure(error, method);
    }
  }
  async remove(account) {
    this.invalidate(account);
    const session = await this.session(account);
    await session.clearStorageData();
    await session.cookies.flushStore();
    this.sessions.delete(account.id);
  }
}

module.exports = { ApiSessions };
