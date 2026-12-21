const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CheckinService } = require('../app/checkin.cjs');
const account = { siteUrl: 'https://compatible.test', id: '11111111-1111-1111-1111-111111111111', siteUserId: 7 };
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
function check(result = { success: true, message: '签到成功' }, id = 7) {
  return {
    self: response({ success: true, data: { id, username: 'fixture' } }),
    submit: async () => response(result),
    close() {},
  };
}
function fixture({ cached = check(), browser = check(), migration = null } = {}) {
  const calls = [],
    api = {
      check: async () => {
        calls.push('api');
        return cached;
      },
      import: async () => {
        calls.push('import');
        cached = check();
        return true;
      },
      invalidate() {
        calls.push('invalidate');
      },
    };
  const chrome = {
    exportSession: async (_a, options) => {
      calls.push(options.background ? 'background-read' : 'visible-read');
      return migration;
    },
    check: async () => {
      calls.push('chrome');
      return browser;
    },
    loginStatus: async () => ({ ready: true, marker: '7:10' }),
  };
  return { service: new CheckinService(api, chrome), calls, api, chrome };
}
test('a valid API session confirms one account without launching, exporting or polling Chrome', async () => {
  const h = fixture();
  const { result } = await h.service.run(account);
  assert.equal(result.status, 'success');
  assert.deepEqual(h.calls, ['api']);
});
test('first migration reads the saved profile in the background and signs in without a visible browser', async () => {
  const h = fixture({
    cached: null,
    migration: { cookies: [{}], userAgent: 'fixture' },
  });
  assert.equal((await h.service.run(account)).result.status, 'success');
  assert.deepEqual(h.calls, ['api', 'background-read', 'import', 'api']);
});
test('a challenge falls back within the same task, then refreshes the API session after confirmation', async () => {
  const h = fixture({
    cached: {
      self: {
        status: 200,
        contentType: 'text/html',
        body: '<html>Verify</html>',
      },
    },
    migration: { cookies: [{}], userAgent: 'fixture' },
  });
  assert.equal((await h.service.run(account)).result.status, 'success');
  assert.deepEqual(h.calls, ['api', 'invalidate', 'chrome', 'visible-read', 'import']);
});
test('a verification page returned by POST permits only one browser fallback, with no recursive retry', async () => {
  const first = check();
  first.submit = async () => ({
    status: 200,
    contentType: 'text/html',
    body: '<html>Verify</html>',
  });
  const h = fixture({
    cached: first,
    browser: {
      self: {
        status: 200,
        contentType: 'text/html',
        body: '<html>Verify</html>',
      },
    },
  });
  const result = await h.service.run(account);
  assert.equal(result.result.status, 'challenge');
  assert.equal(result.watch, true);
  assert.equal(result.marker, '7:10');
  assert.deepEqual(h.calls, ['api', 'invalidate', 'chrome']);
});
test('network errors, rate limits and ambiguous POST results never launch a browser or resubmit', async () => {
  for (const raw of [
    { error: 'timeout' },
    { status: 429, retryAfter: '1800', body: '' },
    { status: 200, body: '{}' },
  ]) {
    let posts = 0;
    const cached = check();
    cached.submit = async () => {
      posts++;
      return raw;
    };
    const h = fixture({ cached });
    const { result } = await h.service.run(account);
    assert.ok(['network', 'rateLimited', 'unknown'].includes(result.status));
    assert.equal(posts, 1);
    assert.deepEqual(h.calls, ['api']);
    if (raw.retryAfter) assert.equal(result.retryAfter, '1800');
  }
});
test('a self response for a different saved identity never submits or overwrites the account', async () => {
  const cached = check({}, 99);
  cached.submit = () => assert.fail('wrong identity submitted');
  const h = fixture({ cached }),
    before = { ...account };
  const { result } = await h.service.run(account);
  assert.equal(result.status, 'login');
  assert.equal(result.identityMismatch, true);
  assert.deepEqual(account, before);
  assert.deepEqual(h.calls, ['api']);
});
test('cancelling between identity and submission closes the request without issuing a POST', async () => {
  let calls = 0,
    closed = false;
  const cached = check();
  cached.close = () => {
    closed = true;
  };
  cached.submit = () => assert.fail('submit after quit');
  const h = fixture({ cached });
  const outcome = await h.service.run(account, {
    canContinue: () => ++calls < 3,
  });
  assert.equal(outcome.result, null);
  assert.equal(closed, true);
});
test('a failed cache write preserves a browser-confirmed success', async () => {
  const h = fixture({ cached: null, migration: null });
  h.chrome.exportSession = async () => {
    throw new Error('fixture storage failure');
  };
  assert.equal((await h.service.run(account)).result.status, 'success');
});

test('refreshed cookies are imported before asynchronous background cleanup completes', async () => {
  const h = fixture({ cached: null, migration: null });
  let alive = true,
    closed = false;
  h.chrome.exportSession = async () => {
    assert.equal(alive, true);
    h.calls.push('capture');
    return { cookies: [{}], userAgent: 'fixture' };
  };
  // Only the fallback export succeeds; skip the initial migration.
  let reads = 0;
  const exportSession = h.chrome.exportSession;
  h.chrome.exportSession = async () => (++reads === 1 ? null : exportSession());
  h.chrome.check = async () => ({
    ...check(),
    close: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      alive = false;
      closed = true;
    },
  });
  const { result } = await h.service.run(account);
  assert.equal(result.status, 'success');
  assert.equal(closed, true);
  assert.ok(h.calls.includes('import'));
});

test('custom relogin check-in asks for explicit browser opening without logging out', async () => {
  const h = fixture();
  h.chrome.relogin = () => assert.fail('check-in opened Chrome');
  const outcome = await h.service.run({
    ...account,
    siteUrl: 'https://example.com',
    checkinMode: 'relogin',
  });
  assert.equal(outcome.result.status, 'login');
  assert.equal(outcome.needsRelogin, true);
  assert.equal(outcome.watch, false);
  assert.deepEqual(h.calls, []);
});

test('AnyRouter profile check waits up to 30 seconds by default before timing out a slow page load', async () => {
  const { runProfileCheck } = require('../app/anyrouter-profile.cjs');
  const runWithReadyAt = async (readyAtMs) => {
    let clock = 0;
    const connection = {
      call: async () => ({}),
      evaluate: async () => (clock >= readyAtMs ? { kind: 'already', userId: 7 } : { kind: 'loading' }),
    };
    const result = await runProfileCheck(
      connection,
      'https://anyrouter.top',
      { id: account.id, siteUserId: 7 },
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
    return { result, elapsed: clock };
  };

  const slowSuccess = await runWithReadyAt(20000);
  assert.equal(slowSuccess.result.status, 'already');
  assert.equal(slowSuccess.elapsed, 20000);

  const timedOut = await runWithReadyAt(Infinity);
  assert.equal(timedOut.result.status, 'unknown');
  assert.equal(timedOut.elapsed, 30250);
});
