const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ApiSessions } = require('../app/api-session.cjs');
const SITE = 'https://compatible.test';
const a = { siteUrl: SITE, id: '11111111-1111-1111-1111-111111111111', siteUserId: 7 };
const b = { siteUrl: SITE, id: '22222222-2222-2222-2222-222222222222', siteUserId: 8 };
const snapshot = {
  userAgent: 'fixture browser',
  cookies: [
    {
      name: 'session',
      value: 'test-secret',
      domain: 'compatible.test',
      path: '/',
      secure: true,
      httpOnly: true,
      session: true,
    },
  ],
};
// Reversible fixture encoding only. Production uses Electron safeStorage (DPAPI).
const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value.split('').reverse().join('')),
  decryptString: (value) => value.toString().split('').reverse().join(''),
};
function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir()),
    root = fs.mkdtempSync(path.join(parent, 'checkin-api-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  let settings = { proxyMode: 'system' };
  const sessions = new Map(),
    requests = [];
  const factory = (partition) => {
    if (sessions.has(partition)) return sessions.get(partition);
    const cookies = [],
      proxies = [];
    const session = {
      cookies: {
        set: async (cookie) => {
          const old = cookies.findIndex((item) => item.name === cookie.name && item.path === cookie.path);
          if (old >= 0) cookies.splice(old, 1);
          cookies.push({
            ...cookie,
            domain: cookie.domain || new URL(cookie.url).hostname,
          });
        },
        get: async () => cookies,
        flushStore: async () => {},
      },
      clearStorageData: async () => {
        cookies.length = 0;
      },
      setProxy: async (proxy) => proxies.push(proxy),
      closeAllConnections: async () => {},
      setUserAgent(value) {
        this.userAgent = value;
      },
      fetch: async (url, options) => {
        requests.push({ url, options, partition });
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              success: true,
              data: { id: partition.endsWith(a.id) ? 7 : 8 },
            }),
        };
      },
      stored: cookies,
      proxies,
    };
    sessions.set(partition, session);
    return session;
  };
  const api = new ApiSessions(root, () => settings, factory, encryption);
  return {
    api,
    root,
    sessions,
    requests,
    factory,
    setSettings: (value) => {
      settings = value;
    },
  };
}
test('no cached session avoids creating any Chromium session or making a request', async (t) => {
  const h = fixture(t);
  assert.equal(await h.api.check(a), null);
  assert.equal(h.sessions.size, 0);
  assert.equal(h.requests.length, 0);
});

test('retry drops only the account connection pool and preserves its saved session', async (t) => {
  const h = fixture(t);
  await h.api.reconnect(a);
  assert.equal(h.sessions.size, 0);
  await h.api.import(a, snapshot);
  await h.api.import(b, snapshot);
  const [first, second] = [...h.sessions.values()];
  let closed = 0;
  first.closeAllConnections = async () => {
    closed++;
  };
  second.closeAllConnections = async () => assert.fail('unrelated connection closed');
  const saved = fs.readFileSync(h.api.metadataPath(a), 'utf8');
  await h.api.reconnect(a);
  assert.equal(closed, 1);
  assert.equal(first.stored[0].value, 'test-secret');
  assert.equal(fs.readFileSync(h.api.metadataPath(a), 'utf8'), saved);
  assert.equal(h.requests.length, 0);
});
test('import isolates accounts, copies only official unexpired cookies and keeps credentials out of metadata', async (t) => {
  const h = fixture(t);
  await h.api.import(a, {
    ...snapshot,
    cookies: [
      ...snapshot.cookies,
      {
        ...snapshot.cookies[0],
        domain: 'connect.linux.do',
        value: 'provider-secret',
      },
      { ...snapshot.cookies[0], domain: 'compatible.test.evil.test' },
      { ...snapshot.cookies[0], name: 'expired', session: false, expires: 1 },
    ],
  });
  await h.api.import(b, {
    ...snapshot,
    cookies: [{ ...snapshot.cookies[0], value: 'account-b' }],
  });
  const [first, second] = [...h.sessions.values()];
  assert.equal(first.stored.length, 1);
  assert.equal(first.stored[0].httpOnly, true);
  assert.equal(first.stored[0].value, 'test-secret');
  assert.equal(second.stored[0].value, 'account-b');
  const metadata = fs.readFileSync(h.api.metadataPath(a), 'utf8');
  assert.ok(!metadata.includes('secret'));
  assert.ok(JSON.parse(metadata).encryptedCookies);
  await h.api.check(a);
  await h.api.check(b);
  assert.notEqual(h.requests[0].partition, h.requests[1].partition);
  assert.equal(h.requests[0].options.headers['New-Api-User'], '7');
  assert.equal(h.requests[1].options.headers['New-Api-User'], '8');
});
test('fixed endpoints, no redirects, selected proxy and browser user-agent are applied to the API request', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  h.setSettings({ proxyMode: 'custom', proxyServer: 'http://127.0.0.1:7897' });
  const check = await h.api.check(a);
  await check.submit(7);
  const session = [...h.sessions.values()][0];
  assert.equal(session.userAgent, snapshot.userAgent);
  assert.deepEqual(session.proxies.at(-1), {
    mode: 'fixed_servers',
    proxyRules: 'http://127.0.0.1:7897',
  });
  assert.equal(h.requests[0].url, `${SITE}/api/user/self`);
  assert.equal(h.requests[1].url, `${SITE}/api/user/checkin`);
  assert.equal(h.requests[1].options.body, '{}');
  assert.equal(h.requests[1].options.credentials, 'include');
  assert.equal(h.requests[1].options.redirect, 'error');
  await assert.rejects(h.api.request(session, 'https://connect.linux.do/api/user/self', 'GET', 7));
  await assert.rejects(h.api.request(session, '/api/user/sign_in', 'POST', 7, a));
  session.stored.length = 0;
  const restarted = new ApiSessions(h.root, () => ({ proxyMode: 'direct' }), h.factory, encryption);
  assert.ok(await restarted.check(a));
  assert.equal(session.userAgent, snapshot.userAgent);
  assert.equal(session.stored[0].value, 'test-secret');
});
test('partial imports disable readiness and removal clears only the chosen account', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  await h.api.import(b, snapshot);
  const session = [...h.sessions.values()][0];
  session.cookies.set = async () => {
    throw new Error('fixture storage error');
  };
  await assert.rejects(h.api.import(a, snapshot));
  assert.equal(await h.api.check(a), null);
  await h.api.remove(a);
  assert.equal(session.stored.length, 0);
  assert.ok(await h.api.check(b));
});

