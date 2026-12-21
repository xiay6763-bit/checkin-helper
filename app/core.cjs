'use strict';

const {
  SITE,
  SITE_PRESETS,
  sitePolicy,
  normalizeSiteUrl,
  siteFor,
  isAgentRouter,
  checkinModeFor,
  usesProfileCheckin,
  consoleRoutesFor,
  checkinEndpointFor,
  usesApiSession,
  usesLoginReward,
  supportsPasswordLogin,
  queueTimingForSite,
} = require('./sites.cjs');
const { balanceFromSelfData } = require('./balance.cjs');
const { applyJitter } = require('./network.cjs');
const { normalizeBrowserPreference } = require('./browser-discovery.cjs');
const PROFILE_LOGIN_MESSAGE = '请点击「打开 Chrome」重新登录。';
const RATE_LIMIT_RE = /http[_-]?ratelimit|too many requests|请求过于频繁|访问过于频繁/i;
const BLOCKED_RE = /you have been blocked|denied by|access denied|403 forbidden/i;
const LABELS = {
  idle: '尚未签到',
  running: '正在检查',
  success: '今日已签到',
  already: '今日已签到',
  login: '需要重新登录',
  challenge: '需要网页验证',
  network: '网络连接失败',
  error: '签到未完成',
  unknown: '请到官网核对',
  unsupported: '请到官网确认',
  rateLimited: '限流请换节点',
  blocked: '访问被拒绝',
};

function cookieMatchesSite(domain, siteUrl) {
  const host = new URL(siteUrl).hostname,
    bare = String(domain || '').replace(/^\./, '').toLowerCase();
  return !!bare && (host === bare || (String(domain).startsWith('.') && host.endsWith(`.${bare}`)));
}

const beijingFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function beijingClock(date = new Date()) {
  let year = '',
    month = '',
    day = '',
    hour = '',
    minute = '';
  for (const part of beijingFormatter.formatToParts(date)) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
  }
  return {
    day: `${year}-${month}-${day}`,
    time: `${hour}:${minute}`,
  };
}

function safeMessage(value, max = 240) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function checkinMessage(status, message) {
  // Older versions saved this notice on both accounts and log entries.
  if (message === '任务已停止。') return '';
  if (status === 'rateLimited') return '请切换节点或稍后重试。';
  if (status === 'blocked') return '请切换节点或打开 Chrome 检查。';
  return ['success', 'already'].includes(status) ? '今日签到已确认。' : safeMessage(message);
}

function classifyResponse(
  { status = 0, contentType = '', body = '', error = '', ...failure },
  kind = 'checkin',
  options = {},
) {
  if (error) {
    if (failure.cancelled) return { status: 'idle', message: '' };
    if (failure.uncertainSubmission)
      return {
        status: 'unknown',
        uncertainSubmission: true,
        message: '签到已提交但未收到结果，请先到官网核对后再重试。',
      };
    return {
      status: 'network',
      message: '网络连接失败或超时，请检查代理后重试。',
      detail: safeMessage(error, 100),
      retryable: failure.retryable === true,
      connectionFailure: failure.connectionFailure === true,
      notSent: failure.notSent === true,
    };
  }
  const raw = String(body).trim();
  if (status === 429 || RATE_LIMIT_RE.test(raw)) {
    return { status: 'rateLimited', message: checkinMessage('rateLimited') };
  }
  if (status === 403 && BLOCKED_RE.test(raw)) {
    return { status: 'blocked', message: checkinMessage('blocked') };
  }
  if ([404, 405, 501].includes(status))
    return {
      status: 'unsupported',
      message: kind === 'self' ? '网站不支持该登录确认接口。' : '网站不支持该签到接口，请到官网核对。',
    };
  const html = /text\/html/i.test(contentType) || /^\s*<(?:!doctype|html|head|script|body)/i.test(raw);
  if (html)
    return {
      status: 'challenge',
      message: /CF_APP_WAF|AliyunCaptcha|(?:aliyun|aliyuncs)\.com/i.test(raw)
        ? '需要滑块验证，请点击「打开 Chrome」完成后重试。'
        : '需要网页验证，请点击「打开 Chrome」完成后重试。',
    };
  if (status === 401)
    return {
      status: 'login',
      message: '登录已过期，请点击「打开 Chrome」重新登录。',
    };
  if (status >= 500)
    return {
      status: 'error',
      message: `网站服务异常（HTTP ${status}），请稍后重试。`,
    };
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return {
      status: 'error',
      message: `网站返回异常数据（HTTP ${status}），未记为成功。`,
    };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { status: 'unknown', message: '网站未返回可确认的结果。' };
  }
  const msg = safeMessage(json.message || json.msg || json.error?.message);
  if (json.success !== true && /rate[ _-]?limit|too many requests|请求.*频繁|访问.*频繁/i.test(msg)) {
    return { status: 'rateLimited', message: checkinMessage('rateLimited') };
  }
  if (
    /未登录|没有登录|未授权|登录已过期|登录失效|session.*expired|not logged|not login|unauthorized|请.*登录|无权进行此操作|令牌.*失效/i.test(
      msg,
    )
  ) {
    return { status: 'login', message: '尚未登录，请点击「打开 Chrome」登录后重试。' };
  }
  if (status < 200 || status >= 300) {
    return { status: 'error', message: msg || `网站返回 HTTP ${status}。` };
  }
  if (kind === 'self') {
    if (json.success === true && Number.isInteger(Number(json.data?.id)) && Number(json.data.id) > 0) {
      const balance = balanceFromSelfData(json.data, options.quotaPerUnit);
      return {
        status: 'authenticated',
        userId: Number(json.data.id),
        username: safeMessage(json.data.username || json.data.display_name, 60),
        ...(balance !== null ? { balance } : {}),
      };
    }
    return {
      status: 'login',
      message: msg || '尚未登录，请点击「打开 Chrome」登录。',
    };
  }
  if (
    /今天.*已.*签到|今日.*已.*签到|已经签到|已签到|已经签过|already.*(?:check|sign)|(?:check|sign).*already|今日.*已.*领取/i.test(
      msg,
    )
  ) {
    return { status: 'already', message: checkinMessage('already') };
  }
  if (json.success === true) return { status: 'success', message: checkinMessage('success') };
  if (json.success === false) return { status: 'error', message: msg || '网站未确认签到成功。' };
  return {
    status: 'unknown',
    message: msg || '未收到明确的签到结果。',
  };
}

