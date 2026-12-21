'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  LABELS,
  PROFILE_LOGIN_MESSAGE,
  safeMessage,
  checkinMessage,
  normalizeSettings,
  siteFor,
  checkinModeFor,
  queueTimingForSite,
  partitionFor,
  beijingClock,
  isAgentRouter,
} = require('./core.cjs');
const { atomicWriteFile } = require('./atomic-file.cjs');
const { normalizeBalance } = require('./balance.cjs');
const { isAllowedVerificationEndpoint } = require('./login-reward.cjs');

const dayValue = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value
    ? value
    : '';
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

// Only translate our obsolete prompt, never a more specific login error.
function restoreLoginHint(account, status, message) {
  return account.checkinMode === 'profile' && status === 'login' &&
    message === 'AnyRouter 已改版，请点「打开 Chrome」重新登录此账号，然后进入「个人资料」。' ? PROFILE_LOGIN_MESSAGE : message;
}

function recoverState(read, defaults, today = beijingClock().day) {
  if (!object(read)) throw new Error('配置内容不是有效对象。');
  const state = structuredClone(defaults),
    warnings = [];
  const input = object(read.settings) ? read.settings : {};
  const settings = { ...defaults.settings };
  for (const key of ['dailyEnabled', 'startupEnabled', 'notificationsEnabled', 'autoLaunchEnabled']) {
    if (typeof input[key] === 'boolean') settings[key] = input[key];
    else if (input[key] !== undefined) warnings.push(`${key} 设置已恢复默认值。`);
  }
  if (input.dailyTime !== undefined) {
    if (typeof input.dailyTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.dailyTime))
      settings.dailyTime = input.dailyTime;
    else warnings.push(`定时时间无效，已恢复为 ${settings.dailyTime}。`);
  }
  if (input.theme !== undefined) {
    if (['system', 'light', 'dark'].includes(input.theme)) settings.theme = input.theme;
    else warnings.push('外观主题无效，已恢复为跟随系统。');
  }
  if (input.browser !== undefined) {
    if (['chrome', 'edge'].includes(input.browser)) settings.browser = input.browser;
    else if (input.browser === 'auto') settings.browser = 'chrome';
    else warnings.push('浏览器设置无效，已恢复为 Chrome。');
  }
  try {
    const proxyMode = ['direct', 'custom'].includes(input.proxyMode) ? 'system' : (input.proxyMode ?? settings.proxyMode);
    Object.assign(
      settings,
      normalizeSettings({
        ...settings,
        proxyMode,
        proxyServer: input.proxyServer ?? settings.proxyServer,
      }),
    );
  } catch {
    warnings.push('网络设置无效，已恢复为跟随系统代理。');
  }
  if (!object(read.settings)) warnings.push('设置内容已恢复默认值。');
  state.settings = settings;
  let rejected = 0,
    migrated = 0;
  const accountsById = new Map();
  for (const a of Array.isArray(read.accounts) ? read.accounts : []) {
    try {
      partitionFor(a.id);
      if (accountsById.has(a.id) || !safeMessage(a.name, 40) || state.accounts.length >= 100) throw new Error('Invalid account');
      const account = {
        id: a.id,
        name: safeMessage(a.name, 40),
        siteUrl: siteFor(a),
        checkinMode: checkinModeFor(a),
        browser: ['chrome', 'edge'].includes(a.browser) ? a.browser : 'chrome',
        status: Object.hasOwn(LABELS, a.status) && a.status !== 'running' ? a.status : 'idle',
        message: safeMessage(a.message),
      };
      if (!['chrome', 'edge'].includes(a.browser)) migrated++;
      if (Number.isInteger(a.siteUserId) && a.siteUserId > 0) account.siteUserId = a.siteUserId;
      if (typeof a.username === 'string') account.username = safeMessage(a.username, 60);
      if (['linuxdo', 'github'].includes(a.loginProvider)) account.loginProvider = a.loginProvider;
      if (a.uncertainSubmission === true) account.uncertainSubmission = true;
      if (a.pendingRelogin === true) account.pendingRelogin = true;
      if (isAgentRouter(account) && account.status === 'unknown' && a.verificationRequired === true) {
        account.verificationRequired = true;
        account.message = '请打开 Chrome 验证后重试。';
      }
      if ((account.status === 'challenge' || account.verificationRequired) && isAllowedVerificationEndpoint(a.verificationEndpoint))
        account.verificationEndpoint = a.verificationEndpoint;
      for (const key of ['lastSuccessDay', 'lastDailyDay', 'lastReloginDay']) {
        const value = dayValue(a[key]);
        if (value) account[key] = value;
      }
      // Old versions did not distinguish the source. Preserve their once-a-day
      // guard on the migration day; all new attempts use separate markers.
      if (read.version !== 2 && !account.lastDailyDay && dayValue(a.lastAutoDay)) account.lastDailyDay = a.lastAutoDay;
      if (typeof a.lastAttempt === 'string' && Number.isFinite(Date.parse(a.lastAttempt)))
        account.lastAttempt = a.lastAttempt;
      const balance = normalizeBalance(a.balance);
      if (balance !== null) {
        account.balance = balance;
        if (typeof a.balanceUpdatedAt === 'string' && Number.isFinite(Date.parse(a.balanceUpdatedAt)))
          account.balanceUpdatedAt = a.balanceUpdatedAt;
      }
      if (account.checkinMode === 'profile') {
        if (a.checkinMode !== 'profile') {
          // The old API result cannot suppress a check on the new site today.
          // Keep past dates, logs, identity and the account's Chrome profile.
          if (account.lastSuccessDay === today) delete account.lastSuccessDay;
          if (account.lastDailyDay === today) delete account.lastDailyDay;
          delete account.pendingRelogin;
          delete account.verificationEndpoint;
          account.profileLoginRequired = true;
          account.status = 'login';
          account.message = PROFILE_LOGIN_MESSAGE;
        } else if (a.profileLoginRequired === true) account.profileLoginRequired = true;
      }
      account.message = restoreLoginHint(account, account.status, account.message);
      accountsById.set(a.id, account);
      state.accounts.push(account);
    } catch {
      rejected++;
    }
  }
  if (rejected || !Array.isArray(read.accounts))
    warnings.push(`账号配置中有 ${rejected || 1} 项无效，其他有效账号已保留。`);
  let badLogs = 0;
  for (const log of Array.isArray(read.logs) ? read.logs : []) {
    const account = object(log) ? accountsById.get(log.accountId) : null;
    if (
      !account ||
      !Object.hasOwn(LABELS, log.status) ||
      typeof log.at !== 'string' ||
      !Number.isFinite(Date.parse(log.at))
    ) {
      badLogs++;
      continue;
    }
    // Older builds logged Chrome-open errors as check-in failures. Only repair
    // known browser messages after a confirmed check-in for that account/day.
    const legacyOpenFailure =
      log.operation === undefined &&
      ['error', 'network'].includes(log.status) &&
      /^(?:Chrome 页面响应超时。|Chrome 页面操作未完成，请重新打开账号窗口。)$/.test(log.message) &&
      state.logs.some(
        (previous) =>
          previous.accountId === log.accountId &&
          previous.operation === 'checkin' &&
          ['success', 'already'].includes(previous.status) &&
          Date.parse(previous.at) <= Date.parse(log.at) &&
          beijingClock(new Date(previous.at)).day === beijingClock(new Date(log.at)).day,
      );
    if (legacyOpenFailure) {
      const previous = state.logs.findLast(
        (item) =>
          item.accountId === log.accountId && item.operation === 'checkin' && Date.parse(item.at) <= Date.parse(log.at),
      );
      if (
        previous &&
        account.status === log.status &&
        account.message === log.message &&
        Date.parse(account.lastAttempt) === Date.parse(log.at)
      ) {
        account.status = previous.status;
        account.message = previous.message;
        account.lastAttempt = previous.at;
      }
    }
    state.logs.push({
      id: safeMessage(log.id, 60),
      accountId: log.accountId,
      name: account.name,
      siteUrl: siteFor(account),
      status: log.status,
      message: checkinMessage(log.status, restoreLoginHint(account, log.status, log.message)),
      at: log.at,
      operation: log.operation === 'open' || legacyOpenFailure ? 'open' : 'checkin',
    });
  }
  state.logs = state.logs.slice(-100);
  if (badLogs || (read.logs !== undefined && !Array.isArray(read.logs)))
    warnings.push('部分签到记录无效，已保留其他有效记录。');
  const protection = object(read.siteProtection) ? read.siteProtection : {};
  for (const [site, value] of Object.entries(protection)) {
    try {
      if (!object(value) || siteFor({ siteUrl: site }) !== site) continue;
      state.siteProtection[site] = {
        cooldownUntil: Number.isFinite(value.cooldownUntil) ? value.cooldownUntil : 0,
        autoPausedDay: dayValue(value.autoPausedDay),
      };
    } catch {}
  }
  if (read.version !== 2 && (read.cooldownUntil || dayValue(read.autoPausedDay))) {
    const sites = new Set(state.accounts.map(siteFor));
    if (!sites.size) sites.add(siteFor());
    for (const site of sites)
      state.siteProtection[site] = {
        cooldownUntil: Number.isFinite(read.cooldownUntil) ? read.cooldownUntil : 0,
        autoPausedDay: dayValue(read.autoPausedDay),
      };
  }
  const savedPacing = object(read.sitePacing) ? read.sitePacing : {};
  const recoveredPacing = {};
  for (const [site, value] of Object.entries(savedPacing)) {
    try {
      if (!object(value) || siteFor({ siteUrl: site }) !== site) continue;
      const adaptive = queueTimingForSite(site)?.adaptive;
      if (!adaptive) continue;
      const offsetMs = Math.round(Number(value.offsetMs));
      if (!Number.isFinite(offsetMs) || offsetMs === 0) continue;
      const clamped = Math.min(adaptive.maxOffsetMs, Math.max(adaptive.minOffsetMs, offsetMs));
      if (clamped !== 0) recoveredPacing[site] = { offsetMs: clamped };
    } catch {}
  }
  if (Object.keys(recoveredPacing).length || object(defaults.sitePacing)) state.sitePacing = recoveredPacing;
  return { state, warnings, migrated };
}

