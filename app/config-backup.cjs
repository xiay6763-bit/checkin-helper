'use strict';

const { recoverState } = require('./state-store.cjs');

const BACKUP_FORMAT = 'checkin-helper-backup';
const BACKUP_FORMAT_VERSION = 1;
const MAX_BACKUP_BYTES = 2 * 1024 * 1024;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function defaultBackupFilename(today) {
  const safeDay = typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : 'backup';
  return `checkin-helper-backup-${safeDay}.json`;
}

function createConfigBackup(state, { appVersion = '', now = new Date() } = {}) {
  const data = {
    version: 2,
    settings: structuredClone(state.settings || {}),
    accounts: structuredClone(Array.isArray(state.accounts) ? state.accounts : []),
    logs: structuredClone(Array.isArray(state.logs) ? state.logs : []),
  };
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    appVersion: typeof appVersion === 'string' ? appVersion : '',
    data,
  };
}

function parseConfigBackup(raw, defaults, today) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('所选备份文件为空。');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_BACKUP_BYTES) {
    throw new Error('所选备份文件过大，无法导入。');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('所选文件不是有效的 JSON 格式。');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('所选文件不是有效的签到助手配置备份。');
  }

  let payload;
  if (parsed.format !== undefined) {
    if (parsed.format !== BACKUP_FORMAT || !isPlainObject(parsed.data)) {
      throw new Error('所选文件不是有效的签到助手配置备份。');
    }
    if (!isPlainObject(parsed.data.settings) && !Array.isArray(parsed.data.accounts)) {
      throw new Error('所选备份缺少有效的设置或账号数据。');
    }
    payload = parsed.data;
  } else {
    // Also accept a raw settings.json file exported manually.
    if (!isPlainObject(parsed.settings) || !Array.isArray(parsed.accounts)) {
      throw new Error('所选文件不是有效的签到助手配置备份。');
    }
    payload = parsed;
  }

  const recovered = recoverState(payload, defaults, today);
  recovered.state.siteProtection = {};
  recovered.state.sitePacing = {};
  return {
    state: recovered.state,
    warnings: recovered.warnings,
    migrated: recovered.migrated,
    accountCount: recovered.state.accounts.length,
    logCount: recovered.state.logs.length,
  };
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  MAX_BACKUP_BYTES,
  defaultBackupFilename,
  createConfigBackup,
  parseConfigBackup,
};
