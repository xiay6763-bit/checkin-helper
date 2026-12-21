const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
const checked = (id) => ({
  self: response({ success: true, data: { id } }),
  submit: async () => response({ success: true }),
  close() {},
});

test('batch publishes each API-confirmed account before the next finishes and never opens Chrome', async () => {
  const second = {
    ...existingAccount,
    id: '22222222-2222-2222-2222-222222222222',
    siteUserId: 10,
  };
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const seen = [];
  const h = await fixture({
    accounts: [existingAccount, second],
    api: async (a) => {
      seen.push(a.id);
      if (a.id === second.id) await barrier;
      return checked(a.siteUserId);
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.equal((await h.view()).accounts[0].lastSuccessDay, day);
  assert.notEqual((await h.view()).accounts[1].lastSuccessDay, day);
  assert.equal((await h.view()).busy, true);
  assert.equal(h.opened.length, 0);
  assert.equal(h.checks.length, 0);
  release();
  await h.drain();
  assert.equal(
    (await h.view()).accounts.every((a) => a.lastSuccessDay === day),
    true,
  );
  assert.deepEqual(seen, [existingAccount.id, second.id]);
});

test('a failed ready browser is not requeued on every watcher tick; only a changed login document retries it', async () => {
  let attempts = 0;
  const h = await fixture({
    check: async () => {
      attempts++;
      return attempts === 1 ? { self: { status: 401, body: '{}' }, close() {} } : checked(existingAccount.siteUserId);
    },
  });
  h.model.status = { ready: true, marker: '9:1' };
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  assert.equal((await h.view()).accounts[0].status, 'login');
  await h.tickWatch();
  await h.tickWatch();
  assert.equal(attempts, 1);
  h.model.status = { ready: true, marker: '9:2' };
  await h.tickWatch();
  assert.equal(attempts, 2);
  assert.equal((await h.view()).accounts[0].lastSuccessDay, day);
});

test('quit waits for an active background check to finish cleanup and prevents a late POST', async () => {
  let release,
    closed = false,
    prevented = false;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    api: async () => {
      await barrier;
      return {
        self: response({ success: true, data: { id: 9 } }),
        submit: () => assert.fail('late POST after exit'),
        close() {
          closed = true;
        },
      };
    },
  });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  h.appEvents.get('before-quit')({
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  release();
  await h.drain();
  assert.equal(closed, true);
  assert.notEqual(h.saved.accounts[0].lastSuccessDay, day);
});
