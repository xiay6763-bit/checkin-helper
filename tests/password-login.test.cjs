const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { passwordLoginScript, classifyPasswordLogin, resumePassword } = require('../app/password-login.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const account = {
  id: '11111111-1111-1111-1111-111111111111',
  siteUrl: 'https://agentrouter.org',
  siteUserId: 7,
  username: 'fixture',
};
const credentials = { username: 'fixture', password: ' dummy-password ' };
test('username login sends exactly one HTTPS same-origin POST and never follows redirects or stores plaintext in the page', async () => {
  const script = passwordLoginScript(account, credentials);
  let posted = 0;
  for (const origin of ['https://connect.linux.do', 'https://agentrouter.org.evil.test', 'http://agentrouter.org']) {
    const result = await vm.runInNewContext(script, {
      location: { origin },
      fetch: () => assert.fail('cross-origin login'),
    });
    assert.ok(result.error);
  }
  const response = await vm.runInNewContext(script, {
    location: { origin: account.siteUrl },
    AbortSignal,
    fetch: async (url, options) => {
      posted++;
      assert.equal(url, '/api/user/login?turnstile=');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'include');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), credentials);
      return {
        status: 200,
        headers: { get: () => '' },
        text: async () => '{"success":true,"data":{"checked_in":true}}',
      };
    },
    localStorage: { setItem: () => assert.fail('plaintext storage') },
  });
  assert.equal(posted, 1);
  assert.equal(classifyPasswordLogin(response).status, 'authenticated');
});
test('password rejections, echoed secrets, CAPTCHA and rate limits never become successful check-ins or leak into messages', async () => {
  for (const [response, status] of [
    [
      {
        status: 200,
        body: JSON.stringify({ success: false, message: credentials.password }),
      },
      'login',
    ],
    [{ status: 200, contentType: 'text/html', body: '<html>verify</html>' }, 'challenge'],
    [{ status: 429, body: '', retryAfter: '1800' }, 'rateLimited'],
    [{ status: 200, body: '{"success":true,"data":{"require_2fa":true}}' }, 'challenge'],
    [{ status: 200, body: '{}' }, 'unknown'],
  ]) {
    const result = classifyPasswordLogin(response);
    assert.equal(result.status, status);
    assert.ok(!JSON.stringify(result).includes(credentials.password));
  }
  const connection = {
    evaluate: () => assert.fail('must not send a password when verification is required'),
  };
  assert.equal(
    (
      await resumePassword(connection, account, credentials, {
        turnstile_check: true,
      })
    ).status,
    'challenge',
  );
  assert.equal(await resumePassword(connection, account, credentials, {}, { canContinue: () => false }), null);
});
test('password credentials reach only the relogin method; authentication still needs an official reward record', async () => {
  const response = (data) => ({
    status: 200,
    body: JSON.stringify({ success: true, data }),
  });
  let attempted = 0;
  const api = {
    check: async () => ({
      self: response({ id: 7, username: 'fixture' }),
      loginReward: async () => response({ total: 0, items: [] }),
      close() {},
    }),
    invalidate() {},
  };
  const chrome = {
    autoRelogin: async (_a, options) => {
      attempted++;
      assert.deepEqual(options.credentials, credentials);
      return {
        result: { status: 'login', message: 'wrong password' },
        needsRelogin: false,
      };
    },
  };
  const service = new CheckinService(api, chrome, {
    getCredentials: () => credentials,
  });
  const outcome = await service.run(account);
  assert.equal(attempted, 1);
  assert.equal(outcome.result.status, 'login');
  assert.ok(!JSON.stringify(outcome).includes(credentials.password));
});
