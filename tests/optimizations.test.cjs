'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { atomicWriteFile } = require('../app/atomic-file.cjs');
const { normalizeSettings } = require('../app/core.cjs');
const { recoverState } = require('../app/state-store.cjs');
const { chromeUserAgent, majorVersionFromApplicationDir } = require('../app/browser-discovery.cjs');
const { ChromeProfiles, loadLoginConfig, waitForConsolePage } = require('../app/chrome.cjs');
const { waitForProfileBalance } = require('../app/anyrouter-profile.cjs');
const { throwIfBlocked } = require('../app/chrome-page-flow.cjs');
const { CdpConnection } = require('../app/chrome-connection.cjs');
const { ApiSessions } = require('../app/api-session.cjs');
const { fixture, existingAccount } = require('./main-fixture.cjs');

test('atomicWriteFile retries transient Windows rename locks and cleans up temp file on final failure', () => {
  const files = new Map();
  let renameAttempts = 0;
  const fakeFs = {
    writeFileSync: (f, v) => files.set(f, v),
    renameSync: (from, to) => {
      renameAttempts++;
      if (renameAttempts < 3) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      files.set(to, files.get(from));
      files.delete(from);
    },
    rmSync: (f) => files.delete(f),
  };
  atomicWriteFile('state.json', '{"ok":true}', fakeFs, { retryDelays: [1, 1, 1] });
  assert.equal(renameAttempts, 3);
  assert.equal(files.get('state.json'), '{"ok":true}');
  assert.equal(files.has('state.json.tmp'), false);

  const failingFiles = new Map();
  const alwaysLocked = {
    writeFileSync: (f, v) => failingFiles.set(f, v),
    renameSync: () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    },
    rmSync: (f) => failingFiles.delete(f),
  };
  assert.throws(() => atomicWriteFile('state.json', '{}', alwaysLocked, { retryDelays: [1] }), /denied/);
  assert.equal(failingFiles.has('state.json.tmp'), false);
});

test('chromeUserAgent reads unambiguous Chrome version directory without launching PowerShell and falls back on multi-version dirs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-ver-'));
  try {
    const exe = path.join(dir, 'chrome.exe');
    fs.writeFileSync(exe, 'stub');
    fs.mkdirSync(path.join(dir, '135.0.7049.85'));
    fs.writeFileSync(path.join(dir, '135.0.7049.85.manifest'), '');
    assert.equal(majorVersionFromApplicationDir(exe), '135');
    let fallbackCalls = 0;
    const ua = await chromeUserAgent(exe, {
      runFile: async () => {
        fallbackCalls++;
        return { stdout: '135.0.7049.85\r\n' };
      },
    });
    assert.equal(fallbackCalls, 0);
    assert.match(ua, /Chrome\/135\.0\.0\.0/);

    // Simulate two side-by-side versions during an in-place Chrome update.
    fs.mkdirSync(path.join(dir, '136.0.7103.49'));
    fs.writeFileSync(exe, 'stub-updated');
    assert.equal(majorVersionFromApplicationDir(exe), '');
    const updatedUa = await chromeUserAgent(exe, {
      runFile: async () => {
        fallbackCalls++;
        return { stdout: '136.0.7103.49\r\n' };
      },
    });
    assert.equal(fallbackCalls, 1);
    assert.match(updatedUa, /Chrome\/136\.0\.0\.0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ChromeProfiles.remove tolerates transient BROWSER_UNRESPONSIVE while Chrome exits and uses injected connectBrowser', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-remove-'));
  try {
    const account = { id: existingAccount.id, siteUrl: 'https://anyrouter.top' };
    const profileDir = path.join(dataDir, 'chrome-profiles', account.id);
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'connection.json'),
      JSON.stringify({ port: 9555, browserPath: '/devtools/browser/test', proxyKey: '["system",""]' }),
    );
    let probes = 0,
      closeCalled = 0;
    const profiles = new ChromeProfiles(
      dataDir,
      () => ({ proxyMode: 'system', proxyServer: '' }),
      'chrome.exe',
      undefined,
      async () => ({
        async call(method) {
          if (method === 'Browser.close') closeCalled++;
          return {};
        },
        close() {},
      }),
    );
    profiles.readEndpoint = async () => {
      probes++;
      if (probes === 1) return { webSocketDebuggerUrl: 'ws://127.0.0.1:9555/devtools/browser/test' };
      if (probes === 2) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      throw Object.assign(new Error('closed'), { code: 'ECONNREFUSED' });
    };
    await profiles.remove(account);
    assert.equal(closeCalled, 1);
    assert.equal(fs.existsSync(profileDir), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('loadLoginConfig and waitForConsolePage abort immediately when CDP socket closes or signal aborts', async () => {
  const closedSocket = {
    listeners: new Map(),
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    },
    send() {},
    close() {},
  };
  const conn = new CdpConnection(closedSocket);
  closedSocket.listeners.get('close')();
  assert.equal(conn.closed, true);

  const started = Date.now();
  await assert.rejects(() => loadLoginConfig(conn, 'https://example.test', 20000), { code: 'CDP_CLOSED' });
  await assert.rejects(() => waitForConsolePage(conn, 'https://example.test', null, 20000), { code: 'CDP_CLOSED' });
  assert.ok(Date.now() - started < 1000);

  const controller = new AbortController();
  const slowConn = {
    signal: controller.signal,
    async call() {
      return {};
    },
    async evaluate() {
      return null;
    },
  };
  setTimeout(() => controller.abort(), 30);
  const abortStart = Date.now();
  await assert.rejects(() => waitForConsolePage(slowConn, 'https://example.test', null, 20000, controller.signal), {
    code: 'OPEN_CANCELLED',
  });
  assert.ok(Date.now() - abortStart < 1000);
});

