'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  quotaToBalance,
  balanceFromSelfResponse,
} = require('../app/balance.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const { recoverState } = require('../app/state-store.cjs');
const { watchProfileToday } = require('../app/profile-status.cjs');
const { runProfileCheck } = require('../app/anyrouter-profile.cjs');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');

const jsonResp = (data) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ success: true, data }),
});

test('balance helpers convert quota accurately, avoid float drift and ignore invalid inputs', () => {
  assert.equal(quotaToBalance(62700000), 125.4);
  assert.equal(quotaToBalance(0), 0);
  assert.equal(quotaToBalance(500000, 100000), 5);
  assert.equal(quotaToBalance(-1), null);
  assert.equal(quotaToBalance(null), null);
  assert.equal(quotaToBalance(''), null);
  assert.equal(
    balanceFromSelfResponse(jsonResp({ id: 7, quota: 25000000 }), { expectedUserId: 7 }),
    50,
  );
  assert.equal(
    balanceFromSelfResponse(jsonResp({ id: 8, quota: 25000000 }), { expectedUserId: 7 }),
    null,
  );
});

test('CheckinService refreshes balance after check-in success and silently preserves status on refresh failure', async () => {
  const account = { siteUrl: 'https://compatible.test', id: '11111111-1111-1111-1111-111111111111', siteUserId: 7 };
  let refreshed = 0;
  const service = new CheckinService(
    {
      check: async () => ({
        self: jsonResp({ id: 7, username: 'u', quota: 5000000 }),
        submit: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) }),
        refreshSelf: async () => {
          refreshed++;
          return jsonResp({ id: 7, username: 'u', quota: 17500000 });
        },
        close() {},
      }),
      invalidate() {},
    },
    {},
  );
  const { result } = await service.run(account);
  assert.equal(result.status, 'success');
  assert.equal(result.balance, 35);
  assert.equal(refreshed, 1);

  // If post-checkin refresh fails, fall back to pre-checkin self balance without failing check-in.
  const fallbackService = new CheckinService(
    {
      check: async () => ({
        self: jsonResp({ id: 7, username: 'u', quota: 5000000 }),
        submit: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) }),
        refreshSelf: async () => {
          throw new Error('network down');
        },
        close() {},
      }),
      invalidate() {},
    },
    {},
  );
  const fallback = await fallbackService.run(account);
  assert.equal(fallback.result.status, 'success');
  assert.equal(fallback.result.balance, 10);
});

test('CheckinService refreshes balance when identity was cached and avoids extra request when already checked with fresh self', async () => {
  const account = { siteUrl: 'https://compatible.test', id: '11111111-1111-1111-1111-111111111111', siteUserId: 7 };
  let cachedRefresh = 0;
  const fromCached = new CheckinService(
    {
      check: async () => ({
        self: jsonResp({ id: 7, username: 'u' }),
        identityCached: true,
        submit: async () => ({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: '今日已签到' }),
        }),
        refreshSelf: async () => {
          cachedRefresh++;
          return jsonResp({ id: 7, username: 'u', quota: 24000000 });
        },
        close() {},
      }),
      invalidate() {},
    },
    {},
  );
  const r1 = await fromCached.run(account);
  assert.equal(r1.result.status, 'already');
  assert.equal(r1.result.balance, 48);
  assert.equal(cachedRefresh, 1);

  let freshRefresh = 0;
  const fromFresh = new CheckinService(
    {
      check: async () => ({
        self: jsonResp({ id: 7, username: 'u', quota: 24000000 }),
        identityCached: false,
        submit: async () => ({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: '今日已签到' }),
        }),
        refreshSelf: async () => {
          freshRefresh++;
          return jsonResp({ id: 7, username: 'u', quota: 24000000 });
        },
        close() {},
      }),
      invalidate() {},
    },
    {},
  );
  const r2 = await fromFresh.run(account);
  assert.equal(r2.result.status, 'already');
  assert.equal(r2.result.balance, 48);
  assert.equal(freshRefresh, 0);
});