test('site URLs bind encrypted snapshots, cookie imports and both API requests', async (t) => {
  const h = fixture(t),
    agent = { ...b, siteUrl: 'https://agentrouter.org' };
  await h.api.import(a, snapshot);
  const agentSnapshot = {
    ...snapshot,
    siteUrl: agent.siteUrl,
    cookies: [
      {
        ...snapshot.cookies[0],
        domain: 'agentrouter.org',
        value: 'agent-secret',
      },
    ],
  };
  assert.equal(await h.api.import(a, agentSnapshot), false);
  assert.equal(await h.api.import(agent, agentSnapshot), true);
  const check = await h.api.check(agent);
  await check.loginReward(8);
  assert.ok(h.requests[1].url.startsWith(agent.siteUrl + '/api/log/self?'));
  assert.equal(h.requests[1].options.method, 'GET');
  assert.ok(h.requests.every((request) => request.url.startsWith(agent.siteUrl + '/')));
  assert.ok(h.requests.every((request) => request.partition.endsWith(b.id)));
  assert.equal(await h.api.check({ ...agent, siteUrl: 'https://anyrouter.top' }), null);
  assert.equal(h.api.metadata(agent).siteUrl, agent.siteUrl);
  const metadata = JSON.parse(fs.readFileSync(h.api.metadataPath(agent), 'utf8'));
  metadata.siteUrl = 'https://anyrouter.top';
  fs.writeFileSync(h.api.metadataPath(agent), JSON.stringify(metadata));
  const restarted = new ApiSessions(h.root, () => ({ proxyMode: 'direct' }), h.factory, encryption);
  assert.equal(
    await restarted.check({ ...agent, siteUrl: 'https://anyrouter.top' }),
    null,
    'the encrypted inner origin also rejects rebinding',
  );
});

test('AnyRouter never restores an old API login after the site upgrade', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  const metadata = JSON.parse(fs.readFileSync(h.api.metadataPath(a), 'utf8'));
  const current = JSON.parse(encryption.decryptString(Buffer.from(metadata.encryptedCookies, 'base64')));
  delete metadata.siteUrl;
  metadata.encryptedCookies = encryption.encryptString(JSON.stringify(current.cookies)).toString('base64');
  fs.writeFileSync(h.api.metadataPath(a), JSON.stringify(metadata));
  const restarted = new ApiSessions(h.root, () => ({ proxyMode: 'direct' }), h.factory, encryption);
  assert.equal(await restarted.check({ ...a, siteUrl: 'https://anyrouter.top' }), null);
  assert.equal(h.requests.length, 0);
});

test('verified cookie-bound identity skips the next preflight, survives restart and explicit verification bypasses it', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  assert.equal((await h.api.check(a)).identityCached, false);
  assert.equal(h.requests.length, 1);
  const cached = await h.api.check(a);
  assert.equal(cached.identityCached, true);
  assert.equal(h.requests.length, 1);
  await cached.submit(a.siteUserId);
  assert.equal(h.requests[1].url, `${SITE}/api/user/checkin`);
  const restarted = new ApiSessions(h.root, () => ({ proxyMode: 'system' }), h.factory, encryption);
  assert.equal((await restarted.check(a)).identityCached, true);
  assert.equal(h.requests.length, 2);
  await restarted.check(a, { fresh: true });
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests.at(-1).url, `${SITE}/api/user/self`);
});

