const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount } = require('./main-fixture.cjs');

const second = {
  ...existingAccount,
  id: '22222222-2222-2222-2222-222222222222',
  siteUserId: 10,
};
const anyAccounts = [existingAccount, second].map(a => ({ ...a, siteUrl: 'https://anyrouter.top', checkinMode: 'profile' }));
const agentAccounts = [existingAccount, second].map((account) => ({
  ...account,
  siteUrl: 'https://agentrouter.org',
  checkinMode: 'relogin',
}));
const response = (data) => ({ status: 200, body: JSON.stringify({ success: true, data }) });
const confirmed = (account, now, extra = {}) => ({
  self: response({ id: account.siteUserId }),
  submit: async () => response({}),
  loginReward: async () =>
    response({
      total: 1,
      items: [
        {
          user_id: account.siteUserId,
          type: 4,
          created_at: Math.floor(now / 1000),
          content: '每日签到成功，增加额度 ＄1.00 额度',
        },
      ],
    }),
  close() {},
  ...extra,
});
const pendingReward = (account) => ({
  self: response({ id: account.siteUserId }),
  loginReward: async () => response({ total: 0, items: [] }),
  close() {},
});

for (const [siteName, accounts, intervalMs, intervalFrom, relogin] of [
  ['AgentRouter full relogin (first step)', agentAccounts, 4500, 'finish', true],
  ['AgentRouter light API check', agentAccounts, 2500, 'finish', false],
  ['AnyRouter', anyAccounts, 3000, 'start', false],
]) {
  for (const source of ['batch', 'startup', 'daily', 'manual']) {
    for (const duration of [1000, 15000]) {
      test(`${siteName} ${source} uses a ${intervalMs / 1000}-second ${intervalFrom} interval for a ${duration / 1000}-second account`, async () => {
        const starts = [];
        const h = await fixture({
          accounts,
          settings: { startupEnabled: true, dailyEnabled: true, dailyTime: '00:00' },
          profile: async () => {
            starts.push(h.clock.now);
            h.clock.now += duration;
            return { status: 'success' };
          },
          api: async (account) => {
            if (relogin) return pendingReward(account);
            starts.push(h.clock.now);
            h.clock.now += duration;
            return confirmed(account, h.clock.now);
          },
          autoRelogin: relogin
            ? async (account) => {
                starts.push(h.clock.now);
                h.clock.now += duration;
                return confirmed(account, h.clock.now, { autoRelogin: true });
              }
            : undefined,
        });
        if (source === 'startup') await h.fireStartup();
        else if (source === 'daily') await h.tickDaily();
        else if (source === 'batch') await h.call('checkAll');
        else {
          await h.call('check', { id: accounts[0].id });
          await h.drain();
          await h.call('check', { id: accounts[1].id });
        }
        await h.drain();
        assert.equal(starts.length, 2);
        const expectedDelta = intervalFrom === 'finish' ? duration + intervalMs : Math.max(duration, intervalMs);
        const expectedWaits =
          intervalFrom === 'finish' ? [intervalMs] : duration < intervalMs ? [intervalMs - duration] : [];
        assert.equal(starts[1] - starts[0], expectedDelta);
        assert.deepEqual(h.waits, expectedWaits);
        assert.ok(h.saved.accounts.every((account) => account.lastSuccessDay === day));
      });
    }
  }
}

