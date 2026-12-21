'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CheckinService } = require('../app/checkin.cjs');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const now = new Date(`${day}T04:19:38Z`);
const account = { ...existingAccount, siteUrl: 'https://agentrouter.org', checkinMode: 'relogin' };
const response = (data) => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
const self = (id = account.siteUserId) => response({ id });
const challenge = { status: 200, contentType: 'text/html', body: '<html><script>var appkey="CF_APP_WAF";</script></html>' };
const entry = { user_id: account.siteUserId, type: 4, created_at: now.getTime() / 1000 - 2, content: '每日签到成功，增加额度 $25.000000 额度' };
const reward = (items = [entry]) => response({ total: items.length, items });
const request = (identity = self(), records = reward()) => ({ self: identity, loginReward: async () => records, close() {} });
const forbidden = () => assert.fail('must not log in, submit or launch a browser');

test('a same-account reward confirms success even when the identity endpoint shows a CAPTCHA two seconds later', async () => {
  let reads = 0, confirmations = 0;
  const api = {
    check: async () => ({ ...request(challenge), loginReward: async (id, date) => {
      reads++;
      assert.equal(id, account.siteUserId);
      assert.equal(date, now);
      return reward();
    }}),
    invalidate: forbidden,
  };
  const { result } = await new CheckinService(api, { check: forbidden, autoRelogin: forbidden }, { now: () => now }).run(account, {
    onResult: () => confirmations++,
    onMutation: forbidden,
  });
  assert.equal(result.status, 'already');
  assert.equal(result.confirmedDay, day);
  assert.equal(result.userId, account.siteUserId);
  assert.equal(result.verificationRequired, undefined);
  assert.equal(reads, 1);
  assert.equal(confirmations, 1);
});

test('empty, foreign, old or non-reward records never bypass verification or initiate a login', async () => {
  for (const items of [[], [{ ...entry, user_id: 888 }], [{ ...entry, created_at: entry.created_at - 86400 }], [{ ...entry, content: '登录成功' }]]) {
    let reads = 0;
    const check = () => ({ ...request(challenge), loginReward: async () => { reads++; return reward(items); } });
    const service = new CheckinService({ check: async () => check(), invalidate() {} }, {
      check: async () => check(), autoRelogin: forbidden, loginStatus: async () => null,
    }, { now: () => now });
    const outcome = await service.run(account, { onResult: forbidden, onMutation: forbidden });
    assert.equal(outcome.result.status, 'unknown');
    assert.equal(outcome.result.verificationRequired, true);
    assert.equal(outcome.result.verificationEndpoint, '/api/user/self');
    assert.equal(outcome.result.message, '请打开 Chrome 验证后重试。');
    assert.equal(outcome.watch, true);
    assert.equal(reads, 2);
  }
});

test('rate limits and access denial during reward recovery stop all fallback requests', async () => {
  for (const [status, body, expected] of [[429, '', 'rateLimited'], [403, 'You have been blocked', 'blocked']]) {
    const api = { check: async () => request(challenge, { status, body, retryAfter: '120' }), invalidate: forbidden };
    const { result } = await new CheckinService(api, { check: forbidden, autoRelogin: forbidden }).run(account);
    assert.equal(result.status, expected);
    assert.equal(result.retryAfter, '120');
  }
});

test('a mismatched confirmed identity and accounts without a saved id cannot read recovery records', async () => {
  for (const [saved, identity] of [[account, self(888)], [{ ...account, siteUserId: undefined }, challenge]]) {
    const service = new CheckinService({}, {});
    const result = await service.evaluate(saved, { self: identity, loginReward: forbidden }, () => true);
    assert.ok(['login', 'challenge'].includes(result.status));
    assert.notEqual(result.status, 'already');
  }
});

