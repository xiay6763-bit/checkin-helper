const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { syncWebsiteSession } = require('../app/website-session.cjs');

const account = { siteUrl: 'https://agentrouter.org', siteUserId: 7 };
const response = (data) => ({ status: 200, body: JSON.stringify({ success: true, data }) });
function page({ origin = account.siteUrl, user = null, self = response({ id: 7, username: 'fixture', role: 1 }) } = {}) {
  const storage = new Map(user ? [['user', JSON.stringify(user)]] : []);
  const hits = [];
  const context = vm.createContext({
    location: { origin },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    AbortSignal,
    fetch: async (url, options) => {
      hits.push({ url, options });
      return { status: self.status, headers: { get: () => self.contentType || 'application/json' }, text: async () => self.body };
    },
  });
  return { storage, hits, connection: { evaluate: (script) => vm.runInContext(script, context) } };
}

test('repairs missing frontend state using only the current Chrome identity and no login or reward requests', async () => {
  const h = page();
  assert.equal(await syncWebsiteSession(h.connection, account), true);
  assert.deepEqual(JSON.parse(h.storage.get('user')), { id: 7, username: 'fixture', role: 1 });
  assert.equal(h.hits.length, 1);
  assert.equal(h.hits[0].url, '/api/user/self');
  assert.equal(h.hits[0].options.method, 'GET');
  assert.equal(h.hits[0].options.headers['New-Api-User'], '7');
  assert.equal(await syncWebsiteSession(h.connection, account), false);
  assert.equal(h.hits.length, 1, 'an existing matching cache requires no extra request');
});

test('verified password login copies public user fields without caching passwords or tokens', async () => {
  const h = page();
  assert.equal(await syncWebsiteSession(h.connection, account, response({
    id: 7, username: 'fixture', role: 1, password: 'secret-password', access_token: 'secret-token',
    token: 'another-secret', private_data: { password: 'nested-secret' },
  })), true);
  assert.deepEqual(JSON.parse(h.storage.get('user')), { id: 7, username: 'fixture', role: 1 });
  assert.equal(h.hits.length, 0, 'reuse the already verified Chrome response');
});

test('expired sessions, CAPTCHA and another account never create or replace frontend state', async () => {
  for (const self of [
    response({ id: 8, username: 'another-account' }),
    { status: 401, body: '{"success":false,"message":"未登录"}' },
    { status: 200, contentType: 'text/html', body: '<html>AliyunCaptcha</html>' },
    { status: 429, body: '' },
    { status: 200, body: '{"success":true,"data":null}' },
  ]) {
    const h = page({ user: { id: 8, username: 'old-cache' }, self });
    await assert.rejects(syncWebsiteSession(h.connection, account), (error) => error.code === 'WEBSITE_SESSION_UNAVAILABLE');
    assert.deepEqual(JSON.parse(h.storage.get('user')), { id: 8, username: 'old-cache' });
  }
});

test('synchronization errors preserve restrictions and use fixed messages without echoing response contents', async () => {
  for (const [self, status] of [
    [{ status: 429, body: 'secret-response', retryAfter: '900' }, 'rateLimited'],
    [{ status: 403, body: '403 Forbidden secret-response' }, 'blocked'],
    [{ error: 'secret-response' }, 'network'],
    [{ status: 500, body: 'secret-response' }, 'error'],
    [response({ id: 8, username: 'secret-response' }), 'login'],
  ]) {
    const h = page();
    await assert.rejects(syncWebsiteSession(h.connection, account, self), (error) => {
      assert.equal(error.code, 'WEBSITE_SESSION_UNAVAILABLE');
      assert.equal(error.status, status);
      assert.equal(error.retryAfter, self.retryAfter);
      assert.doesNotMatch(error.message, /secret-response/);
      return true;
    });
    assert.equal(h.storage.size, 0);
  }
});

test('provider pages and invalid saved identities cannot receive website user state', async () => {
  for (const origin of ['https://github.com', 'https://agentrouter.org.evil.test', 'http://agentrouter.org']) {
    const h = page({ origin });
    assert.equal(await syncWebsiteSession(h.connection, account), false);
    assert.equal(await syncWebsiteSession(h.connection, account, response({ id: 7 })), false);
    assert.equal(h.storage.size, 0);
    assert.equal(h.hits.length, 0);
  }
  const h = page();
  assert.equal(await syncWebsiteSession(h.connection, { ...account, siteUserId: undefined }), false);
  assert.equal(h.hits.length, 0);
});
