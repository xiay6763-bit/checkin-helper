'use strict';
const { beijingClock, classifyResponse, checkinMessage } = require('./core.cjs');

function loginRewardEndpoint(now = new Date()) {
  const start = Date.parse(`${beijingClock(now).day}T00:00:00+08:00`) / 1000;
  return `/api/log/self?p=1&page_size=100&type=4&start_timestamp=${start}&end_timestamp=${start + 86400}`;
}

function isLoginRewardEndpoint(endpoint, method) {
  const match =
    typeof endpoint === 'string' &&
    endpoint.match(/^\/api\/log\/self\?p=1&page_size=100&type=4&start_timestamp=(\d{10})&end_timestamp=(\d{10})$/);
  return method === 'GET' && !!match && Number(match[2]) - Number(match[1]) === 86400;
}

function isAllowedVerificationEndpoint(endpoint) {
  return endpoint === '/api/user/self' || isLoginRewardEndpoint(endpoint, 'GET');
}

function classifyLoginReward(response, userId, now = new Date()) {
  const result = classifyResponse(response);
  if (!['success', 'already'].includes(result.status)) return result;
  const json = JSON.parse(response.body),
    data = json.data;
  if (json.success !== true) return { status: 'unknown', message: '官网尚未明确返回今日签到记录。' };
  if (!Array.isArray(data?.items) || data.items.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)))
    return {
      status: 'unknown',
      message: '官网未返回可识别的签到记录，暂未确认今日完成。',
    };
  const day = beijingClock(now).day;
  const found = data.items.some((entry) => {
    if (
      Number(entry.user_id) !== Number(userId) ||
      Number(entry.type) !== 4 ||
      !/^每日签到成功[，,]\s*增加额度\s/.test(String(entry.content || ''))
    )
      return false;
    const seconds = Number(entry.created_at);
    return (
      Number.isFinite(seconds) &&
      seconds > 0 &&
      seconds <= now.getTime() / 1000 + 300 &&
      beijingClock(new Date(seconds * 1000)).day === day
    );
  });
  if (found)
    return {
      status: 'already',
      message: checkinMessage('already'),
      confirmedDay: day,
    };
  if (!Number.isInteger(data.total) || data.total !== data.items.length) {
    return {
      status: 'unknown',
      message: '官网今日记录尚未完整读取，暂未确认签到，请稍后重试。',
    };
  }
  return { status: 'pending', message: '官网尚无今日签到记录。' };
}

module.exports = {
  loginRewardEndpoint,
  isLoginRewardEndpoint,
  isAllowedVerificationEndpoint,
  classifyLoginReward,
};
