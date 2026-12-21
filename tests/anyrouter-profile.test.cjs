'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SITE, checkinModeFor, checkinEndpointFor, normalizeSiteUrl, startupAccounts, dueAccounts } = require('../app/core.cjs');
const { recoverState } = require('../app/state-store.cjs');
const { fixture, existingAccount, day } = require('./main-fixture.cjs');
const { CheckinService } = require('../app/checkin.cjs');
const legacy = { ...existingAccount, siteUrl: SITE, checkinMode: 'api' };
const settings = { proxyMode: 'system', dailyTime: '00:00', startupEnabled: true, dailyEnabled: true };
const defaults = { accounts: [], logs: [], settings, version: 2, siteProtection: {} };

test('official AnyRouter forces the profile route while custom sites may opt into profile mode explicitly', () => {
  assert.equal(normalizeSiteUrl(`${SITE}/profile`), SITE);
  assert.equal(normalizeSiteUrl('https://example.org/profile'), 'https://example.org');
  for (const mode of [undefined, 'api', 'relogin', 'profile']) {
    assert.equal(checkinModeFor({ checkinMode: mode }), 'profile');
    assert.equal(checkinEndpointFor({ checkinMode: mode }), null);
  }
  assert.equal(checkinModeFor({ siteUrl: 'https://anyrouter.top.example.org' }), 'api');
  assert.equal(checkinModeFor({ siteUrl: 'https://example.org', checkinMode: 'profile' }), 'profile');
  assert.equal(checkinEndpointFor({ siteUrl: 'https://example.org', checkinMode: 'profile' }), null);
  assert.throws(() => checkinModeFor({ siteUrl: 'https://agentrouter.org', checkinMode: 'profile' }));
  assert.throws(() => checkinModeFor({ siteUrl: 'https://example.org', checkinMode: 'unsafe' }));
});

test('migration keeps identity, history and past dates; old success today cannot skip the new workflow', () => {
  const other = { ...existingAccount, id: '22222222-2222-2222-2222-222222222222', lastSuccessDay: day };
  const entry = { id: 'log', accountId: legacy.id, at: `${day}T02:00:00Z`, status: 'success' };
  const input = { ...defaults, accounts: [{ ...legacy, status: 'success', lastSuccessDay: day, pendingRelogin: true }, other], logs: [entry] };
  const state = recoverState(input, defaults, day).state;
  const [a,b] = state.accounts;
  assert.equal(a.checkinMode, 'profile'); assert.equal(a.profileLoginRequired, true);
  assert.equal(a.siteUserId, legacy.siteUserId); assert.equal(a.name, legacy.name);
  assert.equal(a.status, 'login'); assert.equal(a.lastSuccessDay, undefined); assert.equal(a.pendingRelogin, undefined);
  assert.equal(b.lastSuccessDay, day); assert.equal(b.profileLoginRequired, undefined); assert.equal(state.logs[0].id, 'log');
  assert.deepEqual(startupAccounts(state.accounts, settings, new Date(`${day}T01:00:00Z`)), []);
  assert.deepEqual(dueAccounts(state.accounts, settings, new Date(`${day}T01:00:00Z`)), []);
  assert.deepEqual(recoverState(state, defaults, day).state, state);
  assert.equal(recoverState(input, defaults, '2026-11-13').state.accounts[0].lastSuccessDay, day);
});

test('stored AnyRouter login hints are shortened without hiding a specific login error', () => {
  const old = 'AnyRouter 已改版，请点「打开 Chrome」重新登录此账号，然后进入「个人资料」。';
  const prompt = '请点击「打开 Chrome」重新登录。';
  const a = { ...legacy, checkinMode: 'profile', profileLoginRequired: true, status: 'login', message: old };
  const log = { id: 'old-hint', accountId: a.id, at: `${day}T02:00:00Z`, status: 'login', message: old };
  const input = { ...defaults, accounts: [a], logs: [log] };
  const { state } = recoverState(input, defaults, day);
  assert.equal(state.accounts[0].message, prompt);
  assert.equal(state.accounts[0].profileLoginRequired, true);
  assert.equal(state.logs[0].message, prompt);
  a.message = '个人资料用户 ID 与此账号不符，请切回原账号。';
  assert.equal(recoverState(input, defaults, day).state.accounts[0].message, a.message);
});

test('migration waits for matching visible profile, persists new login and never uses the legacy API', async () => {
  const api = () => assert.fail('AnyRouter must not use an API session');
  let checks = 0;
  const h = await fixture({ accounts: [legacy], api, profile: async () => { checks++; return { status: 'unknown', message: '官网未确认' }; } });
  assert.equal((await h.view()).accounts[0].status, 'login');
  await h.call('check', { id: legacy.id }); await h.drain(); assert.equal(checks, 0);
  await h.call('open', { id: legacy.id });
  h.model.status = { ready: true, marker: 'wrong', userId: 77 };
  await h.tickWatch(); assert.equal(checks, 0); assert.equal(h.saved.accounts[0].profileLoginRequired, true);
  h.model.status = { ready: true, marker: 'right', userId: legacy.siteUserId };
  await h.tickWatch(); await h.drain(); assert.equal(checks, 1);
  assert.equal(h.saved.accounts[0].profileLoginRequired, undefined);
  assert.equal(h.saved.accounts[0].lastSuccessDay, undefined, 'login is not check-in');
  const restarted = await fixture({ version: 2, accounts: h.saved.accounts, api });
  await restarted.call('check', { id: legacy.id }); await restarted.drain();
  assert.equal(restarted.saved.accounts[0].lastSuccessDay, day);
});

test('an after-login scheduling hint alone cannot unlock an unmigrated AnyRouter account', async () => {
  const result = await new CheckinService({}, {}).run({ ...legacy, profileLoginRequired: true }, { afterRelogin: true });
  assert.equal(result.result.status, 'login');
  assert.equal(result.result.message, '请点击「打开 Chrome」重新登录。');
});

test('uncertain AnyRouter results: startup only reconciles; opening the matching profile resumes the task', async () => {
  const account = { ...legacy, checkinMode: 'profile', uncertainSubmission: true, status: 'unknown' };
  const modes = [];
  const h = await fixture({ version: 2, accounts: [account], settings: { startupEnabled: true },
    profile: async (a, options) => {
      modes.push(options.profileReadOnly);
      return options.profileReadOnly ? { status: 'unknown', uncertainSubmission: true, message: '复查' }
        : { status: 'success', userId: a.siteUserId, message: '已签到' };
    } });
  await h.fireStartup(); await h.drain(); assert.deepEqual(modes, [true]);
  await h.call('open', { id: account.id });
  assert.match(h.saved.accounts[0].message, /核对上次签到状态/);
  h.model.status = { ready: true, marker: 'wrong', userId: 90 };
  await h.tickWatch(); await h.drain(); assert.deepEqual(modes, [true]);
  h.model.status = { ready: true, marker: 'right', userId: account.siteUserId };
  await h.tickWatch(); await h.drain(); assert.deepEqual(modes, [true, false]);
  assert.equal(h.saved.accounts[0].lastSuccessDay, day);
  assert.equal(h.saved.accounts[0].uncertainSubmission, undefined);
  await h.tickWatch(); await h.drain(); assert.equal(modes.length, 2);
});
