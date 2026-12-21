const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StateStore, recoverState } = require('../app/state-store.cjs');
const { existingAccount, day } = require('./main-fixture.cjs');
const defaults = {
  version: 2,
  settings: {
    proxyMode: 'system',
    proxyServer: '',
    dailyEnabled: false,
    dailyTime: '09:00',
    startupEnabled: true,
    notificationsEnabled: true,
  },
  accounts: [],
  logs: [],
  siteProtection: {},
};
const input = () => ({
  ...structuredClone(defaults),
  accounts: [{ ...existingAccount, lastSuccessDay: day }],
});

test('legacy Chrome failures are repaired only after the same account completed that Beijing day', () => {
  const data = input();
  const log = (id, at, extra = {}) => ({
    id,
    accountId: existingAccount.id,
    name: existingAccount.name,
    status: 'error',
    message: 'Chrome 页面响应超时。',
    at,
    ...extra,
  });
  data.logs = [
    log('before', '2026-11-11T15:00:00Z'),
    log('success', '2026-11-11T16:01:00Z', { status: 'success', message: '今日签到已确认。' }),
    log('legacy', '2026-11-12T00:00:00Z'),
    log('legacy-network', '2026-11-12T01:00:00Z', {
      status: 'network',
      message: 'Chrome 页面操作未完成，请重新打开账号窗口。',
    }),
    log('explicit-checkin', '2026-11-12T02:00:00Z', { operation: 'checkin' }),
    log('other-error', '2026-11-12T03:00:00Z', { message: '网站服务暂时异常（HTTP 500）。' }),
    log('next-day', '2026-11-12T16:00:00Z'),
    log('explicit-open', '2026-11-12T16:01:00Z', { operation: 'open' }),
  ];
  const other = { ...existingAccount, id: '22222222-2222-2222-2222-222222222222' };
  data.accounts.push(other);
  Object.assign(data.accounts[0], {
    status: 'error',
    message: 'Chrome 页面响应超时。',
    lastAttempt: data.logs[2].at,
  });
  data.logs.push(log('other-account', '2026-11-12T01:00:00Z', { accountId: other.id }));
  const { state, warnings } = recoverState(data, defaults);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    state.logs.filter((item) => item.operation === 'open').map((item) => item.id),
    ['legacy', 'legacy-network', 'explicit-open'],
  );
  assert.equal(state.logs[2].message, data.logs[2].message);
  assert.equal(state.accounts[0].lastSuccessDay, day);
  assert.equal(state.accounts[0].status, 'success');
  assert.equal(state.accounts[0].lastAttempt, data.logs[1].at);
  assert.deepEqual(recoverState(state, defaults).state, state);
});

