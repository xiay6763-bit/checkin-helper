'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

test('renderer shows update badge when newer version is available and opens release page on click', async () => {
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
  const makeNode = () => ({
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
    setAttribute() {},
    getAttribute: () => '',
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
  });
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(match[1], makeNode());
  }

  const calls = [];
  let onState = null;
  const baseState = {
    version: '1.0.0',
    update: { available: false, version: '', url: RELEASES_URL },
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

  const updateNode = elements.get('updateNotice');
  const versionNode = elements.get('appVersion');
  assert.equal(versionNode.textContent, 'v1.0.0');
  assert.equal(updateNode.classList.contains('hidden'), true);

  onState({
    ...baseState,
    update: {
      available: true,
      version: '1.0.1',
      url: 'https://github.com/xiay6763-bit/checkin-helper/releases/tag/v1.0.1',
    },
  });
  assert.equal(updateNode.classList.contains('hidden'), false);
  assert.equal(updateNode.textContent, '发现新版本 v1.0.1');

  await updateNode.onclick();
  assert.ok(calls.includes('openRelease'));

  await versionNode.onclick();
  assert.ok(calls.includes('checkUpdate'));
});
