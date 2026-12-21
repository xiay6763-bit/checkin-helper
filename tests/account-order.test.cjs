const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const accounts = [
  { ...existingAccount, lastSuccessDay: day },
  {
    ...existingAccount,
    id: '22222222-2222-2222-2222-222222222222',
    name: 'second',
    siteUserId: 10,
  },
  {
    ...existingAccount,
    id: '33333333-3333-3333-3333-333333333333',
    name: 'third',
    siteUserId: 11,
  },
];
const ids = (items) => items.map((account) => account.id);

test('moving saved accounts persists their order across restart and preserves identity and completion', async () => {
  const h = await fixture({ version: 2, accounts });
  const before = (await h.view()).accounts;
  const moved = await h.call('moveAccount', {
    id: accounts[1].id,
    direction: 'up',
  });
  assert.deepEqual(moved, { ok: true, data: { moved: true } });
  assert.deepEqual(ids(h.saved.accounts), [accounts[1].id, accounts[0].id, accounts[2].id]);
  const after = (await h.view()).accounts;
  for (const account of before)
    assert.deepEqual(
      after.find((item) => item.id === account.id),
      account,
    );
  assert.deepEqual(ids(h.published.at(-1).accounts), ids(after));
  const restarted = await fixture(h.saved);
  assert.deepEqual(ids((await restarted.view()).accounts), ids(after));
  await restarted.call('moveAccount', {
    id: accounts[1].id,
    direction: 'down',
  });
  assert.deepEqual(ids(restarted.saved.accounts), ids(accounts));
  assert.equal(h.checks.length, 0);
  assert.equal(h.opened.length, 0);
});

test('edge moves do nothing and invalid requests never alter the order', async () => {
  const h = await fixture({ accounts });
  for (const [id, direction] of [
    [accounts[0].id, 'up'],
    [accounts[2].id, 'down'],
  ]) {
    assert.deepEqual(await h.call('moveAccount', { id, direction }), {
      ok: true,
      data: { moved: false },
    });
  }
  for (const payload of [
    { id: accounts[1].id, direction: 'sideways' },
    { id: 'missing', direction: 'up' },
  ]) {
    assert.equal((await h.call('moveAccount', payload)).ok, false);
  }
  assert.deepEqual(ids((await h.view()).accounts), ids(accounts));
  assert.equal(h.writes.length, 0);
  const single = await fixture();
  assert.equal(
    (
      await single.call('moveAccount', {
        id: existingAccount.id,
        direction: 'down',
      })
    ).data.moved,
    false,
  );
});

test('saving a reordered list fails without changing the visible or persisted order', async () => {
  const h = await fixture({
    accounts,
    saveError: new Error('fixture write failed'),
    failSave: (next) => next.accounts[0].id === accounts[1].id,
  });
  const result = await h.call('moveAccount', {
    id: accounts[1].id,
    direction: 'up',
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /write failed/);
  assert.deepEqual(ids((await h.view()).accounts), ids(accounts));
  assert.deepEqual(ids(h.saved.accounts), ids(accounts));
});

test('same-site check-all follows the saved account order', async () => {
  const h = await fixture({
    accounts: accounts.map((account) => ({ ...account, lastSuccessDay: '' })),
  });
  await h.call('moveAccount', { id: accounts[1].id, direction: 'up' });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.checks, [accounts[1].id, accounts[0].id, accounts[2].id]);
});

test('an active account operation prevents reordering until it finishes', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts,
    api: async () => {
      await barrier;
      return { self: { error: 'offline' }, close() {} };
    },
  });
  await h.call('check', { id: accounts[1].id });
  await h.drain();
  assert.equal((await h.call('moveAccount', { id: accounts[1].id, direction: 'up' })).ok, false);
  assert.deepEqual(ids((await h.view()).accounts), ids(accounts));
  release();
  await h.drain();
  assert.equal((await h.call('moveAccount', { id: accounts[1].id, direction: 'up' })).data.moved, true);
});