test('an explicit relogin request survives restart without accepting invalid flags', () => {
  const data = input();
  data.accounts[0].pendingRelogin = true;
  assert.equal(recoverState(data, defaults).state.accounts[0].pendingRelogin, true);
  data.accounts[0].pendingRelogin = 'true';
  assert.equal(recoverState(data, defaults).state.accounts[0].pendingRelogin, undefined);
});
test('known OAuth provider metadata survives restart and unknown providers are discarded', () => {
  const data = input();
  for (const provider of ['linuxdo', 'github']) {
    data.accounts[0].loginProvider = provider;
    assert.equal(recoverState(data, defaults).state.accounts[0].loginProvider, provider);
  }
  data.accounts[0].loginProvider = 'https://evil.test';
  assert.equal(recoverState(data, defaults).state.accounts[0].loginProvider, undefined);
});
function memory(initial = {}) {
  const files = new Map(Object.entries(initial));
  let fail = '';
  return {
    files,
    set fail(value) {
      fail = value;
    },
    existsSync: (file) => files.has(file),
    readFileSync: (file) => files.get(file),
    copyFileSync(from, to) {
      if (fail === 'copy') throw new Error('copy denied');
      files.set(to, files.get(from));
    },
    writeFileSync(file, value) {
      if (fail === file) throw new Error('disk full');
      files.set(file, value);
    },
    renameSync(from, to) {
      if (fail === to) throw new Error('rename denied');
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}

test('a corrupt setting preserves valid accounts, schedules, notification preferences and log records', () => {
  const data = input();
  data.settings = {
    proxyMode: 'custom',
    proxyServer: 'invalid',
    dailyTime: '10:30',
    dailyEnabled: true,
    notificationsEnabled: false,
  };
  data.logs = [
    {
      id: 'good',
      accountId: existingAccount.id,
      name: 'existing',
      status: 'success',
      message: 'ok',
      at: '2026-11-12T00:00:00Z',
    },
    null,
    { at: 'bad date' },
  ];
  data.accounts.push({ id: 'invalid', name: 'bad' });
  const result = recoverState(data, defaults);
  assert.equal(result.state.accounts.length, 1);
  assert.equal(result.state.accounts[0].lastSuccessDay, day);
  assert.equal(result.state.accounts[0].siteUserId, 9);
  assert.equal(result.state.settings.proxyMode, 'system');
  assert.equal(result.state.settings.dailyTime, '10:30');
  assert.equal(result.state.settings.dailyEnabled, true);
  assert.equal(result.state.settings.notificationsEnabled, false);
  assert.equal(result.state.logs.length, 1);
  assert.ok(result.warnings.length >= 3);
});

test('legacy cooldown migration covers saved sites without blocking unrelated sites', () => {
  const data = input();
  data.version = 1;
  delete data.siteProtection;
  data.accounts[0].lastAutoDay = day;
  data.accounts.push({
    ...existingAccount,
    id: '22222222-2222-2222-2222-222222222222',
    siteUrl: 'https://agentrouter.org',
  });
  data.cooldownUntil = 1794443400000;
  data.autoPausedDay = day;
  const { state } = recoverState(data, defaults);
  assert.equal(state.accounts[0].lastDailyDay, day);
  assert.equal(state.accounts[0].lastAutoDay, undefined);
  assert.deepEqual(Object.keys(state.siteProtection).sort(), ['https://agentrouter.org', 'https://compatible.test']);
  assert.equal(state.siteProtection['https://agentrouter.org'].autoPausedDay, day);
});

test('invalid JSON restores the last valid backup and preserves the original before saving', () => {
  const backup = input(),
    fs = memory({ config: '{broken', 'config.bak': JSON.stringify(backup) }),
    store = new StateStore('config', defaults, fs);
  const recovered = store.load();
  assert.equal(recovered.state.accounts.length, 1);
  assert.match(recovered.warning, /最近一次有效配置/);
  const original = [...fs.files.entries()].find(([name]) => name.startsWith('config.unreadable-'));
  assert.equal(original[1], '{broken');
  store.save(recovered.state);
  assert.equal(JSON.parse(fs.files.get('config')).accounts.length, 1);
  assert.equal(JSON.parse(fs.files.get('config.bak')).accounts[0].lastSuccessDay, day);
});

test('a failed replacement leaves the existing file and last valid backup readable', () => {
  const original = input(),
    fs = memory({ config: JSON.stringify(original) }),
    store = new StateStore('config', defaults, fs);
  const { state } = store.load();
  state.accounts[0].name = 'new name';
  fs.fail = 'config';
  assert.throws(() => store.save(state), /rename denied/);
  assert.equal(JSON.parse(fs.files.get('config')).accounts[0].name, 'existing');
  assert.equal(JSON.parse(fs.files.get('config.bak')).accounts[0].name, 'existing');
  fs.fail = '';
  store.save(state);
  assert.equal(JSON.parse(fs.files.get('config')).accounts[0].name, 'new name');
  assert.equal(JSON.parse(fs.files.get('config.bak')).accounts[0].name, 'existing');
});

test('partial recovery backs up the original and isolates malformed fields', () => {
  const data = input();
  data.settings.dailyTime = '29:99';
  data.accounts.push({ ...existingAccount, name: 'duplicate' });
  const raw = JSON.stringify(data),
    fs = memory({ config: raw }),
    store = new StateStore('config', defaults, fs);
  const { state, warning } = store.load();
  assert.equal(state.accounts.length, 1);
  assert.equal(state.settings.dailyTime, '09:00');
  assert.match(warning, /原始配置已另外备份/);
  assert.ok([...fs.files.values()].filter((value) => value === raw).length >= 2);
});

test('unreadable originals cannot be overwritten when preservation also fails', () => {
  const fs = memory({ config: 'broken' });
  fs.fail = 'copy';
  const store = new StateStore('config', defaults, fs);
  const { state, warning } = store.load();
  assert.match(warning, /暂停保存/);
  assert.throws(() => store.save(state), /原配置备份失败/);
  assert.equal(fs.files.get('config'), 'broken');
});

test('a missing primary can recover from backup and an empty first launch is clean', () => {
  const restored = new StateStore('config', defaults, memory({ 'config.bak': JSON.stringify(input()) })).load();
  assert.equal(restored.state.accounts.length, 1);
  const first = new StateStore('config', defaults, memory()).load();
  assert.equal(first.warning, '');
  assert.equal(first.state.accounts.length, 0);
});