function normalizeSettings(input) {
  const proxyMode = input && input.proxyMode === undefined ? 'system' : input?.proxyMode;
  if (!input || !['system', 'custom'].includes(proxyMode)) throw new Error('请选择有效的代理方式。');
  let proxyServer = String(input.proxyServer || '').trim();
  if (proxyServer) {
    let u;
    try {
      u = new URL(proxyServer.includes('://') ? proxyServer : `http://${proxyServer}`);
    } catch {
      throw new Error('代理地址格式不正确。');
    }
    if (
      !['http:', 'https:', 'socks5:'].includes(u.protocol) ||
      !u.hostname ||
      !u.port ||
      u.username ||
      u.password ||
      !['', '/'].includes(u.pathname) ||
      u.search ||
      u.hash
    ) {
      throw new Error('请填写 http://127.0.0.1:7897 这样的代理地址，暂不支持带用户名密码的代理。');
    }
    proxyServer = `${u.protocol}//${u.host}`;
  }
  if (proxyMode === 'custom' && !proxyServer) throw new Error('请填写代理地址。');
  const dailyTime = String(input.dailyTime || '17:00');
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw new Error('定时时间格式不正确。');
  const theme = input.theme === undefined ? 'system' : String(input.theme);
  if (!['system', 'light', 'dark'].includes(theme)) throw new Error('请选择有效的外观主题。');
  const browser = normalizeBrowserPreference(input.browser);
  return {
    proxyMode,
    proxyServer: proxyMode === 'custom' ? proxyServer : '',
    dailyTime,
    dailyEnabled: input.dailyEnabled === true,
    startupEnabled: input.startupEnabled !== false,
    notificationsEnabled: input.notificationsEnabled !== false,
    autoLaunchEnabled: input.autoLaunchEnabled === true,
    theme,
    browser,
  };
}

function adaptBrowserMessage(message, label = 'Chrome') {
  const text = String(message || '');
  if (!text || !label || label === 'Chrome') return text;
  return text.replace(/Chrome/g, label);
}

function startupAccounts(accounts, settings, now = new Date()) {
  if (!settings.startupEnabled) return [];
  const { day } = beijingClock(now);
  // Opening the app is a new explicit opportunity to retry an unfinished account,
  // including an earlier attempt made while the proxy was off.
  return accounts
    .filter(
      (a) =>
        !a.profileLoginRequired &&
        (!a.uncertainSubmission || checkinModeFor(a) === 'profile') &&
        a.lastSuccessDay !== day &&
        !(
          checkinModeFor(a) === 'relogin' &&
          a.lastReloginDay === day &&
          !(isAgentRouter(a) && a.status === 'unsupported')
        ),
    )
    .map((a) => a.id);
}

function dueAccounts(accounts, settings, now = new Date()) {
  const { day, time } = beijingClock(now);
  if (!settings.dailyEnabled || time < settings.dailyTime) return [];
  return accounts
    .filter(
      (a) =>
        !a.profileLoginRequired &&
        (!a.uncertainSubmission || checkinModeFor(a) === 'profile') &&
        a.lastSuccessDay !== day &&
        a.lastDailyDay !== day &&
        !(checkinModeFor(a) === 'relogin' && a.lastReloginDay === day),
    )
    .map((a) => a.id);
}