test('delayed reward propagation only retries reads, saves the refreshed session and logs in once', async () => {
  let logins = 0, reads = 0;
  const events = [], delays = [];
  const api = { check: async () => request(self(), reward([])), invalidate() {}, import: async () => events.push('import') };
  const chrome = {
    autoRelogin: async () => {
      logins++;
      return { ...request(), autoRelogin: true, loginReward: async () => { reads++; return reward(reads < 3 ? [] : [entry]); }, close: () => events.push('close') };
    },
    exportSession: async () => ({ cookies: [{}], userAgent: 'fixture' }),
  };
  const service = new CheckinService(api, chrome, { now: () => now, sleep: async (delay) => delays.push(delay) });
  const { result } = await service.run(account, { onResult: () => events.push('confirmed') });
  assert.equal(result.status, 'already');
  assert.equal(logins, 1);
  assert.equal(reads, 3);
  assert.deepEqual(delays, [1500, 3500]);
  assert.deepEqual(events, ['confirmed', 'import', 'close']);
});

test('cancelling a propagation wait prevents further reward reads and releases the browser', async () => {
  let active = true, reads = 0, closed = false;
  const service = new CheckinService({}, {}, { now: () => now, sleep: async () => { active = false; } });
  const result = await service.evaluate(account, {
    self: self(), autoRelogin: true,
    loginReward: async () => { reads++; return reward([]); }, close: () => { closed = true; },
  }, () => active, null, forbidden);
  assert.equal(result, null);
  assert.equal(reads, 1);
  assert.equal(closed, true);
});

test('a post-login query challenge retains verification and read-only retry across restarts', async () => {
  let logins = 0;
  const options = {
    version: 2, accounts: [account],
    api: async () => request(self(), reward([])),
    autoRelogin: async () => {
      logins++;
      return { ...request(challenge, challenge), autoRelogin: true };
    },
  };
  const h = await fixture(options);
  await h.call('check', { id: account.id });
  await h.drain();
  const saved = h.saved.accounts[0];
  assert.equal(saved.status, 'unknown');
  assert.equal(saved.verificationRequired, true);
  assert.equal(saved.lastReloginDay, day);
  assert.equal(saved.lastSuccessDay, undefined);
  assert.equal((await h.view()).batch.waiting, 1);
  assert.equal((await h.view()).batch.failed, 0);
  const restored = await fixture({ ...options, accounts: [saved] });
  assert.equal((await restored.view()).accounts[0].verificationRequired, true);
  await restored.call('open', { id: account.id });
  assert.deepEqual(JSON.parse(JSON.stringify(restored.openOptions)), [{ verificationEndpoint: '/api/user/self' }]);
  await restored.call('check', { id: account.id });
  await restored.drain();
  assert.equal(logins, 1);
  assert.equal(restored.saved.accounts[0].status, 'unknown');
  assert.equal(restored.saved.accounts[0].message, '暂未查到今日记录，稍后重试。');
});

test('a later check confirms today and clears the pending verification state without another login', async () => {
  const h = await fixture({
    version: 2,
    accounts: [{ ...account, status: 'unknown', verificationRequired: true, verificationEndpoint: '/api/user/self', lastReloginDay: day }],
    api: async () => request(challenge, reward([{ ...entry, created_at: Date.parse(`${day}T00:00:00Z`) / 1000 }])),
    autoRelogin: forbidden,
  });
  await h.call('check', { id: account.id });
  await h.drain();
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].verificationRequired, undefined);
  assert.equal(h.saved.accounts[0].verificationEndpoint, undefined);
});

test('browser cleanup errors after official confirmation cannot overwrite success in the account or logs', async () => {
  const h = await fixture({
    accounts: [account],
    check: async () => ({
      ...request(self(), reward([{ ...entry, created_at: Date.parse(`${day}T00:00:00Z`) / 1000 }])),
      close: async () => { throw new Error('fixture browser cleanup failed'); },
    }),
  });
  await h.call('check', { id: account.id });
  await h.drain();
  assert.equal(h.saved.accounts[0].status, 'already');
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.deepEqual(h.saved.logs.map((log) => log.status), ['already']);
});
