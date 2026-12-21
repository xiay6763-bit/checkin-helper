// Exercise real main-process events with an in-memory config and mock browser requests.
// No saved user accounts, proxy, or website are accessed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const core = require('../app/core.cjs');
const sourcePath = path.resolve(__dirname, '../app/main.cjs');
const requireFromMain = createRequire(sourcePath);
const day = '2026-11-12',
  initialTime = Date.parse('2026-11-12T00:00:00Z');
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
const account = (i, extra = {}) => ({
  id: `${String(i).padStart(8, '0')}-1111-1111-1111-111111111111`,
  name: `fixture-${i}`,
  siteUrl: 'https://compatible.test',
  browser: 'chrome',
  status: 'idle',
  ...extra,
});
const config = (accounts, settings = {}, extra = {}) => ({
  settings: {
    proxyMode: 'system',
    dailyEnabled: false,
    dailyTime: '09:00',
    ...settings,
  },
  accounts,
  logs: [],
  ...extra,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function harness(
  input,
  check = async () => ({
    self: response({ success: true, data: { id: 7, username: 'fixture' } }),
    submit: async () => response({ success: true, message: '签到成功' }),
  }),
) {
  const clock = { now: initialTime },
    events = new Map(),
    trayEvents = new Map(),
    timeouts = new Map(),
    intervals = new Map();
  const checks = [],
    waits = [];
  let ipcHandler,
    mainWindow,
    menu,
    saved = structuredClone(input),
    writes = 0,
    nextTimer = 1,
    shown = 0;
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock.now]));
    }
    static now() {
      return clock.now;
    }
  }
  const timedCore = {
    ...core,
    beijingClock: (date = new FixedDate()) => core.beijingClock(date),
    startupAccounts: (accounts, settings) => core.startupAccounts(accounts, settings, new FixedDate()),
    dueAccounts: (accounts, settings) => core.dueAccounts(accounts, settings, new FixedDate()),
    completedToday: (account, date = core.beijingClock(new FixedDate()).day) => core.completedToday(account, date),
    RequestGuard: class extends core.RequestGuard {
      constructor() {
        super({ now: () => clock.now });
      }
    },
    SerialQueue: class extends core.SerialQueue {
      constructor(options) {
        super({
          ...options,
          now: () => clock.now,
          sleep: async (ms) => {
            waits.push(ms);
            clock.now += ms;
          },
        });
      }
    },
  };
  class BrowserWindow {
    constructor(options) {
      assert.ok(options.webPreferences.preload, 'unexpected account window');
      mainWindow = this;
      this.webContents = {
        mainFrame: { url: '' },
        on() {},
        setWindowOpenHandler() {},
        send() {},
        getURL: () => this.webContents.mainFrame.url,
      };
    }
    on() {}
    loadURL(url) {
      this.webContents.mainFrame.url = url;
      return Promise.resolve();
    }
    isDestroyed() {
      return false;
    }
    isMinimized() {
      return false;
    }
    show() {
      shown++;
    }
    focus() {}
    hide() {}
  }
  const app = {
    setName() {},
    setPath() {},
    setAppUserModelId() {},
    getPath: () => path.resolve('mock-app-data'),
    requestSingleInstanceLock: () => true,
    on: (name, fn) => events.set(name, fn),
    whenReady: () => Promise.resolve(),
    quit() {
      events.get('before-quit')?.();
    },
  };
  const electron = {
    app,
    BrowserWindow,
    ipcMain: {
      handle: (_name, handler) => {
        ipcHandler = handler;
      },
    },
    session: {
      fromPartition: () => assert.fail('unexpected Electron account session'),
    },
    shell: {},
    dialog: { showErrorBox: () => assert.fail('startup failed') },
    nativeImage: { createFromPath: () => ({}) },
    Menu: {
      buildFromTemplate: (value) => {
        menu = value;
        return value;
      },
    },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on(name, fn) {
        trayEvents.set(name, fn);
      }
    },
  };
  const fakeFs = {
    existsSync: () => true,
    readFileSync: () => JSON.stringify(input),
    mkdirSync() {},
    writeFileSync(_file, value) {
      saved = JSON.parse(value);
      writes++;
    },
    renameSync() {},
    copyFileSync() {
      assert.fail('config migration failed');
    },
  };
  const chrome = {
    findChrome: () => true,
    ChromeProfiles: class {
      async exportSession() {
        return null;
      }
      async open() {
        assert.fail('startup must check an existing account, not start an add operation');
      }
      async remove() {
        assert.fail('startup removed an account profile');
      }
      async check(a) {
        checks.push(a.id);
        return check(a, checks.length);
      }
      async loginStatus() {
        return null;
      }
      async verifyLogin() {
        assert.fail('startup must not confirm a new-account draft');
      }
    },
  };
  const context = {
    require: (name) =>
      name === 'electron'
        ? electron
        : name === 'node:fs'
          ? fakeFs
          : name === './core.cjs'
            ? timedCore
            : name === './chrome.cjs'
              ? chrome
              : requireFromMain(name),
    __dirname: path.dirname(sourcePath),
    process: { argv: [] },
    structuredClone,
    URL,
    Date: FixedDate,
    Intl,
    Map,
    Set,
    Promise,
    console,
    setInterval: (fn, ms) => {
      const id = nextTimer++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
  };
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), context, {
    filename: sourcePath,
  });
  await settle();
  return {
    checks,
    waits,
    clock,
    events,
    trayEvents,
    get saved() {
      return saved;
    },
    get writes() {
      return writes;
    },
    get shown() {
      return shown;
    },
    get startupTimers() {
      return [...timeouts].filter(([, t]) => t.ms === 800);
    },
    fireStartup() {
      const entries = this.startupTimers;
      assert.equal(entries.length, 1);
      const [id, t] = entries[0];
      timeouts.delete(id);
      t.fn();
    },
    dailyTick() {
      [...intervals.values()].find((t) => t.ms === 30000).fn();
    },
    reopen(kind) {
      if (kind === 'tray-menu') menu.find((item) => item.label === '打开签到助手').click();
      else if (kind === 'tray-double') trayEvents.get('double-click')();
      else events.get(kind)();
    },
    async call(action, value) {
      const event = {
        sender: mainWindow.webContents,
        senderFrame: mainWindow.webContents.mainFrame,
      };
      const result = await ipcHandler(event, action, value);
      assert.equal(result.ok, true, result.error);
      return JSON.parse(JSON.stringify(result.data));
    },
  };
}

