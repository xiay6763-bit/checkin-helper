const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');

const account = { ...existingAccount, name: 'current name', lastSuccessDay: day };
const other = { ...account, id: '22222222-2222-2222-2222-222222222222' };
const log = (id, accountId, extra = {}) => ({
  id,
  accountId,
  name: '1',
  status: 'already',
  message: '今日签到已确认。',
  at: '2026-11-12T03:09:11.064Z',
  operation: 'checkin',
  ...extra,
});

test('old log remarks resolve to the current account by id on startup', async () => {
  const h = await fixture({
    accounts: [account, { ...other, name: 'another account' }],
    logs: [log('first', account.id), log('second', other.id)],
  });
  const view = await h.view();
  assert.equal(view.accounts.length, 2);
  assert.deepEqual(view.logs.map((entry) => entry.name), ['current name', 'another account']);
  assert.equal(view.logs[0].accountId, account.id);
  assert.equal(view.logs[0].at, '2026-11-12T03:09:11.064Z');
  assert.equal(view.logs[0].status, 'already');
  assert.equal(h.checks.length, 0);
});

test('renaming updates all of that account\'s logs immediately and after restart, even when names were shared', async () => {
  const h = await fixture({
    accounts: [account, other],
    logs: [
      log('success', account.id),
      log('browser', account.id, { operation: 'open', status: 'error', message: 'Chrome 页面响应超时。' }),
      log('other', other.id),
    ],
  });
  const before = await h.view();
  const edited = await h.call('edit', { id: account.id, name: 'new name' });
  assert.equal(edited.ok, true, edited.error);
  const view = await h.view();
  assert.deepEqual(view.logs.map((entry) => entry.name), ['new name', 'new name', 'current name']);
  assert.deepEqual(view.logs.map(({ name, ...entry }) => entry), before.logs.map(({ name, ...entry }) => entry));
  assert.equal(view.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.logs[0].name, 'new name');
  assert.equal(h.saved.logs[1].name, 'new name');
  assert.deepEqual(view.logs[2], before.logs[2]);
  const restarted = await fixture({ version: 2, accounts: h.saved.accounts, logs: h.saved.logs });
  assert.deepEqual((await restarted.view()).logs, view.logs);
  assert.equal(h.checks.length, 0);
});

test('failed rename restores both account and log remarks', async () => {
  const h = await fixture({
    accounts: [account],
    logs: [log('success', account.id)],
    saveError: new Error('fixture disk write failed'),
    failSave: (next) => next.accounts[0].name === 'new name',
  });
  const before = await h.view();
  const edited = await h.call('edit', { id: account.id, name: 'new name' });
  assert.equal(edited.ok, false);
  const view = await h.view();
  assert.deepEqual(view.accounts, before.accounts);
  assert.deepEqual(view.logs, before.logs);
  assert.equal(h.saved.accounts[0].name, 'current name');
  assert.equal(h.saved.logs[0].name, 'current name');
});
