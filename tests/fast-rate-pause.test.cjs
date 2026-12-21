'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const site = 'https://anyrouter.top';
const accounts = [1, 2, 3].map((i) => ({
  ...existingAccount,
  id: `${String(i).padStart(8, '0')}-1111-1111-1111-111111111111`,
  siteUserId: i,
  siteUrl: site,
  checkinMode: 'profile',
}));
const ok = (a) => ({
  self: { status: 200, body: JSON.stringify({ success: true, data: { id: a.siteUserId } }) },
  submit: async () => ({ status: 200, body: '{"success":true}' }),
});

test('normal batches enforce a three-second start interval without extra network retries', async () => {
  const h = await fixture({ accounts });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.waits, [3000, 3000]);
  assert.deepEqual(h.checks, accounts.map((a) => a.id));
  assert.equal((await h.view()).batch.success, 3);
});

test('a rate limit without Retry-After stops its site immediately and never schedules a short retry', async () => {
  const other = { ...accounts[2], siteUrl: 'https://example.org', checkinMode: 'api' };
  const h = await fixture({
    accounts: [accounts[0], accounts[1], other],
    settings: { startupEnabled: true, dailyEnabled: true, dailyTime: '08:00' },
    profile: async () => ({ status: 'rateLimited', message: '官网限流' }),
    check: async (a) => ok(a),
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual([...h.checks].sort(), [accounts[0].id, other.id].sort());
  assert.deepEqual(h.waits, []);
  assert.equal((await h.view()).batch.active, false);
  assert.equal(h.saved.accounts[2].lastSuccessDay, day);
  h.clock.now += 901000;
  await h.fireStartup();
  await h.tickDaily();
  assert.equal(h.checks.length, 2, 'cooldown expiry must not automatically retry a restricted IP');
  const restarted = await fixture({
    version: 2,
    accounts: h.saved.accounts,
    siteProtection: h.saved.siteProtection,
    settings: { startupEnabled: true },
  });
  await restarted.fireStartup();
  assert.deepEqual(restarted.checks, [accounts[0].id, accounts[1].id], 'an explicit restart retries unfinished accounts');
  assert.deepEqual(restarted.reconnections, [accounts[0].id, accounts[1].id]);
});

test('manual retry after changing nodes reconnects only unfinished accounts and preserves completed work', async () => {
  let restricted = true;
  const h = await fixture({
    accounts: [{ ...accounts[0], lastSuccessDay: day }, accounts[1], accounts[2]],
    profile: async () => restricted ? { status: 'rateLimited' } : { status: 'success' },
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.checks, [accounts[1].id]);
  assert.deepEqual(h.waits, []);
  restricted = false;
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.checks, [accounts[1].id, accounts[1].id, accounts[2].id]);
  assert.deepEqual(h.reconnections, [accounts[1].id, accounts[2].id]);
  assert.ok(h.saved.accounts.every((a) => a.lastSuccessDay === day));
  assert.equal(Object.hasOwn(h.saved.siteProtection, site), false);
});