test('AgentRouter auto-relogin reuses post-login self balance on immediate reward and refreshes only after delayed propagation', async () => {
  const now = new Date(`${day}T04:19:38Z`);
  const account = { ...existingAccount, siteUrl: 'https://agentrouter.org', checkinMode: 'relogin' };
  const entry = {
    user_id: account.siteUserId,
    type: 4,
    created_at: now.getTime() / 1000 - 2,
    content: '每日签到成功，增加额度 $25.000000 额度',
  };
  let immediateRefreshed = 0;
  const api = {
    check: async () => ({
      self: jsonResp({ id: account.siteUserId, quota: 50000000 }),
      loginReward: async () => jsonResp({ total: 0, items: [] }),
      close() {},
    }),
    invalidate() {},
    import: async () => true,
  };
  const immediateChrome = {
    autoRelogin: async () => ({
      self: jsonResp({ id: account.siteUserId, quota: 62500000 }),
      autoRelogin: true,
      loginReward: async () => jsonResp({ total: 1, items: [entry] }),
      refreshSelf: async () => {
        immediateRefreshed++;
        return jsonResp({ id: account.siteUserId, quota: 62500000 });
      },
      close() {},
    }),
    exportSession: async () => ({ cookies: [{}], userAgent: 'fixture' }),
  };
  const immediate = await new CheckinService(api, immediateChrome, { now: () => now }).run(account);
  assert.equal(immediate.result.status, 'already');
  assert.equal(immediate.result.balance, 125);
  assert.equal(immediateRefreshed, 0);

  let delayedRefreshed = 0,
    reads = 0;
  const delayedChrome = {
    autoRelogin: async () => ({
      self: jsonResp({ id: account.siteUserId, quota: 50000000 }),
      autoRelogin: true,
      loginReward: async () => jsonResp(++reads === 1 ? { total: 0, items: [] } : { total: 1, items: [entry] }),
      refreshSelf: async () => {
        delayedRefreshed++;
        return jsonResp({ id: account.siteUserId, quota: 62500000 });
      },
      close() {},
    }),
    exportSession: async () => ({ cookies: [{}], userAgent: 'fixture' }),
  };
  const delayed = await new CheckinService(api, delayedChrome, { now: () => now, sleep: async () => {} }).run(account);
  assert.equal(delayed.result.status, 'already');
  assert.equal(delayed.result.balance, 125);
  assert.equal(delayedRefreshed, 1);
});

test('state store persists valid balances, drops invalid values and keeps previous balance when next check lacks balance', async () => {
  const defaults = {
    version: 2,
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
    },
    accounts: [],
    logs: [],
    siteProtection: {},
  };
  const recovered = recoverState(
    {
      ...defaults,
      accounts: [
        { ...existingAccount, balance: 125.456, balanceUpdatedAt: '2026-11-12T01:00:00.000Z' },
        {
          ...existingAccount,
          id: '22222222-2222-2222-2222-222222222222',
          name: 'bad-balance',
          balance: -5,
          balanceUpdatedAt: '2026-11-12T01:00:00.000Z',
        },
      ],
    },
    defaults,
    day,
  );
  assert.equal(recovered.state.accounts[0].balance, 125.46);
  assert.equal(recovered.state.accounts[0].balanceUpdatedAt, '2026-11-12T01:00:00.000Z');
  assert.equal(recovered.state.accounts[1].balance, undefined);
  assert.equal(recovered.state.accounts[1].balanceUpdatedAt, undefined);

  const h = await fixture({
    version: 2,
    accounts: [{ ...existingAccount, balance: 88.5, balanceUpdatedAt: '2026-11-11T01:00:00.000Z' }],
    api: async () => ({
      self: jsonResp({ id: existingAccount.siteUserId }),
      submit: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) }),
      close() {},
    }),
  });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].balance, 88.5);
  assert.equal(h.saved.accounts[0].balanceUpdatedAt, '2026-11-11T01:00:00.000Z');
});

