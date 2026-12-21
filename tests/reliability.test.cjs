'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { networkFailure, normalUserAgent, waitForRetry } = require('../app/network.cjs');
const { classifyResponse } = require('../app/core.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const { ChromeProfiles, CdpConnection, chromeArguments } = require('../app/chrome.cjs');
const { ApiSessions } = require('../app/api-session.cjs');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const account = { ...existingAccount };
const response = (data) => ({ status: 200, body: JSON.stringify(data) });
const success = (a) => ({
  self: response({ success: true, data: { id: a.siteUserId } }),
  submit: async () => response({ success: true }),
});
const refusal = () =>
  networkFailure(
    Object.assign(new Error('net::ERR_PROXY_CONNECTION_FAILED'), {
      code: 'ERR_PROXY_CONNECTION_FAILED',
    }),
  );

test('only known transport failures retry; an ambiguous POST remains unconfirmed', () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ERR_PROXY_CONNECTION_FAILED']) {
    const failure = networkFailure({ code, message: code }, 'POST');
    assert.equal(failure.retryable, true);
    assert.equal(failure.notSent, true);
  }
  for (const code of ['ETIMEDOUT', 'ECONNRESET']) {
    assert.equal(networkFailure({ code, message: code }, 'GET').retryable, true);
    const result = classifyResponse(networkFailure({ code, message: code }, 'POST'));
    assert.equal(result.status, 'unknown');
    assert.equal(result.uncertainSubmission, true);
  }
  for (const error of [new Error('profile is locked'), { code: 'ERR_CERT_AUTHORITY_INVALID' }, { name: 'AbortError' }])
    assert.equal(networkFailure(error).retryable, false);
});

test('transport retries are bounded, reconnect between attempts, and never replay an ambiguous submission', async () => {
  const waits = [];
  let reads = 0,
    reconnects = 0;
  const api = {
    check: async () => {
      reads++;
      return { self: refusal() };
    },
    reconnect: async () => {
      reconnects++;
    },
  };
  const service = new CheckinService(api, {}, { sleep: async (ms) => waits.push(ms) });
  assert.equal((await service.run(account)).result.status, 'network');
  assert.equal(reads, 4);
  assert.equal(reconnects, 3);
  assert.deepEqual(waits, [5000, 15000, 30000]);
  let posts = 0;
  waits.length = 0;
  api.check = async () => ({
    ...success(account),
    submit: async () => {
      posts++;
      return networkFailure({ code: 'ETIMEDOUT', message: 'timeout' }, 'POST');
    },
  });
  const outcome = await service.run(account);
  assert.equal(posts, 1);
  assert.equal(outcome.result.uncertainSubmission, true);
  assert.deepEqual(waits, []);
});

test('HTTP rejection and non-network faults do not enter the retry loop', async () => {
  for (const self of [
    { status: 429, body: '' },
    { status: 500, body: '' },
    { status: 403, body: '403 Forbidden' },
  ]) {
    let calls = 0;
    const service = new CheckinService(
      {
        check: async () => {
          calls++;
          return { self };
        },
      },
      {},
      { sleep: () => assert.fail('unexpected retry') },
    );
    await service.run(account);
    assert.equal(calls, 1);
  }
});

test('cancel interrupts an API fetch and a backoff timer', async () => {
  const controller = new AbortController();
  const api = new ApiSessions(
    'unused',
    () => ({}),
    () => ({}),
    {},
  );
  const session = {
    fetch: (_url, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      ),
  };
  const pending = api.request(session, '/api/user/self', 'GET', 7, account, 'test', controller.signal);
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'OPEN_CANCELLED');
  const retryController = new AbortController();
  const waiting = waitForRetry(30000, retryController.signal);
  retryController.abort();
  await assert.rejects(waiting, (error) => error.name === 'AbortError');
});

test('a debugger timeout keeps the runtime and only a refused port reports closure', async () => {
  const profiles = new ChromeProfiles('unused', () => ({}), 'unused');
  const runtime = { port: 43210, browserPath: '/devtools/browser/test' };
  profiles.runtimes.set(account.id, runtime);
  profiles.readEndpoint = async () => {
    throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  };
  await assert.rejects(profiles.current(account.id), (error) => error.code === 'BROWSER_UNRESPONSIVE');
  assert.equal(profiles.runtimes.get(account.id), runtime);
  profiles.readEndpoint = async () => ({
    webSocketDebuggerUrl: 'ws://127.0.0.1:43210/devtools/browser/test',
  });
  assert.equal(await profiles.current(account.id), runtime);
  profiles.readEndpoint = async () => {
    throw Object.assign(new Error('closed'), { code: 'ECONNREFUSED' });
  };
  assert.equal(await profiles.current(account.id), null);
});

test('a cancelled CDP command drops pending state immediately', async () => {
  const socket = new EventTarget();
  socket.send = () => {};
  socket.close = () => {};
  const connection = new CdpConnection(socket),
    controller = new AbortController();
  const pending = connection.call('Runtime.evaluate', {}, 20000, undefined, controller.signal);
  assert.equal(connection.pending.size, 1);
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'OPEN_CANCELLED');
  assert.equal(connection.pending.size, 0);
});

