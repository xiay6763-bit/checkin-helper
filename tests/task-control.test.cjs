const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, day, existingAccount, initialTime } = require('./main-fixture.cjs');
const second = {
  ...existingAccount,
  id: '22222222-2222-2222-2222-222222222222',
  siteUserId: 10,
};
const third = {
  ...existingAccount,
  id: '33333333-3333-3333-3333-333333333333',
  siteUserId: 11,
};
const response = (json) => ({ status: 200, body: JSON.stringify(json) });
const ok = (a) => ({
  self: response({ success: true, data: { id: a.siteUserId } }),
  submit: async () => response({ success: true }),
  close() {},
});
const limited = () => ({
  self: { status: 429, body: '', retryAfter: '900' },
  close() {},
});

test('cooldown expiry publishes enabled controls without restarting paused automatic requests', async () => {
  const h = await fixture({ check: async () => limited() });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  assert.equal(h.published.at(-1).accounts[0].coolingDown, true);
  h.clock.now += 901000;
  const before = h.published.length;
  await h.tickDaily();
  await h.tickWatch();
  assert.ok(h.published.length > before);
  assert.equal(h.published.at(-1).accounts[0].coolingDown, false);
  assert.equal(h.published.at(-1).accounts[0].autoPaused, true);
  assert.equal(h.published.at(-1).warning, '');
  assert.equal(h.checks.length, 1);
});

test('an early startup network failure still gets one scheduled attempt at 09:00', async () => {
  let calls = 0;
  const h = await fixture({
    settings: { startupEnabled: true, dailyEnabled: true },
    check: async (a) => (++calls === 1 ? { self: { error: 'offline' }, close() {} } : ok(a)),
  });
  await h.fireStartup();
  assert.equal(calls, 1);
  assert.equal(h.saved.accounts[0].lastDailyDay, undefined);
  h.clock.now = Date.parse(`${day}T09:00:00+08:00`);
  await h.tickDaily();
  assert.equal(calls, 2);
  assert.equal(h.saved.accounts[0].lastDailyDay, day);
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  await h.tickDaily();
  assert.equal(calls, 2);
});

test('startup at the scheduled time shares the same request and records both sources', async () => {
  const h = await fixture({
    settings: { startupEnabled: true, dailyEnabled: true, dailyTime: '08:00' },
    check: async () => ({ self: { error: 'offline' }, close() {} }),
  });
  await h.fireStartup();
  await h.tickDaily();
  assert.equal(h.checks.length, 1);
  assert.equal(h.saved.accounts[0].lastDailyDay, day);
});

test('one limited site skips its remaining accounts while a different site completes independently', async () => {
  const h = await fixture({
    accounts: [existingAccount, second, { ...third, siteUrl: 'https://example.org' }],
    check: async (a) => (a.id === existingAccount.id ? limited() : ok(a)),
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(h.checks, [existingAccount.id, third.id]);
  assert.deepEqual(h.waits, []);
  const view = await h.view();
  assert.equal(view.accounts[0].coolingDown, true);
  assert.equal(view.accounts[1].coolingDown, true);
  assert.equal(view.accounts[2].coolingDown, false);
  assert.equal(view.accounts[2].lastSuccessDay, day);
  assert.equal(view.batch.success, 1);
  assert.equal(view.batch.paused, 2);
  assert.equal(view.batch.total, 3);
  const restarted = await fixture({
    version: 2,
    accounts: [existingAccount, { ...third, siteUrl: 'https://example.org' }],
    siteProtection: h.saved.siteProtection,
    settings: { startupEnabled: true },
  });
  await restarted.fireStartup();
  assert.deepEqual([...restarted.checks].sort(), [existingAccount.id, third.id].sort());
});

test('a paused site does not prevent adding a different site', async () => {
  const h = await fixture({
    version: 2,
    accounts: [],
    siteProtection: {
      'https://anyrouter.top': {
        cooldownUntil: initialTime + 900000,
        autoPausedDay: day,
      },
    },
  });
  const result = await h.call('add', {
    name: 'different site',
    siteUrl: 'https://example.org',
  });
  assert.equal(result.ok, true);
  assert.equal(h.opened.length, 1);
});

test('stop cancels active and queued work, and the timer does not recreate it', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount, second, third],
    settings: { dailyEnabled: true, dailyTime: '08:00' },
    api: async (a) => {
      await barrier;
      return ok(a);
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.equal((await h.view()).batch.queued, 2);
  await h.call('stopBatch');
  assert.equal((await h.view()).batch.stopRequested, true);
  release();
  await h.drain();
  const view = await h.view();
  assert.equal(view.batch.success, 0);
  assert.equal(view.batch.cancelled, 3);
  assert.equal(view.batch.active, false);
  assert.equal(view.accounts[0].message, '');
  assert.equal(view.accounts[0].lastSuccessDay, undefined);
  assert.equal(view.accounts[1].lastSuccessDay, undefined);
  assert.deepEqual(h.waits, []);
  await h.tickDaily();
  assert.equal((await h.view()).batch.cancelled, 3);
  await h.call('check', { id: second.id });
  await h.drain();
  assert.equal((await h.view()).accounts[1].lastSuccessDay, day);
});

test('stop interrupts the inter-account wait and never begins the waiting request', async () => {
  let release;
  const gap = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount, second],
    queueSleep: () => gap,
  });
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.checks.length, 1);
  assert.equal(h.waits.length, 1);
  await h.call('stopBatch');
  await h.drain();
  assert.equal((await h.view()).batch.active, false);
  assert.equal((await h.view()).batch.cancelled, 1);
  release();
  await h.drain();
  assert.equal(h.checks.length, 1);
});