test('watchProfileToday passively captures /api/status and /api/user/self balance for matching user only', async () => {
  const origin = 'https://anyrouter.top';
  let listener;
  const bodies = new Map();
  const observer = await watchProfileToday(
    {
      onProtocolEvent(fn) {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      async call(method, params) {
        if (method === 'Network.enable') return {};
        return { body: bodies.get(params.requestId) };
      },
    },
    origin,
    7,
  );
  bodies.set('status-1', JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
  await listener('Network.requestWillBeSent', {
    requestId: 'status-1',
    documentURL: `${origin}/profile`,
    type: 'Fetch',
    request: { method: 'GET', url: `${origin}/api/status`, headers: {} },
  });
  await listener('Network.responseReceived', {
    requestId: 'status-1',
    response: { url: `${origin}/api/status`, status: 200, mimeType: 'application/json' },
  });
  await listener('Network.loadingFinished', { requestId: 'status-1' });

  bodies.set('self-1', JSON.stringify({ success: true, data: { id: 7, quota: 62700000 } }));
  await listener('Network.requestWillBeSent', {
    requestId: 'self-1',
    documentURL: `${origin}/profile`,
    type: 'Fetch',
    request: { method: 'GET', url: `${origin}/api/user/self`, headers: { 'New-Api-User': '7' } },
  });
  await listener('Network.responseReceived', {
    requestId: 'self-1',
    response: { url: `${origin}/api/user/self`, status: 200, mimeType: 'application/json' },
  });
  await listener('Network.loadingFinished', { requestId: 'self-1' });

  assert.deepEqual(observer.readBalance(7), { balance: 125.4, fresh: true });
  assert.deepEqual(observer.readBalance(8), { balance: null, fresh: false });
  observer.close();
});

test('refreshBalances updates cached balances silently without altering check-in completion or logs', async () => {
  const h = await fixture({
    version: 2,
    accounts: [
      {
        ...existingAccount,
        status: 'already',
        lastSuccessDay: day,
        balance: 10,
        balanceUpdatedAt: '2026-11-11T01:00:00.000Z',
      },
    ],
    api: async () => ({
      self: jsonResp({ id: existingAccount.siteUserId, quota: 42500000 }),
      close() {},
    }),
  });
  const res = await h.call('refreshBalances');
  assert.deepEqual(res, { ok: true, data: { total: 1, updated: 1, skipped: 0 } });
  assert.equal(h.saved.accounts[0].balance, 85);
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].status, 'already');
  assert.equal(h.saved.logs.length, 0);
});

test('completed accounts stay offline until a manual refresh, including zero and partial balances', async () => {
  const reads = [];
  const account = { ...existingAccount, status: 'already', lastSuccessDay: day };
  const h = await fixture({
    version: 2,
    accounts: [
      { ...account, siteUrl: 'https://anyrouter.top' },
      { ...account, id: '22222222-2222-2222-2222-222222222222', siteUrl: 'https://agentrouter.org', balance: 25 },
    ],
    profileBalance: async (a) => {
      reads.push(a.siteUrl);
      return { status: 'ok', balance: 0 };
    },
    api: async (a) => {
      reads.push(a.siteUrl);
      return { self: jsonResp({ id: a.siteUserId }) };
    },
  });
  await h.fireStartup();
  assert.deepEqual(reads, []);
  assert.deepEqual(await h.call('refreshBalances'), { ok: true, data: { total: 2, updated: 1, skipped: 1 } });
  assert.equal(reads.length, 2);
  assert.deepEqual(h.saved.accounts.map((a) => a.balance), [0, 25]);
  assert.deepEqual(h.saved.accounts.map((a) => a.lastSuccessDay), [day, day]);
  assert.deepEqual(h.checks, []);
  assert.equal((await h.view()).busy, false);
});

test('a single balance refresh reads only the requested account and rejects missing or stale IDs', async () => {
  const reads = [];
  const target = '22222222-2222-2222-2222-222222222222';
  const account = { ...existingAccount, status: 'already', lastSuccessDay: day, balance: 10 };
  const h = await fixture({
    version: 2,
    accounts: [account, { ...account, id: target, siteUserId: 10 }],
    api: async (a) => {
      reads.push(a.id);
      return { self: jsonResp({ id: a.siteUserId, quota: 625000 }) };
    },
  });
  assert.equal((await h.call('refreshBalance')).ok, false);
  assert.equal((await h.call('refreshBalance', { id: 'removed' })).ok, false);
  assert.deepEqual((await h.call('refreshBalance', { id: target })).data, { total: 1, updated: 1, skipped: 0 });
  assert.deepEqual(reads, [target]);
  assert.ok(h.published.some((s) => s.refreshingBalances?.accountId === target));
  assert.deepEqual(h.saved.accounts.map((a) => a.balance), [10, 1.25]);
  assert.deepEqual(h.saved.accounts.map((a) => a.lastSuccessDay), [day, day]);
  assert.equal(h.saved.logs.length, 0);
});

test('stopping a refresh cancels queued reads and ignores late results', async () => {
  let finish;
  const delayed = new Promise((resolve) => { finish = resolve; });
  let reads = 0;
  const h = await fixture({
    version: 2,
    accounts: [existingAccount, { ...existingAccount, id: '22222222-2222-2222-2222-222222222222', siteUserId: 10 }],
    api: async (a) => {
      reads++;
      await delayed;
      return { self: jsonResp({ id: a.siteUserId, quota: 500000 }) };
    },
  });
  const pending = h.call('refreshBalances');
  await h.drain();
  assert.equal(reads, 1);
  assert.equal((await h.view()).refreshingBalances.total, 2);
  assert.equal((await h.call('refreshBalances')).data.busy, true);
  assert.equal((await h.call('stopBatch')).data.stopped, true);
  finish();
  assert.deepEqual((await pending).data, { total: 2, updated: 0, skipped: 2, stopped: true });
  assert.equal(reads, 1);
  assert.equal((await h.view()).accounts[0].balance, undefined);
  assert.equal((await h.view()).refreshingBalances, null);
});