test('ApiSessions ignores proxyServer changes when proxyMode is not custom', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-proxy-key-'));
  try {
    let proxyCalls = 0,
      closeCalls = 0;
    let settings = { proxyMode: 'system', proxyServer: 'http://127.0.0.1:7897' };
    const api = new ApiSessions(
      dataDir,
      () => settings,
      () => ({
        async setProxy() {
          proxyCalls++;
        },
        async closeAllConnections() {
          closeCalls++;
        },
      }),
      null,
    );
    await api.session(existingAccount);
    assert.equal(proxyCalls, 1);
    assert.equal(closeCalls, 1);

    settings = { proxyMode: 'system', proxyServer: 'http://127.0.0.1:8888' };
    await api.session(existingAccount);
    assert.equal(proxyCalls, 1);
    assert.equal(closeCalls, 1);

    settings = { proxyMode: 'custom', proxyServer: 'http://127.0.0.1:8888' };
    await api.session(existingAccount);
    assert.equal(proxyCalls, 2);
    assert.equal(closeCalls, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('edit rolls back remark changes when credential save fails and leaves credentials untouched when state save fails', async () => {
  const account = {
    ...existingAccount,
    siteUrl: 'https://agentrouter.org',
    checkinMode: 'relogin',
    username: 'fixture',
  };
  const h1 = await fixture({
    accounts: [account],
    credentialSaveError: new Error('DPAPI unavailable'),
  });
  const res1 = await h1.call('edit', {
    id: account.id,
    name: 'new-name',
    credentials: { username: 'fixture', password: 'secret' },
  });
  assert.equal(res1.ok, false);
  assert.equal((await h1.view()).accounts[0].name, account.name);
  assert.equal(h1.saved.accounts[0].name, account.name);
  assert.equal(h1.credentialValues.size, 0);

  const h2 = await fixture({
    accounts: [account],
    saveError: new Error('disk full'),
    failSave: () => true,
  });
  const res2 = await h2.call('edit', {
    id: account.id,
    name: 'new-name',
    credentials: { username: 'fixture', password: 'secret' },
  });
  assert.equal(res2.ok, false);
  assert.equal((await h2.view()).accounts[0].name, account.name);
  assert.equal(h2.credentialValues.size, 0);
});

test('removing the last account on a restricted site prunes orphaned siteProtection entries', async () => {
  const h = await fixture({
    accounts: [existingAccount],
    siteProtection: {
      'https://compatible.test': { cooldownUntil: Date.now() + 900000, autoPausedDay: '2026-11-12' },
    },
  });
  const res = await h.call('remove', { id: existingAccount.id });
  assert.equal(res.ok, true);
  assert.deepEqual(h.saved.siteProtection, {});
});

test('a check enqueued while openAccount is running queues behind it instead of being swallowed', async () => {
  let releaseOpen;
  const openGate = new Promise((resolve) => {
    releaseOpen = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount],
    onOpen: async () => openGate,
  });
  const opening = h.call('open', { id: existingAccount.id });
  const checking = h.call('check', { id: existingAccount.id });
  releaseOpen();
  await opening;
  await checking;
  await h.drain();
  assert.equal(h.checks.length, 1);
  assert.equal((await h.view()).accounts[0].lastSuccessDay, '2026-11-12');
});

test('renderer edits only remarks, hides redundant success log copy, updates rows in place, and guards double remove clicks', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const elements = new Map(),
    calls = [],
    created = [];
  let onState, releaseRemove;
  const node = (tag) => {
    const classes = new Set();
    return {
      tagName: tag,
      value: '',
      textContent: '',
      disabled: false,
      open: false,
      children: [],
      listeners: new Map(),
      classList: {
        add: (n) => classes.add(n),
        remove: (n) => classes.delete(n),
        contains: (n) => classes.has(n),
        toggle(n, f) {
          const on = f === undefined ? !classes.has(n) : f;
          on ? classes.add(n) : classes.delete(n);
          return on;
        },
      },
      attrs: {},
      addEventListener(n, fn) {
        this.listeners.set(n, fn);
      },
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
      insertBefore(c, b) {
        const old = this.children.indexOf(c);
        if (old >= 0) this.children.splice(old, 1);
        const idx = b ? this.children.indexOf(b) : this.children.length;
        this.children.splice(idx, 0, c);
      },
      removeChild(c) {
        this.children.splice(this.children.indexOf(c), 1);
      },
      append(...c) {
        this.children.push(...c);
      },
      replaceChildren(...c) {
        this.children = c;
      },
      get lastChild() {
        return this.children.at(-1);
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      focus() {},
    };
  };
  const get = (id) => {
    assert.ok(ids.has(id), `missing id ${id}`);
    if (!elements.has(id)) elements.set(id, node('element'));
    return elements.get(id);
  };
  const context = {
    document: {
      getElementById: get,
      querySelectorAll: () => [],
      createElement: (tag) => {
        created.push(tag);
        return node(tag);
      },
    },
    console,
    URL,
    window: {
      helper: {
        onState: (fn) => {
          onState = fn;
        },
        call: async (action, value) => {
          if (action === 'state') return new Promise(() => {});
          calls.push({ action, value });
          if (action === 'remove')
            return new Promise((resolve) => {
              releaseRemove = () => resolve({ ok: true, data: true });
            });
          return { ok: true, data: { saved: true } };
        },
      },
    },
    setTimeout: () => 1,
    clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), context);
  const base = {
    today: '2026-11-11',
    accounts: [
      { id: 'a', name: 'A', siteUrl: 'https://agentrouter.org', status: 'idle', passwordLoginEnabled: true },
      { id: 'b', name: 'B', siteUrl: 'not-a-valid-url', status: 'idle' },
    ],
    labels: { running: '正在检查' },
    logs: [],
    busy: false,
    settings: { proxyMode: 'system', proxyServer: '', dailyEnabled: false, dailyTime: '09:00', startupEnabled: true },
  };
  onState(base);
  const firstRow = get('accountList').children[0];
  const createdBeforeUpdate = created.length;

  // Flipping global busy and updating message updates the row in place without replacing the row element.
  onState({
    ...base,
    busy: true,
    accounts: [{ ...base.accounts[0], busy: true, status: 'running', message: 'step 1' }, base.accounts[1]],
  });
  assert.equal(get('accountList').children[0], firstRow);
  const firstInfo = firstRow.children[1];
  const runningBadge = firstInfo.children[0].children.find((el) => el.className?.startsWith('badge '));
  assert.equal(runningBadge.className, 'badge running');
  assert.equal(runningBadge.title, undefined);
  assert.equal(firstInfo.children.some((child) => child.tagName === 'p'), false);
  const createdAfterStep1 = created.length;
  onState({
    ...base,
    busy: true,
    accounts: [{ ...base.accounts[0], busy: true, status: 'running', message: 'step 2' }, base.accounts[1]],
  });
  assert.equal(get('accountList').children[0], firstRow);
  assert.equal(runningBadge.title, undefined);
  assert.equal(firstInfo.children.some((child) => child.tagName === 'p'), false);
  assert.equal(created.length, createdAfterStep1);
  assert.equal(createdAfterStep1 - createdBeforeUpdate, 1); // only badge created once; no inline <p>

  // Edit dialog edits only remark (no password/clear controls) and logs omit redundant success text.
  assert.equal(ids.has('clearPassword'), false);
  assert.equal(ids.has('credentialFields'), false);
  assert.equal(html.includes('class="breadcrumb"'), false);
  assert.equal(html.includes('class="page-title"'), false);
  vm.runInNewContext('openDialog(' + JSON.stringify(base.accounts[0]) + ')', context);
  get('accountName').value = 'A-renamed';
  await get('accountForm').onsubmit({ preventDefault() {} });
  assert.equal(calls.at(-1).action, 'edit');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).value)), { id: 'a', name: 'A-renamed' });
  assert.equal(get('toast').textContent, '备注已保存');

  onState({
    ...base,
    labels: { running: '正在检查', already: '今日已签到', login: '需要登录' },
    logs: [
      { id: '1', accountId: 'a', name: 'A', at: '2026-11-11T01:00:00Z', status: 'already', message: '今日签到已确认。' },
      { id: '2', accountId: 'a', name: 'A', at: '2026-11-11T01:01:00Z', status: 'login', message: '需要重新登录。' },
    ],
  });
  const logRows = get('logsList').children;
  assert.equal(logRows.length, 2);
  assert.equal(logRows[0].children[1].children.length, 2); // log rows keep name + site tag + right-side status badge
  assert.equal(logRows[1].children[1].children.length, 2);
  assert.equal(logRows[0].attrs.title, undefined);
  assert.equal(logRows[1].attrs.title, undefined);

  // Double-clicking confirmRemove sends only one IPC request while in flight.
  firstRow.lastChild.children[4].listeners.get('click')();
  const r1 = get('confirmRemove').onclick();
  const r2 = get('confirmRemove').onclick();
  assert.equal(get('confirmRemove').disabled, true);
  assert.equal(calls.filter((c) => c.action === 'remove').length, 1);
  releaseRemove();
  await Promise.all([r1, r2]);
  assert.equal(get('confirmRemove').disabled, false);

  // Refreshing balances disables row actions, keeps totalBalance amount visible while showing batch progress on stopBatch, and sets aria-busy only on actively refreshing accounts; restoring a pendingAdd dialog after edit resets the dialog title.
  onState({
    ...base,
    busy: true,
    accounts: [
      { ...base.accounts[0], balance: 12.5 },
      { ...base.accounts[1], balance: 7.5 },
    ],
    refreshingBalances: { activeIds: ['a'], done: 0, total: 2 },
  });
  assert.equal(get('totalBalanceValue').textContent, '$20.00');
  assert.equal(get('totalBalance').attrs['aria-busy'], 'true');
  assert.equal(get('stopBatch').textContent, '停止刷新 (0/2)');
  const firstBalanceBtn = get('accountList').children[0].children[1].children[1].children[1];
  const secondBalanceBtn = get('accountList').children[1].children[1].children[1].children[1];
  assert.equal(firstBalanceBtn.attrs['aria-busy'], 'true');
  assert.equal(secondBalanceBtn.attrs['aria-busy'], 'false');
  onState({
    ...base,
    busy: true,
    accounts: [
      { ...base.accounts[0], balance: 15 },
      { ...base.accounts[1], balance: 7.5 },
    ],
    refreshingBalances: { activeIds: ['b'], done: 1, total: 2 },
  });
  assert.equal(get('totalBalanceValue').textContent, '$22.50');
  assert.equal(get('stopBatch').textContent, '停止刷新 (1/2)');
  assert.equal(firstBalanceBtn.attrs['aria-busy'], 'false');
  assert.equal(secondBalanceBtn.attrs['aria-busy'], 'true');
  const secondRowActions = get('accountList').children[1].lastChild.children;
  assert.equal(secondRowActions[0].disabled, true);
  assert.equal(secondRowActions[1].disabled, true);
  assert.equal(secondRowActions[2].disabled, true);
  assert.equal(secondRowActions[4].disabled, true);

  // Single-account balance refresh disables only the refreshing account; other rows stay clickable and totalBalance keeps showing the sum.
  onState({
    ...base,
    busy: true,
    accounts: [
      { ...base.accounts[0], busy: true, balance: 12.5 },
      { ...base.accounts[1], busy: false, balance: 7.5 },
    ],
    refreshingBalances: { accountId: 'a', single: true, singleIds: ['a'], activeIds: ['a'], done: 0, total: 1 },
  });
  assert.equal(firstBalanceBtn.disabled, true);
  assert.equal(firstBalanceBtn.attrs['aria-busy'], 'true');
  assert.equal(secondBalanceBtn.disabled, false);
  assert.equal(secondBalanceBtn.attrs['aria-busy'], 'false');
  assert.equal(secondRowActions[0].disabled, false);
  assert.equal(secondRowActions[1].disabled, false);
  assert.equal(secondRowActions[2].disabled, false);
  assert.equal(secondRowActions[4].disabled, false);
  assert.equal(get('totalBalanceValue').textContent, '$20.00');

  // Multiple queued single-account refreshes show spinners on both while keeping totalBalance formatted as currency.
  onState({
    ...base,
    busy: true,
    accounts: [
      { ...base.accounts[0], busy: true, balance: 12.5 },
      { ...base.accounts[1], busy: true, balance: 7.5 },
    ],
    refreshingBalances: { single: true, singleIds: ['a', 'b'], activeIds: ['a'], done: 0, total: 2 },
  });
  assert.equal(firstBalanceBtn.attrs['aria-busy'], 'true');
  assert.equal(secondBalanceBtn.attrs['aria-busy'], 'true');
  assert.equal(get('totalBalanceValue').textContent, '$20.00');

  vm.runInNewContext('openDialog(' + JSON.stringify(base.accounts[0]) + ')', context);
  assert.equal(get('accountTitle').textContent, '编辑账号');
  vm.runInNewContext('resetAccountDialog()', context);
  onState({
    ...base,
    adding: true,
    pendingAdd: { id: 'draft-restore', name: 'Draft', siteUrl: 'https://anyrouter.top', stage: 'login' },
  });
  assert.equal(get('accountDialog').open, true);
  assert.equal(get('accountTitle').textContent, '添加账号');
});