test('stop clears existing login watches and suppresses the current request follow-up watch', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount, second],
    check: async (a) => {
      if (a.id === second.id) await barrier;
      return { self: { status: 401, body: '{}' }, close() {} };
    },
  });
  h.model.status = { ready: true, marker: 'first' };
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.checks.length, 2);
  await h.call('stopBatch');
  release();
  await h.drain();
  h.model.status = { ready: true, marker: 'new-login' };
  await h.tickWatch();
  assert.equal(h.checks.length, 2);
});

test('background notifications respect settings and active window state and completion sends one batch summary', async () => {
  for (const options of [
    { visible: true },
    { visible: true, focused: true, minimized: false },
    { settings: { notificationsEnabled: false } },
    { visible: true, minimized: true, settings: { notificationsEnabled: false } },
    { visible: true, focused: false, settings: { notificationsEnabled: false } },
  ]) {
    const h = await fixture(options);
    await h.call('checkAll');
    await h.drain();
    assert.equal(h.notifications.length, 0);
  }
  for (const options of [{ visible: false }, { visible: true, minimized: true }, { visible: true, focused: false }]) {
    const h = await fixture({ ...options, accounts: [existingAccount, second] });
    await h.call('checkAll');
    await h.drain();
    assert.equal(h.notifications.length, 1);
    assert.match(h.notifications[0].value.body, /已确认 2 个/);
    h.notifications[0].handlers.click();
    await h.tickDaily();
    assert.equal(h.checks.length, 2);
  }
});

test('background login problems are reported before later batch work completes', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount, second],
    check: async (a) => {
      if (a.id === second.id) {
        await barrier;
        return ok(a);
      }
      return { self: { status: 401, body: '{}' }, close() {} };
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].value.title, /需要处理/);
  release();
  await h.drain();
  assert.equal(h.notifications.length, 2);
  assert.match(h.notifications[1].value.body, /1 个待确认或需要登录验证/);
});

test('next run uses Beijing time and advances once today has been handled', async () => {
  const h = await fixture({ settings: { dailyEnabled: true } });
  assert.match((await h.view()).nextRun, /2026-11-12 09:00/);
  h.clock.now = Date.parse(`${day}T09:00:00+08:00`);
  assert.match((await h.view()).nextRun, /待执行/);
  await h.tickDaily();
  assert.match((await h.view()).nextRun, /2026-11-13 09:00/);
  h.clock.now = Date.parse('2026-11-13T00:01:00+08:00');
  await h.tickDaily();
  assert.match(h.published.at(-1).nextRun, /2026-11-13 09:00/);
});

test('portable Windows notifications fall back to the tray if a toast fails, only once', async () => {
  const h = await fixture();
  await h.call('checkAll');
  await h.drain();
  assert.equal(h.notifications.length, 1);
  h.notifications[0].handlers.failed();
  h.notifications[0].handlers.failed();
  assert.equal(h.balloons.length, 1);
  assert.match(h.balloons[0].content, /已确认 1 个/);
});

test('different sites run together while same-site accounts wait, and stopping cancels both active requests', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const h = await fixture({
    accounts: [existingAccount, second, { ...third, siteUrl: 'https://example.org' }],
    api: async (a) => {
      calls.push(a.id);
      await barrier;
      return ok(a);
    },
  });
  await h.call('checkAll');
  await h.drain();
  assert.deepEqual(calls, [existingAccount.id, third.id]);
  assert.equal((await h.view()).batch.running, 2);
  assert.equal((await h.view()).batch.queued, 1);
  await h.call('stopBatch');
  release();
  await h.drain();
  const view = await h.view();
  assert.equal(view.batch.success, 0);
  assert.equal(view.batch.cancelled, 3);
  assert.equal(view.batch.active, false);
  assert.equal(view.accounts[1].lastSuccessDay, undefined);
});
