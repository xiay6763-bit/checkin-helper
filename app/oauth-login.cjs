'use strict';
const { RATE_LIMIT_RE, BLOCKED_RE, classifyResponse, siteFor } = require('./core.cjs');
const { pageRequestScript } = require('./page-request.cjs');

const providers = {
  linuxdo: {
    origin: 'https://connect.linux.do',
    path: '/oauth2/authorize',
    flag: 'linuxdo_oauth',
    client: 'linuxdo_client_id',
  },
  github: {
    origin: 'https://github.com',
    path: '/login/oauth/authorize',
    flag: 'github_oauth',
    client: 'github_client_id',
  },
};

function loginProvider(user) {
  if (user?.linux_do_id && String(user.linux_do_id) !== '0') return 'linuxdo';
  if (user?.github_id && String(user.github_id) !== '0') return 'github';
  return '';
}

function responseProvider(response) {
  try {
    const value = JSON.parse(response?.body);
    return value.success === true ? loginProvider(value.data) : '';
  } catch {
    return '';
  }
}

function authorizationUrl(provider, clientId, state) {
  const spec = providers[provider];
  if (
    !spec ||
    !['string', 'number'].includes(typeof clientId) ||
    !String(clientId).trim() ||
    typeof state !== 'string' ||
    !state
  )
    return null;
  const url = new URL(spec.path, spec.origin);
  url.searchParams.set('client_id', String(clientId));
  url.searchParams.set('state', state);
  if (provider === 'linuxdo') url.searchParams.set('response_type', 'code');
  else url.searchParams.set('scope', 'user:email');
  return url.href;
}

// Uses the site's published OAuth flow and the provider session already in this
// account's Chrome profile. Credentials and provider cookies stay in Chrome.
async function resumeOAuth(
  connection,
  account,
  provider,
  config,
  {
    canContinue = () => true,
    timeout = 45000,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const origin = siteFor(account),
    spec = providers[provider];
  const manual = (message) => ({
    status: 'login',
    message: message || '授权需要确认，请点击「打开 Chrome」完成登录。',
  });
  if (!spec || config?.[spec.flag] !== true || !config?.[spec.client])
    return manual('无法自动复用第三方登录，请点击「打开 Chrome」登录。');
  if (!canContinue()) return null;
  const stateResponse = await connection.evaluate(
    pageRequestScript('/api/oauth/state?mode=login', 'GET', account.siteUserId, origin),
  );
  const stateResult = classifyResponse(stateResponse);
  if (stateResult.status !== 'success') return { ...stateResult, retryAfter: stateResponse.retryAfter };
  const url = authorizationUrl(provider, config[spec.client], JSON.parse(stateResponse.body).data);
  if (!url)
    return {
      status: 'unknown',
      message: '未获取到登录授权信息，请稍后重试。',
    };
  if (!canContinue()) return null;
  await connection.evaluate(
    `if(location.origin===${JSON.stringify(origin)})localStorage.setItem('oauth_mode','login')`,
  );
  const previousTime = await connection.evaluate('performance.timeOrigin');
  const navigation = await connection.call('Page.navigate', { url });
  if (navigation.errorText)
    return {
      status: 'network',
      message: '第三方登录页无法打开，请检查网络后重试。',
    };
  const deadline = now() + timeout;
  let authorized = false;
  while (canContinue() && now() < deadline) {
    let page;
    try {
      page = await connection.evaluate(`(() => {
      const ready=document.readyState==='complete';
      const text=(document.body?.innerText || '').slice(0,16000);
      return {origin:location.origin,path:location.pathname,documentTime:performance.timeOrigin,ready,
        limited:${RATE_LIMIT_RE.toString()}.test(text),
        blocked:${BLOCKED_RE.toString()}.test(text),
        challenge:ready && (!!document.querySelector('#challenge-running, #challenge-form, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]') || /just a moment|verify you are human|验证您是真人/i.test(text)),
        password:ready && !!document.querySelector('input[type="password"]')};
    })()`);
    } catch (error) {
      if (error?.code === 'OPEN_CANCELLED' || error?.code === 'CDP_CLOSED') throw error;
      await sleep(150);
      continue;
    }
    if (page.limited)
      return {
        status: 'rateLimited',
        message: '登录网站限流，已暂停访问，请稍后重试。',
      };
    if (page.blocked)
      return {
        status: 'blocked',
        message: '登录网站拒绝访问，已停止自动登录。',
      };
    if (page.ready) {
      if (page.challenge)
        return {
          status: 'challenge',
          message: '遇到网页验证，请点击「打开 Chrome」完成登录。',
        };
      // Never treat the old console document or the still-running callback as a
      // fresh login. The website finishes its callback before returning here.
      if (
        page.origin === origin &&
        page.documentTime !== previousTime &&
        (page.path === '/' || /^\/console(?:\/|$)/.test(page.path))
      )
        return { status: 'authenticated' };
      if (page.password || (page.origin === origin && /^\/login(?:\/|$)/.test(page.path))) return manual();
      if (page.origin !== origin && page.origin !== spec.origin && page.origin !== 'null') return manual();
      if (page.origin === spec.origin && !authorized && page.path === spec.path) {
        // Only the positive consent control on this provider's exact OAuth
        // endpoint is eligible. Login/password/challenge forms are never sent.
        authorized = await connection.evaluate(`(() => {
          if(location.origin!==${JSON.stringify(spec.origin)} || location.pathname!==${JSON.stringify(spec.path)} ||
            document.querySelector('input[type="password"], #challenge-running, #challenge-form'))return false;
          const buttons=[...document.querySelectorAll('button, input[type="submit"]')].filter(button=>
            !button.disabled && button.getClientRects().length && /^(允许|授权|同意授权|确认授权|Allow|Authorize(?: [\\w .-]+)?)$/i.test((button.textContent || button.value || '').trim()));
          if(buttons.length!==1)return false;
          const button=buttons[0],form=button.form;
          if(form && new URL(form.action || location.href,location.href).origin!==location.origin)return false;
          button.click();return true;
        })()`);
      }
    }
    await sleep(150);
  }
  return canContinue() ? manual('自动登录超时，请点击「打开 Chrome」完成登录。') : null;
}

module.exports = {
  providers,
  loginProvider,
  responseProvider,
  authorizationUrl,
  resumeOAuth,
};
