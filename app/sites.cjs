'use strict';

const SITE = 'https://anyrouter.top';
const AGENTROUTER_HOST = 'agentrouter.org';
const AGENTROUTER_ORIGIN = `https://${AGENTROUTER_HOST}`;
const NORMALIZED_SITE_CACHE_LIMIT = 128;
const normalizedSiteCache = new Map();

const SITE_POLICIES = {
  anyrouter: Object.freeze({
    id: 'anyrouter',
    name: 'AnyRouter',
    defaultMode: 'profile',
    forcedMode: 'profile',
    checkinEndpoint: null,
    usesProfileCheckin: true,
    usesApiSession: false,
    usesLoginReward: false,
    supportsPasswordLogin: false,
    openPath: '/profile',
    fallbackProbePath: null,
    reusesPageForRelogin: false,
    queueTiming: Object.freeze({ minIntervalMs: 3000, intervalFrom: 'start' }),
    consoleRoute: /^\/profile\/?$/,
    secondaryConsoleRoute: /^\/(?:dashboard|overview|console)(?:\/|$)/,
  }),
  agentrouter: Object.freeze({
    id: 'agentrouter',
    name: 'AgentRouter',
    defaultMode: 'relogin',
    forcedMode: null,
    checkinEndpoint: null,
    usesProfileCheckin: false,
    usesApiSession: true,
    usesLoginReward: true,
    supportsPasswordLogin: true,
    openPath: '/console',
    fallbackProbePath: '/api/status',
    reusesPageForRelogin: true,
    queueTiming: Object.freeze({
      minIntervalMs: 8000,
      lightIntervalMs: 2500,
      intervalFrom: 'finish',
      adaptive: Object.freeze({
        stepsMs: Object.freeze([4500, 6000, 7500, 8500]),
        minFloorMs: 4000,
        maxCeilingMs: 15000,
        penaltyMs: 3500,
        maxOffsetMs: 6500,
        minOffsetMs: -500,
        recoveryStepMs: 500,
        windowResetMs: 120000,
        jitterRatio: 0.12,
      }),
    }),
    consoleRoute: /^\/console(?:\/|$)/,
    secondaryConsoleRoute: null,
  }),
  custom: Object.freeze({
    id: 'custom',
    name: '',
    defaultMode: 'api',
    forcedMode: null,
    checkinEndpoint: '/api/user/checkin',
    usesProfileCheckin: false,
    usesApiSession: true,
    usesLoginReward: false,
    supportsPasswordLogin: false,
    openPath: '/console',
    fallbackProbePath: '/',
    reusesPageForRelogin: false,
    queueTiming: null,
    consoleRoute: /^\/console(?:\/|$)/,
    secondaryConsoleRoute: null,
  }),
};

const SITE_PRESETS = Object.freeze([
  Object.freeze({
    origin: SITE,
    host: 'anyrouter.top',
    name: SITE_POLICIES.anyrouter.name,
    className: 'site-anyrouter',
    defaultMode: SITE_POLICIES.anyrouter.defaultMode,
    forcedMode: SITE_POLICIES.anyrouter.forcedMode,
    supportsPasswordLogin: SITE_POLICIES.anyrouter.supportsPasswordLogin,
  }),
  Object.freeze({
    origin: `https://${AGENTROUTER_HOST}`,
    host: AGENTROUTER_HOST,
    name: SITE_POLICIES.agentrouter.name,
    className: 'site-agentrouter',
    defaultMode: SITE_POLICIES.agentrouter.defaultMode,
    forcedMode: SITE_POLICIES.agentrouter.forcedMode,
    supportsPasswordLogin: SITE_POLICIES.agentrouter.supportsPasswordLogin,
  }),
]);

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function normalizeSiteUrl(value = SITE) {
  const raw = String(value || SITE).trim();
  const cached = normalizedSiteCache.get(raw);
  if (cached !== undefined) return cached;
  let url;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error('请输入有效的网站网址。');
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    (url.pathname !== '/' &&
      !/^\/(?:console|login|profile)(?:\/|$)/.test(url.pathname))
  ) {
    throw new Error('请填写 HTTPS 网站首页或控制台网址，不要包含账号密码、查询参数或接口路径。');
  }
  if (normalizedSiteCache.size >= NORMALIZED_SITE_CACHE_LIMIT) normalizedSiteCache.clear();
  normalizedSiteCache.set(raw, url.origin);
  return url.origin;
}

function siteFor(account) {
  return normalizeSiteUrl(typeof account === 'string' ? account : account?.siteUrl || SITE);
}

function sitePolicy(accountOrSite) {
  const origin = siteFor(accountOrSite);
  if (origin === SITE) return SITE_POLICIES.anyrouter;
  if (origin === AGENTROUTER_ORIGIN || origin.startsWith(`${AGENTROUTER_ORIGIN}:`)) return SITE_POLICIES.agentrouter;
  return SITE_POLICIES.custom;
}

function isAgentRouter(account) {
  return sitePolicy(account).id === 'agentrouter';
}

function checkinModeFor(account) {
  const policy = sitePolicy(account);
  const value = account?.checkinMode || policy.defaultMode;
  if (policy.forcedMode && ['api', 'relogin', policy.forcedMode].includes(value)) return policy.forcedMode;
  const allowed = policy.id === 'custom' ? ['api', 'relogin', 'profile'] : ['api', 'relogin'];
  if (!allowed.includes(value)) throw new Error('请选择有效的签到方式。');
  return value;
}

function usesProfileCheckin(account) {
  return checkinModeFor(account) === 'profile';
}

function consoleRoutesFor(account) {
  if (usesProfileCheckin(account)) {
    return {
      consoleRoute: SITE_POLICIES.anyrouter.consoleRoute,
      secondaryConsoleRoute: SITE_POLICIES.anyrouter.secondaryConsoleRoute,
    };
  }
  const policy = sitePolicy(account);
  return {
    consoleRoute: policy.consoleRoute,
    secondaryConsoleRoute: policy.secondaryConsoleRoute,
  };
}

function checkinEndpointFor(account) {
  if (usesProfileCheckin(account)) return null;
  return sitePolicy(account).checkinEndpoint;
}

function usesApiSession(account) {
  if (usesProfileCheckin(account)) return false;
  return sitePolicy(account).usesApiSession;
}

function usesLoginReward(account) {
  return sitePolicy(account).usesLoginReward;
}

function supportsPasswordLogin(account) {
  const origin = siteFor(account);
  return (
    sitePolicy(origin).supportsPasswordLogin &&
    origin.startsWith('https://') &&
    checkinModeFor(account) === 'relogin'
  );
}

function queueTimingForSite(site) {
  return sitePolicy(site).queueTiming;
}

module.exports = {
  SITE,
  SITE_PRESETS,
  normalizeSiteUrl,
  siteFor,
  sitePolicy,
  isAgentRouter,
  checkinModeFor,
  usesProfileCheckin,
  consoleRoutesFor,
  checkinEndpointFor,
  usesApiSession,
  usesLoginReward,
  supportsPasswordLogin,
  queueTimingForSite,
};
