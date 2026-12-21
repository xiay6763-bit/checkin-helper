const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { beijingClock } = require('../app/core.cjs');

test('completed accounts make no repeated requests and the tray only offers open and exit', async () => {
  const sourcePath = path.resolve(__dirname, '../app/main.cjs'),
    requireFromMain = createRequire(sourcePath);
  const today = beijingClock().day;
  const state = {
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: true,
      dailyTime: '00:00',
    },
    accounts: Array.from({ length: 8 }, (_, i) => ({
      id: `${String(i + 1).padStart(8, '0')}-1111-1111-1111-111111111111`,
      name: `account-${i}`,
      checkinMode: 'profile',
      browser: i === 7 ? 'chrome' : 'electron',
      status: 'challenge',
      lastSuccessDay: today,
    })),
    logs: [],
  };
  let ipcHandler,
    mainWindow,
    writes = 0,
    accountWindows = 0;
  const intervals = [],
    menus = [];
  class BrowserWindow {
    constructor(options) {
      if (!options.webPreferences.preload) accountWindows++;
      else mainWindow = this;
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
  }
  const app = {
    setName() {},
    setPath() {},
    setAppUserModelId() {},
    getPath: () => path.resolve('mock-app-data'),
    requestSingleInstanceLock: () => true,
    on() {},
    whenReady: () => Promise.resolve(),
    quit() {},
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
      fromPartition: () => assert.fail('account browser session created'),
    },
    shell: {},
    dialog: { showErrorBox: () => assert.fail('startup failed') },
    nativeImage: { createFromPath: () => ({}) },
    Menu: {
      buildFromTemplate: (menu) => {
        menus.push(menu);
        return menu;
      },
    },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
    },
  };
  const fakeFs = {
    existsSync: () => true,
    readFileSync: () => JSON.stringify(state),
    mkdirSync() {},
    writeFileSync() {
      writes++;
    },
    renameSync() {},
    copyFileSync() {},
  };
  const chrome = {
    findChrome: () => true,
    ChromeProfiles: class {
      async open() {
        assert.fail('a completed account opened Chrome');
      }
      async remove() {
        assert.fail('a completed account profile was removed');
      }
      async loginStatus() {
        assert.fail('a completed account was polled for login');
      }
      async verifyLogin() {
        assert.fail('a completed account requested identity confirmation');
      }
      async check() {
        assert.fail('a completed account requested another check-in');
      }
    },
  };
  const context = {
    require: (name) =>
      name === 'electron'
        ? electron
        : name === 'node:fs'
          ? fakeFs
          : name === './chrome.cjs'
            ? chrome
            : requireFromMain(name),
    __dirname: path.dirname(sourcePath),
    process: { argv: [] },
    structuredClone,
    URL,
    Date,
    Intl,
    Map,
    Set,
    Promise,
    console,
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return 1;
    },
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), context, {
    filename: sourcePath,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const event = {
    sender: mainWindow.webContents,
    senderFrame: mainWindow.webContents.mainFrame,
  };
  const call = (action, value) => ipcHandler(event, action, value);
  const batch = await call('checkAll');
  assert.equal(batch.ok, true);
  assert.equal(batch.data.skipped, 8);
  assert.equal(batch.data.queued, 0);
  await call('check', { id: state.accounts[0].id });
  assert.deepEqual(
    Array.from(menus[0], (item) => item.label || item.type),
    ['打开签到助手', 'separator', '退出'],
  );
  intervals.find((item) => item.ms === 30000).fn();
  await new Promise((resolve) => setImmediate(resolve));
  const view = await call('state');
  assert.equal(
    view.data.accounts.every((a) => a.status === 'already'),
    true,
  );
  assert.equal(
    view.data.accounts.every((a) => a.browser === 'chrome'),
    true,
  );
  assert.equal(accountWindows, 0);
  assert.equal(writes, 0);
});
