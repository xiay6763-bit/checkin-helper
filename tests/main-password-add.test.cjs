const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, existingAccount } = require('./main-fixture.cjs');
const siteUrl = 'https://agentrouter.org';
const credentials = {
  username: 'fixture@example.test',
  password: 'test-only-secret',
};
const input = {
  name: 'password account',
  siteUrl,
  checkinMode: 'relogin',
  credentials,
};

test('the obsolete password-add entry is rejected before creating a profile or storing secrets', async () => {
  const h = await fixture();
  const added = await h.call('add', input);
  assert.equal(added.ok, false);
  assert.match(added.error, /Chrome/);
  assert.equal(h.opened.length, 0);
  assert.equal(h.credentialValues.size, 0);
  assert.equal(h.saved.accounts.length, 1);
});

test('editing a remark retains its saved password, rejects password edits, and removing the account clears its password', async () => {
  const account = {
    ...existingAccount,
    siteUrl,
    checkinMode: 'relogin',
    username: 'canonical-user',
  };
  const h = await fixture({ accounts: [account] });
  h.credentialValues.set(account.id, credentials);
  assert.equal((await h.call('edit', { id: account.id, name: 'renamed' })).ok, true);
  assert.deepEqual(h.credentialValues.get(account.id), credentials);
  assert.equal(h.saved.accounts[0].name, 'renamed');
  const rejected = await h.call('edit', {
    id: account.id,
    name: 'renamed',
    removePassword: true,
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Chrome/);
  assert.deepEqual(h.credentialValues.get(account.id), credentials);
  assert.equal((await h.call('remove', { id: account.id })).ok, true);
  assert.equal(h.credentialValues.size, 0);
  assert.equal(h.saved.accounts.length, 0);
});
