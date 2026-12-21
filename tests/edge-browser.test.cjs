'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  findChrome,
  findEdge,
  resolveBrowser,
  browserUserAgent,
  missingBrowserError,
} = require('../app/browser-discovery.cjs');
const { normalUserAgent } = require('../app/network.cjs');
const { normalizeSettings, adaptBrowserMessage } = require('../app/core.cjs');
const { recoverState } = require('../app/state-store.cjs');
const { createConfigBackup, parseConfigBackup } = require('../app/config-backup.cjs');
const { ChromeRuntime, chromeArguments, profilePath } = require('../app/chrome-runtime.cjs');
const { pruneDataDirStorage } = require('../app/profile-cache-cleanup.cjs');
const { fixture } = require('./main-fixture.cjs');

test('browser discovery finds Chrome and Edge and resolves chrome/edge preferences', () => {
  const chromePath = path.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  const edgePath = path.join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const env = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    PATH: '',
  };
  const bothFs = { existsSync: (p) => p === chromePath || p === edgePath };
  const edgeOnlyFs = { existsSync: (p) => p === edgePath };
  const noneFs = { existsSync: () => false };

  assert.equal(findChrome({ env, fileSystem: bothFs }), chromePath);
  assert.equal(findEdge({ env, fileSystem: bothFs }), edgePath);
  assert.equal(resolveBrowser('chrome', { env, fileSystem: bothFs }).id, 'chrome');
  assert.equal(resolveBrowser('edge', { env, fileSystem: bothFs }).id, 'edge');
  assert.equal(resolveBrowser('edge', { env, fileSystem: bothFs }).executable, edgePath);

  assert.equal(resolveBrowser('chrome', { env, fileSystem: edgeOnlyFs }), null);
  assert.equal(resolveBrowser('edge', { env, fileSystem: edgeOnlyFs }).id, 'edge');

  assert.equal(resolveBrowser('chrome', { env, fileSystem: noneFs }), null);
  assert.equal(resolveBrowser('edge', { env, fileSystem: noneFs }), null);
  assert.match(missingBrowserError('chrome'), /Chrome.*Edge/);
  assert.match(missingBrowserError('edge'), /Edge.*Chrome/);
});

test('browserUserAgent generates Edge UA with Edg token and normalUserAgent strips headless markers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-edge-ua-'));
  try {
    const edgeExe = path.join(root, 'msedge.exe');
    fs.writeFileSync(edgeExe, 'stub-edge');
    fs.mkdirSync(path.join(root, '159.0.4402.72'));
    const ua = await browserUserAgent(edgeExe, {
      runFile: async () => assert.fail('should not spawn powershell when single major dir exists'),
    });
    assert.equal(
      ua,
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
    );
    assert.equal(
      normalUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 HeadlessEdg/159.0.0.0',
      ),
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings validation, state recovery and backup default to chrome and preserve edge', () => {
  assert.equal(normalizeSettings({ proxyMode: 'system' }).browser, 'chrome');
  assert.equal(normalizeSettings({ proxyMode: 'system', browser: 'edge' }).browser, 'edge');
  assert.throws(() => normalizeSettings({ proxyMode: 'system', browser: 'firefox' }), /有效的浏览器/);
  assert.throws(() => normalizeSettings({ proxyMode: 'system', browser: 'auto' }), /有效的浏览器/);

  const defaults = {
    version: 2,
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
      autoLaunchEnabled: false,
      theme: 'system',
      browser: 'chrome',
    },
    accounts: [],
    logs: [],
    siteProtection: {},
    sitePacing: {},
  };

  const legacyAuto = recoverState({ settings: { browser: 'auto' }, accounts: [] }, defaults, '2026-12-21');
  assert.equal(legacyAuto.state.settings.browser, 'chrome');
  assert.equal(legacyAuto.warnings.length, 0);

  const badRecovered = recoverState({ settings: { browser: 'safari' }, accounts: [] }, defaults, '2026-12-21');
  assert.equal(badRecovered.state.settings.browser, 'chrome');
  assert.ok(badRecovered.warnings.some((w) => w.includes('浏览器设置无效')));

  const backup = createConfigBackup(
    {
      ...defaults,
      settings: { ...defaults.settings, browser: 'edge' },
      accounts: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Edge账号',
          siteUrl: 'https://anyrouter.top',
          checkinMode: 'profile',
          browser: 'edge',
          status: 'idle',
          message: '',
        },
      ],
    },
    { appVersion: '1.0.0' },
  );
  const parsed = parseConfigBackup(JSON.stringify(backup), defaults, '2026-12-21');
  assert.equal(parsed.state.settings.browser, 'edge');
  assert.equal(parsed.state.accounts[0].browser, 'edge');
  assert.equal(parsed.migrated, 0);
  assert.equal(adaptBrowserMessage('请点击「打开 Chrome」重新登录。', 'Edge'), '请点击「打开 Edge」重新登录。');
});

