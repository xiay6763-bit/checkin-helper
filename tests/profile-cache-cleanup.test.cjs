'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pruneProfileCache, pruneDataDirStorage } = require('../app/profile-cache-cleanup.cjs');
const { ChromeProfiles } = require('../app/chrome.cjs');

function writeTree(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('pruneProfileCache removes Chrome caches and metrics while preserving login state', async () => {
  const dir = makeTempDir('checkin-profile-cache-');
  try {
    writeTree(dir, {
      'BrowserMetrics/metric-1.pma': 'metrics',
      'optimization_guide_model_store/model.tflite': 'model',
      'OptimizationGuideModelsManifest/manifest': 'manifest',
      'OptimizationHints/hints': 'hints',
      'Safe Browsing/db': 'sb',
      'extensions_crx_cache/ext.crx': 'crx',
      'component_crx_cache/comp.crx': 'comp',
      'GPUPersistentCache/blob': 'gpu',
      'GrShaderCache/shader': 'shader',
      'ShaderCache/shader': 'shader',
      'Default/Code Cache/js/chunk': 'code-cache',
      'Default/Cache/Cache_Data/data_0': 'http-cache',
      'Default/GPUCache/data_0': 'gpu-cache',
      'Default/DawnWebGPUCache/data_0': 'dawn-webgpu',
      'Default/DawnGraphiteCache/data_0': 'dawn-graphite',
      'Default/Service Worker/CacheStorage/entry': 'sw-cache',
      'Default/Service Worker/ScriptCache/entry': 'sw-script',
      'CrashpadMetrics.pma': 'crashpad',
      'CrashpadMetrics-active.pma': 'crashpad-active',
      // Login state and metadata that must survive cleanup
      'Local State': '{"os_crypt":{}}',
      'connection.json': '{"port":9222}',
      'Default/Preferences': '{"profile":{"name":"test"}}',
      'Default/Network/Cookies': 'encrypted-cookies',
      'Default/Local Storage/leveldb/000003.log': 'local-storage',
      'Default/Session Storage/000003.log': 'session-storage',
      'Default/Service Worker/Database/000003.log': 'sw-db',
    });

    const res = await pruneProfileCache(dir);
    assert.equal(res.removed, 17);
    assert.equal(res.skipped, 0);

    for (const removed of [
      'BrowserMetrics',
      'optimization_guide_model_store',
      'Safe Browsing',
      'Default/GPUCache',
      'Default/Service Worker/CacheStorage',
      'Default/Service Worker/ScriptCache',
      'CrashpadMetrics.pma',
      'CrashpadMetrics-active.pma',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, removed)), false, `expected removed: ${removed}`);
    }

    for (const kept of [
      'Local State',
      'connection.json',
      'Default/Preferences',
      'Default/Cache/Cache_Data/data_0',
      'Default/Code Cache/js/chunk',
      'Default/Network/Cookies',
      'Default/Local Storage/leveldb/000003.log',
      'Default/Session Storage/000003.log',
      'Default/Service Worker/Database/000003.log',
    ]) {
      assert.equal(fs.existsSync(path.join(dir, kept)), true, `expected preserved: ${kept}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneDataDirStorage skips active profiles, cleans idle caches, and removes stale partitions safely', async () => {
  const root = makeTempDir('checkin-data-prune-');
  const activeId = '11111111-1111-1111-1111-111111111111';
  const busyId = '22222222-2222-2222-2222-222222222222';
  const deletedId = '33333333-3333-3333-3333-333333333333';
  try {
    writeTree(root, {
      'settings.json': '{"accounts":[]}',
      'api-sessions/session.json': '{}',
      'login-credentials/cred.json': '{}',
      [`chrome-profiles/${activeId}/BrowserMetrics/m.pma`]: 'metrics',
      [`chrome-profiles/${activeId}/Default/Code Cache/a`]: 'cache',
      [`chrome-profiles/${activeId}/Default/Network/Cookies`]: 'cookies-active',
      [`chrome-profiles/${busyId}/BrowserMetrics/m.pma`]: 'metrics-busy',
      [`chrome-profiles/${busyId}/Default/Network/Cookies`]: 'cookies-busy',
      [`Partitions/checkin-api-${activeId}/Cookies`]: 'active-api-session',
      [`Partitions/checkin-api-${busyId}/Cookies`]: 'busy-api-session',
      [`Partitions/checkin-api-${deletedId}/Cookies`]: 'orphan-api-session',
      [`Partitions/anyrouter-${activeId}/Cookies`]: 'legacy-partition',
      'Partitions/custom-unknown/data': 'unknown-keep',
    });

    const summary = await pruneDataDirStorage(root, {
      activeAccountIds: [activeId, busyId],
      isProfileActive: async (id) => id === busyId,
    });

    assert.equal(summary.profilesCleaned, 1);
    assert.equal(summary.profilesSkipped, 1);
    assert.equal(summary.partitionsRemoved, 2);

    assert.equal(fs.existsSync(path.join(root, 'chrome-profiles', activeId, 'BrowserMetrics')), false);
    assert.equal(fs.existsSync(path.join(root, 'chrome-profiles', activeId, 'Default/Code Cache/a')), true);
    assert.equal(fs.existsSync(path.join(root, 'chrome-profiles', activeId, 'Default/Network/Cookies')), true);

    assert.equal(fs.existsSync(path.join(root, 'chrome-profiles', busyId, 'BrowserMetrics/m.pma')), true);

    assert.equal(fs.existsSync(path.join(root, 'Partitions', `checkin-api-${activeId}`, 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', `checkin-api-${busyId}`, 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', `checkin-api-${deletedId}`)), false);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', `anyrouter-${activeId}`)), false);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', 'custom-unknown', 'data')), true);
    assert.equal(fs.existsSync(path.join(root, 'settings.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'api-sessions/session.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'login-credentials/cred.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneDataDirStorage never deletes partitions when activeAccountIds is empty or omitted', async () => {
  const root = makeTempDir('checkin-data-guard-');
  const someId = '44444444-4444-4444-4444-444444444444';
  try {
    writeTree(root, {
      [`Partitions/checkin-api-${someId}/Cookies`]: 'keep',
      [`Partitions/anyrouter-${someId}/Cookies`]: 'keep-legacy',
    });

    const summary = await pruneDataDirStorage(root, { activeAccountIds: null });
    assert.equal(summary.partitionsRemoved, 0);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', `checkin-api-${someId}`, 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(root, 'Partitions', `anyrouter-${someId}`, 'Cookies')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneProfileCache skips symlinked cache targets instead of following them', async () => {
  const root = makeTempDir('checkin-symlink-test-');
  const external = path.join(root, 'external-dir');
  const profile = path.join(root, 'profile');
  try {
    writeTree(external, { 'important.txt': 'do-not-delete' });
    fs.mkdirSync(profile, { recursive: true });
    fs.symlinkSync(external, path.join(profile, 'BrowserMetrics'), 'junction');

    const res = await pruneProfileCache(profile);
    assert.equal(res.skipped, 1);
    assert.equal(fs.existsSync(path.join(external, 'important.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ChromeProfiles.closeBackground automatically prunes profile cache after background Chrome exits', async () => {
  const root = makeTempDir('checkin-chrome-bg-prune-');
  const account = { id: '55555555-5555-5555-5555-555555555555', siteUrl: 'https://anyrouter.top' };
  const profileDir = path.join(root, 'chrome-profiles', account.id);
  try {
    writeTree(profileDir, {
      'BrowserMetrics/m.pma': 'metrics',
      'Default/Code Cache/chunk': 'cache',
      'Default/Network/Cookies': 'cookies',
    });

    let open = true;
    const profiles = new ChromeProfiles(
      root,
      () => ({ proxyMode: 'direct' }),
      'unused',
      undefined,
      async () => ({
        call: async (method) => {
          if (method === 'Browser.close') open = false;
          return {};
        },
        close() {},
      }),
    );
    profiles.current = async () =>
      open
        ? { port: 9222, browserPath: '/devtools/browser/1', browserUrl: 'ws://127.0.0.1:9222/devtools/browser/1', background: true }
        : null;

    await profiles.closeBackground(account);

    assert.equal(fs.existsSync(path.join(profileDir, 'BrowserMetrics')), false);
    assert.equal(fs.existsSync(path.join(profileDir, 'Default/Code Cache/chunk')), true);
    assert.equal(fs.existsSync(path.join(profileDir, 'Default/Network/Cookies')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ChromeProfiles.pruneCache skips while profile is starting', async () => {
  const root = makeTempDir('checkin-chrome-starting-prune-');
  const id = '66666666-6666-6666-6666-666666666666';
  const profileDir = path.join(root, 'chrome-profiles', id);
  try {
    writeTree(profileDir, { 'BrowserMetrics/m.pma': 'metrics' });
    const profiles = new ChromeProfiles(root, () => ({ proxyMode: 'direct' }), 'unused');
    profiles.starting.set(id, Promise.resolve());
    const res = await profiles.pruneCache(id);
    assert.equal(res.removed, 0);
    assert.equal(fs.existsSync(path.join(profileDir, 'BrowserMetrics/m.pma')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
