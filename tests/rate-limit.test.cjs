const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyResponse, completedToday, accountForToday, RequestGuard, SerialQueue } = require('../app/core.cjs');

test('403 http_ratelimit is distinct from verification HTML and account permissions', () => {
  const response = {
    status: 403,
    contentType: 'text/html',
    body: '<html>403 Sorry, you have been blocked. Denied by http_ratelimit</html>',
  };
  assert.equal(classifyResponse(response).status, 'rateLimited');
  assert.equal(classifyResponse({ status: 429, body: '' }).status, 'rateLimited');
  assert.equal(
    classifyResponse({
      status: 403,
      contentType: 'text/html',
      body: '<html>Sorry, you have been blocked. Denied by security_rule</html>',
    }).status,
    'blocked',
  );
  assert.equal(
    classifyResponse({
      status: 200,
      contentType: 'text/html',
      body: '<html>Verification required</html>',
    }).status,
    'challenge',
  );
  assert.equal(
    classifyResponse(
      {
        status: 200,
        body: JSON.stringify({
          success: true,
          data: { id: 7, rate_limit: 10 },
        }),
      },
      'self',
    ).status,
    'authenticated',
  );
  assert.equal(
    classifyResponse({
      status: 403,
      body: JSON.stringify({ success: false, message: 'permission denied' }),
    }).status,
    'error',
  );
});

test('an unsuccessful repeat check does not erase a previously confirmed daily check-in', () => {
  const account = {
    id: 'a',
    status: 'rateLimited',
    lastSuccessDay: '2026-11-11',
    message: 'Denied by http_ratelimit',
  };
  assert.equal(completedToday(account, '2026-11-11'), true);
  assert.equal(accountForToday(account, '2026-11-11').status, 'already');
  assert.equal(account.status, 'rateLimited');
  assert.equal(completedToday(account, '2026-11-12'), false);
  assert.equal(accountForToday({ ...account, status: 'already' }, '2026-11-12').status, 'idle');
});

test('cooldown respects Retry-After, persists across restarts, and expires without requests', () => {
  let now = Date.parse('2026-11-11T12:00:00Z');
  const guard = new RequestGuard({ now: () => now });
  guard.pause('30');
  assert.equal(guard.remainingMs(), 900000);
  guard.pause('1800');
  assert.equal(guard.remainingMs(), 1800000);
  const restored = new RequestGuard({ now: () => now });
  restored.restore(guard.until);
  assert.equal(restored.remainingMs(), 1800000);
  now += 1800001;
  assert.equal(restored.remainingMs(), 0);
  restored.pause(new Date(now + 3600000).toUTCString());
  assert.ok(restored.remainingMs() > 3500000);
});

test('queued accounts stop immediately on rate limiting instead of sending more requests', async () => {
  let now = 100000,
    requests = 0;
  const waits = [];
  const guard = new RequestGuard({ now: () => now });
  const queue = new SerialQueue({
    minIntervalMs: 15000,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    shouldWait: () => guard.remainingMs() === 0,
  });
  const first = queue.run('a', () => {
    requests++;
    guard.pause();
  });
  const second = queue.run('b', () => {
    if (guard.remainingMs() === 0) requests++;
  });
  const third = queue.run('c', () => {
    if (guard.remainingMs() === 0) requests++;
  });
  await Promise.all([first, second, third]);
  assert.equal(requests, 1);
  assert.deepEqual(waits, []);
});

test('unfinished accounts have a minimum gap and duplicate clicks share one task', async () => {
  let now = 0;
  const starts = [],
    waits = [];
  const queue = new SerialQueue({
    minIntervalMs: 15000,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });
  const a = queue.run('a', () => {
    starts.push(now);
    now += 1000;
  });
  assert.equal(
    queue.run('a', () => assert.fail('duplicate request')),
    a,
  );
  const b = queue.run('b', () => {
    starts.push(now);
    now += 1000;
  });
  await Promise.all([a, b]);
  assert.deepEqual(starts, [0, 16000]);
  assert.deepEqual(waits, [15000]);
});

test('start-based pacing counts account work and avoids an extra full delay after a slow page', async () => {
  let now = 0;
  const waits = [],
    starts = [];
  const queue = new SerialQueue({
    minIntervalMs: 15000,
    intervalFrom: 'start',
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });
  await Promise.all(
    [10000, 20000, 1000].map((duration, i) =>
      queue.run(String(i), () => {
        starts.push(now);
        now += duration;
      }),
    ),
  );
  assert.deepEqual(starts, [0, 15000, 35000]);
  assert.deepEqual(waits, [5000]);
});

test('eight three-second accounts finish in 24 simulated seconds with short pacing instead of 108', async () => {
  async function elapsed(interval) {
    let now = 0;
    const queue = new SerialQueue({
      minIntervalMs: interval,
      intervalFrom: 'start',
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        queue.run(
          String(i),
          async () => {
            now += 3000;
          },
          { group: 'https://anyrouter.top' },
        ),
      ),
    );
    return now;
  }
  assert.equal(await elapsed(15000), 108000);
  assert.equal(await elapsed(1000), 24000);
});
