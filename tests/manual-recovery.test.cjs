const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, initialTime, existingAccount } = require('./main-fixture.cjs');
const site = 'https://compatible.test',
  otherSite = 'https://example.org';
const second = {
  ...existingAccount,
  id: '22222222-2222-2222-2222-222222222222',
  siteUserId: 10,
};
const third = {
  ...existingAccount,
  id: '33333333-3333-3333-3333-333333333333',
  siteUserId: 11,
  siteUrl: otherSite,
};
const protection = () => ({
  cooldownUntil: initialTime + 900000,
  autoPausedDay: day,
});
const limited = () => ({
  self: { status: 429, body: '', retryAfter: '900' },
  close() {},
});

test('Chrome opens for inspection during a pause without restarting periodic automatic work', async () => {
  const h = await fixture({
    version: 2,
    siteProtection: { [site]: protection() },
    settings: { startupEnabled: true, dailyEnabled: true, dailyTime: '08:00' },
  });
  const result = await h.call('open', { id: existingAccount.id });
  assert.equal(result.ok, true);
  assert.deepEqual(h.opened, [existingAccount.id]);
  assert.equal(h.openOptions[0].inspectOnly, true);
  await h.tickDaily();
  await h.tickWatch();
  assert.equal(h.checks.length, 0);
  assert.equal((await h.view()).accounts[0].coolingDown, true);
});

test('manual retry works immediately, refreshes the connection, and clears only the recovered site', async () => {
  const h = await fixture({
    version: 2,
    accounts: [existingAccount, second, third],
    siteProtection: { [site]: protection(), [otherSite]: protection() },
  });
  assert.equal((await h.view()).warning, '');
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  const view = await h.view();
  assert.equal(view.accounts[0].lastSuccessDay, day);
  assert.equal(view.accounts[1].coolingDown, false);
  assert.equal(view.accounts[1].autoPaused, false);
  assert.equal(view.accounts[2].coolingDown, true);
  assert.deepEqual(h.reconnections, [existingAccount.id]);
  assert.equal(Object.hasOwn(h.saved.siteProtection, site), false);
  assert.equal(Object.hasOwn(h.saved.siteProtection, otherSite), true);
  assert.equal(view.warning, '');
  const restarted = await fixture({
    version: 2,
    accounts: h.saved.accounts,
    siteProtection: h.saved.siteProtection,
  });
  const restartedView = await restarted.view();
  assert.equal(restartedView.accounts[1].autoPaused, false);
  assert.equal(restartedView.accounts[2].autoPaused, true);
  assert.equal(restartedView.warning, '');
});

test('check-all releases a paused site once and a new restriction still cancels its remaining queue', async () => {
  const h = await fixture({
    version: 2,
    accounts: [existingAccount, second, third],
    siteProtection: { [site]: protection() },
    check: async (a) =>
      a.id === existingAccount.id
        ? limited()
        : {
            self: {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: { id: a.siteUserId },
              }),
            },
            submit: async () => ({ status: 200, body: '{"success":true}' }),
            close() {},
          },
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual([...h.checks].sort(), [existingAccount.id, third.id].sort());
  const view = await h.view();
  assert.equal(view.accounts[0].coolingDown, true);
  assert.equal(view.accounts[1].coolingDown, true);
  assert.equal(view.accounts[2].lastSuccessDay, day);
  assert.equal(view.batch.active, false);
  await h.tickDaily();
  assert.equal(h.checks.length, 2);
});

test('an unsuccessful manual retry keeps automatic work paused and duplicate clicks share the request', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    version: 2,
    siteProtection: { [site]: protection() },
    settings: { startupEnabled: true, dailyEnabled: true, dailyTime: '08:00' },
    api: async () => {
      await barrier;
      return { self: { error: 'offline' }, close() {} };
    },
  });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  await h.call('check', { id: existingAccount.id });
  release();
  await h.drain();
  assert.deepEqual(h.reconnections, [existingAccount.id]);
  assert.equal((await h.view()).batch.failed, 1);
  await h.fireStartup();
  await h.tickDaily();
  assert.deepEqual(h.reconnections, [existingAccount.id]);
  assert.equal((await h.view()).accounts[0].autoPaused, true);
  assert.equal((await h.view()).warning, '');
});

test('completed accounts do not keep an old site warning visible or issue a retry', async () => {
  const h = await fixture({
    version: 2,
    accounts: [{ ...existingAccount, lastSuccessDay: day }],
    siteProtection: { [site]: protection() },
  });
  assert.equal((await h.view()).warning, '');
  await h.call('check', { id: existingAccount.id });
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.checks.length, 0);
  assert.equal(h.reconnections.length, 0);
});

test('a manual add after changing nodes can open a paused site without waiting', async () => {
  const h = await fixture({
    version: 2,
    accounts: [],
    siteProtection: { [site]: protection() },
  });
  const result = await h.call('add', { name: 'recovered site', siteUrl: site });
  assert.equal(result.ok, true, result.error);
  assert.equal(h.opened.length, 1);
  assert.equal((await h.view()).pendingAdd.id, result.data.id);
});