test('stopBatch does not pollute check-in logs with idle entries', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount],
    check: async () => {
      await barrier;
      return { self: { status: 200, body: '{}' }, close() {} };
    },
  });
  await h.call('check', { id: existingAccount.id });
  await h.drain();
  const writesBefore = h.writes.length;
  await h.call('stopBatch');
  release();
  await h.drain();
  assert.equal(h.saved.logs.length, 0);
  assert.equal((await h.view()).accounts[0].status, 'idle');
  assert.equal(h.writes.length - writesBefore, 2); // one StateStore.save (.bak + settings.json)
});

test('removing an account locks it against concurrent operations until deletion completes', async () => {
  let releaseRemove;
  const removeBarrier = new Promise((resolve) => {
    releaseRemove = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount],
    removeBarrier,
  });
  const removing = h.call('remove', { id: existingAccount.id });
  await h.drain();
  assert.equal((await h.view()).accounts[0].busy, true);
  assert.equal((await h.view()).busy, true);
  assert.equal((await h.call('check', { id: existingAccount.id })).ok, false);
  assert.equal((await h.call('open', { id: existingAccount.id })).ok, false);
  assert.equal((await h.call('remove', { id: existingAccount.id })).ok, false);
  releaseRemove();
  assert.equal((await removing).ok, true);
  assert.equal((await h.view()).accounts.length, 0);
});

test('active balanceRefresh blocks concurrent check/open and delays before-quit until settled', async () => {
  let releaseRead;
  const readBarrier = new Promise((resolve) => {
    releaseRead = resolve;
  });
  const h = await fixture({
    accounts: [existingAccount],
    api: async (a) => {
      await readBarrier;
      return { self: { status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: a.siteUserId, quota: 500000 } }) }, close() {} };
    },
  });
  const refreshing = h.call('refreshBalances');
  await h.drain();
  assert.equal((await h.call('check', { id: existingAccount.id })).ok, false);
  assert.equal((await h.call('open', { id: existingAccount.id })).ok, false);
  let prevented = false;
  h.appEvents.get('before-quit')({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  releaseRead();
  await refreshing;
  await h.drain();
  assert.equal((await h.view()).refreshingBalances, null);
});

