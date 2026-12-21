const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');

test('opening Chrome offline after a successful check-in preserves the result and persists a separate browser error', async () => {
  const h = await fixture({ openError: new Error('Chrome 页面响应超时。') });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  const completedAccount = structuredClone(h.saved.accounts[0]);
  const successLog = structuredClone(h.saved.logs[0]);
  assert.equal(completedAccount.lastSuccessDay, day);

  const result = await h.call('open', { id: existingAccount.id });
  assert.equal(result.ok, false);
  assert.match(result.error, /Chrome 页面响应超时/);
  assert.equal(h.openOptions[0].inspectOnly, true);
  assert.equal(h.openOptions[0].syncSession, true);
  assert.deepEqual(h.saved.accounts[0], completedAccount);
  assert.deepEqual(h.saved.logs[0], successLog);
  assert.equal(h.saved.logs[1].operation, 'open');
  assert.equal(h.saved.logs[1].message, 'Chrome 页面响应超时。');
  await h.tickWatch();
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.checks.length, 1);
  const view = await h.view();
  assert.equal(view.accounts[0].status, 'already');
  assert.equal(view.accounts[0].busy, false);
  assert.equal(view.batch.failed, 0);

  const restarted = await fixture({ version: 2, accounts: h.saved.accounts, logs: h.saved.logs });
  const restored = await restarted.view();
  assert.equal(restored.accounts[0].lastSuccessDay, day);
  assert.equal(restored.logs[1].operation, 'open');
});

test('viewing a completed account skips stale relogin requests and does not leave a login watch for tomorrow', async () => {
  const h = await fixture({
    accounts: [{ ...existingAccount, status: 'success', lastSuccessDay: day, pendingRelogin: true }],
    loginStatus: () => assert.fail('viewing a completed account must not watch for login'),
  });
  const result = await h.call('open', { id: existingAccount.id });
  assert.equal(result.ok, true);
  assert.equal(h.openOptions[0].inspectOnly, true);
  assert.equal(h.saved.accounts[0].status, 'success');
  assert.equal(h.saved.accounts[0].message, '');
  assert.equal(h.saved.accounts[0].lastAttempt, undefined);
  h.clock.now += 24 * 60 * 60 * 1000;
  await h.tickWatch();
  assert.equal(h.checks.length, 0);
});

test('an unsuccessful open preserves an unfinished account and still allows its next check-in', async () => {
  const h = await fixture({
    accounts: [{ ...existingAccount, status: 'login', message: '请先登录。' }],
    openError: new Error('net::ERR_PROXY_CONNECTION_FAILED'),
  });
  await h.call('open', { id: existingAccount.id });
  let view = await h.view();
  assert.equal(view.accounts[0].status, 'login');
  assert.equal(view.accounts[0].message, '请先登录。');
  assert.equal(view.accounts[0].lastAttempt, undefined);
  assert.equal(view.accounts[0].lastSuccessDay, undefined);
  assert.equal(view.logs[0].status, 'network');
  assert.equal(view.logs[0].operation, 'open');
  assert.equal(h.openOptions[0].inspectOnly, false);
  assert.equal(h.openOptions[0].syncSession, false);
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  view = await h.view();
  assert.equal(view.accounts[0].lastSuccessDay, day);
  assert.equal(view.logs[1].operation, 'checkin');
});

test('a site restriction while opening Chrome still pauses requests without becoming a check-in result', async () => {
  const h = await fixture({
    openError: Object.assign(new Error('limited'), { code: 'RATE_LIMITED', retryAfter: '900' }),
  });
  await h.call('open', { id: existingAccount.id });
  const view = await h.view();
  assert.equal(view.accounts[0].coolingDown, true);
  assert.equal(view.accounts[0].autoPaused, true);
  assert.equal(view.accounts[0].status, 'idle');
  assert.equal(view.accounts[0].lastAttempt, undefined);
  assert.equal(view.logs[0].operation, 'open');
  assert.equal(view.logs[0].status, 'rateLimited');
});

test('completed-account synchronization errors are logged separately and API restrictions pause the site', async () => {
  for (const status of ['challenge', 'login', 'rateLimited', 'blocked', 'network']) {
    const h = await fixture({
      accounts: [{ ...existingAccount, siteUrl: 'https://anyrouter.top', checkinMode: 'profile', message: '', status: 'success', lastSuccessDay: day }],
      openError: Object.assign(new Error('网页登录状态同步未完成'), {
        code: 'WEBSITE_SESSION_UNAVAILABLE', status, retryAfter: '900',
      }),
    });
    const before = structuredClone(h.saved.accounts[0]);
    const result = await h.call('open', { id: existingAccount.id });
    assert.equal(result.ok, false);
    assert.match(result.error, /同步未完成/);
    assert.deepEqual(h.saved.accounts[0], before);
    const view = await h.view();
    assert.equal(view.accounts[0].status, 'already');
    assert.equal(view.logs[0].status, status);
    assert.equal(view.logs[0].operation, 'open');
    assert.equal(view.accounts[0].autoPaused, ['rateLimited', 'blocked'].includes(status));
    await h.tickWatch();
    assert.equal(h.checks.length, 0);
  }
});