test('normal UA is applied to headless arguments and legacy snapshots can be normalized', () => {
  const old = 'Mozilla/5.0 HeadlessChrome/157.0.0.0 Safari/537.36';
  assert.equal(normalUserAgent(old), 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36');
  const args = chromeArguments('profile', 43210, { proxyMode: 'direct' }, 'about:blank', true, old);
  assert.ok(args.includes('--user-agent=' + normalUserAgent(old)));
  assert.ok(!args.join(' ').includes('HeadlessChrome'));
});

test('exhausted connectivity retries skip only that site in the current batch', async () => {
  const second = { ...account, id: '22222222-2222-2222-2222-222222222222' };
  const third = {
    ...account,
    id: '33333333-3333-3333-3333-333333333333',
    siteUrl: 'https://example.org',
  };
  const calls = [];
  const h = await fixture({
    accounts: [account, second, third],
    api: async (a) => {
      calls.push(a.id);
      return a.id === account.id ? { self: refusal() } : success(a);
    },
  });
  await h.call('checkAll');
  await h.drain();
  const state = await h.view();
  assert.equal(calls.filter((id) => id === account.id).length, 4);
  assert.ok(!calls.includes(second.id));
  assert.equal(state.batch.networkSkipped, 1);
  assert.equal(state.accounts[2].lastSuccessDay, day);
  assert.equal(state.accounts[1].lastSuccessDay, undefined);
  await h.call('check', { id: second.id });
  await h.drain();
  assert.equal((await h.view()).accounts[1].lastSuccessDay, day);
});

test('stop aborts active work, cancels queued work, and resume does not restart it', async () => {
  const second = { ...account, id: '22222222-2222-2222-2222-222222222222' };
  let starts = 0;
  const h = await fixture({
    accounts: [account, second],
    settings: { startupEnabled: true },
    api: async (_a, { signal }) => {
      starts++;
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
    },
  });
  await h.call('checkAll');
  await h.drain();
  await h.call('stopBatch');
  await h.drain();
  assert.equal(starts, 1);
  assert.equal((await h.view()).batch.active, false);
  assert.equal((await h.view()).batch.cancelled, 2);
  await h.resume();
  await h.drain();
  assert.equal(starts, 1);
});

test('resume retries unfinished accounts when automation is enabled, but respects disabled switches', async () => {
  for (const enabled of [true, false]) {
    const h = await fixture({
      accounts: [{ ...account, status: 'network', lastDailyDay: day }],
      settings: { startupEnabled: enabled },
      api: async (a) => success(a),
    });
    await h.resume();
    await h.drain();
    assert.equal((await h.view()).accounts[0].lastSuccessDay, enabled ? day : undefined);
  }
});

test('stopping after submission preserves uncertainty and prevents automatic replay', async () => {
  let posts = 0;
  const h = await fixture({
    settings: { startupEnabled: true },
    api: async (a, { signal }) => ({
      ...success(a),
      submit: () => {
        posts++;
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          }),
        );
      },
    }),
  });
  await h.call('checkAll');
  await h.drain();
  await h.call('stopBatch');
  await h.drain();
  assert.equal(h.saved.accounts[0].uncertainSubmission, true);
  assert.equal(h.saved.accounts[0].status, 'unknown');
  await h.fireStartup();
  assert.equal(posts, 1);
});

test('an unrelated idle account stays editable while another account is checking', async () => {
  const second = { ...account, id: '22222222-2222-2222-2222-222222222222' };
  const h = await fixture({
    accounts: [account, second],
    api: async (_a, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      ),
  });
  await h.call('check', { id: account.id });
  await h.drain();
  const view = await h.view();
  assert.equal(view.accounts[0].busy, true);
  assert.equal(view.accounts[1].busy, false);
  assert.equal((await h.call('edit', { id: second.id, name: 'changed' })).ok, true);
  assert.equal((await h.call('edit', { id: account.id, name: 'blocked' })).ok, false);
  await h.call('stopBatch');
  await h.drain();
});

test('Chrome discovery runs again after a missing installation without restarting the helper', async (t) => {
  const fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path');
  const parent = fs.realpathSync(os.tmpdir()),
    root = fs.mkdtempSync(path.join(parent, 'checkin-discovery-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }));
  profiles.current = async () => null;
  let found;
  profiles.findExecutable = () => found;
  await assert.rejects(profiles.start(account));
  found = path.join(root, 'newly-installed-chrome.exe');
  let executable;
  profiles.launchProcess = (exe) => {
    executable = exe;
    throw new Error('launch observed');
  };
  await assert.rejects(profiles.start(account), /launch observed/);
  assert.equal(executable, found);
});

test('a transient debugger failure during addition preserves the draft and its browser profile', async () => {
  const h = await fixture({
    loginStatus: async () => {
      throw Object.assign(new Error('slow debugger'), { code: 'BROWSER_UNRESPONSIVE' });
    },
  });
  const added = await h.call('add', { name: 'temporary' });
  await h.tickWatch();
  assert.equal((await h.view()).pendingAdd.id, added.data.id);
  assert.equal(h.cleaned.length, 0);
  await h.call('cancelAdd', { id: added.data.id });
  assert.equal(h.cleaned.length, 1);
});

test('daily-only resume observes the scheduled time and skips successful or uncertain accounts', async () => {
  for (const time of ['08:00:00', '10:00:00']) {
    const h = await fixture({
      settings: { startupEnabled: false, dailyEnabled: true, dailyTime: '09:00' },
      api: async (a) => success(a),
    });
    h.clock.now = Date.parse(`${day}T${time}+08:00`);
    await h.resume();
    await h.drain();
    assert.equal(h.saved.accounts[0].lastSuccessDay, time === '10:00:00' ? day : undefined);
  }
  const h = await fixture({
    accounts: [{ ...account, uncertainSubmission: true }],
    settings: { startupEnabled: true },
    api: () => assert.fail('uncertain request replayed'),
  });
  await h.resume();
  await h.drain();
  assert.equal(h.saved.accounts[0].lastSuccessDay, undefined);
});
