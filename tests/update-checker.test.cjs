'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const {
  RELEASES_URL,
  LATEST_RELEASE_WEB,
  LATEST_RELEASE_API,
  parseVersion,
  compareVersions,
  isNewerVersion,
  safeReleaseUrl,
  tagFromReleaseUrl,
  createUpdateChecker,
} = require('../app/update-checker.cjs');
const {
  installerFileName,
  releaseDownloadUrl,
  parseSha256Sums,
  isInstalledApp,
  buildUpdateScript,
  downloadAndVerifyUpdate,
  launchUpdateInstaller,
} = require('../app/update-installer.cjs');
const { fixture } = require('./main-fixture.cjs');

test('parseVersion and compareVersions handle standard and v-prefixed semver tags', () => {
  assert.deepEqual(parseVersion('1.0.0'), [1, 0, 0]);
  assert.deepEqual(parseVersion('v1.2.10'), [1, 2, 10]);
  assert.deepEqual(parseVersion(' V2.0.3 '), [2, 0, 3]);
  assert.equal(parseVersion('v1.0.0-beta.1'), null);
  assert.equal(parseVersion('invalid'), null);
  assert.equal(parseVersion(''), null);

  assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(compareVersions('1.10.0', '1.2.0'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);

  assert.equal(isNewerVersion('v1.0.1', '1.0.0'), true);
  assert.equal(isNewerVersion('v1.0.0', '1.0.0'), false);
  assert.equal(isNewerVersion('v0.9.9', '1.0.0'), false);
  assert.equal(isNewerVersion('v1.1.0-rc.1', '1.0.0'), false);
});

test('safeReleaseUrl allows only GitHub release links for this repository', () => {
  const valid = 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.1';
  assert.equal(safeReleaseUrl(valid), valid);
  assert.equal(safeReleaseUrl(RELEASES_URL), RELEASES_URL);
  assert.equal(safeReleaseUrl('https://evil.example/releases/tag/v1.0.1'), RELEASES_URL);
  assert.equal(safeReleaseUrl('https://github.com/other/repo/releases/tag/v1.0.1'), RELEASES_URL);
  assert.equal(safeReleaseUrl('javascript:alert(1)'), RELEASES_URL);
  assert.equal(safeReleaseUrl(''), RELEASES_URL);
});

test('createUpdateChecker detects newer GitHub release and ignores drafts, prereleases, and errors', async () => {
  const changes = [];
  let response = {
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.0.1',
      html_url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.1',
      draft: false,
      prerelease: false,
    }),
  };
  const checker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async () => response,
    onChange: (next) => changes.push(next),
  });

  const found = await checker.check();
  assert.equal(found.checked, true);
  assert.equal(found.available, true);
  assert.equal(found.version, '1.0.1');
  assert.equal(found.url, 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.1');
  assert.equal(changes.length, 1);

  response = {
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.0.2',
      html_url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.2',
      draft: false,
      prerelease: true,
    }),
  };
  const prerelease = await checker.check();
  assert.equal(prerelease.checked, true);
  assert.equal(prerelease.available, false);
  assert.equal(prerelease.version, '');

  response = { ok: false, status: 404, json: async () => ({}) };
  const notFound = await checker.check();
  assert.equal(notFound.checked, true);
  assert.equal(notFound.available, false);

  const failingChecker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const failed = await failingChecker.check();
  assert.equal(failed.checked, false);
  assert.equal(failed.available, false);
  assert.match(failed.error, /ECONNREFUSED/);
});

test('createUpdateChecker uses GitHub web releases/latest first, handles redirect URLs, and falls back to API', async () => {
  assert.equal(tagFromReleaseUrl('https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.2.3'), 'v1.2.3');
  assert.equal(tagFromReleaseUrl('https://github.com/other/repo/releases/tag/v1.2.3'), '');

  // Web JSON response (without html_url) succeeds without touching api.github.com.
  const requested = [];
  const webChecker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async (url) => {
      requested.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 1, tag_name: 'v1.0.2' }),
      };
    },
  });
  const webRes = await webChecker.check();
  assert.deepEqual(requested, [LATEST_RELEASE_WEB]);
  assert.equal(webRes.checked, true);
  assert.equal(webRes.available, true);
  assert.equal(webRes.version, '1.0.2');
  assert.equal(webRes.url, 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.2');

  // Redirected HTML response extracts tag from response.url.
  const redirectChecker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.3',
      json: async () => {
        throw new SyntaxError('not json');
      },
    }),
  });
  const redirRes = await redirectChecker.check();
  assert.equal(redirRes.checked, true);
  assert.equal(redirRes.available, true);
  assert.equal(redirRes.version, '1.0.3');

  // If web endpoint fails, falls back to API endpoint.
  const fallbackUrls = [];
  const fallbackChecker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async (url) => {
      fallbackUrls.push(url);
      if (url === LATEST_RELEASE_WEB) return { ok: false, status: 503 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.0.4',
          html_url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.4',
        }),
      };
    },
  });
  const fbRes = await fallbackChecker.check();
  assert.deepEqual(fallbackUrls, [LATEST_RELEASE_WEB, LATEST_RELEASE_API]);
  assert.equal(fbRes.checked, true);
  assert.equal(fbRes.version, '1.0.4');
});

