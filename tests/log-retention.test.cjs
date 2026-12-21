const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, existingAccount, initialTime, day } = require('./main-fixture.cjs');

test('startup and new results retain the latest 100 logs in order across restart', async () => {
  const logs = Array.from({ length: 130 }, (_, index) => ({
    id: `old-${index}`,
    accountId: existingAccount.id,
    name: existingAccount.name,
    status: 'success',
    message: '今日签到已确认。',
    operation: 'checkin',
    at: new Date(initialTime - (130 - index) * 60000).toISOString(),
  }));
  const h = await fixture({ logs });
  const initial = await h.view();
  assert.equal(initial.logs.length, 100);
  assert.deepEqual(initial.logs.map((log) => log.id), logs.slice(30).map((log) => log.id));

  const result = await h.call('check', { id: existingAccount.id });
  assert.equal(result.ok, true, result.error);
  await h.drain();
  const updated = await h.view();
  assert.equal(updated.logs.length, 100);
  assert.deepEqual(updated.logs.slice(0, -1), initial.logs.slice(1));
  assert.equal(updated.logs.at(-1).accountId, existingAccount.id);
  assert.equal(updated.logs.at(-1).operation, 'checkin');
  assert.equal(updated.accounts[0].lastSuccessDay, day);
  assert.deepEqual(h.saved.logs, updated.logs);

  const restarted = await fixture({ version: 2, accounts: h.saved.accounts, logs: h.saved.logs });
  assert.deepEqual((await restarted.view()).logs, updated.logs);
});