test('opening migrates old settings, checks before 09:00 with daily disabled, and skips completed accounts', async () => {
  const h = await harness(config([account(1, { lastSuccessDay: day }), account(2), account(3, { lastAutoDay: day })]));
  assert.equal(h.checks.length, 0);
  assert.equal((await h.call('state')).settings.startupEnabled, true);
  h.fireStartup();
  await settle();
  assert.deepEqual(h.checks, [account(2).id, account(3).id]);
  assert.deepEqual(h.waits, [3000]);
  assert.equal(
    h.saved.accounts.every((a) => a.lastSuccessDay === day),
    true,
  );
  const writes = h.writes;
  h.reopen('second-instance');
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 2);
  assert.equal(h.writes, writes);
});

test('startup setting saved over IPC stays disabled after reopening or restarting', async () => {
  const h = await harness(config([account(1)]));
  const settings = (await h.call('state')).settings;
  await h.call('settings', { ...settings, startupEnabled: false });
  h.fireStartup();
  await settle();
  h.reopen('tray-double');
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 0);
  assert.equal(h.saved.settings.startupEnabled, false);
  const restarted = await harness(h.saved);
  restarted.fireStartup();
  await settle();
  assert.equal(restarted.checks.length, 0);
});

test('startup, daily timer, and repeated opens share pending work without duplicate requests', async () => {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const h = await harness(
    config([account(1), account(2)], {
      dailyEnabled: true,
      dailyTime: '00:00',
    }),
    async () => {
      await barrier;
      return {
        self: response({ success: true, data: { id: 7 } }),
        submit: async () => response({ success: true }),
      };
    },
  );
  h.fireStartup();
  await settle();
  h.dailyTick();
  h.reopen('second-instance');
  h.reopen('tray-double');
  assert.equal(h.startupTimers.length, 1);
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 1);
  release();
  await settle();
  assert.deepEqual(h.checks, [account(1).id, account(2).id]);
  assert.deepEqual(h.waits, [3000]);
  h.reopen('tray-menu');
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 2);
});