function partitionFor(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效的账号标识。');
  return `persist:anyrouter-${id}`;
}

function completedToday(account, day = beijingClock().day) {
  return account.lastSuccessDay === day;
}

function accountForToday(account, day = beijingClock().day) {
  if (completedToday(account, day)) return { ...account, status: 'already', message: '' };
  if (['success', 'already'].includes(account.status))
    return { ...account, status: 'idle', message: '' };
  return {
    ...account,
    message: checkinMessage(account.status, account.message),
  };
}

class RequestGuard {
  constructor({ now = Date.now, minimumPauseMs = 15 * 60 * 1000 } = {}) {
    this.now = now;
    this.minimumPauseMs = minimumPauseMs;
    this.until = 0;
  }
  restore(until) {
    const parsed = Number(until);
    if (Number.isFinite(parsed) && parsed > this.now() && parsed <= this.now() + 24 * 60 * 60 * 1000)
      this.until = parsed;
  }
  pause(retryAfter = '') {
    const value = String(retryAfter).trim();
    let wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - this.now();
    if (!Number.isFinite(wait) || wait < 0 || wait > 24 * 60 * 60 * 1000) wait = 0;
    this.until = Math.max(this.until, this.now() + Math.max(wait, this.minimumPauseMs));
    return this.until;
  }
  remainingMs() {
    return Math.max(0, this.until - this.now());
  }
  reset() {
    this.until = 0;
  }
}

