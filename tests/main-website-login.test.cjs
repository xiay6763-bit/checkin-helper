const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, settle, existingAccount } = require('./main-fixture.cjs');
const siteUrl = 'https://agentrouter.org';
const input = { name: 'website account', siteUrl, checkinMode: 'relogin' };
const credentials = {
  username: 'fixture@example.test',
  password: 'website-fixture-secret',
};

test('adding AgentRouter enables website remembering by default and saves only after official identity verification', async () => {
  const h = await fixture({
    takeRememberedLogin: async (_a, userId) => {
      assert.equal(userId, 7);
      return credentials;
    },
  });
  const added = await h.call('add', input);
  assert.equal(added.ok, true, added.error);
  assert.equal(h.openOptions[0].rememberPassword, true);
  assert.equal(h.captureTakes.length, 0);
  assert.equal(h.credentialValues.size, 0);
  h.model.status = { ready: true, marker: 'console' };
  await h.tickWatch();
  const account = h.saved.accounts.find((a) => a.id === added.data.id);
  assert.equal(account.siteUserId, 7);
  assert.deepEqual(h.credentialValues.get(account.id), credentials);
  assert.equal(h.captureTakes.length, 1);
  assert.ok(h.checks.includes(account.id));
  const success = h.published.filter((s) => s.addOutcome?.ok);
  assert.ok(success.length > 0);
  assert.match(success[0].addOutcome.message, /密码已加密保存/);
  assert.ok(!JSON.stringify(h.saved).includes(credentials.password));
  assert.ok(!JSON.stringify(h.published).includes(credentials.password));
  assert.equal((await h.view()).accounts.find((a) => a.id === account.id).passwordLoginEnabled, true);
});
test('third-party website login saves a session without claiming it saved a password', async () => {
  const h = await fixture();
  await h.call('add', input);
  h.model.status = { ready: true, marker: 'console' };
  h.model.verifyResult = {
    status: 'authenticated',
    userId: 7,
    username: 'fixture',
    loginProvider: 'linuxdo',
  };
  await h.tickWatch();
  assert.equal(h.saved.accounts.length, 2);
  assert.equal(h.credentialValues.size, 0);
  assert.equal(h.saved.accounts[1].loginProvider, 'linuxdo');
  assert.match((await h.view()).addOutcome.message, /登录会话已保存/);
});
test('unverified browser state never consumes or saves a password; unrelated sites do not enable capture', async () => {
  const h = await fixture({
    takeRememberedLogin: async () => assert.fail('unverified capture consumed'),
  });
  await h.call('add', input);
  h.model.status = { ready: true, marker: 'candidate' };
  h.model.verifyResult = { status: 'login' };
  await h.tickWatch();
  assert.equal(h.credentialValues.size, 0);
  assert.equal(h.saved.accounts.length, 1);
  const other = await fixture();
  await other.call('add', { name: 'anyrouter' });
  assert.equal(other.openOptions[0].rememberPassword, false);
});
test('duplicate identity and persistence failures discard captured credentials and the temporary profile', async () => {
  for (const options of [
    {
      accounts: [{ ...existingAccount, siteUrl }],
      verify: () => ({
        status: 'authenticated',
        userId: 9,
        username: 'fixture',
      }),
    },
    { credentialSaveError: new Error('encryption unavailable') },
    { saveError: new Error('disk unavailable') },
  ]) {
    const h = await fixture({
      ...options,
      takeRememberedLogin: async () => credentials,
    });
    await h.call('add', input);
    h.model.status = { ready: true, marker: 'console' };
    await h.tickWatch();
    assert.equal(h.saved.accounts.length, 1);
    assert.equal(h.credentialValues.size, 0);
    assert.equal(h.checks.length, 0);
    assert.equal(h.cleaned.length, 1);
    assert.equal((await h.view()).addOutcome.ok, false);
  }
});
test('cancel or quit during the last capture read defeats a late password without saving it', async () => {
  for (const quit of [false, true]) {
    let finish;
    const barrier = new Promise((resolve) => {
      finish = resolve;
    });
    const h = await fixture({
      takeRememberedLogin: async () => {
        await barrier;
        return credentials;
      },
    });
    const added = await h.call('add', input);
    h.model.status = { ready: true, marker: 'console' };
    await h.tickWatch();
    await settle();
    assert.equal(h.captureTakes.length, 1);
    if (quit) h.appEvents.get('before-quit')();
    else await h.call('cancelAdd', { id: added.data.id });
    finish();
    await h.drain();
    assert.equal(h.saved.accounts.length, 1);
    assert.equal(h.credentialValues.size, 0);
    assert.equal(h.checks.length, 0);
  }
});
