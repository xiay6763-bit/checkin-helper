const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { pageRequestScript } = require('../app/page-request.cjs');
const { profilePath, chromeArguments } = require('../app/chrome.cjs');

test('Linux DO pages cannot send the AnyRouter session request or user header', async () => {
  const result = await vm.runInNewContext(pageRequestScript('/api/user/self', 'GET', 7), {
    location: { origin: 'https://connect.linux.do' },
    fetch: () => assert.fail('request sent to provider'),
  });
  assert.match(result.error, /授权/);
  for (const endpoint of ['https://connect.linux.do/api/user/self', '/api/token', '/api/user/self?redirect=other']) {
    assert.throws(() => pageRequestScript(endpoint, 'GET', 7));
  }
  assert.throws(() => pageRequestScript('/api/user/sign_in', 'POST'));
});

test('requests keep cookies in the browser and use the official fixed endpoint', async () => {
  let received;
  const result = await vm.runInNewContext(pageRequestScript('/api/user/checkin', 'POST', 7, 'https://compatible.test'), {
    location: { origin: 'https://compatible.test' },
    AbortSignal,
    fetch: async (endpoint, options) => {
      received = { endpoint, options };
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '{"success":true}',
      };
    },
  });
  assert.equal(received.endpoint, '/api/user/checkin');
  assert.equal(received.options.credentials, 'include');
  assert.equal(received.options.headers['New-Api-User'], '7');
  assert.equal(received.options.body, '{}');
  assert.equal(result.body, '{"success":true}');
  assert.equal('Cookie' in received.options.headers, false);
});

test('every Chrome profile stays inside the application profile directory', () => {
  const root = path.resolve('test-profiles');
  const a = profilePath(root, '11111111-1111-1111-1111-111111111111');
  const b = profilePath(root, '22222222-2222-2222-2222-222222222222');
  assert.notEqual(a, b);
  assert.equal(path.dirname(a), root);
  for (const id of ['../../Chrome/User Data', 'C:\\Chrome', '..', '']) assert.throws(() => profilePath(root, id));
});

test('Chrome uses the selected proxy with an independent profile', () => {
  const dir = path.resolve('account-profile');
  const system = chromeArguments(dir, 43210, { proxyMode: 'system' });
  assert.ok(system.includes(`--user-data-dir=${dir}`));
  assert.ok(system.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(system.includes('--start-maximized'));
  assert.ok(!system.includes('--start-fullscreen'));
  assert.equal(system.at(-1), 'https://anyrouter.top/', 'new accounts should start on the normal homepage');
  assert.ok(!system.some((arg) => arg.startsWith('--proxy-server')));
  assert.ok(
    chromeArguments(dir, 43210, {
      proxyMode: 'custom',
      proxyServer: 'http://127.0.0.1:7897',
    }).includes('--proxy-server=http://127.0.0.1:7897'),
  );
  assert.ok(chromeArguments(dir, 43210, { proxyMode: 'direct' }).includes('--no-proxy-server'));
});
