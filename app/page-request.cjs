'use strict';
const { SITE, normalizeSiteUrl, checkinEndpointFor } = require('./core.cjs');
const { networkFailure } = require('./network.cjs');
const { isLoginRewardEndpoint } = require('./login-reward.cjs');

function pageRequestScript(endpoint, method, userId = null, origin = SITE) {
  if (!(
    isLoginRewardEndpoint(endpoint, method) ||
    (['/api/user/self', '/api/user/logout', '/api/oauth/state?mode=login'].includes(endpoint) && method === 'GET') ||
    (endpoint === '/api/user/checkin' && method === 'POST' && checkinEndpointFor({ siteUrl: origin }) === endpoint)
  ))
    throw new Error('不支持的接口。');
  const args = JSON.stringify({
    endpoint,
    method,
    userId,
    origin: normalizeSiteUrl(origin),
  });
  return `(async () => {
    const {endpoint, method, userId, origin} = ${args};
    if (location.origin !== origin) return {error:'请先在账号窗口完成官网登录和授权'};
    const headers = {'Accept':'application/json','X-Requested-With':'XMLHttpRequest'};
    let id = userId;
    if (!id) { try { id = JSON.parse(localStorage.getItem('user') || '{}').id; } catch {} }
    if (Number.isInteger(Number(id)) && Number(id) > 0) headers['New-Api-User'] = String(id);
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    try {
      const res = await fetch(endpoint, {method, headers, credentials:'include', cache:'no-store', redirect:'error',
        ...(method === 'POST' ? {body:'{}'} : {}), signal:AbortSignal.timeout(20000)});
      return {status:res.status, contentType:res.headers.get('content-type') || '', retryAfter:res.headers.get('retry-after') || '', body:(await res.text()).slice(0, 200000)};
    } catch(e) { return (${networkFailure.toString()})(e, method); }
  })()`;
}

module.exports = { pageRequestScript };
