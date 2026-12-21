'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const {
  ChromeRuntime,
  profilePath,
  matchesBackgroundChromeCommandLine,
  terminateVerifiedBackgroundProcess,
} = require('../app/chrome-runtime.cjs');
const { ChromeProfiles } = require('../app/chrome.cjs');
const { createChromeWatcher } = require('../app/chrome-watcher.cjs');
const { DiagnosticLog, sanitizeLogText, sanitizeFields } = require('../app/diagnostic-log.cjs');
const {
  normalizeSiteUrl,
  sitePolicy,
  usesProfileCheckin,
  usesApiSession,
  checkinEndpointFor,
  consoleRoutesFor,
} = require('../app/sites.cjs');
const { normalizeSettings } = require('../app/core.cjs');
const { recoverState } = require('../app/state-store.cjs');
const { createAccountRecords } = require('../app/account-records.cjs');
const { fixture: mainFixture } = require('./main-fixture.cjs');

const ACCOUNT_A = { id: '11111111-1111-1111-1111-111111111111', name: '账号 A', siteUrl: 'https://anyrouter.top' };
const ACCOUNT_B = { id: '22222222-2222-2222-2222-222222222222', name: '账号 B', siteUrl: 'https://agentrouter.org' };

test('matchesBackgroundChromeCommandLine requires exact profile dir and headless flag', () => {
  const dir = path.resolve('C:/Users/tester/AppData/Roaming/CheckinHelper/chrome-profiles', ACCOUNT_A.id);
  assert.equal(
    matchesBackgroundChromeCommandLine(
      `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="${dir}" --remote-debugging-port=51234 --headless=new about:blank`,
      dir,
    ),
    true,
  );
  assert.equal(
    matchesBackgroundChromeCommandLine(
      `chrome.exe --user-data-dir=${dir.replaceAll('\\', '/')} --headless --no-first-run`,
      dir,
    ),
    true,
  );
  // Foreground window (no --headless) must never match.
  assert.equal(
    matchesBackgroundChromeCommandLine(`chrome.exe --user-data-dir="${dir}" --start-maximized`, dir),
    false,
  );
  // Different account or prefix collision must never match.
  assert.equal(
    matchesBackgroundChromeCommandLine(`chrome.exe --user-data-dir="${dir}-extra" --headless=new`, dir),
    false,
  );
  assert.equal(matchesBackgroundChromeCommandLine('notepad.exe C:\\temp\\notes.txt', dir), false);
});

test('terminateVerifiedBackgroundProcess kills only verified headless Chrome for the exact profile', async () => {
  const dir = path.resolve('C:/data/chrome-profiles', ACCOUNT_A.id);
  const calls = [];
  const verified = await terminateVerifiedBackgroundProcess(4242, dir, {
    platform: 'win32',
    runFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'powershell.exe') {
        return { stdout: `chrome.exe --user-data-dir="${dir}" --headless=new about:blank` };
      }
      return { stdout: '' };
    },
  });
  assert.equal(verified, true);
  assert.deepEqual(
    calls.map(([file]) => file),
    ['powershell.exe', 'taskkill.exe'],
  );
  assert.deepEqual(calls[1][1], ['/PID', '4242', '/T', '/F']);

  // PID reused by an unrelated process must never be killed.
  const reusedCalls = [];
  const refused = await terminateVerifiedBackgroundProcess(4242, dir, {
    platform: 'win32',
    runFile: async (file) => {
      reusedCalls.push(file);
      return { stdout: 'notepad.exe C:\\file.txt' };
    },
  });
  assert.equal(refused, false);
  assert.deepEqual(reusedCalls, ['powershell.exe']);

  // Process already gone returns true without calling taskkill.
  const goneCalls = [];
  const gone = await terminateVerifiedBackgroundProcess(4242, dir, {
    platform: 'win32',
    runFile: async (file) => {
      goneCalls.push(file);
      return { stdout: '' };
    },
  });
  assert.equal(gone, true);
  assert.deepEqual(goneCalls, ['powershell.exe']);
});

