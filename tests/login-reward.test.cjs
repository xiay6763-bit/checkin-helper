const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  vm = require('node:vm');
const { loginRewardEndpoint, isLoginRewardEndpoint, classifyLoginReward } = require('../app/login-reward.cjs');
const { pageRequestScript } = require('../app/page-request.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const now = new Date('2026-11-12T04:00:00Z');
const account = {
  id: '11111111-1111-1111-1111-111111111111',
  siteUrl: 'https://agentrouter.org',
  siteUserId: 7,
  checkinMode: 'relogin',
};
const entry = {
  user_id: 7,
  type: 4,
  created_at: Date.parse('2026-11-12T03:00:00Z') / 1000,
  content: '每日签到成功，增加额度 ＄25.00 额度',
};
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
const logs = (items = [entry], total = items.length) => response({ success: true, data: { total, items } });

test('daily record requests use the canonical path and Beijing day boundaries', () => {
  const endpoint = loginRewardEndpoint(now),
    url = new URL(endpoint, account.siteUrl);
  assert.equal(url.pathname, '/api/log/self');
  assert.equal(Number(url.searchParams.get('start_timestamp')), Date.parse('2026-11-11T16:00:00Z') / 1000);
  assert.equal(Number(url.searchParams.get('end_timestamp')), Date.parse('2026-11-12T16:00:00Z') / 1000);
  assert.equal(isLoginRewardEndpoint(endpoint, 'GET'), true);
  for (const [value, method] of [
    [endpoint, 'POST'],
    [endpoint + '&token=secret', 'GET'],
    ['https://evil.test' + endpoint, 'GET'],
    [endpoint.replace('type=4', 'type=0'), 'GET'],
  ]) {
    assert.equal(isLoginRewardEndpoint(value, method), false);
    assert.throws(() => pageRequestScript(value, method, 7, account.siteUrl));
  }
});

test('only a same-account official reward entry for today confirms completion', () => {
  assert.deepEqual(classifyLoginReward(logs(), 7, now), {
    status: 'already',
    message: '今日签到已确认。',
    confirmedDay: '2026-11-12',
  });
  for (const change of [
    { user_id: 8 },
    { type: 2 },
    { created_at: Date.parse('2026-11-11T15:59:59Z') / 1000 },
    { created_at: Date.parse('2026-11-12T16:00:00Z') / 1000 },
    { created_at: NaN },
    { created_at: 0 },
    { content: '每日签到失败' },
    { content: '充值成功，增加额度 ＄25.00 额度' },
    { content: '登录成功' },
    { content: '此前每日签到成功，增加额度 ＄25.00 额度' },
  ]) {
    assert.equal(
      classifyLoginReward(logs([{ ...entry, ...change }]), 7, now).status,
      'pending',
      JSON.stringify(change),
    );
  }
  assert.equal(
    classifyLoginReward(logs([{ ...entry, created_at: Date.parse('2026-11-11T16:00:00Z') / 1000 }]), 7, now).status,
    'already',
  );
});

test('login success, incomplete records and ambiguous envelopes cannot become reward success', () => {
  for (const raw of [
    response({ success: true, data: { id: 7, checked_in: true } }),
    response({ success: true }),
    response({ success: false, message: '今日已签到' }),
    response({ success: true, message: '今日已签到' }),
    logs([], 1),
    logs([], null),
    logs([null]),
    logs([[]]),
  ]) {
    assert.equal(classifyLoginReward(raw, 7, now).status, 'unknown');
  }
  assert.equal(classifyLoginReward(logs([]), 7, now).status, 'pending');
  assert.equal(classifyLoginReward({ status: 401, body: '' }, 7, now).status, 'login');
  assert.equal(classifyLoginReward({ status: 429, body: '' }, 7, now).status, 'rateLimited');
  assert.equal(
    classifyLoginReward({ status: 200, contentType: 'text/html', body: '<html>verify</html>' }, 7, now).status,
    'challenge',
  );
  assert.equal(classifyLoginReward({ error: 'timeout' }, 7, now).status, 'network');
});

test('recovery from a cached session confirms the real reward without Chrome, logout or POST', async () => {
  const called = [];
  const api = {
    check: async () => ({
      self: response({ success: true, data: { id: 7 } }),
      loginReward: async (id) => {
        called.push(id);
        return logs();
      },
      submit: () => assert.fail('unexpected POST'),
      close() {},
    }),
    invalidate: () => assert.fail('unexpected logout'),
  };
  const chrome = {
    relogin: () => assert.fail('must not log out a rewarded user'),
    check: () => assert.fail('must stay in background'),
  };
  const result = await new CheckinService(api, chrome, { now: () => now }).run(account);
  assert.equal(result.result.status, 'already');
  assert.deepEqual(called, [7]);
});

test('a mismatched authenticated identity never requests another account reward records', async () => {
  const api = {
    check: async () => ({
      self: response({ success: true, data: { id: 8 } }),
      loginReward: () => assert.fail('identity mismatch'),
      close() {},
    }),
  };
  const { result } = await new CheckinService(api, {}, { now: () => now }).run(account);
  assert.equal(result.status, 'login');
  assert.equal(result.identityMismatch, true);
});

test('browser daily record requests are GET-only, scoped to the site and never follow redirects', async () => {
  let called = 0;
  const script = pageRequestScript(loginRewardEndpoint(now), 'GET', 7, account.siteUrl);
  const result = await vm.runInNewContext(script, {
    location: { origin: account.siteUrl },
    AbortSignal,
    fetch: async (endpoint, options) => {
      called++;
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body, undefined);
      assert.equal(options.headers['New-Api-User'], '7');
      assert.equal(endpoint, loginRewardEndpoint(now));
      return {
        status: 200,
        headers: { get: () => '' },
        text: async () => logs().body,
      };
    },
  });
  assert.equal(called, 1);
  assert.equal(classifyLoginReward(result, 7, now).status, 'already');
  const wrong = await vm.runInNewContext(script, {
    location: { origin: 'https://github.com' },
    fetch: () => assert.fail('foreign-site request'),
  });
  assert.ok(wrong.error);
});
