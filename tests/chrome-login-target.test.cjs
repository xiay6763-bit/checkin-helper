const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { ChromeProfiles } = require('../app/chrome.cjs');

function fixture(origin, { selected = 'login', rejected = false } = {}) {
  const account = { id: '11111111-1111-1111-1111-111111111111', siteUrl: origin };
  const runtime = { port: 43210, targetId: selected };
  const pages = [
    { id: 'hidden', url: `${origin}/console` },
    { id: 'external', url: 'https://github.com/console' },
    { id: 'lookalike', url: `${origin}.evil.test/console` },
    { id: 'wrong-path', url: `${origin}/console-fake` },
    { id: 'login', url: `${origin}/login` },
    { id: 'authorized', url: origin === 'https://anyrouter.top' ? `${origin}/profile` : `${origin}/console/personal` },
    { id: 'other-console', url: `${origin}/console` },
  ].map((page) => ({
    ...page,
    type: 'page',
    webSocketDebuggerUrl: `ws://127.0.0.1:43210/devtools/page/${page.id}`,
  }));
  const connections = [], requests = [], saved = [];
  const profiles = new ChromeProfiles('unused', () => ({}), 'unused',
    () => assert.fail('login inspection must not launch Chrome'),
    async (url) => {
      const page = pages.find((page) => page.webSocketDebuggerUrl === url);
      assert.ok(page);
      const entry = { id: page.id, closed: false };
      connections.push(entry);
      return {
        evaluate: async (expression) => structuredClone(await vm.runInNewContext(expression, {
          location: new URL(page.url),
          performance: { timeOrigin: 10 },
          document: { readyState: 'complete', body: { innerText: page.url.endsWith('/profile') ? '用户 ID 7' : '' }, querySelector: () => null },
          localStorage: { getItem: () => JSON.stringify({ id: 7 }) },
          AbortSignal,
          fetch: async (endpoint, options) => {
            requests.push({ page: page.id, endpoint, method: options.method });
            return {
              status: rejected ? 401 : 200,
              headers: { get: (key) => key === 'content-type' ? 'application/json' : null },
              text: async () => JSON.stringify(rejected
                ? { success: false, message: 'not logged in' }
                : { success: true, data: { id: 7, username: 'fixture' } }),
            };
          },
        })),
        close: () => { entry.closed = true; },
      };
    });
  profiles.hiddenTargets.add('hidden');
  profiles.current = async () => runtime;
  profiles.readEndpoint = async () => pages;
  profiles.save = (_id, value) => saved.push(value.targetId);
  return { account, profiles, runtime, pages, connections, requests, saved };
}

for (const origin of ['https://agentrouter.org', 'https://anyrouter.top']) {
  test(`${origin}: login follows a new official account page while the original login tab remains open`, async () => {
    const h = fixture(origin);
    assert.deepEqual(await h.profiles.loginStatus(h.account), { ready: true, marker: '7:10', ...(origin === 'https://anyrouter.top' ? { userId: 7 } : {}) });
    assert.equal(h.runtime.targetId, 'authorized');
    assert.equal((await h.profiles.verifyLogin(h.account)).status, 'authenticated');
    assert.deepEqual(h.requests, origin === 'https://anyrouter.top' ? [] : [{ page: 'authorized', endpoint: '/api/user/self', method: 'GET' }]);
    assert.deepEqual(h.saved, ['authorized', 'authorized']);
    assert.ok(h.connections.every((entry) => entry.id === 'authorized' && entry.closed));
    assert.ok(h.pages.some((page) => page.id === 'login'), 'the original tab remains open');
  });
}

test('verification follows the console even before a passive login check has selected it', async () => {
  const h = fixture('https://agentrouter.org');
  const result = await h.profiles.verifyLogin(h.account);
  assert.equal(result.status, 'authenticated');
  assert.equal(result.userId, 7);
  assert.equal(h.runtime.targetId, 'authorized');
});

test('an already selected official console remains selected when another console is open', async () => {
  const h = fixture('https://agentrouter.org', { selected: 'other-console' });
  await h.profiles.loginStatus(h.account);
  assert.equal(h.runtime.targetId, 'other-console');
});

test('hidden targets, provider tabs, lookalike domains and lookalike paths cannot become login candidates', async () => {
  const h = fixture('https://agentrouter.org');
  h.pages.splice(h.pages.findIndex((page) => page.id === 'authorized'), 2);
  assert.deepEqual(await h.profiles.loginStatus(h.account), { ready: false, marker: '' });
  assert.equal((await h.profiles.verifyLogin(h.account)).status, 'login');
  assert.equal(h.requests.length, 0);
  assert.equal(h.runtime.targetId, 'login');
});

test('a new console with cached identity still needs a successful official self response', async () => {
  const h = fixture('https://agentrouter.org', { rejected: true });
  assert.equal((await h.profiles.loginStatus(h.account)).ready, true);
  assert.equal((await h.profiles.verifyLogin(h.account)).status, 'login');
  assert.equal(h.requests.length, 1);
});

test('ordinary page operations preserve the selected login tab', async () => {
  const h = fixture('https://agentrouter.org');
  const page = await h.profiles.page(h.account, false);
  assert.equal(page.info.id, 'login');
  page.connection.close();
  assert.equal(h.requests.length, 0);
});