test('ChromeRuntime isolates Edge profiles in edge-profiles, passes Edge flags, and cleans both roots on remove', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-edge-runtime-'));
  try {
    const account = {
      id: '11111111-1111-4111-8111-111111111111',
      siteUrl: 'https://anyrouter.top',
    };
    const edgeArgs = chromeArguments(
      path.join(root, 'edge-profiles', account.id),
      43210,
      { proxyMode: 'system' },
      'https://anyrouter.top/',
      false,
      '',
      'edge',
    );
    const chromeArgs = chromeArguments(
      path.join(root, 'chrome-profiles', account.id),
      43210,
      { proxyMode: 'system' },
      'https://anyrouter.top/',
      false,
      '',
      'chrome',
    );
    assert.ok(edgeArgs.includes('--disable-background-mode'));
    assert.ok(edgeArgs.includes('--edge-skip-compat-layer-relaunch'));
    assert.ok(!chromeArgs.includes('--disable-background-mode'));
    assert.ok(!chromeArgs.includes('--edge-skip-compat-layer-relaunch'));

    let selectedBrowser = 'edge';
    const launches = [];
    const runtime = new ChromeRuntime(
      root,
      () => ({ proxyMode: 'system', browser: selectedBrowser }),
      undefined,
      (exe, args) => {
        launches.push({ exe, args });
        return {
          pid: 12345,
          on() {},
          unref() {},
          kill() {},
        };
      },
    );
    runtime.resolveBrowserImpl = (pref) =>
      pref === 'edge'
        ? { id: 'edge', label: 'Edge', fullName: 'Microsoft Edge', executable: 'C:\\Edge\\msedge.exe' }
        : { id: 'chrome', label: 'Chrome', fullName: 'Google Chrome', executable: 'C:\\Chrome\\chrome.exe' };
    runtime.readUserAgent = async (_exe, { browserId }) =>
      browserId === 'edge'
        ? 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0'
        : 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36';
    let versionCalls = 0;
    runtime.readEndpoint = async (port, endpoint) => {
      assert.equal(endpoint, '/json/version');
      versionCalls++;
      return { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test-${versionCalls}` };
    };

    const startedEdge = await runtime.start(account, { background: true });
    assert.equal(startedEdge.browser, 'edge');
    assert.equal(launches[0].exe, 'C:\\Edge\\msedge.exe');
    const expectedEdgeDir = profilePath(path.join(root, 'edge-profiles'), account.id);
    assert.ok(launches[0].args.includes(`--user-data-dir=${expectedEdgeDir}`));
    assert.ok(launches[0].args.includes('--disable-background-mode'));
    assert.ok(launches[0].args.includes('--edge-skip-compat-layer-relaunch'));
    assert.ok(launches[0].args.some((a) => a.includes('Edg/159.0.0.0')));
    assert.equal(fs.existsSync(path.join(expectedEdgeDir, 'connection.json')), true);

    // Switching to Chrome starts in chrome-profiles without touching edge-profiles.
    selectedBrowser = 'chrome';
    const startedChrome = await runtime.start(account, { background: false });
    assert.equal(startedChrome.browser, 'chrome');
    assert.equal(launches[1].exe, 'C:\\Chrome\\chrome.exe');
    const expectedChromeDir = profilePath(path.join(root, 'chrome-profiles'), account.id);
    assert.ok(launches[1].args.includes(`--user-data-dir=${expectedChromeDir}`));
    assert.equal(fs.existsSync(path.join(expectedChromeDir, 'connection.json')), true);

    // Chrome and Edge in-memory runtimes remain isolated when both exist for the same account.
    startedEdge.loginConfig = { status: '{}', siteUrl: account.siteUrl };
    startedChrome.loginConfig = { status: '{}', siteUrl: account.siteUrl };
    assert.equal(runtime.getRuntime(account.id, 'edge'), startedEdge);
    assert.equal(runtime.getRuntime(account.id, 'chrome'), startedChrome);
    const liveEndpoints = new Map([
      [startedEdge.port, startedEdge.browserUrl],
      [startedChrome.port, startedChrome.browserUrl],
    ]);
    runtime.readEndpoint = async (port) => ({ webSocketDebuggerUrl: liveEndpoints.get(port) });
    assert.equal(await runtime.current(account.id, { browserId: 'chrome' }), startedChrome);
    assert.equal(await runtime.current(account.id, { browserId: 'edge' }), startedEdge);
    assert.equal(runtime.getRuntime(account.id, 'edge')?.loginConfig, startedEdge.loginConfig);
    assert.equal(runtime.getRuntime(account.id, 'chrome')?.loginConfig, startedChrome.loginConfig);

    // Cache pruning cleans both chrome-profiles and edge-profiles including Edge cache dirs.
    fs.mkdirSync(path.join(expectedEdgeDir, 'SmartScreen'), { recursive: true });
    fs.writeFileSync(path.join(expectedEdgeDir, 'SmartScreen', 'data.bin'), 'x');
    fs.mkdirSync(path.join(expectedEdgeDir, 'EdgeOptimizationGuideModelsManifest'), { recursive: true });
    fs.writeFileSync(path.join(expectedEdgeDir, 'EdgeOptimizationGuideModelsManifest', 'm.json'), '{}');
    fs.mkdirSync(path.join(expectedChromeDir, 'BrowserMetrics'), { recursive: true });
    fs.writeFileSync(path.join(expectedChromeDir, 'BrowserMetrics', 'b.pma'), 'x');
    const seenProfileChecks = [];
    const pruneSummary = await pruneDataDirStorage(root, {
      isProfileActive: async (id, browserId) => {
        seenProfileChecks.push({ id, browserId });
        return browserId === 'chrome';
      },
    });
    assert.deepEqual(
      seenProfileChecks.map((x) => x.browserId).sort(),
      ['chrome', 'edge'],
    );
    assert.equal(pruneSummary.profilesCleaned, 1);
    assert.equal(pruneSummary.profilesSkipped, 1);
    assert.equal(fs.existsSync(path.join(expectedEdgeDir, 'SmartScreen')), false);
    assert.equal(fs.existsSync(path.join(expectedEdgeDir, 'EdgeOptimizationGuideModelsManifest')), false);
    assert.equal(fs.existsSync(path.join(expectedChromeDir, 'BrowserMetrics')), true);
    const pruneBoth = await pruneDataDirStorage(root, { isProfileActive: async () => false });
    assert.equal(pruneBoth.profilesCleaned, 1);
    assert.equal(fs.existsSync(path.join(expectedChromeDir, 'BrowserMetrics')), false);

    // Removing the account cleans up both chrome-profiles and edge-profiles.
    runtime.current = async () => null;
    await runtime.remove(account);
    assert.equal(fs.existsSync(expectedEdgeDir), false);
    assert.equal(fs.existsSync(expectedChromeDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('main process defaults to Chrome and switches cleanly to Edge via settings', async () => {
  const h = await fixture({
    chromeAvailable: false,
    edgeAvailable: true,
    accounts: [
      {
        id: '11111111-1111-1111-1111-111111111111',
        name: 'existing',
        siteUrl: 'https://compatible.test',
        browser: 'chrome',
        status: 'login',
        message: '登录已过期，请点击「打开 Chrome」重新登录。',
        siteUserId: 9,
      },
    ],
    logs: [
      {
        id: 'log-1',
        accountId: '11111111-1111-1111-1111-111111111111',
        name: 'existing',
        siteUrl: 'https://compatible.test',
        status: 'login',
        message: '登录已过期，请点击「打开 Chrome」重新登录。',
        at: '2026-11-12T00:00:00.000Z',
        operation: 'checkin',
      },
    ],
  });
  let view = await h.view();
  assert.equal(view.settings.browser, 'chrome');
  assert.equal(view.browserInfo.id, 'chrome');
  assert.equal(view.browserInfo.available, false);

  // Adding fails cleanly when Chrome is selected but not installed.
  const blockedAdd = await h.call('add', { name: '缺 Chrome', siteUrl: 'https://compatible.test' });
  assert.equal(blockedAdd.ok, false);
  assert.match(blockedAdd.error, /未找到 Google Chrome.*Edge/);

  // Switching to Edge in settings enables Edge immediately and adapts messages.
  const savedSettings = await h.call('settings', {
    proxyMode: 'system',
    proxyServer: '',
    dailyEnabled: false,
    dailyTime: '09:00',
    startupEnabled: false,
    notificationsEnabled: true,
    autoLaunchEnabled: false,
    theme: 'system',
    browser: 'edge',
  });
  assert.equal(savedSettings.ok, true);
  assert.equal(h.saved.settings.browser, 'edge');

  view = await h.view();
  assert.equal(view.browserInfo.id, 'edge');
  assert.equal(view.browserInfo.label, 'Edge');
  assert.equal(view.browserInfo.available, true);
  assert.equal(view.accounts[0].message, '登录已过期，请点击「打开 Edge」重新登录。');
  assert.equal(view.logs[0].message, '登录已过期，请点击「打开 Edge」重新登录。');

  const added = await h.call('add', { name: 'Edge 新号', siteUrl: 'https://compatible.test' });
  assert.equal(added.ok, true, added.error);
  view = await h.view();
  assert.equal(view.pendingAdd.browser, 'edge');
  assert.match(view.pendingAdd.message, /Edge/);

  h.model.status = { ready: true, marker: 'edge-console-1' };
  await h.tickWatch();
  assert.equal(h.saved.accounts.length, 2);
  assert.equal(h.saved.accounts[1].browser, 'edge');

  // IPC errors thrown by lower-level browser modules adapt "Chrome" to "Edge".
  const errFixture = await fixture({
    chromeAvailable: false,
    edgeAvailable: true,
    settings: { browser: 'edge' },
    openError: new Error('Chrome 窗口已关闭。'),
  });
  const failedOpen = await errFixture.call('open', { id: errFixture.saved.accounts[0].id });
  assert.equal(failedOpen.ok, false);
  assert.equal(failedOpen.error, 'Edge 窗口已关闭。');
});

test('fresh install defaults to Edge when Chrome is absent, and prefers Chrome when installed', async () => {
  const edgeOnly = await fixture({
    freshInstall: true,
    chromeAvailable: false,
    edgeAvailable: true,
  });
  const edgeView = await edgeOnly.view();
  assert.equal(edgeView.settings.browser, 'edge');
  assert.equal(edgeView.settings.dailyTime, '17:00');
  assert.equal(edgeView.browserInfo.id, 'edge');
  assert.equal(edgeView.browserInfo.available, true);
  const added = await edgeOnly.call('add', { name: '首次 Edge', siteUrl: 'https://compatible.test' });
  assert.equal(added.ok, true, added.error);
  edgeOnly.model.status = { ready: true, marker: 'fresh-edge-1' };
  await edgeOnly.tickWatch();
  assert.equal(edgeOnly.saved.settings.browser, 'edge');
  assert.equal(edgeOnly.saved.accounts[0].browser, 'edge');

  const bothInstalled = await fixture({
    freshInstall: true,
    chromeAvailable: true,
    edgeAvailable: true,
  });
  const bothView = await bothInstalled.view();
  assert.equal(bothView.settings.browser, 'chrome');
  assert.equal(bothView.browserInfo.id, 'chrome');
});

test('renderer updates browser buttons, dialog labels and saves Chrome/Edge setting', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  assert.equal(html.includes('id="browserStatusNote"'), false);
  assert.equal(html.includes('data-browser-value="auto"'), false);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const elements = new Map();
  const calls = [];
  let onState;

  const makeNode = (tag, dataset = {}) => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    return {
      tagName: tag,
      dataset,
      value: '',
      checked: false,
      textContent: '',
      disabled: false,
      open: false,
      children: [],
      classList: {
        add: (n) => classes.add(n),
        remove: (n) => classes.delete(n),
        contains: (n) => classes.has(n),
        toggle(n, force) {
          const on = force === undefined ? !classes.has(n) : force;
          on ? classes.add(n) : classes.delete(n);
          return on;
        },
      },
      addEventListener(name, fn) {
        listeners.set(name, fn);
      },
      click() {
        listeners.get('click')?.();
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      getAttribute(k) {
        return attrs.get(k);
      },
      insertBefore(child, before) {
        const old = this.children.indexOf(child);
        if (old >= 0) this.children.splice(old, 1);
        const index = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(index, 0, child);
      },
      removeChild(child) {
        this.children.splice(this.children.indexOf(child), 1);
      },
      append(...children) {
        this.children.push(...children);
      },
      replaceChildren(...children) {
        this.children = children;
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

  const browserButtons = ['chrome', 'edge'].map((v) => makeNode('button', { browserValue: v }));
  const themeButtons = ['system', 'light', 'dark'].map((v) => makeNode('button', { themeValue: v }));
  const get = (id) => {
    assert.ok(ids.has(id), `missing id ${id}`);
    if (!elements.has(id)) elements.set(id, makeNode('element'));
    return elements.get(id);
  };

  const context = {
    document: {
      documentElement: { dataset: {} },
      getElementById: get,
      querySelectorAll: (sel) =>
        sel === '[data-browser-value]' ? browserButtons : sel === '[data-theme-value]' ? themeButtons : [],
      createElement: (tag) => makeNode(tag),
    },
    console,
    URL,
    window: {
      helper: {
        onState(fn) {
          onState = fn;
        },
        call: async (action, value) => {
          if (action === 'state') return new Promise(() => {});
          calls.push({ action, value });
          if (action === 'settings') return { ok: true, data: value };
          return { ok: true, data: true };
        },
      },
    },
    setTimeout: () => 1,
    clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), context);

  onState({
    today: '2026-12-21',
    accounts: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: '测试号',
        siteUrl: 'https://anyrouter.top',
        status: 'idle',
        message: '',
      },
    ],
    labels: {},
    logs: [],
    busy: false,
    adding: false,
    browserInfo: {
      preference: 'edge',
      id: 'edge',
      label: 'Edge',
      fullName: 'Microsoft Edge',
      available: true,
    },
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
      autoLaunchEnabled: false,
      theme: 'system',
      browser: 'edge',
    },
  });

  // Account row open button uses Edge.
  const row = get('accountList').children[0];
  const actions = row.children[2];
  assert.equal(actions.children[0].textContent, '打开 Edge');

  // Add account dialog submit button uses Edge.
  get('addAccount').onclick();
  assert.equal(get('submitAccount').textContent, '打开 Edge 登录');

  // Clicking Chrome and saving persists browser: 'chrome'.
  browserButtons[0].click();
  assert.equal(browserButtons[0].getAttribute('aria-checked'), 'true');
  assert.equal(browserButtons[1].getAttribute('aria-checked'), 'false');

  await get('settingsForm').onsubmit({ preventDefault() {} });
  const settingsCall = calls.find((c) => c.action === 'settings');
  assert.equal(settingsCall.value.browser, 'chrome');
});
