const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  normalizeSiteUrl,
  siteFor,
  checkinModeFor,
  checkinEndpointFor,
  cookieMatchesSite,
  startupAccounts,
} = require('../app/core.cjs');
const { pageRequestScript } = require('../app/page-request.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const agent = {
  ...existingAccount,
  siteUrl: 'https://agentrouter.org',
  checkinMode: 'relogin',
};
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});

test('website inputs normalize console URLs and reject credentials, foreign protocols and API paths', () => {
  assert.equal(normalizeSiteUrl('https://agentrouter.org/console'), 'https://agentrouter.org');
  assert.equal(normalizeSiteUrl('agentrouter.org/console/account'), 'https://agentrouter.org');
  assert.equal(normalizeSiteUrl('https://example.org/#/console'), 'https://example.org');
  assert.equal(siteFor({}), 'https://anyrouter.top');
  for (const value of [
    'file:///C:/Users',
    'javascript:alert(1)',
    'https://a:b@example.org',
    'https://example.org/api/token',
    'https://example.org/?token=secret',
  ]) {
    assert.throws(() => normalizeSiteUrl(value), value);
  }
  assert.equal(checkinModeFor(agent), 'relogin');
  assert.equal(checkinModeFor(existingAccount), 'api');
  assert.equal(checkinEndpointFor(agent), null);
  assert.equal(checkinEndpointFor({ siteUrl: 'https://example.org' }), '/api/user/checkin');
});

test('browser API scripts send credentials only to the selected origin and never follow redirects', async () => {
  let requests = 0;
  const script = pageRequestScript('/api/user/self', 'GET', 7, agent.siteUrl);
  for (const origin of ['https://anyrouter.top', 'https://github.com', 'https://agentrouter.org.evil.test']) {
    const result = await vm.runInNewContext(script, {
      location: { origin },
      fetch: () => assert.fail('cross-site credentials sent'),
    });
    assert.ok(result.error);
  }
  const result = await vm.runInNewContext(script, {
    location: { origin: agent.siteUrl },
    AbortSignal,
    fetch: async (endpoint, options) => {
      requests++;
      assert.equal(endpoint, '/api/user/self');
      assert.equal(options.redirect, 'error');
      return {
        status: 200,
        headers: { get: () => '' },
        text: async () => JSON.stringify({ success: true, data: { id: 7 } }),
      };
    },
  });
  assert.equal(requests, 1);
  assert.equal(result.status, 200);
  assert.equal(cookieMatchesSite('.example.org', 'https://api.example.org'), true);
  assert.equal(cookieMatchesSite('.example.org', 'https://notexample.org'), false);
  assert.equal(cookieMatchesSite('.github.com', agent.siteUrl), false);
});

test('new accounts store their site and the same numeric user ID can exist on different sites', async () => {
  const h = await fixture();
  const result = await h.call('add', {
    name: 'Agent account',
    siteUrl: 'https://agentrouter.org/console',
  });
  assert.equal(result.ok, true, result.error);
  assert.equal((await h.view()).pendingAdd.siteUrl, agent.siteUrl);
  h.model.status = { ready: true, marker: 'new-login' };
  h.model.verifyResult = {
    status: 'authenticated',
    userId: existingAccount.siteUserId,
    username: 'agent-fixture',
  };
  await h.tickWatch();
  const added = h.saved.accounts.find((account) => account.id === result.data.id);
  assert.ok(added);
  assert.equal(added.siteUrl, agent.siteUrl);
  assert.equal(added.checkinMode, 'relogin');
  assert.equal(h.saved.accounts[0].siteUrl, existingAccount.siteUrl);
  assert.equal(h.opened.length, 1, 'freshly confirmed login must not be logged out again');
});

test('an invalid URL or mode cannot launch a browser or save an account', async () => {
  const h = await fixture();
  for (const input of [{ siteUrl: 'file:///C:/Windows' }, { siteUrl: agent.siteUrl, checkinMode: 'unsafe' }]) {
    assert.equal((await h.call('add', { name: 'fixture', ...input })).ok, false);
  }
  assert.equal(h.opened.length, 0);
  assert.equal(h.saved.accounts.length, 1);
});

test('AgentRouter checks daily records and requests explicit relogin without opening Chrome or submitting POST', async () => {
  let relogins = 0,
    checks = 0;
  const api = {
    invalidate() {},
    check: async () => {
      checks++;
      return {
        self: response({ success: true, data: { id: agent.siteUserId } }),
        submit: async () => assert.fail('AgentRouter POST must not be called'),
        loginReward: async () => response({ success: true, data: { total: 0, items: [] } }),
        close() {},
      };
    },
  };
  const chrome = {
    relogin: async () => {
      relogins++;
      return { marker: '', message: 'Log in' };
    },
  };
  const service = new CheckinService(api, chrome);
  const initial = await service.run(agent);
  assert.equal(initial.watch, false);
  assert.equal(initial.needsRelogin, true);
  assert.equal(initial.result.status, 'login');
  assert.equal(checks, 1);
  assert.equal(relogins, 0);
  assert.match(initial.result.message, /打开 Chrome/);
  const returned = await service.run(agent, { afterRelogin: true });
  assert.equal(returned.result.status, 'unknown');
  assert.equal(relogins, 0);
  assert.equal(checks, 2);
});

