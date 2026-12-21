const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');

test('legacy built-in accounts retain their identity and completed date while all account windows move to Chrome', async () => {
  const old = {
    ...existingAccount,
    browser: 'electron',
    status: 'challenge',
    lastSuccessDay: day,
    lastAutoDay: day,
  };
  const h = await fixture({ accounts: [old] });
  const view = await h.view();
  assert.equal(view.accounts.length, 1);
  assert.equal(view.accounts[0].id, old.id);
  assert.equal(view.accounts[0].name, old.name);
  assert.equal(view.accounts[0].lastSuccessDay, day);
  assert.equal(view.accounts[0].lastDailyDay, day);
  assert.equal(view.accounts[0].browser, 'chrome');
  assert.equal(view.accounts[0].status, 'already');
  assert.match(JSON.stringify(view), /Chrome/);
  assert.equal(h.opened.length, 0);
  assert.equal(h.verified.length, 0);
});

test('new accounts require Chrome and a missing installation never falls back to Electron', async () => {
  const h = await fixture({ chromeAvailable: false });
  const adding = await h.call('add', { name: 'new fixture' });
  assert.equal(adding.ok, false);
  assert.match(adding.error, /Chrome/);
  assert.equal(h.saved.accounts.length, 1);
  assert.equal((await h.view()).pendingAdd, null);
  assert.equal(h.opened.length, 0);
});

test('login-method switching IPC is removed rather than creating another browser session', async () => {
  const h = await fixture();
  const result = await h.call('browser', {
    id: existingAccount.id,
    browser: 'electron',
  });
  assert.equal(result.ok, false);
  assert.equal((await h.view()).accounts[0].browser, 'chrome');
  assert.equal(h.opened.length, 0);
});

test('new-account creation ignores an obsolete browser choice and always opens its own Chrome profile', async () => {
  const h = await fixture();
  const adding = await h.call('add', {
    name: 'old-client fixture',
    browser: 'electron',
  });
  assert.equal(adding.ok, true, adding.error);
  assert.equal(adding.data.pending, true);
  assert.equal(h.opened.length, 1);
  assert.equal((await h.view()).pendingAdd.id, adding.data.id);
  assert.notEqual(adding.data.id, existingAccount.id);
  assert.equal(h.saved.accounts.length, 1);
});