class StateStore {
  constructor(file, defaults, fs) {
    this.file = file;
    this.defaults = defaults;
    this.fs = fs;
    this.lastGood = null;
    this.lastWritten = null;
    this.preservationError = false;
  }
  preserve() {
    try {
      this.fs.copyFileSync(this.file, `${this.file}.unreadable-${Date.now()}`);
      return true;
    } catch {
      this.preservationError = true;
      return false;
    }
  }
  load({ freshDefaults } = {}) {
    const warnings = [];
    const hadConfig = this.fs.existsSync(this.file) || this.fs.existsSync(`${this.file}.bak`);
    let recovered;
    if (this.fs.existsSync(this.file)) {
      try {
        recovered = recoverState(JSON.parse(this.fs.readFileSync(this.file, 'utf8')), this.defaults);
        if (recovered.warnings.length)
          warnings.push(this.preserve() ? '原始配置已另外备份。' : '原始配置备份失败，已暂停保存以保护原文件。');
      } catch {
        warnings.push(this.preserve() ? '配置无法读取，已保留原文件。' : '原文件无法备份，已暂停保存以保护原文件。');
      }
    }
    if (!recovered && this.fs.existsSync(`${this.file}.bak`)) {
      try {
        recovered = recoverState(JSON.parse(this.fs.readFileSync(`${this.file}.bak`, 'utf8')), this.defaults);
        warnings.push('已从最近一次有效配置恢复。');
      } catch {
        warnings.push('备份也无法读取，请在本地数据目录检查原文件。');
      }
    }
    if (!recovered) {
      const state = structuredClone(this.defaults);
      if (!hadConfig && freshDefaults && typeof freshDefaults === 'object') {
        Object.assign(state.settings, freshDefaults);
      }
      recovered = {
        state,
        warnings: [],
        migrated: 0,
      };
    }
    this.lastGood = JSON.stringify(recovered.state, null, 2);
    if (recovered.migrated)
      warnings.push(`${recovered.migrated} 个旧账号已改用 Chrome；备注和完成日期已保留，首次使用需重新登录。`);
    return {
      state: recovered.state,
      warning: [...warnings, ...recovered.warnings].join(' '),
    };
  }
  save(state) {
    if (this.preservationError) throw new Error('原配置备份失败，暂时无法保存。请检查数据目录权限后重启软件。');
    const next = JSON.stringify(state, null, 2);
    if (next === this.lastWritten) return;
    // Complete the backup before replacing the current configuration.
    if (this.lastGood) this.atomicWrite(`${this.file}.bak`, this.lastGood);
    this.atomicWrite(this.file, next);
    this.lastGood = next;
    this.lastWritten = next;
  }
  atomicWrite(file, value) {
    atomicWriteFile(file, value, this.fs);
  }
}
const DATA_DIR_NAME = 'CheckinHelper';
const LEGACY_DATA_DIR_NAME = 'AnyRouterCheckin';

function resolveDataDir(appDataDir, fileSystem = fs) {
  const target = path.join(appDataDir, DATA_DIR_NAME);
  const legacy = path.join(appDataDir, LEGACY_DATA_DIR_NAME);
  if (!fileSystem.existsSync(target) && fileSystem.existsSync(legacy)) {
    try {
      fileSystem.renameSync(legacy, target);
      return target;
    } catch {
      return legacy;
    }
  }
  return target;
}

module.exports = {
  resolveDataDir,
  recoverState,
  StateStore,
};