test('changed cookies, a changed account identity and an expired verification force a real self request', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  await h.api.check(a);
  const session = [...h.sessions.values()][0];
  session.stored[0].value = 'another-session';
  assert.equal((await h.api.check(a)).identityCached, false);
  assert.equal(h.requests.length, 2);
  assert.equal((await h.api.check({ ...a, siteUserId: 99 })).identityCached, false);
  assert.equal(h.requests.length, 3);
  await h.api.check(a);
  h.api.sessions.get(a.id).identity.verifiedAt = 0;
  assert.equal((await h.api.check(a)).identityCached, false);
  assert.equal(h.requests.length, 5);
  await h.api.import(a, snapshot);
  assert.equal((await h.api.check(a)).identityCached, false);
});

test('legacy headless UA is normalized on restore without discarding account cookies', async (t) => {
  const h = fixture(t);
  await h.api.import(a, snapshot);
  const file = h.api.metadataPath(a),
    metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  metadata.userAgent = 'Mozilla/5.0 HeadlessChrome/157.0.0.0 Safari/537.36';
  fs.writeFileSync(file, JSON.stringify(metadata));
  const result = await h.api.check(a, { fresh: true });
  assert.equal(result.self.status, 200);
  assert.equal([...h.sessions.values()][0].userAgent, 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36');
  assert.equal([...h.sessions.values()][0].stored[0].value, 'test-secret');
  assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).userAgent.includes('HeadlessChrome'));
});

test('transient WAF cookie expiry preserves verified identity cache and requests carry same-origin Referer', async (t) => {
  const h = fixture(t);
  const agent = { ...b, siteUrl: 'https://agentrouter.org' };
  const nowSec = Math.floor(Date.now() / 1000);
  await h.api.import(agent, {
    userAgent: 'fixture browser',
    siteUrl: agent.siteUrl,
    cookies: [
      {
        name: 'session',
        value: 'agent-session',
        domain: 'agentrouter.org',
        path: '/',
        secure: true,
        httpOnly: true,
        session: true,
      },
      {
        name: 'acw_tc',
        value: 'short-lived-waf-token',
        domain: 'agentrouter.org',
        path: '/',
        secure: false,
        httpOnly: true,
        session: false,
        expires: nowSec + 1800,
      },
    ],
  });
  const first = await h.api.check(agent);
  assert.equal(first.identityCached, false);
  assert.equal(h.requests.at(-1).options.headers.Referer, `${agent.siteUrl}/console`);
  await first.loginReward(8);
  assert.equal(h.requests.at(-1).options.headers.Referer, `${agent.siteUrl}/console/log`);

  // Simulate acw_tc expiring across days before restart while session stays intact.
  const session = [...h.sessions.values()][0];
  session.stored.splice(
    session.stored.findIndex((c) => c.name === 'acw_tc'),
    1,
  );
  const second = await h.api.check(agent);
  assert.equal(second.identityCached, true);

  // Removing the auth cookie itself must invalidate cached identity even if only WAF cookies exist.
  session.stored.length = 0;
  session.stored.push({ name: 'acw_tc', value: 'only-waf', domain: 'agentrouter.org', path: '/' });
  const third = await h.api.check(agent);
  assert.equal(third.identityCached, false);
});

test('import with a verified self response caches identity so the next check skips /api/user/self', async (t) => {
  const h = fixture(t);
  const agent = { ...b, siteUrl: 'https://agentrouter.org' };
  const agentSnapshot = {
    userAgent: 'fixture browser',
    siteUrl: agent.siteUrl,
    cookies: [
      {
        name: 'session',
        value: 'agent-session',
        domain: 'agentrouter.org',
        path: '/',
        secure: true,
        httpOnly: true,
        session: true,
      },
    ],
  };
  const verifiedSelf = {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: { id: 8, username: 'agent-user' } }),
  };
  assert.equal(await h.api.import(agent, agentSnapshot, verifiedSelf), true);
  const check = await h.api.check(agent);
  assert.equal(check.identityCached, true);
  assert.equal(h.requests.length, 0);

  // A mismatched or unauthenticated self response must never populate cached identity.
  const wrongSelf = {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: { id: 99, username: 'other' } }),
  };
  assert.equal(await h.api.import(agent, agentSnapshot, wrongSelf), true);
  const unchecked = await h.api.check(agent);
  assert.equal(unchecked.identityCached, false);
  assert.equal(h.requests.length, 1);
});