test('ChromeProfiles.start fails fast on premature exit and ensure does not hand background runtime to foreground caller', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-start-'));
  try {
    const account = { id: existingAccount.id, siteUrl: 'https://anyrouter.top' };
    const exitProfiles = new ChromeProfiles(
      dataDir,
      () => ({ proxyMode: 'direct', proxyServer: '' }),
      'chrome.exe',
      () => ({
        on(event, fn) {
          if (event === 'exit') setTimeout(() => fn(0), 10);
        },
        unref() {},
        kill() {},
      }),
    );
    exitProfiles.current = async () => null;
    exitProfiles.readEndpoint = async () => {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    };
    const started = Date.now();
    await assert.rejects(() => exitProfiles.start(account), /Chrome 未能启动/);
    assert.ok(Date.now() - started < 1500);

    let releaseBg;
    const bgGate = new Promise((resolve) => {
      releaseBg = resolve;
    });
    const modes = [];
    const ensureProfiles = new ChromeProfiles(dataDir, () => ({ proxyMode: 'direct', proxyServer: '' }), 'chrome.exe');
    ensureProfiles.start = async (_acc, opts) => {
      modes.push(!!opts.background);
      if (opts.background) await bgGate;
      return { background: !!opts.background };
    };
    const bgPromise = ensureProfiles.ensure(account, { background: true });
    const fgPromise = ensureProfiles.ensure(account, { background: false });
    releaseBg();
    const [bgRuntime, fgRuntime] = await Promise.all([bgPromise, fgPromise]);
    assert.equal(bgRuntime.background, true);
    assert.equal(fgRuntime.background, false);
    assert.deepEqual(modes, [true, false]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('throwIfBlocked matches Chinese rate limits and 403 forbidden, and readProfileBalance distinguishes non-network errors', async () => {
  for (const [text, code] of [
    ['请求过于频繁，请稍后再试', 'RATE_LIMITED'],
    ['403 Forbidden', 'ACCESS_BLOCKED'],
  ]) {
    const conn = {
      evaluate: async (expr) =>
        vm.runInNewContext(expr, {
          location: { origin: 'https://anyrouter.top' },
          document: { body: { innerText: text } },
        }),
    };
    await assert.rejects(() => throwIfBlocked(conn, 'https://anyrouter.top'), { code });
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-bal-err-'));
  try {
    const profiles = new ChromeProfiles(dataDir, () => ({ proxyMode: 'direct', proxyServer: '' }), 'chrome.exe');
    profiles.hiddenPage = async () => ({
      connection: {
        onProtocolEvent: () => () => {},
        async call(method) {
          if (method === 'Network.enable') return {};
          throw Object.assign(new Error('Chrome 窗口已关闭。'), { code: 'CDP_CLOSED' });
        },
        async close() {},
      },
    });
    const outcome = await profiles.readProfileBalance({ id: existingAccount.id, siteUrl: 'https://anyrouter.top' });
    assert.deepEqual(outcome, { balance: null, status: 'error', connectionFailure: false });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CdpConnection dispatches protocol events with session filtering and close listeners from one parse', () => {
  const socket = new EventTarget();
  socket.send = () => {};
  socket.close = () => {};
  const conn = new CdpConnection(socket);
  const allEvents = [];
  const scopedEvents = [];
  let closedCount = 0;
  const offAll = conn.onEvent((method, params) => allEvents.push({ method, params }));
  const offScoped = conn.onEvent((method, params) => scopedEvents.push({ method, params }), { sessionId: 's1' });
  conn.onClose(() => closedCount++);

  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Network.a', params: { x: 1 }, sessionId: 's1' }) }));
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Network.b', params: { x: 2 }, sessionId: 's2' }) }));
  offAll();
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Network.c', params: { x: 3 }, sessionId: 's1' }) }));
  offScoped();
  socket.dispatchEvent(new Event('close'));

  assert.deepEqual(allEvents.map((e) => e.method), ['Network.a', 'Network.b']);
  assert.deepEqual(scopedEvents.map((e) => e.method), ['Network.a', 'Network.c']);
  assert.equal(closedCount, 1);
});

test('waitForProfileBalance returns empty after identityGraceMs when no balance is reported and propagates challenge status', async () => {
  let clock = 1000;
  const noBalanceConn = {
    evaluate: async () => ({ kind: 'identity', userId: 7, marker: '7:1', balance: null }),
  };
  const emptyResult = await waitForProfileBalance(noBalanceConn, 'https://anyrouter.top', {
    expectedUserId: 7,
    identityGraceMs: 500,
    timeout: 5000,
    pollMs: 250,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.deepEqual(emptyResult, { balance: null, status: 'empty' });

  const challengeConn = {
    evaluate: async () => ({ kind: 'challenge' }),
  };
  const challengeResult = await waitForProfileBalance(challengeConn, 'https://anyrouter.top', {
    expectedUserId: 7,
    timeout: 1000,
    sleep: async () => {},
  });
  assert.deepEqual(challengeResult, { balance: null, status: 'challenge' });
});

test('direct proxy mode is removed from UI/settings and legacy configs migrate cleanly to system', () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  assert.equal(html.includes('value="direct"'), false);
  assert.throws(() => normalizeSettings({ proxyMode: 'direct', proxyServer: '', dailyTime: '19:00' }));

  const defaults = {
    version: 2,
    settings: {
      proxyMode: 'system',
      proxyServer: 'http://127.0.0.1:7897',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
    },
    accounts: [],
    logs: [],
    siteProtection: {},
  };
  const recovered = recoverState({ ...defaults, settings: { ...defaults.settings, proxyMode: 'direct' } }, defaults);
  assert.equal(recovered.state.settings.proxyMode, 'system');
  assert.deepEqual(recovered.warnings, []);
});

test('refreshBalances exposes activeIds only for the currently fetching account in sequence', async () => {
  const second = { ...existingAccount, id: '22222222-2222-2222-2222-222222222222', name: 'second', siteUserId: 10 };
  const gates = new Map();
  const h = await fixture({
    accounts: [existingAccount, second],
    api: async (a) => {
      await new Promise((resolve) => gates.set(a.id, resolve));
      return {
        self: {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { id: a.siteUserId, quota: 500000 } }),
        },
        close() {},
      };
    },
  });
  const pending = h.call('refreshBalances');
  await h.drain();
  assert.deepEqual((await h.view()).refreshingBalances.activeIds, [existingAccount.id]);
  gates.get(existingAccount.id)();
  await h.drain();
  assert.deepEqual((await h.view()).refreshingBalances.activeIds, [second.id]);
  gates.get(second.id)();
  await pending;
  assert.equal((await h.view()).refreshingBalances, null);
});

test('autoReloginFlow skips pre-logout /api/user/self when localStorage matches and login method is ready, and falls back otherwise', async () => {
  const { autoReloginFlow } = require('../app/chrome-relogin.cjs');
  const account = {
    id: existingAccount.id,
    siteUrl: 'https://agentrouter.org',
    siteUserId: 7,
    username: 'fixture',
    loginProvider: 'github',
  };
  const runCase = async ({ storedUser, credentials = null }) => {
    const endpoints = [];
    const sleeps = [];
    const connection = {
      async call() {
        return {};
      },
      async evaluate(expression) {
        if (expression.includes('ACCESS_BLOCKED')) return null;
        if (expression.includes("localStorage.setItem('status'")) {
          return JSON.stringify({ github_oauth: true, github_client_id: 'cid', turnstile_check: false });
        }
        if (expression.includes('/api/user/self')) {
          endpoints.push('/api/user/self');
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, data: { id: storedUser?.id || 7, username: 'fixture', github_id: '1' } }),
          };
        }
        if (expression.includes('/api/user/logout')) {
          endpoints.push('/api/user/logout');
          return { status: 200, contentType: 'application/json', body: '{"success":true}' };
        }
        if (expression.includes('/api/user/login?turnstile=')) {
          endpoints.push('/api/user/login');
          return { status: 200, contentType: 'application/json', body: '{"success":true,"data":{"id":7}}' };
        }
        if (expression.includes('/api/oauth/state')) {
          endpoints.push('/api/oauth/state');
          return { status: 200, contentType: 'application/json', body: '{"success":true,"data":"st"}' };
        }
        if (expression.includes("localStorage.getItem('user')")) return storedUser;
        if (expression.includes("localStorage.removeItem('user')")) return true;
        if (expression.includes("localStorage.setItem('user'")) return true;
        if (expression === 'performance.timeOrigin') return 100;
        if (expression.includes('oauth_mode')) return true;
        if (expression.includes('const text=')) {
          return { origin: account.siteUrl, path: '/console', ready: true, documentTime: 200 };
        }
        return null;
      },
      close() {},
    };
    const profiles = { hiddenPage: async () => ({ connection }) };
    const result = await autoReloginFlow(profiles, account, {
      credentials,
      random: () => 0.5,
      sleep: async (ms) => sleeps.push(ms),
    });
    await result.close?.();
    return { result, endpoints, sleeps };
  };

  // Matching localStorage.user + known credentials skips pre-logout /api/user/self and its extra pace sleep.
  const fastPassword = await runCase({
    storedUser: { id: 7, github_id: '1' },
    credentials: { username: 'fixture', password: 'pw' },
  });
  assert.equal(fastPassword.result.autoRelogin, true);
  assert.deepEqual(fastPassword.endpoints, ['/api/user/logout', '/api/user/login', '/api/user/self']);
  assert.deepEqual(fastPassword.sleeps, [700, 700, 700]);

  // Matching localStorage.user + enabled OAuth provider skips pre-logout /api/user/self as well.
  const fastOAuth = await runCase({ storedUser: { id: 7, github_id: '1' } });
  assert.equal(fastOAuth.result.autoRelogin, true);
  assert.deepEqual(fastOAuth.endpoints, ['/api/user/logout', '/api/oauth/state', '/api/user/self']);
  assert.deepEqual(fastOAuth.sleeps, [700, 700, 700]);

  // Missing localStorage.user falls back to calling pre-logout /api/user/self.
  const fallbackMissing = await runCase({ storedUser: null, credentials: { username: 'fixture', password: 'pw' } });
  assert.equal(fallbackMissing.result.autoRelogin, true);
  assert.deepEqual(fallbackMissing.endpoints, ['/api/user/self', '/api/user/logout', '/api/user/login', '/api/user/self']);

  // Mismatched localStorage.user checks /api/user/self and aborts without logging out.
  const fallbackMismatch = await runCase({
    storedUser: { id: 99, github_id: '1' },
    credentials: { username: 'fixture', password: 'pw' },
  });
  assert.equal(fallbackMismatch.result.result.identityMismatch, true);
  assert.deepEqual(fallbackMismatch.endpoints, ['/api/user/self']);
});

test('CheckinService passes verified self response to api.import during capture after autoRelogin', async () => {
  const { CheckinService } = require('../app/checkin.cjs');
  const account = {
    id: existingAccount.id,
    siteUrl: 'https://agentrouter.org',
    siteUserId: 7,
    checkinMode: 'relogin',
  };
  const now = new Date('2026-11-12T04:00:00Z');
  const verifiedSelf = {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: { id: 7, username: 'fixture', quota: 500000 } }),
  };
  const reward = (found) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      data: {
        total: found ? 1 : 0,
        items: found
          ? [{ user_id: 7, type: 4, created_at: now.getTime() / 1000, content: '每日签到成功，增加额度 $1' }]
          : [],
      },
    }),
  });
  let importedSelf = 'unset';
  const api = {
    check: async () => ({ self: verifiedSelf, loginReward: async () => reward(false), close() {} }),
    invalidate() {},
    import: async (_account, _snapshot, selfResponse) => {
      importedSelf = selfResponse;
      return true;
    },
  };
  const chrome = {
    autoRelogin: async () => ({
      self: verifiedSelf,
      autoRelogin: true,
      loginReward: async () => reward(true),
      close() {},
    }),
    exportSession: async () => ({ cookies: [{}], userAgent: 'fixture' }),
  };
  const outcome = await new CheckinService(api, chrome, { now: () => now }).run(account);
  assert.equal(outcome.result.status, 'already');
  assert.deepEqual(importedSelf, verifiedSelf);
});

