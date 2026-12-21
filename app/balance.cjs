'use strict';

const DEFAULT_QUOTA_PER_UNIT = 500000;
const MAX_BALANCE = 1e9;

function normalizeBalance(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_BALANCE) return null;
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function validQuotaPerUnit(quotaPerUnit) {
  const unit = Number(quotaPerUnit);
  return Number.isFinite(unit) && unit > 0 ? unit : DEFAULT_QUOTA_PER_UNIT;
}

function quotaToBalance(quota, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  if (quota === null || quota === undefined || quota === '' || typeof quota === 'boolean') return null;
  const raw = Number(quota);
  if (!Number.isFinite(raw) || raw < 0) return null;
  return normalizeBalance(raw / validQuotaPerUnit(quotaPerUnit));
}

function balanceFromSelfData(data, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return quotaToBalance(data.quota, quotaPerUnit);
}

function balanceFromSelfResponse(response, { expectedUserId = null, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT } = {}) {
  if (!response || typeof response.body !== 'string' || !response.body.trim()) return null;
  if (response.status !== undefined && (response.status < 200 || response.status >= 300)) return null;
  let json;
  try {
    json = JSON.parse(response.body);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json) || json.success !== true) return null;
  const data = json.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (expectedUserId !== null && expectedUserId !== undefined) {
    if (!Number.isInteger(Number(data.id)) || Number(data.id) !== Number(expectedUserId)) return null;
  }
  return balanceFromSelfData(data, quotaPerUnit);
}

module.exports = {
  DEFAULT_QUOTA_PER_UNIT,
  normalizeBalance,
  quotaToBalance,
  balanceFromSelfData,
  balanceFromSelfResponse,
};
