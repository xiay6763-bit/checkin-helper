'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { resolveDataDir } = require('../app/state-store.cjs');
const {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  MAX_BACKUP_BYTES,
  defaultBackupFilename,
  createConfigBackup,
  parseConfigBackup,
} = require('../app/config-backup.cjs');
const { fixture } = require('./main-fixture.cjs');

const DEFAULTS = {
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

const ACCOUNT_1 = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '主账号',
  siteUrl: 'https://anyrouter.top',
  checkinMode: 'profile',
  browser: 'chrome',
  status: 'success',
  message: '今日签到已确认。',
  lastSuccessDay: '2026-12-21',
  balance: 88.5,
};

const ACCOUNT_2 = {
  id: '22222222-2222-4222-8222-222222222222',
  name: '备用号',
  siteUrl: 'https://agentrouter.org',
  checkinMode: 'relogin',
  browser: 'chrome',
  status: 'idle',
  message: '',
};

test('resolveDataDir uses CheckinHelper for fresh installs and migrates legacy AnyRouterCheckin seamlessly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-datadir-'));
  try {
    // Fresh install: neither exists -> returns CheckinHelper.
    const freshRoot = path.join(root, 'fresh');
    fs.mkdirSync(freshRoot, { recursive: true });
    assert.equal(resolveDataDir(freshRoot, fs), path.join(freshRoot, 'CheckinHelper'));

    // Legacy exists, new does not -> renames legacy to CheckinHelper and preserves files.
    const migrateRoot = path.join(root, 'migrate');
    const legacyDir = path.join(migrateRoot, 'AnyRouterCheckin');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'settings.json'), '{"version":2}');
    const resolved = resolveDataDir(migrateRoot, fs);
    assert.equal(resolved, path.join(migrateRoot, 'CheckinHelper'));
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.readFileSync(path.join(resolved, 'settings.json'), 'utf8'), '{"version":2}');

    // Rename fails (e.g. locked by an open Chrome window) -> safely falls back to legacy without data loss.
    const lockedFs = {
      existsSync: (p) => p.endsWith('AnyRouterCheckin'),
      renameSync: () => {
        throw new Error('EBUSY');
      },
    };
    assert.equal(resolveDataDir(migrateRoot, lockedFs), path.join(migrateRoot, 'AnyRouterCheckin'));

    // Both exist -> keeps CheckinHelper untouched.
    const bothRoot = path.join(root, 'both');
    fs.mkdirSync(path.join(bothRoot, 'CheckinHelper'), { recursive: true });
    fs.mkdirSync(path.join(bothRoot, 'AnyRouterCheckin'), { recursive: true });
    assert.equal(resolveDataDir(bothRoot, fs), path.join(bothRoot, 'CheckinHelper'));
    assert.equal(fs.existsSync(path.join(bothRoot, 'AnyRouterCheckin')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createConfigBackup and parseConfigBackup round-trip wrapped and raw settings.json while stripping runtime state', () => {
  assert.equal(defaultBackupFilename('2026-12-21'), 'checkin-helper-backup-2026-12-21.json');
  assert.equal(defaultBackupFilename('bad'), 'checkin-helper-backup-backup.json');

  const sourceState = {
    version: 2,
    settings: { ...DEFAULTS.settings, dailyEnabled: true, dailyTime: '08:30', theme: 'dark' },
    accounts: [ACCOUNT_1, ACCOUNT_2],
    logs: [
      {
        id: 'log-1',
        accountId: ACCOUNT_1.id,
        name: ACCOUNT_1.name,
        siteUrl: ACCOUNT_1.siteUrl,
        status: 'success',
        message: '今日签到已确认。',
        at: '2026-12-21T01:00:00.000Z',
        operation: 'checkin',
      },
    ],
    siteProtection: { 'https://anyrouter.top': { cooldownUntil: Date.now() + 60000, autoPausedDay: '2026-12-21' } },
    sitePacing: { 'https://agentrouter.org': { offsetMs: 4000 } },
  };

  const backup = createConfigBackup(sourceState, { appVersion: '1.0.0', now: new Date('2026-12-21T02:00:00.000Z') });
  assert.equal(backup.format, BACKUP_FORMAT);
  assert.equal(backup.formatVersion, BACKUP_FORMAT_VERSION);
  assert.equal(backup.appVersion, '1.0.0');
  assert.equal('siteProtection' in backup.data, false);
  assert.equal('sitePacing' in backup.data, false);

  const parsed = parseConfigBackup(JSON.stringify(backup), DEFAULTS, '2026-12-21');
  assert.equal(parsed.accountCount, 2);
  assert.equal(parsed.logCount, 1);
  assert.equal(parsed.state.settings.dailyEnabled, true);
  assert.equal(parsed.state.settings.dailyTime, '08:30');
  assert.equal(parsed.state.settings.theme, 'dark');
  assert.deepEqual(parsed.state.accounts.map((a) => a.name), ['主账号', '备用号']);
  assert.deepEqual(parsed.state.siteProtection, {});
  assert.deepEqual(parsed.state.sitePacing, {});

  // Raw settings.json format is also accepted.
  const rawParsed = parseConfigBackup(JSON.stringify(sourceState), DEFAULTS, '2026-12-21');
  assert.equal(rawParsed.accountCount, 2);
  assert.deepEqual(rawParsed.state.siteProtection, {});

  // Unrelated JSON files (like package.json), invalid JSON, empty or oversized files are rejected.
  assert.throws(() => parseConfigBackup('', DEFAULTS), /为空/);
  assert.throws(() => parseConfigBackup('{broken', DEFAULTS), /JSON/);
  assert.throws(() => parseConfigBackup('{"name":"checkin-helper","version":"1.0.0"}', DEFAULTS), /有效的签到助手配置备份/);
  assert.throws(() => parseConfigBackup('{"format":"other","data":{}}', DEFAULTS), /有效的签到助手配置备份/);
  assert.throws(() => parseConfigBackup('x'.repeat(MAX_BACKUP_BYTES + 1), DEFAULTS), /过大/);
});