test('failed balance save keeps the previous amount and timestamp in memory', async () => {
  const balanceUpdatedAt = '2026-11-11T01:00:00.000Z';
  const h = await fixture({
    version: 2,
    accounts: [{ ...existingAccount, balance: 10, balanceUpdatedAt }],
    api: async (a) => ({ self: jsonResp({ id: a.siteUserId, quota: 500000 }) }),
    saveError: new Error('write failed'),
    failSave: (next) => next.accounts[0].balance === 1,
  });
  assert.deepEqual((await h.call('refreshBalances')).data, { total: 1, updated: 0, skipped: 1 });
  const account = (await h.view()).accounts[0];
  assert.equal(account.balance, 10);
  assert.equal(account.balanceUpdatedAt, balanceUpdatedAt);
});

test('runProfileCheck refreshes balance via same-origin /api/user/self without reloading and falls back cleanly when needed', async () => {
  const origin = 'https://anyrouter.top';
  const account = { ...existingAccount, siteUrl: origin, checkinMode: 'profile', siteUserId: 7 };
  let directReloads = 0;
  let userTabReloaded = 0;
  let selfFetches = 0;
  let clicked = false;
  const directConn = {
    async call(method) {
      if (method === 'Page.reload') directReloads++;
      return {};
    },
    async evaluate(expr) {
      if (expr.endsWith('"inspect")')) return { kind: 'ready', userId: 7, balance: 100, notice: '' };
      if (expr.includes('"/api/user/self"')) {
        selfFetches++;
        return jsonResp({ id: 7, quota: 62500000 });
      }
      if (expr.includes('quota_per_unit')) return 500000;
      return { kind: 'ready', userId: 7, balance: 100, notice: '' };
    },
  };
  const userTab = {
    async call(method) {
      if (method === 'Page.reload' || method === 'Page.navigate') userTabReloaded++;
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('requestAnimationFrame')) return true;
      if (expr.endsWith('"click")')) {
        clicked = true;
        return { kind: 'clicked', userId: 7, balance: 100, notice: '' };
      }
      // Site never refreshes the balance on the original page after click.
      return { kind: clicked ? 'already' : 'ready', userId: 7, balance: 100, notice: '' };
    },
  };
  const progresses = [];
  const directResult = await runProfileCheck(directConn, origin, account, {
    sleep: async () => {},
    actionPage: async () => userTab,
    onProgress: (msg) => progresses.push(msg),
    readBalance: () => ({ balance: 100, fresh: false }),
  });
  assert.equal(directResult.status, 'success');
  assert.equal(directResult.balance, 125);
  assert.equal(selfFetches, 1);
  assert.equal(directReloads, 0);
  assert.equal(userTabReloaded, 0);
  assert.ok(progresses.includes('签到成功，正在刷新余额…'));

  // When /api/user/self does not yield a balance, fall back to a normal (cached) reload on the hidden tab only.
  const reloadCalls = [];
  let selfQuota = 50000000;
  let selfUpdatedAt = Date.now() - 5000;
  clicked = false;
  const fallbackReloadConn = {
    async call(method, params) {
      if (method === 'Page.reload') {
        reloadCalls.push(params);
        selfQuota = 62500000;
        selfUpdatedAt = Date.now() + 10;
      }
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('"/api/user/self"')) return { status: 200, contentType: 'text/html', body: '<html>challenge</html>' };
      if (expr.startsWith('location.origin ===')) return true;
      if (expr.endsWith('"identity")')) {
        return {
          kind: 'identity',
          userId: 7,
          marker: reloadCalls.length ? '7:2000' : '7:1000',
          balance: reloadCalls.length ? 125 : 100,
        };
      }
      return { kind: 'ready', userId: 7, balance: 100, notice: '' };
    },
  };
  const reloadedResult = await runProfileCheck(fallbackReloadConn, origin, account, {
    sleep: async () => {},
    actionPage: async () => userTab,
    readBalance: (uid, { afterClickAt = 0 } = {}) => {
      if (uid !== 7) return { balance: null, fresh: false };
      return { balance: selfQuota / 500000, fresh: afterClickAt <= 0 || selfUpdatedAt >= afterClickAt };
    },
  });
  assert.equal(reloadedResult.status, 'success');
  assert.equal(reloadedResult.balance, 125);
  assert.deepEqual(reloadCalls, [{}]);
  assert.equal(userTabReloaded, 0);

  // If /api/user/self is rate-limited, stop immediately without reloading and preserve the confirmed check-in.
  let rateLimitedReloads = 0;
  let clicked2 = false;
  const rateLimitedConn = {
    async call(method) {
      if (method === 'Page.reload') rateLimitedReloads++;
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('requestAnimationFrame')) return true;
      if (expr.includes('"/api/user/self"')) return { status: 429, body: '' };
      if (expr.endsWith('"click")')) {
        clicked2 = true;
        return { kind: 'clicked', userId: 7, balance: 100, notice: '' };
      }
      return { kind: clicked2 ? 'already' : 'ready', userId: 7, balance: 100, notice: '' };
    },
  };
  const limited = await runProfileCheck(rateLimitedConn, origin, account, {
    sleep: async () => {},
    readBalance: () => ({ balance: 100, fresh: false }),
  });
  assert.equal(limited.status, 'success');
  assert.equal(limited.balance, 100);
  assert.equal(rateLimitedReloads, 0);
});

