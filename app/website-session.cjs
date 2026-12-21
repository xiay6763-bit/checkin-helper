'use strict';
const { classifyResponse, siteFor } = require('./core.cjs');
const { pageRequestScript } = require('./page-request.cjs');

// The website's route guard reads this public user cache in addition to cookies.
// Never copy credentials or tokens from a login response into localStorage.
const userFields = [
  'username', 'display_name', 'role', 'status', 'email', 'avatar',
  'github_id', 'linux_do_id', 'oidc_id', 'wechat_id', 'telegram_id',
  'group', 'quota', 'used_quota', 'request_count',
  'aff_code', 'aff_count', 'aff_quota', 'aff_history_quota', 'inviter_id',
  'setting', 'sidebar_modules',
];

async function syncWebsiteSession(connection, account, selfResponse) {
  const userId = Number(account.siteUserId);
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  const origin = siteFor(account);
  if (!selfResponse) {
    const state = await connection.evaluate(`(() => {
      if(location.origin!==${JSON.stringify(origin)})return null;
      try {const user=JSON.parse(localStorage.getItem('user') || 'null');
        return {ready:Number(user?.id)===${userId}};
      } catch {return {ready:false};}
    })()`);
    if (!state || state.ready) return false;
    selfResponse = await connection.evaluate(pageRequestScript('/api/user/self', 'GET', userId, origin));
  }
  const identity = classifyResponse(selfResponse, 'self');
  if (identity.status !== 'authenticated' || identity.userId !== userId) {
    const mismatch = identity.status === 'authenticated';
    const status = mismatch ? 'login' : identity.status;
    const message = mismatch
      ? '此 Chrome 登录的官网账号与保存的账号不一致，请切回原账号后重新打开。'
      : {
          login: 'Chrome 的网页登录已过期，请在当前窗口登录后重新打开。',
          challenge: '网页登录状态同步需要官网验证，请在 Chrome 完成验证，再返回助手重新打开该账号。',
          rateLimited: '网页登录状态同步遇到网站限流，已暂停此站点自动访问，请稍后重试。',
          blocked: '网站拒绝同步网页登录状态，已暂停此站点自动访问，请检查节点后重试。',
          network: '网页登录状态同步连接失败或超时，请检查代理后重新打开 Chrome。',
          unsupported: '官网未提供兼容的登录确认接口，请在 Chrome 手动登录。',
        }[status] || '官网暂时无法确认网页登录状态，请稍后重新打开 Chrome。';
    throw Object.assign(new Error(message), {
      code: 'WEBSITE_SESSION_UNAVAILABLE', status, retryAfter: selfResponse.retryAfter,
    });
  }
  const data = JSON.parse(selfResponse.body).data;
  const user = { id: userId };
  for (const field of userFields) {
    if (['string', 'number', 'boolean'].includes(typeof data[field])) user[field] = data[field];
  }
  return connection.evaluate(`(() => {
    if(location.origin!==${JSON.stringify(origin)})return false;
    localStorage.setItem('user',${JSON.stringify(JSON.stringify(user))});
    return true;
  })()`);
}

module.exports = { syncWebsiteSession };