test('ApiSessions skips redundant DPAPI encryption and disk writes when cookies and identity are unchanged', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-persist-dedup-'));
  try {
    let encrypts = 0;
    const encryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value) => {
        encrypts++;
        return Buffer.from(value);
      },
      decryptString: (value) => value.toString('utf8'),
    };
    const stored = [];
    const fakeSession = {
      cookies: {
        set: async (c) => {
          const i = stored.findIndex((item) => item.name === c.name && item.path === c.path);
          if (i >= 0) stored.splice(i, 1);
          stored.push({ ...c, domain: c.domain || new URL(c.url).hostname });
        },
        get: async () => stored,
        flushStore: async () => {},
      },
      clearStorageData: async () => {
        stored.length = 0;
      },
      setProxy: async () => {},
      closeAllConnections: async () => {},
      setUserAgent() {},
      fetch: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ success: true, data: { id: 9, username: 'u' } }),
      }),
    };
    const api = new ApiSessions(dataDir, () => ({ proxyMode: 'system' }), () => fakeSession, encryption);
    const verifiedSelf = {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { id: 9, username: 'u' } }),
    };
    await api.import(
      existingAccount,
      {
        userAgent: 'Chrome/135.0.0.0',
        siteUrl: existingAccount.siteUrl,
        cookies: [{ name: 'session', value: 'v1', domain: 'compatible.test', path: '/', session: true }],
      },
      verifiedSelf,
    );
    assert.equal(encrypts, 1);

    // Unchanged cookies during API calls must not re-encrypt or rewrite metadata.
    const check = await api.check(existingAccount);
    await check.submit(existingAccount.siteUserId);
    assert.equal(encrypts, 1);

    // A rotated cookie value triggers persistence again.
    stored[0].value = 'v2';
    await check.submit(existingAccount.siteUserId);
    assert.equal(encrypts, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('StateStore skips redundant saves for identical state while still writing on first save', () => {
  const { StateStore } = require('../app/state-store.cjs');
  const files = new Map();
  let writes = 0;
  const fakeFs = {
    existsSync: (f) => files.has(f),
    readFileSync: (f) => files.get(f),
    writeFileSync: (f, v) => {
      writes++;
      files.set(f, v);
    },
    renameSync: (from, to) => {
      files.set(to, files.get(from));
      files.delete(from);
    },
    rmSync: (f) => files.delete(f),
    copyFileSync: (from, to) => files.set(to, files.get(from)),
  };
  const defaults = { version: 2, settings: { proxyMode: 'system', proxyServer: '', dailyTime: '19:00', dailyEnabled: false, startupEnabled: true, notificationsEnabled: true }, accounts: [], logs: [], siteProtection: {} };
  files.set('settings.json', JSON.stringify(defaults));
  const store = new StateStore('settings.json', defaults, fakeFs);
  const { state } = store.load();
  store.save(state);
  assert.equal(writes, 2); // first save writes .bak + settings.json
  store.save(state);
  assert.equal(writes, 2); // identical state skips disk I/O
  state.settings.dailyEnabled = true;
  store.save(state);
  assert.equal(writes, 4);
});

test('CheckinService.capture reuses live check.exportSession before falling back to chrome.exportSession', async () => {
  const { CheckinService } = require('../app/checkin.cjs');
  let liveExports = 0;
  let fallbackExports = 0;
  let importedSnapshot = null;
  const api = {
    import: async (_a, snapshot) => {
      importedSnapshot = snapshot;
      return true;
    },
  };
  const chrome = {
    exportSession: async () => {
      fallbackExports++;
      return { cookies: [{ name: 'fallback' }], userAgent: 'fallback' };
    },
  };
  const service = new CheckinService(api, chrome);
  await service.capture(existingAccount, false, undefined, null, {
    exportSession: async () => {
      liveExports++;
      return { cookies: [{ name: 'live' }], userAgent: 'live' };
    },
  });
  assert.equal(liveExports, 1);
  assert.equal(fallbackExports, 0);
  assert.equal(importedSnapshot.userAgent, 'live');

  await service.capture(existingAccount, false, undefined, null, {
    exportSession: async () => {
      throw new Error('live export unavailable');
    },
  });
  assert.equal(fallbackExports, 1);
  assert.equal(importedSnapshot.userAgent, 'fallback');
});

test('ChromeRuntime deduplicates connection.json writes and supports non-blocking asyncPrune with waitForMaintenance', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-runtime-opt-'));
  try {
    const account = { id: existingAccount.id, siteUrl: 'https://anyrouter.top' };
    const profileDir = path.join(dataDir, 'chrome-profiles', account.id);
    fs.mkdirSync(profileDir, { recursive: true });
    let open = true;
    const profiles = new ChromeProfiles(
      dataDir,
      () => ({ proxyMode: 'system', proxyServer: '' }),
      'chrome.exe',
      undefined,
      async () => ({
        call: async (method) => {
          if (method === 'Browser.close') open = false;
          return {};
        },
        close() {},
      }),
    );
    const runtime = {
      port: 9556,
      browserPath: '/devtools/browser/1',
      browserUrl: 'ws://127.0.0.1:9556/devtools/browser/1',
      proxyKey: '["system",""]',
      targetId: 'tab-1',
      background: true,
      siteUrl: account.siteUrl,
    };
    profiles.save(account.id, runtime);
    const connFile = path.join(profileDir, 'connection.json');
    const firstMtime = fs.statSync(connFile).mtimeMs;
    fs.utimesSync(connFile, new Date(firstMtime - 5000), new Date(firstMtime - 5000));
    const backdated = fs.statSync(connFile).mtimeMs;
    profiles.save(account.id, runtime);
    assert.equal(fs.statSync(connFile).mtimeMs, backdated, 'identical connection.json must not rewrite');

    let releasePrune;
    const pruneGate = new Promise((resolve) => {
      releasePrune = resolve;
    });
    let pruneCompleted = false;
    profiles.current = async () => (open ? runtime : null);
    profiles.pruneCache = async () => {
      await pruneGate;
      pruneCompleted = true;
      return { removed: 1, skipped: 0 };
    };
    await profiles.closeBackground(account, { asyncPrune: true, runtime });
    assert.equal(pruneCompleted, false, 'asyncPrune returns without blocking queue');
    const maint = profiles.waitForMaintenance();
    releasePrune();
    await maint;
    assert.equal(pruneCompleted, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('SerialQueue prewarms during cooldown and aborts + discards prewarm when cancelled', async () => {
  const { SerialQueue } = require('../app/core.cjs');
  const queue = new SerialQueue({ minIntervalMs: 80, intervalFrom: 'finish' });
  let prewarmed = 0;
  let prewarmAborted = false;
  let discarded = 0;

  await queue.run('first', async () => 'done', { group: 'site-a' });

  const second = queue.run('second', async () => 'ran', {
    group: 'site-a',
    prewarmLeadMs: 70,
    prepare: (signal) => {
      prewarmed++;
      signal.addEventListener('abort', () => {
        prewarmAborted = true;
      });
    },
    onPrewarmDiscard: () => {
      discarded++;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(prewarmed, 1);
  assert.equal(queue.cancel('second'), true);
  const res = await second;
  assert.deepEqual(res, { cancelled: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prewarmAborted, true);
  assert.equal(discarded, 1);

  let ran = false;
  const third = queue.run(
    'third',
    async () => {
      ran = true;
      return 'ok';
    },
    {
      group: 'site-a',
      prewarmLeadMs: 70,
      prepare: () => {
        prewarmed++;
      },
    },
  );
  assert.equal(await third, 'ok');
  assert.equal(ran, true);
  assert.equal(prewarmed, 2);
});

test('watchProfileToday notifies onActivity when POST /api/user/checkin or GET /api/user/self finishes and runProfileCheck skips fixed 300ms sleep', async () => {
  const { watchProfileToday } = require('../app/profile-status.cjs');
  const { runProfileCheck } = require('../app/anyrouter-profile.cjs');
  const origin = 'https://anyrouter.top';
  let listener;
  let activities = 0;
  const observer = await watchProfileToday(
    {
      onProtocolEvent(fn) {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      async call(method) {
        if (method === 'Network.enable') return {};
        return { body: JSON.stringify({ success: true, data: { id: 7, quota: 500000 } }) };
      },
    },
    origin,
    7,
    { onActivity: () => activities++ },
  );
  await listener('Network.requestWillBeSent', {
    requestId: 'post-1',
    documentURL: `${origin}/profile`,
    type: 'Fetch',
    request: { method: 'POST', url: `${origin}/api/user/checkin`, headers: {} },
  });
  await listener('Network.loadingFinished', { requestId: 'post-1' });
  assert.equal(activities, 1);
  observer.close();

  const sleeps = [];
  let clicked = false;
  const conn = {
    async call() {
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('requestAnimationFrame')) return true;
      if (expr.endsWith('"click")')) {
        clicked = true;
        return { kind: 'clicked', userId: 7, balance: 100, notice: '' };
      }
      if (expr.endsWith('"inspect")')) {
        return { kind: clicked ? 'already' : 'ready', userId: 7, balance: 100, notice: '' };
      }
      if (expr.includes('"/api/user/self"'))
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: 7, quota: 62500000 } }) };
      if (expr.includes('quota_per_unit')) return 500000;
      return null;
    },
  };
  const result = await runProfileCheck(conn, origin, { id: existingAccount.id, siteUserId: 7 }, {
    sleep: async (ms) => sleeps.push(ms),
    readBalance: () => ({ balance: 100, fresh: false }),
  });
  assert.equal(result.status, 'success');
  assert.equal(result.balance, 125);
  assert.equal(sleeps.includes(300), false, 'must not incur fixed 300ms delay before direct /api/user/self fetch');
});

test('AgentRouter API-only balance refresh uses light 3-second pacing instead of full 8-second relogin cooldown', async () => {
  const first = { ...existingAccount, siteUrl: 'https://agentrouter.org', checkinMode: 'relogin' };
  const second = { ...first, id: '22222222-2222-2222-2222-222222222222', siteUserId: 10 };
  const h = await fixture({
    accounts: [first, second],
    api: async (a) => ({
      self: {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { id: a.siteUserId, quota: a.siteUserId * 500000 } }),
      },
      close() {},
    }),
  });
  const res = await h.call('refreshBalances');
  assert.equal(res.ok, true);
  assert.equal(res.data.updated, 2);
  assert.deepEqual(h.waits, [2500]);
});

test('SerialQueue prewarmNext prewarms only the next queued account on start-paced lanes even when wait <= 0', async () => {
  const { SerialQueue } = require('../app/core.cjs');
  let clock = 0;
  const queue = new SerialQueue({
    minIntervalMs: 3000,
    intervalFrom: 'start',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const prewarmed = [];
  const discarded = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const t1 = queue.run(
    'a1',
    async ({ prewarmNext }) => {
      clock += 3500; // exceeds 3000ms start interval so a2 has wait <= 0
      prewarmNext();
      prewarmNext(); // idempotent: must not double-prewarm or prewarm a3
      await firstGate;
      return 'done-1';
    },
    { group: 'https://anyrouter.top' },
  );
  const t2 = queue.run('a2', async () => 'done-2', {
    group: 'https://anyrouter.top',
    prepare: () => prewarmed.push('a2'),
    onPrewarmDiscard: () => discarded.push('a2'),
  });
  const t3 = queue.run('a3', async () => 'done-3', {
    group: 'https://anyrouter.top',
    prepare: () => prewarmed.push('a3'),
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(prewarmed, ['a2']);
  assert.equal(queue.cancel('a2'), true);
  releaseFirst();
  assert.equal(await t1, 'done-1');
  assert.deepEqual(await t2, { cancelled: true });
  assert.equal(await t3, 'done-3');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(discarded, ['a2']);
});

test('ChromeRuntime asyncClose returns immediately after Browser.close while start and waitForMaintenance await full exit and prune', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-async-close-'));
  try {
    const account = { id: existingAccount.id, siteUrl: 'https://anyrouter.top' };
    const profileDir = path.join(dataDir, 'chrome-profiles', account.id);
    fs.mkdirSync(profileDir, { recursive: true });
    let browserCloseSent = 0;
    let portOpen = true;
    let pruned = false;
    const runtime = {
      port: 9558,
      browserPath: '/devtools/browser/async',
      browserUrl: 'ws://127.0.0.1:9558/devtools/browser/async',
      proxyKey: '["system",""]',
      background: true,
      siteUrl: account.siteUrl,
    };
    const profiles = new ChromeProfiles(
      dataDir,
      () => ({ proxyMode: 'system', proxyServer: '' }),
      'chrome.exe',
      undefined,
      async () => ({
        call: async (method) => {
          if (method === 'Browser.close') browserCloseSent++;
          return {};
        },
        close() {},
      }),
    );
    profiles.runtimes.set(account.id, runtime);
    profiles.readEndpoint = async () => {
      if (portOpen) return { webSocketDebuggerUrl: runtime.browserUrl };
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    };
    profiles.pruneCache = async () => {
      pruned = true;
      return { removed: 1, skipped: 0 };
    };

    // asyncClose returns right after sending Browser.close without waiting for port release.
    await profiles.closeBackground(account, { asyncClose: true, asyncPrune: true, runtime });
    assert.equal(browserCloseSent, 1);
    assert.equal(profiles.closing.has(account.id), true);
    assert.equal(await profiles.current(account.id), null);
    assert.equal(pruned, false);

    // Once the Chrome port closes, waitForMaintenance resolves after exit + prune complete.
    portOpen = false;
    await profiles.waitForMaintenance();
    assert.equal(profiles.closing.size, 0);
    assert.equal(profiles.pruning.size, 0);
    assert.equal(pruned, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('autoReloginFlow applies step delay jitter and paces only the first loginReward read after self', async () => {
  const { autoReloginFlow } = require('../app/chrome-relogin.cjs');
  const { CheckinService } = require('../app/checkin.cjs');
  const account = {
    id: existingAccount.id,
    siteUrl: 'https://agentrouter.org',
    siteUserId: 7,
    username: 'fixture',
    checkinMode: 'relogin',
  };
  const now = new Date('2026-12-20T07:05:00Z');
  const runWithRandom = async (randomVal, { cancelOnRewardPace = false } = {}) => {
    const sleeps = [];
    const endpoints = [];
    let rewardReads = 0;
    let closed = 0;
    let active = true;
    const connection = {
      async call() {
        return {};
      },
      async evaluate(expression) {
        if (expression.includes('ACCESS_BLOCKED')) return null;
        if (expression.includes("localStorage.setItem('status'")) {
          return JSON.stringify({ turnstile_check: false, quota_per_unit: 500000 });
        }
        if (expression.includes('/api/user/logout')) {
          endpoints.push('/api/user/logout');
          return { status: 200, contentType: 'application/json', body: '{"success":true}' };
        }
        if (expression.includes('/api/user/login?turnstile=')) {
          endpoints.push('/api/user/login');
          return { status: 200, contentType: 'application/json', body: '{"success":true,"data":{"id":7}}' };
        }
        if (expression.includes('/api/user/self')) {
          endpoints.push('/api/user/self');
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, data: { id: 7, username: 'fixture', quota: 500000 } }),
          };
        }
        if (expression.includes('/api/log/self')) {
          endpoints.push('/api/log/self');
          rewardReads++;
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              success: true,
              data: {
                total: rewardReads >= 2 ? 1 : 0,
                items:
                  rewardReads >= 2
                    ? [{ user_id: 7, type: 4, created_at: now.getTime() / 1000, content: '每日签到成功，增加额度 $1' }]
                    : [],
              },
            }),
          };
        }
        if (expression.includes("localStorage.getItem('user')")) return { id: 7 };
        if (expression.includes("localStorage.removeItem('user')")) return true;
        if (expression.includes("localStorage.setItem('user'")) return true;
        return null;
      },
      close() {
        closed++;
      },
    };
    const attempt = await autoReloginFlow(
      { hiddenPage: async () => ({ connection }) },
      account,
      {
        credentials: { username: 'fixture', password: 'pw' },
        canContinue: () => active,
        random: () => randomVal,
        sleep: async (ms) => {
          sleeps.push(ms);
          if (cancelOnRewardPace && sleeps.length === 4) active = false;
        },
      },
    );
    const service = new CheckinService({}, {}, { now: () => now, sleep: async () => {} });
    const evaluated = await service.evaluate(account, attempt, () => active, null, () => {}, () => {}, {
      afterRelogin: true,
    });
    return { sleeps, endpoints, evaluated, closed };
  };

  // Jitter bounds: 700 * (1 - 0.25) = 525, 700 * (1 + 0.25) = 875.
  // First loginReward gets one pace(), second retry does NOT add another pace().
  const minRun = await runWithRandom(0);
  assert.equal(minRun.evaluated.status, 'already');
  assert.deepEqual(minRun.sleeps, [525, 525, 525, 525]);
  assert.equal(minRun.closed, 1);

  const maxRun = await runWithRandom(1);
  assert.equal(maxRun.evaluated.status, 'already');
  assert.deepEqual(maxRun.sleeps, [875, 875, 875, 875]);
  assert.equal(maxRun.closed, 1);

  // Cancellation during the first loginReward pace returns null and closes cleanly without calling /api/log/self.
  const cancelled = await runWithRandom(0.5, { cancelOnRewardPace: true });
  assert.equal(cancelled.evaluated, null);
  assert.equal(cancelled.endpoints.includes('/api/log/self'), false);
  assert.equal(cancelled.closed, 1);
});

test('AgentRouter chrome.check hands off its live hidden page to autoRelogin without restarting Chrome and closes on early failure', async () => {
  const { CheckinService } = require('../app/checkin.cjs');
  const { autoReloginFlow } = require('../app/chrome-relogin.cjs');
  const account = {
    id: existingAccount.id,
    siteUrl: 'https://agentrouter.org',
    siteUserId: 7,
    username: 'fixture',
    checkinMode: 'relogin',
  };
  const now = new Date('2026-12-20T07:05:00Z');
  const rewardEntry = { user_id: 7, type: 4, created_at: now.getTime() / 1000, content: '每日签到成功，增加额度 $1' };
  const challengeHtml = { status: 200, contentType: 'text/html', body: '<html><script>AliyunCaptcha</script></html>' };

  const runScenario = async ({ initialSelfStatus, credentialError = false }) => {
    let hiddenPagesCreated = 0;
    let navigations = 0;
    let closes = 0;
    let loggedIn = initialSelfStatus === 'authenticated';
    const endpoints = [];
    const connection = {
      async call(method, params) {
        if (method === 'Page.navigate') {
          navigations++;
          assert.equal(params.url, 'https://agentrouter.org/api/status');
        }
        if (method === 'Network.getCookies') return { cookies: [{ name: 'session', value: 'ok', domain: 'agentrouter.org', path: '/', session: true }] };
        if (method === 'Browser.getVersion') return { userAgent: 'Chrome/135.0.0.0' };
        return {};
      },
      async evaluate(expression) {
        if (expression.includes('ACCESS_BLOCKED')) return null;
        if (expression.includes('origin:location.origin')) {
          return { origin: 'https://agentrouter.org', url: 'https://agentrouter.org/api/status', ready: 'complete' };
        }
        if (expression.includes("localStorage.setItem('status'")) {
          return JSON.stringify({ turnstile_check: false, quota_per_unit: 500000 });
        }
        if (expression.includes('quota_per_unit')) return 500000;
        if (expression.includes('/api/user/self')) {
          endpoints.push('/api/user/self');
          return loggedIn
            ? {
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ success: true, data: { id: 7, username: 'fixture', quota: 500000 } }),
              }
            : { status: 401, contentType: 'application/json', body: '{"success":false,"message":"未登录"}' };
        }
        if (expression.includes('/api/user/logout')) {
          endpoints.push('/api/user/logout');
          loggedIn = false;
          return { status: 200, contentType: 'application/json', body: '{"success":true}' };
        }
        if (expression.includes('/api/user/login?turnstile=')) {
          endpoints.push('/api/user/login');
          loggedIn = true;
          return { status: 200, contentType: 'application/json', body: '{"success":true,"data":{"id":7}}' };
        }
        if (expression.includes('/api/log/self')) {
          endpoints.push('/api/log/self');
          const afterLogin = endpoints.includes('/api/user/login');
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ success: true, data: { total: afterLogin ? 1 : 0, items: afterLogin ? [rewardEntry] : [] } }),
          };
        }
        if (expression.includes("localStorage.getItem('user')")) return null;
        if (expression.includes("localStorage.removeItem('user')")) return true;
        if (expression.includes("localStorage.setItem('user'")) return true;
        return null;
      },
      close() {
        closes++;
      },
    };
    const profiles = new ChromeProfiles(fs.mkdtempSync(path.join(os.tmpdir(), 'reuse-page-')), () => ({ proxyMode: 'system' }), 'chrome.exe');
    profiles.hiddenPage = async () => {
      hiddenPagesCreated++;
      return { connection };
    };
    profiles.autoRelogin = (acc, opts) =>
      autoReloginFlow(profiles, acc, { ...opts, stepDelayMs: 0 });
    const api = {
      check: async () => ({ self: challengeHtml, loginReward: async () => challengeHtml, close() {} }),
      invalidate() {},
      import: async () => true,
    };
    const service = new CheckinService(api, profiles, {
      now: () => now,
      getCredentials: () => {
        if (credentialError) throw new Error('DPAPI locked');
        return { username: 'fixture', password: 'pw' };
      },
    });
    const outcome = await service.run(account);
    fs.rmSync(path.dirname(profiles.root), { recursive: true, force: true });
    return { outcome, hiddenPagesCreated, navigations, closes, endpoints };
  };

  // Pending reward on chrome.check hands off the same hiddenPage: 1 hiddenPage, 1 /api/status navigation, no redundant pre-logout /self.
  const fromPending = await runScenario({ initialSelfStatus: 'authenticated' });
  assert.equal(fromPending.outcome.result.status, 'already');
  assert.equal(fromPending.hiddenPagesCreated, 1);
  assert.equal(fromPending.navigations, 1);
  assert.equal(fromPending.closes, 1);
  assert.deepEqual(fromPending.endpoints, ['/api/user/self', '/api/log/self', '/api/user/logout', '/api/user/login', '/api/user/self', '/api/log/self']);

  // Expired login on chrome.check hands off the same hiddenPage and skips both pre-logout /self and /logout.
  const fromLogin = await runScenario({ initialSelfStatus: 'login' });
  assert.equal(fromLogin.outcome.result.status, 'already');
  assert.equal(fromLogin.hiddenPagesCreated, 1);
  assert.equal(fromLogin.navigations, 1);
  assert.equal(fromLogin.closes, 1);
  assert.deepEqual(fromLogin.endpoints, ['/api/user/self', '/api/user/login', '/api/user/self', '/api/log/self']);

  // If reading credentials fails before autoRelogin runs, the handed-off page is still closed cleanly.
  const onCredError = await runScenario({ initialSelfStatus: 'authenticated', credentialError: true });
  assert.equal(onCredError.outcome.result.status, 'login');
  assert.equal(onCredError.hiddenPagesCreated, 1);
  assert.equal(onCredError.closes, 1);
});

