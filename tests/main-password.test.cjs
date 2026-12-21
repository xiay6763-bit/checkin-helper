const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, existingAccount } = require('./main-fixture.cjs');
const account = {
  ...existingAccount,
  siteUrl: 'https://agentrouter.org',
  checkinMode: 'relogin',
  username: 'fixture',
};
const password = 'local-fixture-password';
test('opening an existing AgentRouter account captures login password without leaking secrets and reuses it on auto-relogin', async () => {
  let attempted = 0;
  const h = await fixture({
    accounts: [account],
    loginReward: () => ({
      status: 200,
      body: '{"success":true,"data":{"total":0,"items":[]}}',
    }),
    takeRememberedLogin: (a, userId) => {
      assert.equal(a.id, account.id);
      assert.equal(userId, account.siteUserId);
      return { username: account.username, password };
    },
    autoRelogin: async (a, options) => {
      attempted++;
      assert.equal(a.id, account.id);
      assert.deepEqual(options.credentials, {
        username: account.username,
        password,
      });
      return {
        result: {
          status: 'login',
          message: 'fixture requires password update',
        },
        needsRelogin: false,
      };
    },
  });
  const opened = await h.call('open', { id: account.id });
  assert.equal(opened.ok, true, opened.error);
  assert.equal(h.openOptions[0].rememberPassword, true);
  h.model.status = { ready: true, marker: 'after-password-login' };
  await h.tickWatch();
  await h.drain();
  assert.equal(h.captureTakes.length, 1);
  assert.deepEqual(h.credentialValues.get(account.id), { username: account.username, password });
  const state = await h.view();
  assert.equal(state.accounts[0].passwordLoginEnabled, true);
  for (const value of [state, h.saved, h.published, h.notifications])
    assert.ok(!JSON.stringify(value).includes(password));
  // Next Beijing day: automatic check-in reuses the captured password in autoRelogin.
  h.clock.now += 86400000;
  await h.call('check', { id: account.id });
  await h.drain();
  assert.equal(attempted, 1);
});

test('pending relogin also enables password capture when opening Chrome for AgentRouter', async () => {
  const h = await fixture({
    accounts: [{ ...account, pendingRelogin: true }],
    takeRememberedLogin: () => ({ username: account.username, password }),
  });
  const opened = await h.call('open', { id: account.id });
  assert.equal(opened.ok, true, opened.error);
  assert.equal(h.reloginOptions[0].rememberPassword, true);
  h.model.status = { ready: true, marker: 'after-relogin' };
  await h.tickWatch();
  await h.drain();
  assert.deepEqual(h.credentialValues.get(account.id), { username: account.username, password });
});

test('editing rejects direct credential updates and never stores secrets or triggers check-in', async () => {
  const h = await fixture({ accounts: [account] });
  const result = await h.call('edit', {
    id: account.id,
    name: account.name,
    credentials: { username: account.username, password },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Chrome/);
  assert.equal(h.credentialValues.size, 0);
  assert.equal(h.checks.length, 0);
});
