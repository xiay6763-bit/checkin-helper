// Real main-process source, fake Electron/Chrome/config. No user profile or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const core = require('../app/core.cjs');
const sourcePath = path.resolve(__dirname, '../app/main.cjs'),
  requireFromMain = createRequire(sourcePath);
const day = '2026-11-12',
  initialTime = Date.parse('2026-11-12T00:00:00Z');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const response = (json) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(json),
});
const existingAccount = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'existing',
  siteUrl: 'https://compatible.test',
  browser: 'chrome',
  status: 'idle',
  siteUserId: 9,
};

async function fixture(options = {}) {
  const clock = { now: initialTime };
  const input = {
    version: options.version || 1,
    settings: {
      proxyMode: 'system',
      dailyEnabled: false,
      dailyTime: '09:00',
      startupEnabled: false,
      ...options.settings,
    },
    accounts: options.accounts === undefined ? [{ ...existingAccount }] : structuredClone(options.accounts),
    logs: structuredClone(options.logs || []),
    cooldownUntil: options.cooldownUntil || 0,
    autoPausedDay: options.autoPausedDay || '',
    siteProtection: options.siteProtection || {},
    sitePacing: options.sitePacing || {},
  };
  let ipcHandler,
    mainWindow,
    windowOptions,
    windowAppDetails,
    saved = structuredClone(input),
    nextTimer = 1;
  const opened = [],
    openOptions = [],
    reloginOptions = [],
    captureTakes = [],
    cleaned = [],
    verified = [],
    checks = [],
    reconnections = [],
    writes = [],
    published = [],
    waits = [],
    notifications = [],
    balloons = [],
    loginItemCalls = [],
    openedExternalUrls = [],
    windowEvents = new Map(),
    themeUpdates = [],
    liveProfiles = new Set(),
    appEvents = new Map(),
    intervals = new Map(),
    timeouts = new Map();
  const model = {
    status: { ready: false, marker: 'login-page' },
    verifyResult: {
      status: 'authenticated',
      userId: 7,
      username: 'authenticated-fixture',
    },
  };
  const credentialValues = new Map();
  const fakeCredentials = {
    LoginCredentials: class {
      has(a) {
        return credentialValues.has(a.id);
      }
      read(a) {
        return credentialValues.get(a.id) || null;
      }
      save(a, input) {
        if (options.credentialSaveError) throw options.credentialSaveError;
        credentialValues.set(a.id, require('../app/login-credentials.cjs').validateCredentials(a, input));
      }
      remove(a) {
        credentialValues.delete(a.id);
      }
    },
  };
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
      constructor(queueOptions) {
        super({
          ...queueOptions,
          now: () => clock.now,
          random: options.random || (() => 0.5),
          sleep: async (ms) => {
            waits.push(ms);
            if (options.queueSleep) await options.queueSleep(ms);
            clock.now += ms;
          },
        });
      }
    },
  };
  class BrowserWindow {
    constructor(options) {
      assert.ok(options.webPreferences.preload, 'unexpected built-in account window');
      mainWindow = this;
      windowOptions = options;
      this.webContents = {
        mainFrame: { url: '' },
        on() {},
        setWindowOpenHandler() {},
        send: (_name, data) => published.push(JSON.parse(JSON.stringify(data))),
        getURL: () => this.webContents.mainFrame.url,
      };
    }
    setAppDetails(details) {
      windowAppDetails = details;
    }
    setBackgroundColor(color) {
      themeUpdates.push({ backgroundColor: color });
    }
    setTitleBarOverlay(overlay) {
      themeUpdates.push({ titleBarOverlay: overlay });
    }
    on(name, fn) {
      windowEvents.set(name, fn);
    }
    isDestroyed() {
      return false;
    }
    isVisible() {
      return options.visible === true;
    }
    isMinimized() {
      return options.minimized === true;
    }
    isFocused() {
      if (options.focused !== undefined) return options.focused === true;
      return options.visible === true && options.minimized !== true;
    }
    restore() {}
    show() {}
    focus() {}
    hide() {}
    loadURL(url) {
      this.webContents.mainFrame.url = url;
      return Promise.resolve();
    }
  }
  const app = {
    setName() {},
    setPath() {},
    setAppUserModelId() {},
    getVersion: () => options.appVersion || '1.9.42',
    setLoginItemSettings(value) {
      if (options.loginItemError) throw options.loginItemError;
      loginItemCalls.push(value);
    },
    getPath: () => path.resolve('mock-app-data'),
    requestSingleInstanceLock: () => true,
    on: (name, fn) => appEvents.set(name, fn),
    whenReady: () => Promise.resolve(),
    quit() {
      appEvents.get('before-quit')?.();
    },
  };
  const electron = {
    app,
    BrowserWindow,
    powerMonitor: { on: (name, fn) => appEvents.set('power:' + name, fn) },
    session: {
      fromPartition: () => assert.fail('legacy Electron account session used'),
    },
    ipcMain: {
      handle: (_name, handler) => {
        ipcHandler = handler;
      },
    },
    shell: {
      openExternal: async (url) => {
        openedExternalUrls.push(url);
      },
    },
    ...(options.updateFetch ? { net: { fetch: options.updateFetch } } : {}),
    dialog: {
      showErrorBox: () => assert.fail('startup failed'),
      showSaveDialog: async (_win, opts) =>
        options.showSaveDialog ? options.showSaveDialog(opts) : { canceled: true },
      showOpenDialog: async (_win, opts) =>
        options.showOpenDialog ? options.showOpenDialog(opts) : { canceled: true, filePaths: [] },
      showMessageBox: async (_win, opts) =>
        options.showMessageBox ? options.showMessageBox(opts) : { response: 1 },
    },
    nativeImage: { createFromPath: () => ({}) },
    nativeTheme: {
      themeSource: 'system',
      shouldUseDarkColors: options.darkTheme === true,
      on: (name, fn) => appEvents.set('theme:' + name, fn),
    },
    Menu: { buildFromTemplate: (value) => value },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
      displayBalloon(value) {
        balloons.push(value);
      }
    },
    Notification: class {
      static isSupported() {
        return true;
      }
      constructor(value) {
        this.value = value;
        this.handlers = {};
      }
      on(event, fn) {
        this.handlers[event] = fn;
      }
      show() {
        notifications.push(this);
      }
    },
  };
  const virtualFiles = new Map(Object.entries(options.virtualFiles || {}));
  const configPrefix = path.resolve('mock-app-data');
  const fakeFs = {
    existsSync: (file) => virtualFiles.has(file) || !options.freshInstall,
    statSync: (file) => {
      if (virtualFiles.has(file)) return { size: Buffer.byteLength(virtualFiles.get(file), 'utf8') };
      return { size: Buffer.byteLength(JSON.stringify(input), 'utf8') };
    },
    readFileSync: (file) => (virtualFiles.has(file) ? virtualFiles.get(file) : JSON.stringify(input)),
    mkdirSync() {},
    renameSync(from, to) {
      if (virtualFiles.has(from)) {
        virtualFiles.set(to, virtualFiles.get(from));
        virtualFiles.delete(from);
      }
    },
    unlinkSync(file) {
      virtualFiles.delete(file);
    },
    copyFileSync() {
      assert.fail('bad config');
    },
    writeFileSync(file, value) {
      if (file && !file.startsWith(configPrefix)) {
        virtualFiles.set(file, String(value));
        return;
      }
      const next = JSON.parse(value);
      if (
        options.saveError &&
        (options.failSave ? options.failSave(next) : next.accounts.length > input.accounts.length)
      )
        throw options.saveError;
      saved = next;
      writes.push(next);
    },
  };
  const chromeExe = options.chromeAvailable !== false ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : '';
  const edgeExe = options.edgeAvailable === true ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' : '';
  const fakeBrowserDiscovery = require('../app/browser-discovery.cjs');
  const fakeChrome = {
    findChrome: () => chromeExe,
    findEdge: () => edgeExe,
    detectInstalledBrowsers: () => ({ chrome: chromeExe, edge: edgeExe }),
    browserSpec: fakeBrowserDiscovery.browserSpec,
    resolveBrowser: (preference = 'chrome') => {
      if (preference === 'edge') return edgeExe ? { ...fakeBrowserDiscovery.browserSpec('edge'), executable: edgeExe } : null;
      return chromeExe ? { ...fakeBrowserDiscovery.browserSpec('chrome'), executable: chromeExe } : null;
    },
    ChromeProfiles: class {
      constructor(_dataDir, getSettings) {
        this.getSettings = getSettings;
      }
      browserLabel(settings = this.getSettings?.()) {
        return fakeBrowserDiscovery.browserSpec(fakeBrowserDiscovery.coerceBrowserId(settings?.browser)).label;
      }
      browserInfo(settings = this.getSettings?.()) {
        const preference = fakeBrowserDiscovery.coerceBrowserId(settings?.browser);
        const resolved = fakeChrome.resolveBrowser(preference);
        const spec = resolved || fakeBrowserDiscovery.browserSpec(preference);
        return {
          preference,
          id: spec.id,
          label: spec.label,
          fullName: spec.fullName,
          available: Boolean(resolved?.executable),
        };
      }
      async exportSession() {
        return null;
      }
      async autoRelogin(a, settings) {
        return options.autoRelogin
          ? options.autoRelogin(a, settings)
          : {
              result: { status: 'login', message: 'fixture needs login' },
              needsRelogin: true,
              watch: false,
            };
      }
      async relogin(a, settings) {
        opened.push(a.id);
        reloginOptions.push(settings);
        return { marker: '', message: 'fixture waiting for relogin' };
      }
      async open(a, _onProgress, settings) {
        opened.push(a.id);
        openOptions.push(settings);
        if (options.openBarrier) await options.openBarrier;
        if (options.openError) throw options.openError;
        liveProfiles.add(a.id);
      }
      async takeRememberedLogin(a, userId) {
        captureTakes.push({ id: a.id, userId });
        return options.takeRememberedLogin ? options.takeRememberedLogin(a, userId) : null;
      }
      async remove(a) {
        if (options.removeBarrier) await options.removeBarrier;
        cleaned.push(a.id);
        liveProfiles.delete(a.id);
      }
      async loginStatus(a) {
        return options.loginStatus ? options.loginStatus(a) : model.status;
      }
      async verifyLogin(a) {
        verified.push(a.id);
        if (options.verifyBarrier) await options.verifyBarrier;
        return options.verify ? options.verify(a, verified.length) : model.verifyResult;
      }
      async readProfileBalance(a, settings) {
        return options.profileBalance ? options.profileBalance(a, settings) : { status: 'empty', balance: null };
      }
      async checkProfile(a, options_) {
        checks.push(a.id);
        const result = options.profile ? await options.profile(a, options_) : { status: 'success', message: '今日签到已确认。', userId: a.siteUserId };
        if (['success', 'already'].includes(result.status)) options_.onResult(result);
        return result;
      }
      async check(a) {
        checks.push(a.id);
        if (options.check) return options.check(a);
        return {
          self: response({
            success: true,
            data: { id: a.siteUserId || 7, username: a.username || 'fixture' },
          }),
          submit: async () => response({ success: true, message: '签到成功' }),
          loginReward: async (userId) =>
            options.loginReward
              ? options.loginReward(a)
              : response({
                  success: true,
                  data: {
                    total: 1,
                    items: [
                      {
                        user_id: userId,
                        type: 4,
                        created_at: clock.now / 1000,
                        content: '每日签到成功，增加额度 ＄1.00 额度',
                      },
                    ],
                  },
                }),
          close() {},
        };
      }
    },
  };
  const fakeApi = {
    ApiSessions: class {
      async check(a, settings) {
        return options.api ? options.api(a, settings) : null;
      }
      async import() {
        return false;
      }
      async reconnect(a) {
        reconnections.push(a.id);
      }
      invalidate() {}
      async remove() {}
    },
  };
  const TestCheckinService = class extends require('../app/checkin.cjs').CheckinService {
    constructor(api, chrome, settings) {
      super(api, chrome, {
        ...settings,
        sleep: async (ms, signal) => {
          waits.push(ms);
          if (options.retrySleep) await options.retrySleep(ms, signal);
          clock.now += ms;
        },
      });
    }
  };
  const context = {
    require: (name) =>
      name === 'electron'
        ? electron
        : name === 'node:fs'
          ? fakeFs
          : name === './checkin.cjs'
            ? { CheckinService: TestCheckinService }
            : name === './core.cjs'
              ? timedCore
              : name === './chrome.cjs'
                ? fakeChrome
                : name === './api-session.cjs'
                  ? fakeApi
                  : name === './login-credentials.cjs'
                    ? fakeCredentials
                    : requireFromMain(name),
    __dirname: path.dirname(sourcePath),
    process: {
      argv: options.argv || [],
      platform: options.platform || 'win32',
      execPath: options.execPath || path.resolve('签到助手/签到助手.exe'),
    },
    structuredClone,
    AbortController,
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
    clock,
    model,
    credentialValues,
    opened,
    openOptions,
    reloginOptions,
    captureTakes,
    cleaned,
    verified,
    checks,
    reconnections,
    writes,
    published,
    waits,
    notifications,
    balloons,
    loginItemCalls,
    openedExternalUrls,
    virtualFiles,
    windowEvents,
    themeUpdates,
    liveProfiles,
    appEvents,
    intervals,
    get saved() {
      return saved;
    },
    get windowOptions() {
      return windowOptions;
    },
    get windowAppDetails() {
      return windowAppDetails;
    },
    async resume() {
      appEvents.get('power:resume')();
      const [id, timer] = [...timeouts].find(([, t]) => t.ms === 5000);
      timeouts.delete(id);
      timer.fn();
      await settle();
      await settle();
    },
    async fireStartup() {
      const [id, timer] = [...timeouts].find(([, t]) => t.ms === 800);
      timeouts.delete(id);
      timer.fn();
      await settle();
      await settle();
    },
    async tickDaily() {
      [...intervals.values()].find((t) => t.ms === 30000).fn();
      await settle();
      await settle();
    },
    async call(action, value) {
      const result = await ipcHandler(
        {
          sender: mainWindow.webContents,
          senderFrame: mainWindow.webContents.mainFrame,
        },
        action,
        value,
      );
      return JSON.parse(JSON.stringify(result));
    },
    async view() {
      const result = await this.call('state');
      assert.equal(result.ok, true, result.error);
      return result.data;
    },
    async tickWatch() {
      const watch = [...intervals.values()].find((timer) => timer.ms === 3000);
      assert.ok(watch, 'missing login watcher');
      watch.fn();
      await settle();
      await settle();
    },
    async drain() {
      await settle();
      await settle();
    },
  };
}

module.exports = { fixture, settle, day, initialTime, existingAccount };