test('balance refresh propagates rateLimited, blocked and challenge signals into siteProtection and sitePacing', async () => {
  const first = { ...existingAccount, siteUrl: 'https://agentrouter.org', checkinMode: 'relogin' };
  const second = { ...first, id: '22222222-2222-2222-2222-222222222222', siteUserId: 10 };

  // Challenge during balance refresh records pacing risk signal and skips remaining accounts on that site.
  let challengeReads = 0;
  const hChallenge = await fixture({
    accounts: [first, second],
    api: async () => {
      challengeReads++;
      return {
        self: { status: 200, contentType: 'text/html', body: '<html><script>AliyunCaptcha</script></html>' },
        close() {},
      };
    },
  });
  const challengeRes = await hChallenge.call('refreshBalances');
  assert.equal(challengeRes.ok, true);
  assert.equal(challengeRes.data.updated, 0);
  assert.equal(challengeReads, 1);
  assert.equal(hChallenge.saved.sitePacing['https://agentrouter.org']?.offsetMs, 3500);

  // Rate limit during single balance refresh pauses the site and raises pacing offset.
  const hRateLimit = await fixture({
    accounts: [first, second],
    api: async () => ({
      self: { status: 429, contentType: 'text/plain', retryAfter: '120', body: 'Too Many Requests' },
      close() {},
    }),
  });
  const rlRes = await hRateLimit.call('refreshBalance', { id: first.id });
  assert.equal(rlRes.ok, true);
  assert.equal(rlRes.data.updated, 0);
  assert.ok(hRateLimit.saved.siteProtection['https://agentrouter.org']?.cooldownUntil > hRateLimit.clock.now);
  assert.equal(hRateLimit.saved.sitePacing['https://agentrouter.org']?.offsetMs, 3500);
  assert.equal((await hRateLimit.view()).accounts[0].coolingDown, true);
});