test('main process exportConfig and importConfig write, validate, confirm, and apply configuration', async () => {
  const backupPath = 'C:/backups/checkin-helper-backup.json';
  let confirmed = true;
  const f = await fixture({
    appVersion: '1.0.0',
    accounts: [ACCOUNT_1],
    settings: { dailyEnabled: true, dailyTime: '20:15', theme: 'light', autoLaunchEnabled: false },
    showSaveDialog: () => ({ canceled: false, filePath: backupPath }),
    showOpenDialog: () => ({ canceled: false, filePaths: [backupPath] }),
    showMessageBox: () => ({ response: confirmed ? 0 : 1 }),
  });

  const exported = await f.call('exportConfig');
  assert.equal(exported.ok, true);
  assert.equal(exported.data.canceled, false);
  assert.equal(exported.data.accounts, 1);
  assert.equal(f.virtualFiles.has(backupPath), true);

  // Modify the exported backup to verify import overwrites accounts, settings, theme, and autoLaunch.
  const modified = JSON.parse(f.virtualFiles.get(backupPath));
  modified.data.accounts = [ACCOUNT_2, ACCOUNT_1];
  modified.data.settings.theme = 'dark';
  modified.data.settings.autoLaunchEnabled = true;
  f.virtualFiles.set(backupPath, JSON.stringify(modified));

  // Cancel at confirmation dialog leaves state unchanged.
  confirmed = false;
  const canceledImport = await f.call('importConfig');
  assert.equal(canceledImport.ok, true);
  assert.equal(canceledImport.data.canceled, true);
  assert.equal((await f.call('state')).data.accounts.length, 1);

  // Confirm import applies new state, syncs autoLaunch and theme, and persists.
  confirmed = true;
  const imported = await f.call('importConfig');
  assert.equal(imported.ok, true);
  assert.equal(imported.data.canceled, false);
  assert.equal(imported.data.accounts, 2);
  assert.equal(imported.data.settings.theme, 'dark');
  assert.equal(imported.data.settings.autoLaunchEnabled, true);
  assert.equal(f.loginItemCalls.at(-1).openAtLogin, true);

  const after = await f.call('state');
  assert.deepEqual(after.data.accounts.map((a) => a.name), ['备用号', '主账号']);
  assert.equal(after.data.settings.theme, 'dark');
});

test('renderer wires exportConfig and importConfig buttons and disables import while busy', async () => {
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
    update: { available: false, version: '' },
    today: '2026-12-21',
    settings: { ...DEFAULTS.settings },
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
          if (action === 'exportConfig') return { ok: true, data: { canceled: false, accounts: 2, logs: 3 } };
          if (action === 'importConfig') {
            return {
              ok: true,
              data: {
                canceled: false,
                accounts: 2,
                logs: 3,
                settings: { ...DEFAULTS.settings, dailyEnabled: true, dailyTime: '09:15', theme: 'dark' },
              },
            };
          }
          return { ok: true, data: {} };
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

  await elements.get('exportConfig').onclick();
  assert.ok(calls.includes('exportConfig'));
  assert.match(elements.get('toast').textContent, /配置已导出（2 个账号）/);

  await elements.get('importConfig').onclick();
  assert.ok(calls.includes('importConfig'));
  assert.equal(elements.get('dailyEnabled').checked, true);
  assert.equal(elements.get('dailyTime').value, '09:15');
  assert.match(elements.get('toast').textContent, /已导入 2 个账号和设置/);

  onState({ ...baseState, busy: true });
  assert.equal(elements.get('importConfig').disabled, true);
  onState({ ...baseState, busy: false });
  assert.equal(elements.get('importConfig').disabled, false);
});
