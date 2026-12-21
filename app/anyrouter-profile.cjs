'use strict';
const { RATE_LIMIT_RE, BLOCKED_RE, beijingClock, checkinMessage, classifyResponse } = require('./core.cjs');
const { normalizeBalance, balanceFromSelfResponse } = require('./balance.cjs');
const { pageRequestScript } = require('./page-request.cjs');
const { readQuotaPerUnit } = require('./chrome-page-flow.cjs');
const { throwIfAborted, waitForRetry } = require('./network.cjs');

// This function runs in the site's document. Return only status, the displayed
// user ID and an optional numeric balance, never account details, storage, cookies or page text.
function profileDocument(origin, expectedId, action) {
  if (location.href === 'about:blank' || document.readyState === 'loading') return { kind: 'loading' };
  if (location.origin !== origin) return { kind: 'login' };
  const body = document.body?.innerText || '';
  if (RATE_LIMIT_RE.test(body)) return { kind: 'rateLimited' };
  if (BLOCKED_RE.test(body)) return { kind: 'blocked' };
  if (document.querySelector('#challenge-running,#challenge-form,iframe[src*="challenges.cloudflare.com"]') ||
      /请完成(?:安全|滑块|人机)验证|verify you are human|checking your browser/i.test(body)) return { kind: 'challenge' };
  if (!/^\/profile\/?$/.test(location.pathname)) {
    if (action === 'identity' && /^\/(?:$|(?:dashboard|console|overview)(?:\/|$))/.test(location.pathname) &&
        Array.from(document.querySelectorAll('a[href]')).some(link => link.origin === origin &&
          /^\/profile\/?$/.test(link.pathname) && link.getClientRects().length > 0)) return { kind: 'profileLink' };
    return { kind: 'login' };
  }
  const ids = new Set(Array.from(body.matchAll(/(?:用户\s*ID|\bUser\s*ID)\s*[:：#]?\s*(\d+)\b/gi), m => Number(m[1])));
  const [userId] = ids;
  if (ids.size !== 1 || !Number.isSafeInteger(userId) || userId <= 0) {
    if (document.querySelector('input[type=password]') || /请先登录|please (?:sign|log) in/i.test(body)) return { kind: 'login' };
    return { kind: 'loading' };
  }
  if (expectedId && expectedId !== userId) return { kind: 'mismatch' };
  const readBalance = () => {
    const parseUsd = (str) => {
      const m = String(str || '').match(/[$＄]\s*(\d[\d,]*(?:\.\d+)?)/);
      if (!m) return null;
      const n = Number(m[1].replaceAll(',', ''));
      return Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.round(n * 100) / 100 : null;
    };
    const inlineMatch = body.match(/(?:当前余额|剩余余额|剩余额度|可用余额|账户余额|current balance|remaining balance|remaining quota)\s*[:：]?\s*[$＄]\s*(\d[\d,]*(?:\.\d+)?)/i);
    if (inlineMatch) {
      const parsed = parseUsd(inlineMatch[0]);
      if (parsed !== null) return parsed;
    }
    const labelRe = /^(?:当前余额|剩余余额|剩余额度|可用余额|账户余额|current balance|remaining balance|remaining quota|balance)$/i;
    const rejectRe = /已用|消耗|消费|历史|本月|累计|今日|今天|每日签到|used|month|total|today|check[- ]?in/i;
    for (const el of document.querySelectorAll?.('span,div,p,label,dt,h2,h3,h4,strong') || []) {
      const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
      if (!labelRe.test(t) || Array.from(el.children).some(c => labelRe.test((c.textContent || '').trim()))) continue;
      for (let box = el.parentElement, depth = 0; box && depth < 3 && !box.matches('main,body,html,#root'); box = box.parentElement, depth++) {
        const boxText = (box.innerText || '').trim();
        if (rejectRe.test(boxText)) break;
        const amounts = Array.from(boxText.matchAll(/[$＄]\s*(\d[\d,]*(?:\.\d+)?)/g));
        if (amounts.length === 1) {
          const parsed = parseUsd(amounts[0][0]);
          if (parsed !== null) return parsed;
        }
      }
    }
    try {
      const user = JSON.parse(localStorage.getItem('user') || 'null');
      if (user && Number(user.id) === userId && user.quota !== undefined && user.quota !== null && user.quota !== '') {
        const quota = Number(user.quota);
        if (Number.isFinite(quota) && quota >= 0) {
          let unit = 500000;
          try {
            const status = JSON.parse(localStorage.getItem('status') || 'null');
            if (Number.isFinite(Number(status?.quota_per_unit)) && Number(status.quota_per_unit) > 0)
              unit = Number(status.quota_per_unit);
          } catch {}
          const n = Math.round((quota / unit) * 100) / 100;
          if (Number.isFinite(n) && n >= 0 && n <= 1e9) return n;
        }
      }
    } catch {}
    return null;
  };
  let cachedBalance;
  const withBalance = (result) => {
    if (cachedBalance === undefined) cachedBalance = readBalance();
    return cachedBalance !== null ? { ...result, balance: cachedBalance } : result;
  };
  if (action === 'identity') return withBalance({ kind: 'identity', userId, marker: `${userId}:${performance.timeOrigin}` });
  // A hidden CDP target gets no animation frames. The official page leaves the
  // entire multi-card grid transparent even though the site has populated it.
  // Only discount opacity on that shared layout, never on a card or its controls.
  const panel = '[data-slot="card"],.semi-card';
  const excluded = '[hidden],[inert],[aria-hidden="true"]';
  const strictVisible = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const hasLayout = el => !el.closest(excluded) && el.getClientRects().length > 0 &&
    el.checkVisibility({ visibilityProperty: true });
  const visible = el => {
    if (!hasLayout(el)) return false;
    if (strictVisible(el)) return true;
    const card = el.closest(panel);
    if (!document.hidden || !card || document.querySelector('dialog[open],[aria-modal="true"]')) return false;
    for (let n = el; n; n = n.parentElement) {
      if (getComputedStyle(n).opacity !== '0') continue;
      if (card.contains(n) || !Array.from(n.querySelectorAll(panel)).some(other =>
        !card.contains(other) && !other.contains(card) && hasLayout(other))) return false;
    }
    return true;
  };
  const text = el => (el.textContent || '').trim().replace(/\s+/g, ' ');
  const labels = (root, regex, allowTitleText = false) =>
    Array.from(root.querySelectorAll('button,a,span,div,strong,b,p,label,h1,h2,h3,h4,h5,header,summary,[role=button]'))
      .filter(el => (regex.test(text(el)) || (allowTitleText && Array.from(el.childNodes).some(
        node => node.nodeType === Node.TEXT_NODE && regex.test(node.textContent.trim()),
      ))) && !Array.from(el.children).some(child => regex.test(text(child))) && visible(el));
  // The heading may own the text “每日签到” and contain a separate “已签到” badge.
  const titles = labels(document, /^(?:每日签到|daily check[- ]?in)$/i, true);
  const toast = () => {
    for (const el of document.querySelectorAll('[role=alert],[role=status],[data-sonner-toast],.semi-toast-content')) {
      if (!visible(el)) continue;
      const msg = (el.innerText || '').trim();
      if (/^(?:每日)?签到成功(?:$|[！!。，,：:\s])|^successfully checked in\b/i.test(msg)) return 'success';
      if (/^(?:今日|今天)(?:已经|已)签到(?:$|[！!。，,\s])|^already checked in today\b/i.test(msg)) return 'already';
      if (/^签到失败|^check[- ]?in failed\b/i.test(msg)) return 'error';
    }
    return '';
  };
  const notice = toast();
  const waiting = { kind: 'waiting', userId, notice };
  if (titles.length !== 1) return { ...waiting, reason: 'heading' };
  const heading = titles[0];
  const boundary = heading.closest('section,article,[data-slot=card],.semi-card');
  // Read the whole header before deciding: its badge and button may agree or
  // conflict. Do not use a calendar entry, monthly total, or reward amount as proof.
  const headerSelector = 'header,[data-slot=card-header],.semi-card-header';
  let header = null, flatCard = null;
  for (let node = heading; node && !node.matches('main,body,html,#root,[role=main]'); node = node.parentElement) {
    if (/通知方式|用户\s*ID|\bUser\s*ID/i.test(node.innerText)) break;
    if (/累计签到|累计获得|本月获得|total check[- ]?ins/i.test(node.innerText)) {
      if (node === boundary) flatCard = node;
      break;
    }
    header = node;
    if (node === boundary || (!boundary && node.matches(headerSelector))) break;
  }
  if (!header) return waiting;
  const actionScope = flatCard || header;
  const candidates = labels(actionScope, /^(?:立即签到|check[- ]?in now)$/i);
  const markedHeader = heading.closest(headerSelector);
  const statusScope = markedHeader && header.contains(markedHeader) ? markedHeader : header;
  const done = labels(statusScope, /^(?:(?:今日|今天)?已(?:经)?签到|签到成功|checked in(?: today)?)$/i);
  if (done.length && !candidates.length) return withBalance({ kind: 'already', userId });
  if (candidates.length !== 1 || done.length) return withBalance(waiting);
  const button = candidates[0].closest('button,[role=button],a,[tabindex]') || candidates[0];
  if (!strictVisible(candidates[0]) && !button.matches('button,[role=button]')) return withBalance(waiting);
  if (!actionScope.contains(button) || button.closest(':disabled,[aria-disabled=true],[inert],[data-disabled=true]') ||
      getComputedStyle(button).pointerEvents === 'none') return withBalance(waiting);
  if (action !== 'click') return withBalance({ kind: 'ready', userId, notice });
  candidates[0].click();
  return withBalance({ kind: 'clicked', userId, notice });
}

const PROFILE_SCRIPT = `((RATE_LIMIT_RE, BLOCKED_RE) => ${profileDocument.toString()})(${RATE_LIMIT_RE.toString()}, ${BLOCKED_RE.toString()})`;

function readProfile(connection, origin, expectedId, action = 'identity') {
  const args = [origin, expectedId || null, action].map((x) => JSON.stringify(x)).join(',');
  return connection.evaluate(`(${PROFILE_SCRIPT})(${args})`);
}

const messages = {
  login: '请点击「打开 Chrome」登录并进入「个人资料」。',
  mismatch: '用户 ID 与已保存账号不一致，请切回原账号。',
  challenge: '请点击「打开 Chrome」完成验证后进入「个人资料」。',
};

async function waitForProfileBalance(
  connection,
  origin,
  {
    expectedUserId = null,
    prevMarker = '',
    afterClickAt = 0,
    preClickBalance = null,
    readBalance = null,
    canContinue = () => true,
    signal,
    timeout = 18000,
    pollMs = 250,
    domSettleMs = 800,
    identityGraceMs = null,
    now = Date.now,
    sleep = waitForRetry,
  } = {},
) {
  const deadline = now() + timeout;
  let identitySeenAt = 0;
  let confirmedUserId = expectedUserId || null;
  let lastDomBalance = null;
  const readNet = () => {
    if (!confirmedUserId || !readBalance) return { balance: null, fresh: false };
    return afterClickAt > 0
      ? readBalance(confirmedUserId, { afterClickAt }) || { balance: null, fresh: false }
      : readBalance(confirmedUserId) || { balance: null, fresh: false };
  };
  while (canContinue() && now() <= deadline) {
    throwIfAborted(signal);
    const earlyNet = afterClickAt > 0 ? readNet() : null;
    if (earlyNet?.fresh && earlyNet.balance !== null) return { balance: earlyNet.balance, status: 'ok' };
    const view = await readProfile(connection, origin, confirmedUserId, 'identity').catch(() => null);
    if (view) {
      if (['login', 'mismatch', 'challenge', 'blocked', 'rateLimited'].includes(view.kind)) {
        return { balance: null, status: view.kind === 'mismatch' ? 'login' : view.kind };
      }
      if (
        view.kind === 'identity' &&
        view.userId &&
        (!expectedUserId || view.userId === expectedUserId) &&
        (!prevMarker || view.marker !== prevMarker)
      ) {
        confirmedUserId = view.userId;
        if (!identitySeenAt) identitySeenAt = now();
        const domBal = normalizeBalance(view.balance);
        if (domBal !== null) lastDomBalance = domBal;
        const net = readNet();
        if (net.balance !== null && (afterClickAt <= 0 || net.fresh)) return { balance: net.balance, status: 'ok' };
        if (lastDomBalance !== null && preClickBalance !== null && lastDomBalance !== preClickBalance)
          return { balance: lastDomBalance, status: 'ok' };
        if (lastDomBalance !== null && now() - identitySeenAt >= domSettleMs)
          return { balance: lastDomBalance, status: 'ok' };
        if (identityGraceMs !== null && now() - identitySeenAt >= identityGraceMs)
          return { balance: lastDomBalance, status: lastDomBalance !== null ? 'ok' : 'empty' };
      }
    }
    await sleep(pollMs, signal);
  }
  const finalNet = readNet();
  if (finalNet.balance !== null && (afterClickAt <= 0 || finalNet.fresh))
    return { balance: finalNet.balance, status: 'ok' };
  return { balance: lastDomBalance, status: lastDomBalance !== null ? 'ok' : 'empty' };
}

async function fetchProfileSelfBalance(connection, origin, id) {
  const response = await connection.evaluate(pageRequestScript('/api/user/self', 'GET', id, origin)).catch(() => null);
  if (!response || typeof response !== 'object') return { balance: null, stopFallback: false };
  const classified = classifyResponse(response, 'self');
  if (['rateLimited', 'blocked'].includes(classified.status)) return { balance: null, stopFallback: true };
  if (classified.status !== 'authenticated' || (id && classified.userId !== Number(id)))
    return { balance: null, stopFallback: false };
  const quotaPerUnit = await readQuotaPerUnit(connection);
  const balance = balanceFromSelfResponse(response, {
    expectedUserId: id || classified.userId,
    quotaPerUnit,
  });
  return { balance, stopFallback: false };
}

async function reloadProfileBalance(
  connection,
  origin,
  id,
  { preClickBalance, readBalance, canContinue, onProgress, signal, timeout, now, sleep },
) {
  onProgress('签到成功，正在刷新余额…');
  // Prefer a single same-origin /api/user/self fetch inside the already-open
  // hidden profile tab instead of reloading the entire page and all assets.
  const direct = await fetchProfileSelfBalance(connection, origin, id);
  if (direct.balance !== null) return direct.balance;
  if (direct.stopFallback || !canContinue()) return null;
  const prevMarker = (await readProfile(connection, origin, id, 'identity').catch(() => null))?.marker || '';
  const reloadAt = now();
  const onProfile = await connection
    .evaluate(`location.origin === ${JSON.stringify(origin)} && /^\\/profile\\/?$/.test(location.pathname)`)
    .catch(() => false);
  if (onProfile) {
    await connection.call('Page.reload', {});
  } else {
    const reloaded = await connection.call('Page.navigate', { url: `${origin}/profile` });
    if (reloaded?.errorText) return null;
  }
  const refreshed = await waitForProfileBalance(connection, origin, {
    expectedUserId: id,
    prevMarker,
    afterClickAt: reloadAt,
    preClickBalance,
    readBalance,
    canContinue,
    signal,
    timeout: Math.min(timeout, 8000),
    pollMs: 200,
    domSettleMs: 1200,
    now,
    sleep,
  });
  return refreshed.status === 'ok' ? refreshed.balance : null;
}

async function prepareProfilePage(connection, origin) {
  await connection.call('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return connection.call('Page.navigate', { url: `${origin}/profile` });
}

async function runProfileCheck(connection, origin, account, {
  canContinue = () => true, onMutation = () => {}, onProgress = () => {}, onPrewarmReady = null, signal,
  timeout = 30000, now = Date.now, sleep = waitForRetry, readToday, readBalance, actionPage, profileReadOnly = false,
  waitForActivity = null,
} = {}) {
  // The caller owns this temporary target. Set its viewport before loading the
  // responsive page; do not resize the user's window or bring any tab forward.
  const nav = await prepareProfilePage(connection, origin);
  if (nav.errorText) throw new Error(`个人资料页无法打开：${nav.errorText}`);
  let deadline = now() + timeout, submitted = false, baseline = '', id = account.siteUserId, identity = {}, reason, day;
  let clickedAt = 0, preClickBalance = null, lastDomBalance = null;
  let observation = connection;
  const waitPoll = async () => {
    if (typeof waitForActivity === 'function' && sleep === waitForRetry) {
      await waitForActivity(125, signal);
      return;
    }
    await sleep(250, signal);
  };
  const resolveBalance = async (status, currentViewBalance) => {
    const pick = (domBal, afterAt = submitted ? clickedAt : 0) => {
      const dom = normalizeBalance(domBal);
      const net = readBalance?.(id, { afterClickAt: afterAt }) || { balance: null, fresh: false };
      if (net.fresh && net.balance !== null) return { balance: net.balance, fresh: true };
      if (submitted && dom !== null && preClickBalance !== null && dom !== preClickBalance) return { balance: dom, fresh: true };
      if (net.balance !== null) return { balance: net.balance, fresh: !submitted };
      if (dom !== null) return { balance: dom, fresh: !submitted };
      return { balance: null, fresh: false };
    };
    const picked = pick(currentViewBalance ?? lastDomBalance);
    if (submitted && status === 'success' && !picked.fresh && picked.balance !== null && canContinue()) {
      try {
        // AnyRouter's /profile check-in handler refreshes only the check-in calendar,
        // not /api/user/self. Fetch /api/user/self directly inside the helper-owned
        // hidden tab (falling back to reloading only that tab if needed).
        const reloaded = await reloadProfileBalance(connection, origin, id, {
          preClickBalance,
          readBalance,
          canContinue,
          onProgress,
          signal,
          timeout,
          now,
          sleep,
        });
        if (reloaded !== null) return reloaded;
      } catch {}
    }
    return picked.balance;
  };
  const uncertain = () => ({ ...identity, status: 'unknown', uncertainSubmission: true,
    message: '已点击签到但结果未确认，请先到个人资料核对。' });
  while (canContinue() && now() <= deadline) {
    throwIfAborted(signal);
    let view;
    try {
      view = await readProfile(observation, origin, id, 'inspect');
    } catch (error) {
      throwIfAborted(signal);
      if (submitted) return uncertain();
      throw error;
    }
    reason = view.reason;
    if (view.userId) {
      id = view.userId;
      identity = { userId: id };
    }
    const domBalance = normalizeBalance(view.balance);
    if (domBalance !== null) lastDomBalance = domBalance;
    if (!submitted && account.uncertainSubmission && ['ready', 'already', 'waiting'].includes(view.kind)) {
      const today = view.userId === account.siteUserId ? readToday?.(nav) : undefined;
      if (today === true) {
        onPrewarmReady?.();
        const balance = await resolveBalance('already', view.balance);
        return { ...identity, ...(balance !== null ? { balance } : {}), status: 'already', confirmedDay: beijingClock(new Date(now())).day, message: checkinMessage('already') };
      }
      if (view.kind === 'already' && today === false) view = { ...view, kind: 'waiting' };
      if (view.kind === 'ready' && today !== false) view = { ...view, kind: 'waiting' };
      else if (view.kind === 'ready' && profileReadOnly) return { ...identity, status: 'unknown', uncertainSubmission: true,
        message: '官网确认今日尚未签到。上次提交结果不明，本次只复查；点「签到」可重试一次。' };
    }
    if (view.kind === 'ready' && !submitted) {
      if (profileReadOnly) return { ...identity, status: 'unknown', message: '本次仅复查，未提交签到。' };
      if (!canContinue()) return null;
      throwIfAborted(signal);
      observation = await actionPage?.() || connection;
      // A just-mounted button can exist before its first paint / event binding.
      // This wait is read-only; cancellation is checked again before the atomic click.
      await observation.evaluate(`!document.hidden && new Promise(resolve => {
        const timeout = setTimeout(() => resolve(false), 350);
        requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timeout); resolve(true); }));
      })`);
      if (!canContinue()) return null;
      throwIfAborted(signal);
      if (account.uncertainSubmission && readToday?.(nav) !== false) return { ...identity, status: 'unknown',
        message: '官网状态已变化，本次未重复点击。请再核对今日签到。' };
      onProgress('正在点击「立即签到」…');
      onMutation('submission');
      day = beijingClock(new Date(now())).day;
      preClickBalance = normalizeBalance(view.balance) ?? lastDomBalance;
      clickedAt = now();
      // Re-resolve the profile ID and button together in the click's JS turn.
      try {
        view = await readProfile(observation, origin, id, 'click');
      } catch {
        throwIfAborted(signal);
        return uncertain(); // Loss of the CDP reply doesn't mean the click wasn't delivered.
      }
      if (observation !== connection && !['clicked', 'login', 'mismatch', 'challenge', 'blocked', 'rateLimited'].includes(view.kind)) return { status: 'unknown', message: '当前个人资料的签到状态已变化，未重复点击。请重新核对。' };
      if (view.kind === 'clicked') {
        submitted = true;
        baseline = view.notice;
        deadline = now() + timeout;
      }
    }
    if (view.kind === 'already' || (submitted && view.userId === id && view.notice && view.notice !== baseline)) {
      const status = view.kind === 'already' ? (submitted ? 'success' : 'already') : view.notice;
      if (['success', 'already'].includes(status)) onPrewarmReady?.();
      const balance = ['success', 'already'].includes(status) ? await resolveBalance(status, view.balance) : null;
      return { ...identity, ...(balance !== null ? { balance } : {}), status, confirmedDay: day || beijingClock(new Date(now())).day,
        message: status === 'error' ? '官网提示签到失败，请打开个人资料核对。' : checkinMessage(status) };
    }
    if (['login', 'challenge', 'blocked', 'rateLimited', 'mismatch'].includes(view.kind)) {
      return { status: view.kind === 'mismatch' ? 'login' : view.kind,
        ...(view.kind === 'mismatch' ? { identityMismatch: true } : {}), ...(submitted ? { uncertainSubmission: true } : {}),
        message: messages[view.kind] || checkinMessage(view.kind) };
    }
    await waitPoll();
  }
  if (!canContinue()) return null;
  return submitted ? uncertain() : { ...identity, status: 'unknown',
    message: account.uncertainSubmission && identity.userId ? '上次提交结果不明，官网尚未明确确认今日状态；助手没有重复点击。'
      : !identity.userId ? '个人资料尚未显示可核对的用户 ID，请打开 Chrome 确认登录状态。'
      : reason === 'heading' ? '账号身份已确认，但未识别到每日签到卡片。请打开 Chrome 查看个人资料。'
      : '已找到个人资料，但没有明确的签到按钮或今日完成标记。请在官网每日签到卡片核对。' };
}
module.exports = { readProfile, prepareProfilePage, waitForProfileBalance, runProfileCheck };
