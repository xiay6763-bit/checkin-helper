'use strict';
const { siteFor, classifyResponse } = require('./core.cjs');
const { validateLoginInput } = require('./login-credentials.cjs');

function passwordLoginScript(account, input) {
  const credentials = validateLoginInput(account, input);
  const args = JSON.stringify({ origin: siteFor(account), ...credentials });
  return `(async () => {
    const {origin,username,password}=${args};
    if(location.origin!==origin)return {error:'wrong origin'};
    try {
      const response=await fetch('/api/user/login?turnstile=',{method:'POST',credentials:'include',cache:'no-store',redirect:'error',
        headers:{'Accept':'application/json','Content-Type':'application/json','X-Requested-With':'XMLHttpRequest'},
        body:JSON.stringify({username,password}),signal:AbortSignal.timeout(20000)});
      return {status:response.status,contentType:response.headers.get('content-type') || '',retryAfter:response.headers.get('retry-after') || '',body:(await response.text()).slice(0,200000)};
    } catch {return {error:'login request failed'};}
  })()`;
}

function classifyPasswordLogin(response) {
  const result = classifyResponse(response);
  if (['rateLimited', 'blocked', 'challenge', 'network', 'unsupported'].includes(result.status)) {
    return {
      status: result.status,
      retryAfter: response.retryAfter,
      message: {
        rateLimited: '登录频率受限，请稍后重试。',
        blocked: '网站拒绝登录访问，已停止自动登录。',
        challenge: '需要网页验证，请点击「打开 Chrome」登录。',
        network: '登录连接失败或超时，请检查网络后重试。',
        unsupported: '官网不支持自动密码登录，请点击「打开 Chrome」登录。',
      }[result.status],
    };
  }
  let value;
  try {
    value = JSON.parse(response.body);
  } catch {}
  // Only return fixed messages. A login server may echo credentials in errors;
  // those responses must never reach the account list, logs or notifications.
  if (
    value?.data?.require_2fa ||
    value?.data?.two_factor_required ||
    /验证码|验证器|two.factor|otp|captcha|turnstile/i.test(value?.message || '')
  ) {
    return {
      status: 'challenge',
      message: '需要验证码或二次验证，请点击「打开 Chrome」登录。',
    };
  }
  if (result.status === 'success') {
    const identity = classifyResponse(response, 'self');
    return {
      status: 'authenticated',
      ...(identity.status === 'authenticated' ? { userId: identity.userId } : {}),
    };
  }
  if (result.status === 'login' || value?.success === false)
    return {
      status: 'login',
      message: '用户名或密码无效，请点击「打开 Chrome」重新登录。',
    };
  return {
    status: 'unknown',
    message: '未能确认登录成功，请稍后重试。',
  };
}

async function resumePassword(connection, account, credentials, config, { canContinue = () => true } = {}) {
  if (!canContinue()) return null;
  if (config?.turnstile_check)
    return {
      status: 'challenge',
      message: '官网已开启登录验证码，请点击「打开 Chrome」登录。',
    };
  return classifyPasswordLogin(await connection.evaluate(passwordLoginScript(account, credentials)));
}
module.exports = { passwordLoginScript, classifyPasswordLogin, resumePassword };