test('ChromeRuntime force-terminates stuck background Chrome on close and start, but never foreground windows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-runtime-hardening-'));
  try {
    let alive = true;
    const killed = [];
    const diagnostics = [];
    const runtime = new ChromeRuntime(
      root,
      () => ({ proxyMode: 'system' }),
      'C:\\Chrome\\chrome.exe',
      () => {
        const child = new EventEmitter();
        child.pid = 7788;
        child.unref = () => {};
        child.kill = () => {};
        return child;
      },
      async () => {
        throw new Error('CDP hung');
      },
    );
    runtime.onDiagnostic = (level, event, detail, fields) => diagnostics.push({ level, event, detail, fields });
    runtime.readUserAgent = async () => 'Mozilla/5.0 Chrome/130.0.0.0';
    runtime.terminateBackgroundProcess = async (pid, dir) => {
      killed.push({ pid, dir });
      alive = false;
      return true;
    };
    runtime.readEndpoint = async () => {
      if (alive) {
        const error = new Error('timeout');
        error.code = 'BROWSER_UNRESPONSIVE';
        throw error;
      }
      const error = new Error('refused');
      error.code = 'ECONNREFUSED';
      throw error;
    };

    const stuckBg = {
      port: 54321,
      browserPath: '/devtools/browser/stuck',
      browserUrl: 'ws://127.0.0.1:54321/devtools/browser/stuck',
      proxyKey: '["system",""]',
      background: true,
      siteUrl: ACCOUNT_A.siteUrl,
      pid: 9911,
    };
    runtime.runtimes.set(ACCOUNT_A.id, stuckBg);
    await runtime.closeBackground(ACCOUNT_A, { runtime: stuckBg });
    assert.equal(killed.length, 1);
    assert.equal(killed[0].pid, 9911);
    assert.equal(killed[0].dir, profilePath(runtime.root, ACCOUNT_A.id));
    assert.equal(runtime.runtimes.has(ACCOUNT_A.id), false);
    assert.ok(diagnostics.some((entry) => entry.event === 'chrome.force-terminate'));

    // Foreground window must NEVER be force-killed even when remove() cannot close it.
    alive = true;
    const stuckFg = { ...stuckBg, background: false, pid: 8822 };
    runtime.runtimes.set(ACCOUNT_A.id, stuckFg);
    runtime.current = async () => stuckFg;
    await assert.rejects(runtime.remove(ACCOUNT_A), /CDP hung/);
    assert.equal(killed.length, 1);

    // start() recovers from a stale unresponsive background connection.json and records the new pid.
    alive = true;
    let phase = 'stale';
    const dirB = profilePath(runtime.root, ACCOUNT_B.id);
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(
      path.join(dirB, 'connection.json'),
      JSON.stringify({
        port: 54322,
        browserPath: '/devtools/browser/old',
        proxyKey: '["system",""]',
        background: true,
        siteUrl: ACCOUNT_B.siteUrl,
        pid: 6655,
      }),
    );
    const runtimeB = new ChromeRuntime(
      root,
      () => ({ proxyMode: 'system' }),
      'C:\\Chrome\\chrome.exe',
      () => {
        const child = new EventEmitter();
        child.pid = 7788;
        child.unref = () => {};
        child.kill = () => {};
        phase = 'new';
        return child;
      },
      async () => ({ call: async () => ({}), close() {} }),
    );
    runtimeB.readUserAgent = async () => 'Mozilla/5.0 Chrome/130.0.0.0';
    runtimeB.terminateBackgroundProcess = async (pid) => {
      killed.push({ pid, dir: dirB });
      alive = false;
      return true;
    };
    runtimeB.readEndpoint = async (port) => {
      if (phase === 'stale') {
        if (alive) {
          const error = new Error('hung');
          error.code = 'BROWSER_UNRESPONSIVE';
          throw error;
        }
        const error = new Error('closed');
        error.code = 'ECONNREFUSED';
        throw error;
      }
      return { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fresh` };
    };
    const started = await runtimeB.start(ACCOUNT_B, { background: true });
    assert.equal(started.pid, 7788);
    assert.equal(killed.at(-1).pid, 6655);
    const saved = JSON.parse(fs.readFileSync(path.join(dirB, 'connection.json'), 'utf8'));
    assert.equal(saved.pid, 7788);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchChromeLogin probes multiple watched accounts in parallel and isolates per-account failures', async () => {
  const enqueued = [];
  const started = [];
  let releaseSlow;
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  const watches = new Map([
    [ACCOUNT_A.id, ''],
    [ACCOUNT_B.id, ''],
  ]);
  const state = { accounts: [{ ...ACCOUNT_A }, { ...ACCOUNT_B }] };
  const { watchChromeLogin } = createChromeWatcher({
    getState: () => state,
    isQuitting: () => false,
    Date,
    chromeProfiles: {
      loginStatus: async (account) => {
        started.push(account.id);
        if (account.id === ACCOUNT_A.id) {
          await slowGate;
          throw new Error('window hung');
        }
        return { ready: true, marker: 'b-ready' };
      },
      stopRememberingLogin() {},
    },
    loginCredentials: null,
    enrollment: { draftAccounts: new Map(), isActive: () => false },
    queue: { run: () => Promise.resolve() },
    isAccountBusy: () => false,
    chromeLoginWatches: watches,
    apiSessions: { invalidate() {} },
    isProfileCheckin: (a) => a.id === ACCOUNT_A.id,
    supportsPasswordLogin: () => false,
    siteFor: (a) => a.siteUrl,
    completedToday: () => false,
    cooling: () => false,
    autoPaused: () => false,
    enqueueCheck: (id, source) => enqueued.push({ id, source }),
    saveState() {},
    publish() {},
    safeMessage: (s) => String(s || ''),
  });

  const tick = watchChromeLogin();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Both probes must have started concurrently before the slow one finishes.
  assert.deepEqual(started, [ACCOUNT_A.id, ACCOUNT_B.id]);
  releaseSlow();
  await tick;
  assert.deepEqual(enqueued, [{ id: ACCOUNT_B.id, source: 'login' }]);
  assert.equal(watches.has(ACCOUNT_B.id), false);
  assert.equal(watches.has(ACCOUNT_A.id), true);
});

test('ChromeProfiles.loginStatus sets a short 4s defaultTimeout on the CDP connection', async () => {
  let observedTimeout = null;
  const profiles = new ChromeProfiles('unused', () => ({ proxyMode: 'system' }));
  profiles.page = async () => ({
    connection: {
      defaultTimeout: 26000,
      evaluate: async function () {
        observedTimeout = this.defaultTimeout;
        return { ready: false, marker: '' };
      },
      close() {},
    },
  });
  const result = await profiles.loginStatus(ACCOUNT_B);
  assert.deepEqual(result, { ready: false, marker: '' });
  assert.equal(observedTimeout, 4000);
});

test('DiagnosticLog redacts sensitive values and rotates files when exceeding maxBytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-diag-log-'));
  try {
    assert.equal(sanitizeLogText('fail Bearer abc.def password=secret\nnext'), 'fail [redacted] [redacted] next');
    assert.deepEqual(sanitizeFields({ site: 'https://anyrouter.top', password: 'raw', cookie: 'sid=1', code: 500 }), {
      site: 'https://anyrouter.top',
      password: '[redacted]',
      cookie: '[redacted]',
      code: 500,
    });

    const log = new DiagnosticLog(dir, { maxBytes: 220 });
    log.warn('test.first', 'token=abc12345 failed', { password: 'hidden', site: 'https://agentrouter.org' });
    log.warn('test.second', 'a'.repeat(160));
    log.warn('test.third', 'b'.repeat(160));

    const current = fs.readFileSync(path.join(dir, 'diagnostic.log'), 'utf8');
    const rotated = fs.readFileSync(path.join(dir, 'diagnostic.log.1'), 'utf8');
    assert.doesNotMatch(current + rotated, /abc12345|hidden/);
    assert.match(current, /test\.third/);
    assert.ok(rotated.length > 0);

    const disabledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-diag-disabled-'));
    try {
      const disabled = new DiagnosticLog(disabledDir, { enabled: false });
      disabled.error('test.off', 'must not write');
      assert.equal(fs.existsSync(path.join(disabledDir, 'diagnostic.log')), false);
    } finally {
      fs.rmSync(disabledDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeSiteUrl rejects remote plaintext HTTP while still allowing loopback HTTP for local testing', () => {
  assert.equal(normalizeSiteUrl('https://compatible.example.org/console'), 'https://compatible.example.org');
  assert.equal(normalizeSiteUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normalizeSiteUrl('http://localhost:3000/console'), 'http://localhost:3000');
  assert.equal(normalizeSiteUrl('http://[::1]:3000'), 'http://[::1]:3000');
  for (const unsafe of ['http://example.org', 'http://agentrouter.org', 'http://192.168.1.10:3000']) {
    assert.throws(() => normalizeSiteUrl(unsafe), /HTTPS/);
  }
});

test('renderer displays app version and expands non-success log details only on click', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const elements = new Map();
  let onState;
  const makeNode = (tag) => {
    const classes = new Set();
    const attrs = new Map();
    const node = {
      tagName: tag,
      value: '',
      textContent: '',
      disabled: false,
      open: false,
      children: [],
      listeners: new Map(),
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle(name, force) {
          const enabled = force === undefined ? !classes.has(name) : force;
          enabled ? classes.add(name) : classes.delete(name);
          return enabled;
        },
      },
      addEventListener(name, fn) {
        this.listeners.set(name, fn);
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name);
      },
      insertBefore(child, before) {
        const old = this.children.indexOf(child);
        if (old >= 0) this.children.splice(old, 1);
        const index = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(index, 0, child);
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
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
    return node;
  };
  for (const id of ids) elements.set(id, makeNode('div'));

  const baseState = {
    version: '1.9.42',
    today: '2026-12-20',
    settings: {
      proxyMode: 'system',
      proxyServer: 'http://127.0.0.1:7897',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
    },
    accounts: [],
    logs: [
      {
        id: 'log-ok',
        accountId: ACCOUNT_A.id,
        name: '账号 A',
        status: 'success',
        message: '今日签到已确认。',
        at: '2026-12-20T01:00:00.000Z',
        operation: 'checkin',
      },
      {
        id: 'log-err',
        accountId: ACCOUNT_B.id,
        name: '账号 B',
        status: 'error',
        message: '网站服务异常（HTTP 502），请稍后重试。',
        at: '2026-12-20T01:01:00.000Z',
        operation: 'checkin',
      },
    ],
    labels: { success: '今日已签到', error: '签到未完成' },
    busy: false,
    adding: false,
    pendingAdd: null,
    addOutcome: null,
    nextRun: '',
    warning: '',
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), {
    document: {
      getElementById: (id) => elements.get(id),
      querySelectorAll: () => [],
      createElement: (tag) => makeNode(tag),
    },
    window: {
      helper: {
        call: async (action) => (action === 'state' ? { ok: true, data: baseState } : { ok: true, data: {} }),
        onState: (cb) => {
          onState = cb;
        },
      },
    },
    URL,
    Intl,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(elements.get('appVersion').textContent, 'v1.9.42');
  assert.equal(elements.get('appVersion').classList.contains('hidden'), false);

  const rows = elements.get('logsList').children;
  assert.equal(rows.length, 2);
  // Newest first: log-err then log-ok.
  const errorRow = rows[0];
  const successRow = rows[1];
  assert.equal(successRow.classList.contains('is-expandable'), false);
  assert.equal(errorRow.classList.contains('is-expandable'), true);
  // Collapsed by default: account name + site badge only, no detail message node rendered yet.
  const errorDetail = errorRow.children[1];
  assert.equal(errorDetail.children.length, 2);

  // Clicking expands the failure reason; clicking again collapses it.
  errorRow.listeners.get('click')();
  assert.equal(errorRow.classList.contains('is-expanded'), true);
  assert.equal(errorRow.getAttribute('aria-expanded'), 'true');
  assert.equal(errorDetail.children.length, 3);
  assert.equal(errorDetail.children[2].textContent, '网站服务异常（HTTP 502），请稍后重试。');

  // Re-rendering with an updated log list preserves expanded state for the same log id.
  onState({ ...baseState, logs: [...baseState.logs, { ...baseState.logs[0], id: 'log-ok-2' }] });
  const rerenderedErrorRow = elements.get('logsList').children[1];
  assert.equal(rerenderedErrorRow.classList.contains('is-expanded'), true);
  assert.equal(rerenderedErrorRow.children[1].children[2].textContent, '网站服务异常（HTTP 502），请稍后重试。');

  rerenderedErrorRow.listeners.get('click')();
  assert.equal(rerenderedErrorRow.classList.contains('is-expanded'), false);
  assert.equal(rerenderedErrorRow.children[1].children.length, 2);
});

test('custom proxy UI is removed and legacy valid custom proxy configs migrate cleanly to system', () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  assert.equal(html.includes('id="proxyMode"'), false);
  assert.equal(html.includes('id="proxyServer"'), false);
  assert.equal(html.includes('id="themePicker"'), true);
  assert.equal(normalizeSettings({ dailyTime: '19:00' }).proxyMode, 'system');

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
    },
    accounts: [],
    logs: [],
    siteProtection: {},
    sitePacing: {},
  };
  const migrated = recoverState(
    {
      ...structuredClone(defaults),
      settings: { ...defaults.settings, proxyMode: 'custom', proxyServer: 'http://127.0.0.1:7890' },
    },
    defaults,
  );
  assert.equal(migrated.state.settings.proxyMode, 'system');
  assert.equal(migrated.state.settings.proxyServer, '');
  assert.deepEqual(migrated.warnings, []);
});

test('autoLaunchEnabled and theme settings validate, recover, preview and persist cleanly', async () => {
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
    },
    accounts: [],
    logs: [],
    siteProtection: {},
    sitePacing: {},
  };
  assert.equal(normalizeSettings({ proxyMode: 'system', dailyTime: '19:00' }).autoLaunchEnabled, false);
  assert.equal(normalizeSettings({ proxyMode: 'system', dailyTime: '19:00' }).theme, 'system');
  assert.equal(
    normalizeSettings({ proxyMode: 'system', dailyTime: '19:00', autoLaunchEnabled: true, theme: 'dark' }).theme,
    'dark',
  );
  assert.throws(() => normalizeSettings({ proxyMode: 'system', dailyTime: '19:00', theme: 'neon' }), /外观主题/);

  const badRecovered = recoverState(
    {
      ...structuredClone(defaults),
      settings: { ...defaults.settings, autoLaunchEnabled: 'yes', theme: 'sepia' },
    },
    defaults,
  );
  assert.equal(badRecovered.state.settings.autoLaunchEnabled, false);
  assert.equal(badRecovered.state.settings.theme, 'system');
  assert.ok(badRecovered.warnings.some((w) => w.includes('autoLaunchEnabled')));
  assert.ok(badRecovered.warnings.some((w) => w.includes('外观主题')));

  const h = await mainFixture({ argv: ['--hidden'], darkTheme: true });
  // --hidden skips showing main window on ready-to-show; dark theme applies dark window chrome.
  assert.equal(h.windowEvents.has('ready-to-show'), false);
  assert.equal(h.windowOptions.backgroundColor, '#101718');
  assert.equal(h.windowOptions.titleBarOverlay.color, '#101718');

  // Previewing light theme immediately updates window chrome without persisting yet.
  const previewRes = await h.call('previewTheme', { theme: 'light' });
  assert.equal(previewRes.ok, true);
  assert.ok(h.themeUpdates.some((u) => u.backgroundColor === '#f3f7f7'));
  const badPreview = await h.call('previewTheme', { theme: 'invalid' });
  assert.equal(badPreview.ok, false);

  const enabledRes = await h.call('settings', {
    dailyEnabled: false,
    dailyTime: '19:00',
    startupEnabled: true,
    notificationsEnabled: true,
    autoLaunchEnabled: true,
    theme: 'dark',
  });
  assert.equal(enabledRes.ok, true);
  assert.equal(h.saved.settings.proxyMode, 'system');
  assert.equal(h.saved.settings.autoLaunchEnabled, true);
  assert.equal(h.saved.settings.theme, 'dark');
  assert.equal(h.loginItemCalls.length, 1);
  assert.deepEqual([...h.loginItemCalls[0].args], ['--hidden']);
  assert.equal(h.loginItemCalls[0].openAtLogin, true);

  // If setLoginItemSettings throws, settings are not saved and the error is returned.
  const failing = await mainFixture({ loginItemError: new Error('policy blocked') });
  const failedRes = await failing.call('settings', {
    dailyEnabled: false,
    dailyTime: '19:00',
    startupEnabled: true,
    notificationsEnabled: true,
    autoLaunchEnabled: true,
    theme: 'light',
  });
  assert.equal(failedRes.ok, false);
  assert.match(failedRes.error, /开机自启/);
  assert.equal(failing.saved.settings.autoLaunchEnabled, undefined);
});

test('renderer expands account badge details on click without adding default text or title attributes', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const elements = new Map();
  let onState;
  const makeNode = (tag) => {
    const classes = new Set();
    const attrs = new Map();
    return {
      tagName: tag,
      value: '',
      textContent: '',
      disabled: false,
      open: false,
      children: [],
      listeners: new Map(),
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle(name, force) {
          const enabled = force === undefined ? !classes.has(name) : force;
          enabled ? classes.add(name) : classes.delete(name);
          return enabled;
        },
      },
      addEventListener(name, fn) {
        this.listeners.set(name, fn);
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name);
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      insertBefore(child, before) {
        const old = this.children.indexOf(child);
        if (old >= 0) this.children.splice(old, 1);
        const index = before ? this.children.indexOf(before) : this.children.length;
        this.children.splice(index, 0, child);
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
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
  for (const id of ids) elements.set(id, makeNode('div'));

  const baseState = {
    version: '1.9.47',
    today: '2026-12-20',
    settings: {
      proxyMode: 'system',
      proxyServer: '',
      dailyEnabled: false,
      dailyTime: '19:00',
      startupEnabled: true,
      notificationsEnabled: true,
      autoLaunchEnabled: false,
      theme: 'system',
    },
    accounts: [
      {
        ...ACCOUNT_A,
        status: 'challenge',
        message: '需要滑块验证，请点击「打开 Chrome」完成后重试。',
      },
    ],
    logs: [],
    labels: { challenge: '需要网页验证', success: '今日已签到' },
    busy: false,
    adding: false,
    pendingAdd: null,
    addOutcome: null,
    nextRun: '',
    warning: '',
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), {
    document: {
      documentElement: { dataset: {} },
      getElementById: (id) => elements.get(id),
      querySelectorAll: () => [],
      createElement: (tag) => makeNode(tag),
    },
    window: {
      helper: {
        call: async (action) => (action === 'state' ? { ok: true, data: baseState } : { ok: true, data: {} }),
        onState: (cb) => {
          onState = cb;
        },
      },
    },
    URL,
    Intl,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
  });
  await new Promise((resolve) => setImmediate(resolve));

  const row = elements.get('accountList').children[0];
  const info = row.children[1];
  const nameWrap = info.children[0];
  const badge = nameWrap.children[1];
  assert.equal(badge.textContent, '需要网页验证');
  assert.equal(badge.getAttribute('title'), undefined);
  assert.equal(badge.getAttribute('role'), 'button');
  assert.equal(badge.getAttribute('aria-expanded'), 'false');
  assert.equal(info.children.length, 2);

  // Clicking badge expands the detailed reason under account-info.
  badge.listeners.get('click')();
  assert.equal(badge.getAttribute('aria-expanded'), 'true');
  assert.equal(info.children.length, 3);
  assert.equal(info.children[2].textContent, '需要滑块验证，请点击「打开 Chrome」完成后重试。');

  // Once the account succeeds today, the expanded message automatically clears.
  onState({
    ...baseState,
    accounts: [{ ...ACCOUNT_A, status: 'already', message: '', lastSuccessDay: baseState.today }],
  });
  assert.equal(info.children.length, 2);
});

test('sitePolicy exposes declarative site capabilities and createAccountRecords deduplicates logs', () => {
  const any = sitePolicy('https://anyrouter.top');
  const agent = sitePolicy('https://agentrouter.org');
  const custom = sitePolicy('https://compatible.example.org');
  assert.equal(any.usesProfileCheckin, true);
  assert.equal(any.openPath, '/profile');
  assert.equal(agent.fallbackProbePath, '/api/status');
  assert.equal(agent.reusesPageForRelogin, true);
  assert.equal(custom.fallbackProbePath, '/');
  assert.equal(custom.reusesPageForRelogin, false);

  const account = { ...ACCOUNT_B, status: 'idle', message: '' };
  const state = { accounts: [account], logs: [] };
  const warnings = [];
  let saves = 0;
  let publishes = 0;
  const records = createAccountRecords({
    getState: () => state,
    crypto: { randomUUID: () => `id-${state.logs.length + 1}` },
    Date,
    siteFor: (a) => a.siteUrl,
    beijingClock: () => ({ day: '2026-12-20', time: '12:00' }),
    safeMessage: (v) => String(v || ''),
    checkinMessage: () => 'fixed',
    normalizeBalance: (v) => (typeof v === 'number' ? v : null),
    isAllowedVerificationEndpoint: () => false,
    networkFailure: () => ({ connectionFailure: false }),
    protection: { pauseRequests() {}, recordRiskSignal() {}, clearSite() {} },
    diagnosticLog: { warn: (...args) => warnings.push(args) },
    saveState: () => saves++,
    publish: () => publishes++,
  });
  records.record(account, { status: 'error', message: 'HTTP 502' });
  records.record(account, { status: 'error', message: 'HTTP 502' });
  assert.equal(state.logs.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(saves, 2);
  assert.equal(publishes, 2);
});

test('custom sites opting into profile mode use /profile routing, skip API session and navigate directly to /profile', async () => {
  const customProfile = {
    id: '33333333-3333-3333-3333-333333333333',
    name: '自建新版站',
    siteUrl: 'https://custom-profile.example.org',
    checkinMode: 'profile',
  };
  assert.equal(usesProfileCheckin(customProfile), true);
  assert.equal(usesApiSession(customProfile), false);
  assert.equal(checkinEndpointFor(customProfile), null);
  assert.equal(consoleRoutesFor(customProfile).consoleRoute.test('/profile'), true);

  const navigated = [];
  const profiles = new ChromeProfiles('unused', () => ({ proxyMode: 'system' }));
  profiles.page = async () => ({
    info: { id: 'tab-1' },
    connection: {
      call: async (method, params) => {
        if (method === 'Browser.getWindowForTarget') return { windowId: 1, bounds: { windowState: 'normal' } };
        if (method === 'Page.navigate') navigated.push(params.url);
        return {};
      },
      close() {},
    },
  });
  await profiles.open(customProfile);
  assert.deepEqual(navigated, ['https://custom-profile.example.org/profile']);
});

