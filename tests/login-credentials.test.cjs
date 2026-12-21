const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { LoginCredentials } = require('../app/login-credentials.cjs');
const account = {
  id: '11111111-1111-1111-1111-111111111111',
  siteUrl: 'https://agentrouter.org',
  siteUserId: 7,
  username: 'fixture',
};
const secret = {
  username: 'fixture',
  password: ' dummy-秘密-password with spaces ',
};
function fixture() {
  const files = new Map(),
    key = crypto.randomBytes(32);
  let enabled = true,
    failWrite = false;
  const encryption = {
    isEncryptionAvailable: () => enabled,
    encryptString: (value) => {
      const iv = crypto.randomBytes(12),
        cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decryptString: (value) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
  const fs = {
    readFileSync: (file) => {
      if (!files.has(file)) throw new Error('missing');
      return files.get(file);
    },
    mkdirSync() {},
    writeFileSync: (file, value) => {
      if (failWrite) throw new Error('disk full');
      files.set(file, value);
    },
    renameSync: (a, b) => {
      files.set(b, files.get(a));
      files.delete(a);
    },
    rmSync: (file) => files.delete(file),
  };
  return {
    store: new LoginCredentials('test-credentials', encryption, fs),
    files,
    set enabled(value) {
      enabled = value;
    },
    set failWrite(value) {
      failWrite = value;
    },
  };
}
test('automatic login stores only encrypted credentials, bound to the exact account and website', () => {
  const h = fixture();
  h.store.save(account, secret);
  assert.equal(h.store.has(account), true);
  assert.deepEqual(h.store.read(account), secret);
  const file = h.store.file(account),
    raw = h.files.get(file);
  assert.ok(!raw.includes(secret.password));
  assert.ok(!raw.includes(secret.username));
  for (const changed of [
    { ...account, siteUserId: 8 },
    { ...account, siteUrl: 'https://anyrouter.top' },
  ])
    assert.equal(h.store.read(changed), null);
  const other = { ...account, id: '22222222-2222-2222-2222-222222222222' };
  h.files.set(h.store.file(other), raw);
  assert.equal(h.store.read(other), null);
  h.store.remove(account);
  assert.equal(h.store.has(account), false);
  assert.equal(h.files.has(h.store.file(other)), true);
});
test('invalid usernames, missing passwords, unknown sites and unencrypted fallback cannot be saved', () => {
  const h = fixture();
  for (const value of [
    { ...secret, username: 'other' },
    { ...secret, password: '' },
    { ...secret, password: 'a'.repeat(1025) },
  ])
    assert.throws(() => h.store.save(account, value));
  assert.throws(() => h.store.save({ ...account, siteUrl: 'http://agentrouter.org' }, secret));
  assert.throws(() => h.store.save({ ...account, siteUrl: 'https://evil.test' }, secret));
  h.enabled = false;
  assert.throws(() => h.store.save(account, secret), /未保存密码/);
  assert.equal(h.files.size, 0);
});
test('a failed replacement preserves the old password and clears the temporary file; decryption errors expose no secret', () => {
  const h = fixture();
  h.store.save(account, secret);
  h.failWrite = true;
  assert.throws(() => h.store.save(account, { ...secret, password: 'new dummy' }), /disk full/);
  assert.deepEqual(h.store.read(account), secret);
  assert.equal(h.files.size, 1);
  h.enabled = false;
  assert.throws(
    () => h.store.read(account),
    (error) => error.message.includes('重新登录') && !error.message.includes(secret.password),
  );
});

test('presence is cached and invalidated on credential save and removal', () => {
  const h = fixture();
  let reads = 0;
  const read = h.store.fs.readFileSync;
  h.store.fs.readFileSync = (...args) => {
    reads++;
    return read(...args);
  };
  assert.equal(h.store.has(account), false);
  assert.equal(h.store.has(account), false);
  assert.equal(reads, 1);
  h.store.save(account, secret);
  assert.equal(h.store.has(account), true);
  assert.equal(reads, 1);
  h.store.remove(account);
  assert.equal(h.store.has(account), false);
  assert.equal(reads, 2);
});