test('resumeOAuth polls at 150ms intervals and skips challenge/password DOM queries while loading', async () => {
  const { resumeOAuth } = require('../app/oauth-login.cjs');
  const account = { id: existingAccount.id, siteUrl: 'https://agentrouter.org', siteUserId: 7 };
  const sleeps = [];
  let inspectExpr = '';
  let polls = 0;
  const conn = {
    async call() {
      return {};
    },
    async evaluate(expr) {
      if (expr.includes('/api/oauth/state')) {
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: 'st' }) };
      }
      if (expr === 'performance.timeOrigin') return 100;
      if (expr.includes('oauth_mode')) return true;
      if (expr.includes('const text=')) {
        inspectExpr = expr;
        polls++;
        if (polls === 1) {
          return { origin: 'https://github.com', path: '/login/oauth/authorize', ready: false, documentTime: 200 };
        }
        return { origin: account.siteUrl, path: '/console', ready: true, documentTime: 300 };
      }
      return null;
    },
  };
  const outcome = await resumeOAuth(conn, account, 'github', { github_oauth: true, github_client_id: 'cid' }, {
    sleep: async (ms) => sleeps.push(ms),
  });
  assert.equal(outcome.status, 'authenticated');
  assert.deepEqual(sleeps, [150]);

  // Verify the actual inspect expression does not call querySelector when document.readyState !== 'complete'.
  let queries = 0;
  const loadingState = vm.runInNewContext(inspectExpr, {
    location: { origin: 'https://github.com', pathname: '/login/oauth/authorize' },
    performance: { timeOrigin: 200 },
    document: {
      readyState: 'loading',
      body: { innerText: 'Loading...' },
      querySelector: () => {
        queries++;
        return null;
      },
    },
  });
  assert.equal(loadingState.ready, false);
  assert.equal(loadingState.challenge, false);
  assert.equal(loadingState.password, false);
  assert.equal(queries, 0);
});