test('single balance refresh locks only the refreshing account so other accounts can refresh, edit, open or check in', async () => {
  const second = {
    ...existingAccount,
    id: '22222222-2222-2222-2222-222222222222',
    name: 'second',
    siteUserId: 10,
    status: 'already',
    lastSuccessDay: day,
    balance: 20,
  };
  const third = {
    ...existingAccount,
    id: '33333333-3333-3333-3333-333333333333',
    name: 'third',
    siteUrl: 'https://agentrouter.org',
    checkinMode: 'relogin',
    siteUserId: 11,
    status: 'already',
    lastSuccessDay: day,
    balance: 30,
  };
  const first = { ...existingAccount, status: 'already', lastSuccessDay: day, balance: 10 };
  const gates = new Map();
  const started = [];
  const h = await fixture({
    version: 2,
    accounts: [first, second, third],
    api: async (a) => {
      started.push(a.id);
      await new Promise((resolve) => gates.set(a.id, resolve));
      return { self: jsonResp({ id: a.siteUserId, quota: a.siteUserId * 500000 }) };
    },
  });

  const p1 = h.call('refreshBalance', { id: first.id });
  await h.drain();
  assert.deepEqual(started, [first.id]);
  // Refreshing the same account again is rejected as busy; opening/checking it is blocked.
  assert.equal((await h.call('refreshBalance', { id: first.id })).data.busy, true);
  assert.equal((await h.call('open', { id: first.id })).ok, false);
  // Another idle account on a different site can refresh in parallel, and a same-site account queues cleanly.
  const p3 = h.call('refreshBalance', { id: third.id });
  const p2 = h.call('refreshBalance', { id: second.id });
  await h.drain();
  assert.deepEqual(started, [first.id, third.id]);
  const midView = await h.view();
  assert.equal(midView.refreshingBalances.single, true);
  assert.deepEqual([...midView.refreshingBalances.singleIds].sort(), [first.id, second.id, third.id].sort());
  assert.equal(midView.accounts.find((a) => a.id === first.id).busy, true);
  assert.equal(midView.accounts.find((a) => a.id === second.id).busy, true);
  assert.equal(midView.accounts.find((a) => a.id === third.id).busy, true);

  // Release first & third, then second runs and finishes.
  gates.get(first.id)();
  gates.get(third.id)();
  await h.drain();
  assert.deepEqual(started, [first.id, third.id, second.id]);
  gates.get(second.id)();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.data.updated, 1);
  assert.equal(r2.data.updated, 1);
  assert.equal(r3.data.updated, 1);
  assert.equal((await h.view()).refreshingBalances, null);
  assert.deepEqual(
    (await h.view()).accounts.map((a) => a.balance),
    [9, 10, 11],
  );

  // While first is refreshing, editing and opening an unrelated idle account succeed.
  const p1Again = h.call('refreshBalance', { id: first.id });
  await h.drain();
  assert.equal((await h.call('edit', { id: third.id, name: 'third-renamed' })).ok, true);
  assert.equal((await h.call('open', { id: third.id })).ok, true);
  // Stop cancels the single refresh cleanly.
  assert.equal((await h.call('stopBatch')).data.stopped, true);
  gates.get(first.id)();
  assert.equal((await p1Again).data.stopped, true);
  assert.equal((await h.view()).refreshingBalances, null);
});