test('createUpdateChecker deduplicates concurrent check requests', async () => {
  let calls = 0;
  let resolveFetch;
  const checker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: () => {
      calls++;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    },
  });
  const first = checker.check();
  const second = checker.check();
  assert.equal(calls, 1);
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.1.0',
      html_url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.1.0',
    }),
  });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.version, '1.1.0');
  assert.equal(b.version, '1.1.0');
});

test('main process exposes update state via IPC and opens validated release URL', async () => {
  const f = await fixture({
    appVersion: '1.0.0',
    updateFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.0.2',
        html_url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.2',
        draft: false,
        prerelease: false,
      }),
    }),
  });

  const initial = await f.call('state');
  assert.equal(initial.ok, true);
  assert.equal(initial.data.version, '1.0.0');
  assert.equal(initial.data.update.available, false);

  const check = await f.call('checkUpdate');
  assert.equal(check.ok, true);
  assert.equal(check.data.checked, true);
  assert.equal(check.data.available, true);
  assert.equal(check.data.version, '1.0.2');

  const updated = await f.call('state');
  assert.equal(updated.data.update.available, true);
  assert.equal(updated.data.update.version, '1.0.2');

  const open = await f.call('openRelease');
  assert.equal(open.ok, true);
  assert.deepEqual(f.openedExternalUrls, ['https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.2']);
});

test('renderer shows red dot + tooltip on version button when newer version is available and installs on click', async () => {
  const elements = new Map();
  const makeClassList = () => {
    const classes = new Set();
    return {
      add: (...list) => list.forEach((c) => classes.add(c)),
      remove: (...list) => list.forEach((c) => classes.delete(c)),
      toggle: (name, force) => {
        if (force === undefined) classes.has(name) ? classes.delete(name) : classes.add(name);
        else force ? classes.add(name) : classes.delete(name);
      },
      contains: (name) => classes.has(name),
    };
  };
  const makeNode = () => {
    const attrs = new Map();
    return {
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      title: '',
      className: '',
      dataset: {},
      style: { setProperty() {} },
      children: [],
      classList: makeClassList(),
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute: (k) => attrs.get(k) ?? '',
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = [...nodes];
      },
      addEventListener() {},
      showModal() {},
      close() {},
      focus() {},
    };
  };
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  assert.doesNotMatch(html, /id="updateNotice"/);
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(match[1], makeNode());
  }

  const calls = [];
  let onState = null;
  const baseState = {
    version: '1.0.0',
    update: { available: false, version: '', url: RELEASES_URL, status: 'idle', progress: null, error: '' },
    today: '2026-12-21',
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
    labels: {},
    busy: false,
    adding: false,
    pendingAdd: null,
    addOutcome: null,
    nextRun: '',
    warning: '',
  };

  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8'), {
    document: {
      documentElement: makeNode(),
      getElementById: (id) => elements.get(id),
      querySelectorAll: () => [],
      createElement: () => makeNode(),
    },
    window: {
      helper: {
        call: async (action) => {
          calls.push(action);
          if (action === 'state') return { ok: true, data: baseState };
          if (action === 'checkUpdate') {
            return { ok: true, data: { checked: true, available: true, version: '1.0.1' } };
          }
          if (action === 'installUpdate') {
            return { ok: true, data: { started: true, silent: true } };
          }
          return { ok: true, data: { opened: true } };
        },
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

  const versionNode = elements.get('appVersion');
  assert.equal(versionNode.textContent, 'v1.0.0');
  assert.equal(versionNode.classList.contains('has-update'), false);
  assert.equal(versionNode.getAttribute('data-tooltip'), '点击检查更新');

  // Clicking when no update is known runs checkUpdate.
  await versionNode.onclick();
  assert.deepEqual(calls.slice(1), ['checkUpdate']);

  // Once update is available, version button gets red dot + hover tooltip and triggers installUpdate on click.
  onState({
    ...baseState,
    update: {
      available: true,
      version: '1.0.1',
      url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.1',
      status: 'idle',
      progress: null,
      error: '',
    },
  });
  assert.equal(versionNode.textContent, 'v1.0.0');
  assert.equal(versionNode.classList.contains('has-update'), true);
  assert.equal(versionNode.getAttribute('data-tooltip'), '发现新版本 v1.0.1，点击更新');

  await versionNode.onclick();
  assert.deepEqual(calls.slice(1), ['checkUpdate', 'installUpdate']);

  // Downloading / verifying / installing states show live progress and disable button.
  onState({
    ...baseState,
    update: {
      available: true,
      version: '1.0.1',
      url: RELEASES_URL,
      status: 'downloading',
      progress: 42,
      error: '',
    },
  });
  assert.equal(versionNode.textContent, '更新中 42%');
  assert.equal(versionNode.getAttribute('data-tooltip'), '正在下载 v1.0.1（42%）');
  assert.equal(versionNode.classList.contains('has-update'), false);
  assert.equal(versionNode.classList.contains('is-updating'), true);
  assert.equal(versionNode.disabled, true);

  onState({
    ...baseState,
    update: {
      available: true,
      version: '1.0.1',
      url: RELEASES_URL,
      status: 'installing',
      progress: 100,
      error: '',
    },
  });
  assert.equal(versionNode.textContent, '正在重启…');
  assert.equal(versionNode.getAttribute('data-tooltip'), '正在安装 v1.0.1 并重启…');
});