test('applyJitter handles zero ratio, floor clamping, and non-finite random values', () => {
  const { applyJitter } = require('../app/network.cjs');
  assert.equal(applyJitter(100, 0, { floor: 250, random: () => 0 }), 100);
  assert.equal(applyJitter(300, 0.5, { floor: 250, random: () => 0 }), 250);
  assert.equal(applyJitter(1000, 0.2, { random: () => 1 }), 1200);
  assert.equal(applyJitter(1000, 0.2, { random: () => Number.NaN }), 1000);
});

test('ChromeRuntime.current returns null when connection.json contains null', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-null-runtime-'));
  try {
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'system' }), 'chrome.exe');
    const dir = path.join(root, 'chrome-profiles', existingAccount.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'connection.json'), 'null', 'utf8');
    assert.equal(await profiles.current(existingAccount.id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LoginCredentials presence cache keys by account id without leaking stale siteUserId entries', () => {
  const { LoginCredentials } = require('../app/login-credentials.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-cred-cache-'));
  try {
    const encryption = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const creds = new LoginCredentials(root, encryption);
    const account = { id: existingAccount.id, siteUrl: 'https://agentrouter.org' };
    assert.equal(creds.has(account), false);
    assert.equal(creds.presence.size, 1);
    account.siteUserId = 42;
    creds.save(account, { username: 'alice', password: 'secret' });
    assert.equal(creds.has(account), true);
    assert.equal(creds.presence.size, 1);
    creds.remove(account);
    assert.equal(creds.presence.size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renderer applyTheme resolves system dark preference via matchMedia and tracks changes', () => {
  const listeners = new Set();
  const mediaQuery = {
    matches: true,
    addEventListener(type, fn) {
      if (type === 'change') listeners.add(fn);
    },
  };
  const dataset = {};
  const themeButtons = ['system', 'light', 'dark'].map((value) => {
    const attrs = new Map();
    const classes = new Set();
    return {
      dataset: { themeValue: value },
      classList: {
        toggle(name, on) {
          if (on) classes.add(name);
          else classes.delete(name);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      addEventListener() {},
      attrs,
      classes,
    };
  });
  const stubEl = () => ({
    value: '',
    checked: false,
    disabled: false,
    open: false,
    textContent: '',
    children: [],
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    append() {},
    replaceChildren() {},
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    focus() {},
  });
  const elements = new Map();
  const getById = (id) => {
    if (!elements.has(id)) elements.set(id, stubEl());
    return elements.get(id);
  };
  const context = {
    document: {
      documentElement: { dataset },
      getElementById: getById,
      querySelectorAll: (sel) => (sel === '[data-theme-value]' ? themeButtons : []),
      createElement: stubEl,
    },
    window: {
      matchMedia: () => mediaQuery,
      helper: { call: () => Promise.resolve({ ok: true, data: null }), onState() {} },
    },
    Intl,
    URL,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer.js'), 'utf8'), context);
  assert.equal(dataset.theme, 'system');
  assert.equal(dataset.resolvedTheme, 'dark');
  mediaQuery.matches = false;
  for (const fn of listeners) fn();
  assert.equal(dataset.resolvedTheme, 'light');
  vm.runInNewContext("applyTheme('dark')", context);
  assert.equal(dataset.theme, 'dark');
  assert.equal(dataset.resolvedTheme, 'dark');
  vm.runInNewContext("applyTheme('light')", context);
  assert.equal(dataset.theme, 'light');
  assert.equal(dataset.resolvedTheme, 'light');
});

test('main publish deduplicates unchanged scheduleTick broadcasts while still pushing real state changes', async () => {
  const h = await fixture({ settings: { dailyEnabled: false, startupEnabled: false } });
  await h.tickDaily();
  const afterFirst = h.published.length;
  assert.ok(afterFirst >= 1);
  await h.tickDaily();
  await h.tickDaily();
  assert.equal(h.published.length, afterFirst);
  // Crossing into the next Beijing day changes `today` and must publish once.
  h.clock.now += 24 * 60 * 60 * 1000;
  await h.tickDaily();
  assert.equal(h.published.length, afterFirst + 1);
  await h.tickDaily();
  assert.equal(h.published.length, afterFirst + 1);
});

test('SerialQueue clears pending and entries before the returned promise settles', async () => {
  const { SerialQueue } = require('../app/core.cjs');
  const q = new SerialQueue();
  let seenInside = null;
  await q.run('k1', async () => {
    seenInside = q.pending.has('k1');
    return 'done';
  });
  assert.equal(seenInside, true);
  assert.equal(q.pending.has('k1'), false);
  assert.equal(q.entries.has('k1'), false);
});

test('ChromeRuntime.start invokes terminateBackgroundProcess when aborted during background startup polling', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-start-abort-'));
  try {
    let killed = false;
    const terminated = [];
    const fakeChild = {
      pid: 43210,
      on() {},
      unref() {},
      kill() {
        killed = true;
      },
    };
    const profiles = new ChromeProfiles(
      root,
      () => ({ proxyMode: 'direct' }),
      'chrome.exe',
      () => fakeChild,
    );
    profiles.readUserAgent = async () => 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36';
    const controller = new AbortController();
    profiles.readEndpoint = async () => {
      controller.abort();
      throw Object.assign(new Error('not ready'), { code: 'ECONNREFUSED' });
    };
    profiles.terminateBackgroundProcess = async (pid, dir) => {
      terminated.push({ pid, dir });
      return true;
    };
    await assert.rejects(
      profiles.start(existingAccount, { background: true, signal: controller.signal }),
      { code: 'OPEN_CANCELLED' },
    );
    assert.equal(killed, true);
    assert.equal(terminated.length, 1);
    assert.equal(terminated[0].pid, 43210);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renderer keeps log DOM intact across fresh IPC site preset arrays and toggles account message without full render', () => {
  const makeNode = (tag = 'div') => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      disabled: false,
      open: false,
      textContent: '',
      title: '',
      children: [],
      style: {},
      dataset: {},
      get className() {
        return [...classes].join(' ');
      },
      set className(v) {
        classes.clear();
        for (const token of String(v || '').split(/\s+/).filter(Boolean)) classes.add(token);
      },
      classList: {
        add(...names) {
          for (const n of names) classes.add(n);
        },
        remove(...names) {
          for (const n of names) classes.delete(n);
        },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
        },
        contains: (name) => classes.has(name),
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      append(...items) {
        this.children.push(...items);
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
      },
      insertBefore(child, ref) {
        const cur = this.children.indexOf(child);
        if (cur >= 0) this.children.splice(cur, 1);
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      replaceChildren(...items) {
        this.children = [...items];
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      focus() {},
    };
    return node;
  };
  const elements = new Map();
  const getById = (id) => {
    if (!elements.has(id)) elements.set(id, makeNode());
    return elements.get(id);
  };
  const context = {
    document: {
      documentElement: { dataset: {} },
      getElementById: getById,
      querySelectorAll: () => [],
      createElement: makeNode,
    },
    window: {
      helper: { call: () => Promise.resolve({ ok: true, data: null }), onState() {} },
    },
    Intl,
    URL,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer.js'), 'utf8'), context);
  const { SITE_PRESETS } = require('../app/sites.cjs');
  const makeState = () => ({
    today: '2026-11-12',
    version: '1.9.52',
    warning: '',
    nextRun: '',
    busy: false,
    adding: false,
    labels: { login: '需要重新登录', success: '今日已签到' },
    sites: JSON.parse(JSON.stringify(SITE_PRESETS)),
    settings: { dailyEnabled: false, dailyTime: '19:00', startupEnabled: true, notificationsEnabled: true, theme: 'system' },
    accounts: [
      { id: existingAccount.id, name: '主账号', siteUrl: 'https://anyrouter.top', status: 'login', message: '请重新登录' },
    ],
    logs: [
      { id: 'log-1', accountId: existingAccount.id, name: '主账号', siteUrl: 'https://anyrouter.top', status: 'success', message: '', at: '2026-11-12T01:00:00Z', operation: 'checkin' },
    ],
  });
  context.render(makeState());
  const firstLogNode = getById('logsList').children[0];
  // Second render with freshly deserialized sites array should keep log DOM intact.
  context.render(makeState());
  assert.equal(getById('logsList').children[0], firstLogNode);

  // Clicking the account badge expands and collapses the message directly in-place.
  const row = getById('accountList').children[0];
  const info = row.children[1];
  const badge = info.children[0].children[1];
  assert.equal(info.children.length, 2);
  badge.dispatch('click');
  assert.equal(info.children.length, 3);
  assert.equal(info.children[2].textContent, '请重新登录');
  assert.equal(badge.getAttribute('aria-expanded'), 'true');
  badge.dispatch('click');
  assert.equal(info.children.length, 2);
  assert.equal(badge.getAttribute('aria-expanded'), 'false');
});