test('a verified relogin with uncertain reward stays unfinished and is not automatically logged out again that day', () => {
  const account = { ...agent, status: 'unknown', lastReloginDay: day };
  assert.deepEqual(startupAccounts([account], { startupEnabled: true }, new Date(`${day}T04:00:00Z`)), []);
  assert.equal(account.lastSuccessDay, undefined);
});

test('manual relogin resumes the same saved account after the new document appears', async () => {
  let rewarded = false;
  const h = await fixture({
    accounts: [agent],
    loginReward: () =>
      response({
        success: true,
        data: {
          total: rewarded ? 1 : 0,
          items: rewarded
            ? [
                {
                  user_id: agent.siteUserId,
                  type: 4,
                  created_at: Date.parse(`${day}T01:00:00Z`) / 1000,
                  content: '每日签到成功，增加额度 ＄1.00 额度',
                },
              ]
            : [],
        },
      }),
  });
  await h.call('check', { id: agent.id });
  await h.drain();
  assert.equal(h.opened.length, 0);
  assert.equal((await h.view()).accounts[0].status, 'login');
  assert.equal(h.saved.accounts[0].pendingRelogin, true);
  await h.call('open', { id: agent.id });
  await h.drain();
  assert.equal(h.opened.length, 1);
  assert.equal(h.saved.accounts[0].pendingRelogin, false);
  assert.equal(h.checks.length, 1);
  rewarded = true;
  h.clock.now = Date.parse(`${day}T01:00:30Z`);
  h.model.status = { ready: true, marker: 'returned-after-login' };
  await h.tickWatch();
  assert.equal(h.opened.length, 1);
  assert.equal(h.checks.length, 2);
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].lastReloginDay, day);
});

test('upgrading an unsupported AgentRouter account recovers today from official logs without logging out', async () => {
  const account = { ...agent, status: 'unsupported', lastReloginDay: day };
  assert.deepEqual(startupAccounts([account], { startupEnabled: true }, new Date(`${day}T04:00:00Z`)), [agent.id]);
  const h = await fixture({ accounts: [account] });
  await h.call('check', { id: agent.id });
  await h.drain();
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.opened.length, 0);
  const requests = h.checks.length;
  await h.call('check', { id: agent.id });
  await h.drain();
  assert.equal(h.checks.length, requests, 'confirmed accounts must skip further requests');
});

test('automatic OAuth completion clears the old relogin prompt and persists the provider and confirmed date', async () => {
  const h = await fixture({
    accounts: [{ ...agent, pendingRelogin: true }],
    loginReward: () => response({ success: true, data: { total: 0, items: [] } }),
    autoRelogin: async () => ({
      self: response({
        success: true,
        data: { id: agent.siteUserId, linux_do_id: '194241' },
      }),
      autoRelogin: true,
      loginReward: async () =>
        response({
          success: true,
          data: {
            total: 1,
            items: [
              {
                user_id: agent.siteUserId,
                type: 4,
                created_at: Date.parse(`${day}T00:00:00Z`) / 1000,
                content: '每日签到成功，增加额度 $1',
              },
            ],
          },
        }),
      close() {},
    }),
  });
  await h.call('check', { id: agent.id });
  await h.drain();
  const saved = h.saved.accounts[0];
  assert.equal(saved.lastSuccessDay, day);
  assert.equal(saved.lastReloginDay, day);
  assert.equal(saved.loginProvider, 'linuxdo');
  assert.equal(saved.pendingRelogin, false);
  assert.equal(h.opened.length, 0);
});

test('expired provider login preserves its provider for retry and does not request a second logout', async () => {
  const h = await fixture({
    accounts: [{ ...agent, pendingRelogin: true }],
    loginReward: () => response({ success: true, data: { total: 0, items: [] } }),
    autoRelogin: async () => ({
      result: {
        status: 'login',
        message: 'provider login expired',
        loginProvider: 'linuxdo',
      },
      needsRelogin: false,
      watch: false,
    }),
  });
  await h.call('check', { id: agent.id });
  await h.drain();
  assert.equal(h.saved.accounts[0].loginProvider, 'linuxdo');
  assert.equal(h.saved.accounts[0].pendingRelogin, false);
  assert.equal(h.saved.accounts[0].lastSuccessDay, undefined);
  assert.equal(h.saved.accounts[0].lastReloginDay, undefined);
});