test('update-installer validates release URLs, parses SHA256SUMS, and builds safe update scripts', () => {
  assert.equal(installerFileName('v1.0.2'), 'CheckinHelper-Setup-1.0.2.exe');
  assert.equal(
    releaseDownloadUrl('1.0.2', 'CheckinHelper-Setup-1.0.2.exe'),
    'https://github.com/xiay6763-bit/checkin-helper/releases/download/v1.0.2/CheckinHelper-Setup-1.0.2.exe',
  );
  assert.equal(
    releaseDownloadUrl('v1.0.2', 'SHA256SUMS.txt'),
    'https://github.com/xiay6763-bit/checkin-helper/releases/download/v1.0.2/SHA256SUMS.txt',
  );
  assert.throws(() => releaseDownloadUrl('1.0.2', 'evil.exe'), /不允许下载/);
  assert.throws(() => releaseDownloadUrl('1.0.2-beta', 'SHA256SUMS.txt'), /无效的目标版本号/);

  const validHash = 'a'.repeat(64);
  assert.equal(parseSha256Sums(`${validHash}  CheckinHelper-Setup-1.0.2.exe\r\n`, 'CheckinHelper-Setup-1.0.2.exe'), validHash);
  assert.equal(
    parseSha256Sums(`${validHash.toUpperCase()} *dist/CheckinHelper-Setup-1.0.2.exe`, 'CheckinHelper-Setup-1.0.2.exe'),
    validHash,
  );
  assert.equal(parseSha256Sums('not-a-hash CheckinHelper-Setup-1.0.2.exe', 'CheckinHelper-Setup-1.0.2.exe'), '');

  const silentScript = buildUpdateScript({
    pid: 4321,
    installerPath: "C:\\Temp\\o'clock\\CheckinHelper-Setup-1.0.2.exe",
    exePath: 'C:\\Users\\Demo\\AppData\\Local\\Programs\\CheckinHelper\\签到助手.exe',
    installDir: 'C:\\Users\\Demo\\AppData\\Local\\Programs\\CheckinHelper',
    silent: true,
  });
  assert.equal(silentScript.startsWith('\uFEFF'), true);
  assert.match(silentScript, /\$targetPid = 4321/);
  assert.match(silentScript, /o''clock/);
  assert.match(silentScript, /\/VERYSILENT/);
  assert.match(silentScript, /Start-Process -FilePath \$exePath/);
});