test('local short-circuit tasks with no remote requests incur zero wait before the next account', async () => {
  const skipped = { ...anyAccounts[0], profileLoginRequired: true };
  const ready = anyAccounts[1];
  const starts = [];
  const h = await fixture({
    accounts: [skipped, ready],
    profile: async () => {
      starts.push(h.clock.now);
      return { status: 'success' };
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.waits, []);
  assert.equal(starts.length, 1);
  assert.equal(h.saved.accounts[1].lastSuccessDay, day);
});

for (const duration of [1000, 15000]) {
  test(`custom sites preserve their three-second start interval for a ${duration / 1000}-second account`, async () => {
    const starts = [];
    const h = await fixture({
      accounts: [existingAccount, second].map((account) => ({ ...account, siteUrl: 'https://example.org' })),
      api: async (account) => {
        starts.push(h.clock.now);
        h.clock.now += duration;
        return confirmed(account, h.clock.now);
      },
    });
    await h.call('checkAll');
    await h.drain();
    assert.equal(starts[1] - starts[0], Math.max(duration, 3000));
    assert.deepEqual(h.waits, duration < 3000 ? [3000 - duration] : []);
    assert.ok(h.saved.accounts.every((account) => account.lastSuccessDay === day));
  });
}

test('AnyRouter and AgentRouter run independently, and stopping cancels both waiting accounts', async () => {
  let release;
  const gap = new Promise((resolve) => {
    release = resolve;
  });
  const batchAny = anyAccounts.map((account, index) => ({
    ...account,
    id: `${index + 3}${account.id.slice(1)}`,
  }));
  const seen = [];
  const h = await fixture({
    accounts: [...agentAccounts, ...batchAny],
    profile: async (account) => { seen.push(account.id); return { status: 'success' }; },
    queueSleep: (ms) => ([3000, 4500].includes(ms) ? gap : undefined),
    api: async (account) => pendingReward(account),
    autoRelogin: async (account) => {
      seen.push(account.id);
      return confirmed(account, h.clock.now, { autoRelogin: true });
    },
  });
  try {
    await h.call('checkAll');
    await h.drain();
    assert.deepEqual([...h.waits].sort((a, b) => a - b), [3000, 4500]);
    assert.ok(
      [agentAccounts[0], batchAny[0]].every(
        (account) => h.saved.accounts.find((saved) => saved.id === account.id).lastSuccessDay === day,
      ),
    );
    assert.ok(!seen.includes(agentAccounts[1].id));
    assert.ok(!seen.includes(batchAny[1].id));
    await h.call('stopBatch');
    await h.drain();
    assert.equal((await h.view()).batch.active, false);
    assert.equal((await h.view()).batch.cancelled, 2);
  } finally {
    release();
    await h.drain();
  }
  assert.ok(!seen.includes(agentAccounts[1].id));
  assert.ok(!seen.includes(batchAny[1].id));
});

test('AgentRouter full relogin ramps up progressively across a batch and resets after windowResetMs idle', async () => {
  const five = Array.from({ length: 5 }, (_, i) => ({
    ...agentAccounts[0],
    id: `${String(i + 1).padStart(8, '0')}-2222-2222-2222-222222222222`,
    siteUserId: 20 + i,
  }));
  const h = await fixture({
    accounts: five,
    api: async (account) => pendingReward(account),
    autoRelogin: async (account) => {
      h.clock.now += 1000;
      return confirmed(account, h.clock.now, { autoRelogin: true });
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.waits, [4500, 6000, 7500, 8500]);
  assert.equal(h.saved.sitePacing['https://agentrouter.org']?.offsetMs, -500);
});

test('AgentRouter dynamic pacing applies bounded jitter while respecting the 4-second hard floor', async () => {
  const runWithRandom = async (randomVal, initialOffset = 0) => {
    const h = await fixture({
      accounts: agentAccounts,
      random: () => randomVal,
      sitePacing: initialOffset ? { 'https://agentrouter.org': { offsetMs: initialOffset } } : {},
      api: async (account) => pendingReward(account),
      autoRelogin: async (account) => confirmed(account, h.clock.now, { autoRelogin: true }),
    });
    await h.call('checkAll');
    await h.drain();
    return h.waits[0];
  };
  // 4500 * (1 - 0.12) = 3960 -> clamped to 4000ms hard floor
  assert.equal(await runWithRandom(0, 0), 4000);
  // 4500 * (1 + 0.12) = 5040ms
  assert.equal(await runWithRandom(1, 0), 5040);
  // With -500ms smooth offset and min jitter, still never drops below 4000ms floor
  assert.equal(await runWithRandom(0, -500), 4000);
});

test('AgentRouter risk signals raise persisted pacing offset and smooth batches gradually recover it', async () => {
  const h1 = await fixture({
    accounts: agentAccounts,
    api: async (account) => pendingReward(account),
    autoRelogin: async () => ({ result: { status: 'rateLimited', message: '限流' }, watch: false }),
  });
  await h1.call('checkAll');
  await h1.drain();
  assert.equal(h1.saved.sitePacing['https://agentrouter.org'].offsetMs, 3500);

  // Restart with persisted penalty offset; first step now waits 4500 + 3500 = 8000ms,
  // and after a smooth batch completes it recovers by 500ms to 3000ms.
  const h2 = await fixture({
    version: 2,
    accounts: agentAccounts,
    sitePacing: h1.saved.sitePacing,
    api: async (account) => pendingReward(account),
    autoRelogin: async (account) => confirmed(account, h2.clock.now, { autoRelogin: true }),
  });
  await h2.call('checkAll');
  await h2.drain();
  assert.deepEqual(h2.waits, [8000]);
  assert.equal(h2.saved.sitePacing['https://agentrouter.org'].offsetMs, 3000);

  // Removing all accounts for the site prunes its sitePacing entry cleanly.
  await h2.call('remove', { id: agentAccounts[0].id });
  await h2.call('remove', { id: agentAccounts[1].id });
  assert.deepEqual(h2.saved.sitePacing, {});
});