class SerialQueue {
  constructor({
    minIntervalMs = 0,
    intervalFrom = 'finish',
    timingForGroup = () => null,
    pacingOffsetForGroup = () => 0,
    now = Date.now,
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    shouldWait = () => true,
  } = {}) {
    this.pending = new Map();
    this.minIntervalMs = minIntervalMs;
    this.now = now;
    this.random = random;
    this.sleep = sleep;
    this.shouldWait = shouldWait;
    this.intervalFrom = intervalFrom;
    this.timingForGroup = timingForGroup;
    this.pacingOffsetForGroup = pacingOffsetForGroup;
    this.entries = new Map();
    this.groups = new Map();
  }
  applyJitter(base, ratio, floor = 0) {
    return applyJitter(base, ratio, { floor, random: this.random });
  }
  computeIntervalMs(group, lane, timing) {
    if (lane.lastWeight === 'none') return 0;
    const adaptive = timing.adaptive;
    if (lane.lastWeight === 'light' && timing.lightIntervalMs !== undefined) {
      const floor = Math.min(1500, timing.lightIntervalMs);
      return this.applyJitter(timing.lightIntervalMs, adaptive?.jitterRatio || 0, floor);
    }
    if (adaptive && Array.isArray(adaptive.stepsMs) && adaptive.stepsMs.length) {
      const resetMs = adaptive.windowResetMs || 120000;
      if (lane.lastFinished !== null && this.now() - lane.lastFinished >= resetMs) lane.fullCount = 0;
      const stepIndex = Math.min(Math.max(0, lane.fullCount - 1), adaptive.stepsMs.length - 1);
      const offset = Number(this.pacingOffsetForGroup(group)) || 0;
      const base = Math.min(
        adaptive.maxCeilingMs ?? 15000,
        Math.max(adaptive.minFloorMs ?? 0, adaptive.stepsMs[stepIndex] + offset),
      );
      return this.applyJitter(base, adaptive.jitterRatio || 0, adaptive.minFloorMs ?? 0);
    }
    return timing.minIntervalMs ?? this.minIntervalMs;
  }
  cancel(key) {
    const entry = this.entries.get(key);
    if (!entry || entry.started) return false;
    entry.cancelled = true;
    entry.discardPrewarm?.();
    entry.wake();
    return true;
  }
  run(
    key,
    task,
    { shouldRun = () => true, group = 'default', prepare = null, onPrewarmDiscard = null, prewarmLeadMs = 2500 } = {},
  ) {
    if (this.pending.has(key)) return this.pending.get(key);
    if (!this.groups.has(group))
      this.groups.set(group, {
        tail: Promise.resolve(),
        lastStarted: null,
        lastFinished: null,
        lastWeight: 'full',
        fullCount: 0,
        waiting: [],
      });
    const lane = this.groups.get(group);
    const entry = {
      started: false,
      cancelled: false,
      shouldRun,
      prewarmLeadMs,
      prewarmStarted: false,
      prewarmDiscarded: false,
      prewarmPromise: null,
      prewarmController: null,
      prewarmTimer: null,
    };
    entry.triggerPrewarm = () => {
      if (entry.started || entry.cancelled || entry.prewarmStarted || !shouldRun() || typeof prepare !== 'function')
        return;
      entry.prewarmStarted = true;
      entry.prewarmController = new AbortController();
      entry.prewarmPromise = Promise.resolve()
        .then(() => prepare(entry.prewarmController.signal))
        .catch(() => {});
    };
    entry.discardPrewarm = () => {
      clearTimeout(entry.prewarmTimer);
      entry.prewarmTimer = null;
      entry.prewarmController?.abort();
      if (entry.prewarmStarted && !entry.prewarmDiscarded && typeof onPrewarmDiscard === 'function') {
        entry.prewarmDiscarded = true;
        void Promise.resolve(entry.prewarmPromise)
          .catch(() => {})
          .then(() => onPrewarmDiscard())
          .catch(() => {});
      }
    };
    const cancelled = new Promise((resolve) => {
      entry.wake = resolve;
    });
    this.entries.set(key, entry);
    lane.waiting.push(entry);
    const removeFromWaiting = () => {
      const idx = lane.waiting.indexOf(entry);
      if (idx >= 0) lane.waiting.splice(idx, 1);
    };
    const cleanup = () => {
      if (this.pending.get(key) === result) this.pending.delete(key);
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    const result = lane.tail.then(async () => {
      try {
        if (entry.cancelled || !shouldRun()) {
          removeFromWaiting();
          entry.discardPrewarm();
          return { cancelled: true };
        }
        const timing = this.timingForGroup(group) || {};
        const minIntervalMs = this.computeIntervalMs(group, lane, timing);
        const intervalFrom = timing.intervalFrom ?? this.intervalFrom;
        const previous = intervalFrom === 'start' ? lane.lastStarted : lane.lastFinished;
        if (minIntervalMs > 0 && previous !== null && this.shouldWait()) {
          const wait = minIntervalMs - (this.now() - previous);
          if (wait > 0) {
            if (typeof prepare === 'function' && !entry.prewarmStarted) {
              const delayBeforePrewarm = Math.max(0, wait - prewarmLeadMs);
              entry.prewarmTimer = setTimeout(() => {
                entry.prewarmTimer = null;
                entry.triggerPrewarm();
              }, delayBeforePrewarm);
            }
            try {
              await Promise.race([this.sleep(wait), cancelled]);
            } finally {
              clearTimeout(entry.prewarmTimer);
              entry.prewarmTimer = null;
            }
          }
        }
        if (entry.cancelled || !shouldRun()) {
          removeFromWaiting();
          entry.discardPrewarm();
          return { cancelled: true };
        }
        entry.started = true;
        removeFromWaiting();
        lane.lastStarted = this.now();
        let weight = 'full';
        const setPacing = (value) => {
          if (['none', 'light', 'full'].includes(value)) weight = value;
        };
        const prewarmNext = () => {
          const next = lane.waiting.find((item) => !item.started && !item.cancelled && item.shouldRun());
          if (!next) return;
          const nextTiming = this.timingForGroup(group) || {};
          const nextIntervalFrom = nextTiming.intervalFrom ?? this.intervalFrom;
          if (nextIntervalFrom === 'start') {
            const nextMinMs = nextTiming.minIntervalMs ?? this.minIntervalMs;
            const remaining = lane.lastStarted !== null ? nextMinMs - (this.now() - lane.lastStarted) : 0;
            if (remaining <= next.prewarmLeadMs) next.triggerPrewarm();
          }
        };
        try {
          return await task({ setPacing, prewarmNext });
        } finally {
          const finishedAt = this.now();
          if (weight === 'full') {
            const resetMs = timing.adaptive?.windowResetMs || 120000;
            if (lane.lastFinished !== null && finishedAt - lane.lastFinished >= resetMs) lane.fullCount = 1;
            else lane.fullCount++;
          }
          lane.lastWeight = weight;
          lane.lastFinished = finishedAt;
        }
      } finally {
        cleanup();
      }
    });
    this.pending.set(key, result);
    lane.tail = result.catch(() => {});
    return result;
  }
}

module.exports = {
  PROFILE_LOGIN_MESSAGE,
  RATE_LIMIT_RE,
  BLOCKED_RE,
  SITE,
  SITE_PRESETS,
  LABELS,
  sitePolicy,
  normalizeSiteUrl,
  siteFor,
  isAgentRouter,
  checkinModeFor,
  usesProfileCheckin,
  consoleRoutesFor,
  checkinEndpointFor,
  usesApiSession,
  usesLoginReward,
  supportsPasswordLogin,
  queueTimingForSite,
  cookieMatchesSite,
  beijingClock,
  safeMessage,
  checkinMessage,
  classifyResponse,
  normalizeSettings,
  adaptBrowserMessage,
  dueAccounts,
  startupAccounts,
  partitionFor,
  completedToday,
  accountForToday,
  RequestGuard,
  SerialQueue,
};