test('downloadAndVerifyUpdate streams installer, checks SHA256, rejects mismatches, and launches updater script', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-update-test-'));
  try {
    const payload = Buffer.from('fake-installer-binary-content-1234567890');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const progressEvents = [];

    const makeStreamBody = (buf) => {
      const mid = Math.floor(buf.length / 2);
      const chunks = [buf.subarray(0, mid), buf.subarray(mid)];
      let idx = 0;
      return {
        getReader() {
          return {
            async read() {
              if (idx >= chunks.length) return { done: true, value: undefined };
              return { done: false, value: chunks[idx++] };
            },
            releaseLock() {},
          };
        },
      };
    };

    const downloaded = await downloadAndVerifyUpdate({
      version: '1.0.2',
      currentVersion: '1.0.1',
      tempDir: tempRoot,
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (url) => {
        if (url.endsWith('/SHA256SUMS.txt')) {
          return { ok: true, status: 200, text: async () => `${sha256}  CheckinHelper-Setup-1.0.2.exe\n` };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(payload.length) }),
          body: makeStreamBody(payload),
        };
      },
    });
    assert.equal(downloaded.version, '1.0.2');
    assert.equal(downloaded.sha256, sha256);
    assert.equal(fs.existsSync(downloaded.installerPath), true);
    assert.deepEqual(fs.readFileSync(downloaded.installerPath), payload);
    assert.ok(progressEvents.some((e) => e.stage === 'downloading'));
    assert.ok(progressEvents.some((e) => e.stage === 'verifying' && e.progress === 100));

    // Corrupt hash must fail and clean up partial file.
    await assert.rejects(
      downloadAndVerifyUpdate({
        version: '1.0.3',
        tempDir: tempRoot,
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS.txt')) {
            return { ok: true, status: 200, text: async () => `${'0'.repeat(64)}  CheckinHelper-Setup-1.0.3.exe\n` };
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(payload.length) }),
            arrayBuffer: async () => payload,
          };
        },
      }),
      /完整性校验失败/,
    );
    const updateDir = path.join(tempRoot, 'CheckinHelper-update');
    assert.equal(fs.readdirSync(updateDir).some((f) => f.endsWith('.part')), false);

    // isInstalledApp distinguishes installed dir with unins000.exe from portable dir.
    const installedDir = path.join(tempRoot, 'installed');
    const portableDir = path.join(tempRoot, 'portable');
    fs.mkdirSync(installedDir);
    fs.mkdirSync(portableDir);
    fs.writeFileSync(path.join(installedDir, 'unins000.exe'), '');
    assert.equal(isInstalledApp(path.join(installedDir, '签到助手.exe')), true);
    assert.equal(isInstalledApp(path.join(portableDir, '签到助手.exe')), false);

    // launchUpdateInstaller writes UTF-8 BOM script and invokes hidden detached powershell.
    const spawned = [];
    const launched = launchUpdateInstaller({
      installerPath: downloaded.installerPath,
      execPath: path.join(installedDir, '签到助手.exe'),
      pid: 9999,
      tempDir: tempRoot,
      spawnImpl: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { unref() {} };
      },
    });
    assert.equal(launched.launched, true);
    assert.equal(launched.silent, true);
    assert.equal(fs.existsSync(launched.scriptPath), true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, 'powershell.exe');
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(spawned[0].opts.windowsHide, true);
    assert.ok(spawned[0].args.includes(launched.scriptPath));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('createUpdateChecker.install manages state transitions, deduplicates calls, and resets on error', async () => {
  const states = [];
  let failOnce = true;
  const checker = createUpdateChecker({
    currentVersion: '1.0.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ tag_name: 'v1.0.2' }),
    }),
    installImpl: async ({ version, onProgress }) => {
      onProgress({ stage: 'downloading', progress: 30 });
      if (failOnce) {
        failOnce = false;
        throw new Error('network dropped');
      }
      onProgress({ stage: 'verifying', progress: 100 });
      return { silent: true, version };
    },
    onChange: (next) => states.push(next),
  });

  await assert.rejects(checker.install(), /network dropped/);
  assert.equal(checker.state().status, 'idle');
  assert.equal(checker.state().available, true);
  assert.equal(checker.state().version, '1.0.2');
  assert.match(checker.state().error, /network dropped/);

  const res = await checker.install();
  assert.equal(res.started, true);
  assert.equal(res.status, 'installing');
  assert.equal(res.progress, 100);
  assert.ok(states.some((s) => s.status === 'downloading' && s.progress === 30));
  assert.ok(states.some((s) => s.status === 'verifying' && s.progress === 100));
  assert.equal(states.at(-1).status, 'installing');
});