test('all open routes retry an unfinished network failure after the proxy becomes available', async () => {
  for (const route of ['second-instance', 'tray-double', 'tray-menu', 'activate']) {
    const h = await harness(config([account(1)]), async (_a, attempt) => {
      if (attempt === 1) return { self: { error: 'fixture proxy unavailable' } };
      return {
        self: response({ success: true, data: { id: 7 } }),
        submit: async () => response({ success: true }),
      };
    });
    h.fireStartup();
    await settle();
    assert.equal(h.saved.accounts[0].status, 'network');
    h.dailyTick();
    await settle();
    assert.equal(h.checks.length, 1);
    h.reopen(route);
    assert.equal(h.shown, 1);
    h.fireStartup();
    await settle();
    assert.equal(h.checks.length, 2, route);
    assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  }
});

test('an explicit open retries unfinished accounts despite a previous site pause', async () => {
  for (const guard of [{ cooldownUntil: initialTime + 900000 }, { autoPausedDay: day }]) {
    const h = await harness(config([account(1)], {}, guard));
    h.fireStartup();
    h.reopen('second-instance');
    h.fireStartup();
    await settle();
    assert.equal(h.checks.length, 1);
    assert.equal(h.saved.accounts[0].lastSuccessDay, day);
    assert.equal(Object.hasOwn(h.saved.siteProtection, 'https://compatible.test'), false);
  }
  const previous = await harness(config([account(1)], {}, { autoPausedDay: '2026-11-11' }));
  previous.fireStartup();
  await settle();
  assert.equal(previous.checks.length, 1);
});

test('startup rate limiting stops its round, while a full restart gets one fresh round', async () => {
  const h = await harness(config([account(1), account(2)]), async () => ({
    self: { status: 429, body: '', retryAfter: '1800' },
    submit: () => assert.fail('submit after rate limit'),
  }));
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 1);
  assert.equal(h.saved.siteProtection['https://compatible.test'].cooldownUntil, initialTime + 1800000);
  assert.equal(h.saved.siteProtection['https://compatible.test'].autoPausedDay, day);
  const restarted = await harness(h.saved);
  restarted.fireStartup();
  await settle();
  assert.equal(restarted.checks.length, 2);
  h.clock.now += 1800001;
  h.dailyTick();
  await settle();
  assert.equal(h.checks.length, 1);
  h.reopen('tray-double');
  h.fireStartup();
  await settle();
  assert.equal(h.checks.length, 2, 'reopening tries once and stops again if the site remains restricted');
});

test('each explicit open route recovers a previously limited site without repeating completed accounts', async () => {
  for (const route of ['second-instance', 'tray-double', 'tray-menu', 'activate']) {
    const h = await harness(
      config([account(1, { lastSuccessDay: day }), account(2)]),
      async (_a, attempt) =>
        attempt === 1
          ? { self: { status: 429, body: '' } }
          : {
              self: response({ success: true, data: { id: 7 } }),
              submit: async () => response({ success: true }),
            },
    );
    h.fireStartup();
    await settle();
    assert.equal(h.checks.length, 1);
    h.reopen(route);
    h.fireStartup();
    await settle();
    assert.deepEqual(h.checks, [account(2).id, account(2).id], route);
    assert.equal(h.saved.accounts[1].lastSuccessDay, day);
    h.dailyTick();
    await settle();
    assert.equal(h.checks.length, 2);
  }
});

test('a delayed open timer cannot override a new rate limit returned by work already running', async () => {
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const h = await harness(config([account(1), account(2)]), async () => {
    await barrier;
    return { self: { status: 429, body: '' } };
  });
  h.fireStartup();
  await settle();
  h.reopen('second-instance');
  release();
  await settle();
  h.fireStartup();
  await settle();
  assert.deepEqual(h.checks, [account(1).id]);
  assert.equal(h.saved.siteProtection['https://compatible.test'].autoPausedDay, day);
});

test('a disabled startup setting or uncertain submission never releases a saved site pause', async () => {
  for (const [accounts, settings] of [
    [[account(1)], { startupEnabled: false }],
    [[account(1, { uncertainSubmission: true })], { startupEnabled: true }],
  ]) {
    const h = await harness(config(accounts, settings, { cooldownUntil: initialTime + 900000, autoPausedDay: day }));
    h.fireStartup();
    await settle();
    assert.equal(h.checks.length, 0);
    assert.equal(h.saved.cooldownUntil, initialTime + 900000);
    assert.equal(h.writes, 0);
  }
});

test('quitting cancels the delayed opening check', async () => {
  const h = await harness(config([account(1)]));
  h.events.get('before-quit')();
  assert.equal(h.startupTimers.length, 0);
  h.reopen('second-instance');
  assert.equal(h.startupTimers.length, 0);
  assert.equal(h.checks.length, 0);
});
