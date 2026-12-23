'use strict';
const $ = (id) => document.getElementById(id);
const DEFAULT_SITE_PRESETS = [
  {
    origin: 'https://anyrouter.top',
    host: 'anyrouter.top',
    name: 'AnyRouter',
    className: 'site-anyrouter',
    defaultMode: 'profile',
    forcedMode: 'profile',
    supportsPasswordLogin: false,
  },
  {
    origin: 'https://agentrouter.org',
    host: 'agentrouter.org',
    name: 'AgentRouter',
    className: 'site-agentrouter',
    defaultMode: 'relogin',
    forcedMode: null,
    supportsPasswordLogin: true,
  },
];
let currentState,
  sitePresets = DEFAULT_SITE_PRESETS,
  sitePresetsSignature = JSON.stringify(DEFAULT_SITE_PRESETS),
  sitePresetsVersion = 0,
  removingId = null,
  removingSubmitting = false,
  toastTimer,
  settingsSaving = false,
  settingsQueued = false,
  dailyTimeSaveTimer = null;
const DAILY_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DAILY_TIME_SAVE_DELAY_MS = 400;
const siteMetaCache = new Map();
const dialogState = {
  editingId: null,
  pendingAddId: null,
  submitting: false,
  cancelling: false,
  requestGeneration: 0,
  checkinModeEdited: false,
  customSiteValue: '',
  handledOutcomes: new Set(),
};
const accountNodes = new Map();
const expandedAccountIds = new Set();
const expandedLogIds = new Set();
let renderedLogs = null;
const ATTENTION_STATUSES = ['login', 'challenge', 'network', 'error', 'unknown', 'unsupported', 'rateLimited', 'blocked'];
let activeTab = 'accounts',
  accountFilter = 'all',
  logSiteFilter = 'all';

function isAttentionAccount(account, today) {
  return account.lastSuccessDay !== today && ATTENTION_STATUSES.includes(account.status);
}

function formatScheduleSummary(nextRun, today) {
  if (!nextRun) return '';
  const match = String(nextRun).match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
  if (!match) return String(nextRun);
  const [, day, time] = match;
  if (day === today) return `下次签到 今日 ${time}`;
  const todayDate = new Date(`${today}T00:00:00Z`);
  if (!Number.isNaN(todayDate.getTime())) {
    const tomorrow = new Date(todayDate.getTime() + 86400000).toISOString().slice(0, 10);
    if (day === tomorrow) return `下次签到 明日 ${time}`;
  }
  return `下次签到 ${day.slice(5).replace('-', '/')} ${time}`;
}

function updateScheduleSummary(state) {
  const summary = state ? formatScheduleSummary(state.nextRun, state.today) : '';
  const node = $('scheduleSummary');
  node.textContent = summary;
  node.classList.toggle('hidden', activeTab !== 'accounts' || !summary);
}

function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.add('hidden'), 4800);
}

async function call(action, payload) {
  try {
    const result = await window.helper.call(action, payload);
    if (!result.ok) throw new Error(result.error);
    return result.data;
  } catch (error) {
    toast(error.message || '操作未完成，请重试。');
    throw error;
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className, callback, disabled = false) {
  const b = el('button', className, text);
  b.disabled = disabled;
  b.addEventListener('click', () => Promise.resolve(callback()).catch(() => {}));
  return b;
}

function bindActivate(node, handler) {
  node.addEventListener('click', handler);
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handler();
    }
  });
}

const logTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const balanceFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function isValidBalance(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;
}

function formatBalance(value) {
  if (!isValidBalance(value)) return '';
  const rounded = Math.round(value * 100) / 100;
  return `$${balanceFormatter.format(Object.is(rounded, -0) ? 0 : rounded)}`;
}

function timeText(iso) {
  return iso ? logTimeFormatter.format(new Date(iso)) : '';
}

function parseSiteUrl(value, { fallbackDefault = false } = {}) {
  const raw = String(value || (fallbackDefault ? sitePresets[0]?.origin || 'https://anyrouter.top' : '')).trim();
  if (!raw) return null;
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return null;
  }
}

function sitePresetFor(siteUrl, options) {
  const parsed = parseSiteUrl(siteUrl, options);
  if (!parsed) return null;
  return sitePresets.find((preset) => preset.origin === parsed.origin || preset.host === parsed.host) || null;
}

function siteMeta(siteUrl) {
  const cacheKey = String(siteUrl || '');
  const cached = siteMetaCache.get(cacheKey);
  if (cached) return cached;
  const parsed = parseSiteUrl(siteUrl, { fallbackDefault: true });
  const preset = parsed ? sitePresetFor(parsed.origin) : null;
  const meta = {
    key: preset ? preset.origin : parsed ? parsed.origin : cacheKey,
    name: preset ? preset.name : parsed ? parsed.host : cacheKey,
    className: preset?.className || 'site-custom',
  };
  if (siteMetaCache.size >= 128) siteMetaCache.clear();
  siteMetaCache.set(cacheKey, meta);
  return meta;
}

function siteName(siteUrl) {
  return siteMeta(siteUrl).name;
}

function siteClass(siteUrl) {
  return siteMeta(siteUrl).className;
}

function logSiteUrlFor(log, accountSiteById) {
  return log?.siteUrl || (log?.accountId && accountSiteById ? accountSiteById.get(log.accountId) : '') || '';
}

function badgeStatusFor(item) {
  const status = item?.status || 'idle';
  if (
    status === 'unknown' &&
    (item?.verificationRequired === true || /^请打开 (?:Chrome|Edge|浏览器) 验证后重试。$/.test(String(item?.message || '')))
  )
    return 'challenge';
  return status;
}

function activeBrowserLabel(state = currentState) {
  if (state?.browserInfo?.label) return state.browserInfo.label;
  if (state?.settings?.browser === 'edge') return 'Edge';
  return 'Chrome';
}

function createAccountRow(id) {
  const row = el('div', 'account-row');
  const avatar = el('div', 'avatar', '');
  const info = el('div', 'account-info');
  const nameWrap = el('div', 'account-name');
  const strong = el('strong', '', '');
  nameWrap.append(strong);
  const metaWrap = el('div', 'account-meta-row');
  const meta = el('span', 'account-meta', '');
  const balance = button('—', 'account-balance is-empty', async () => {
    const result = await call('refreshBalance', { id });
    if (result && !result.busy && !result.stopped && !result.updated)
      toast('暂未获取到新余额，已保留上次记录。');
  });
  metaWrap.append(meta, balance);
  info.append(nameWrap, metaWrap);

  const refs = {
    account: null,
    avatar,
    info,
    nameWrap,
    strong,
    badge: null,
    badgeBound: false,
    messageNode: null,
    metaWrap,
    meta,
  };

  const order = el('div', 'account-order');
  const upBtn = button('↑', 'account-move account-move-up', () => call('moveAccount', { id, direction: 'up' }));
  upBtn.setAttribute('title', '上移');
  const downBtn = button('↓', 'account-move account-move-down', () => call('moveAccount', { id, direction: 'down' }));
  downBtn.setAttribute('title', '下移');
  order.append(upBtn, downBtn);

  const openBtn = button('打开 Chrome', 'button secondary', () => call('open', { id }));
  const checkBtn = button('签到', 'button secondary account-checkin', () => call('check', { id }));
  const editBtn = button('编辑', 'text-button account-edit', () => openDialog(refs.account));
  const removeBtn = button('×', 'icon-button', () => {
    removingId = id;
    $('removeDialog').showModal();
  });

  const actions = el('div', 'account-actions');
  actions.append(openBtn, checkBtn, editBtn, order, removeBtn);
  row.append(avatar, info, actions);

  Object.assign(refs, { balance, openBtn, checkBtn, editBtn, upBtn, downBtn, removeBtn });
  return { row, refs, signature: '' };
}

function isBatchBalanceRefresh(state) {
  const refreshing = state.refreshingBalances;
  return !!refreshing && !refreshing.accountId && refreshing.single !== true;
}

function isAccountRefreshingBalance(state, id) {
  const refreshing = state.refreshingBalances;
  if (!refreshing) return false;
  if (refreshing.accountId === id) return true;
  if (Array.isArray(refreshing.singleIds) && refreshing.singleIds.includes(id)) return true;
  return Array.isArray(refreshing.activeIds) && refreshing.activeIds.includes(id);
}

function syncAccountMessage(refs, id, expanded) {
  const msg = refs.detailMessage;
  if (expanded && msg) {
    expandedAccountIds.add(id);
    if (!refs.messageNode) {
      refs.messageNode = el('div', 'account-message', msg);
      refs.info.append(refs.messageNode);
    } else {
      refs.messageNode.textContent = msg;
    }
  } else {
    expandedAccountIds.delete(id);
    if (refs.messageNode) {
      refs.info.removeChild(refs.messageNode);
      refs.messageNode = null;
    }
  }
  if (refs.badge && msg) refs.badge.setAttribute('aria-expanded', String(expanded));
}

function updateAccountRow(entry, a, state, index) {
  const { refs } = entry;
  refs.account = a;
  const done = a.lastSuccessDay === state.today;
  const batchRefreshing = isBatchBalanceRefresh(state);
  const refreshing = isAccountRefreshingBalance(state, a.id);
  const accountBusy = !!state.adding || batchRefreshing || !!a.busy || refreshing;
  const site = siteName(a.siteUrl);
  const status = a.status || 'idle';
  const rowState = done
    ? 'state-done'
    : status === 'running'
      ? 'state-running'
      : ['network', 'error'].includes(status)
        ? 'state-error'
        : ATTENTION_STATUSES.includes(status)
          ? 'state-attention'
          : 'state-idle';
  entry.row.className = `account-row ${siteClass(a.siteUrl)} ${rowState}`;

  refs.avatar.textContent = a.name.slice(0, 1).toUpperCase();
  refs.strong.textContent = a.name;
  refs.strong.title = a.name;

  const displayStatus = badgeStatusFor(a);
  const showBadge = !done && !['idle', 'success', 'already'].includes(displayStatus);
  const detailMessage = showBadge && a.message ? String(a.message).trim() : '';
  refs.detailMessage = detailMessage;
  if (!detailMessage) expandedAccountIds.delete(a.id);
  const isExpanded = Boolean(detailMessage && expandedAccountIds.has(a.id));

  if (showBadge) {
    const label = state.labels[displayStatus] || '尚未签到';
    if (!refs.badge) {
      refs.badge = el('span', `badge ${displayStatus}`, label);
      refs.nameWrap.append(refs.badge);
    } else {
      refs.badge.textContent = label;
    }
    refs.badge.className = `badge ${displayStatus}`;
    if (detailMessage) {
      refs.badge.setAttribute('data-clickable', 'true');
      refs.badge.setAttribute('role', 'button');
      refs.badge.setAttribute('tabindex', '0');
      refs.badge.setAttribute('aria-expanded', String(isExpanded));
      if (!refs.badgeBound) {
        refs.badgeBound = true;
        const toggle = () => {
          const current = refs.account;
          if (!current || !refs.detailMessage) return;
          syncAccountMessage(refs, current.id, !expandedAccountIds.has(current.id));
          entry.signature = '';
        };
        bindActivate(refs.badge, toggle);
      }
    } else {
      refs.badge.removeAttribute?.('data-clickable');
      refs.badge.removeAttribute?.('role');
      refs.badge.removeAttribute?.('tabindex');
      refs.badge.removeAttribute?.('aria-expanded');
    }
  } else if (refs.badge) {
    refs.nameWrap.removeChild(refs.badge);
    refs.badge = null;
    refs.badgeBound = false;
  }
  syncAccountMessage(refs, a.id, isExpanded);

  refs.meta.textContent = site;

  refs.balance.disabled = accountBusy;
  refs.balance.setAttribute('aria-busy', String(refreshing));
  if (isValidBalance(a.balance)) {
    const formatted = formatBalance(a.balance);
    refs.balance.textContent = formatted;
    refs.balance.className = 'account-balance';
    refs.balance.setAttribute('aria-label', `刷新 ${a.name} 的余额，当前 ${formatted}`);
  } else {
    refs.balance.textContent = '—';
    refs.balance.className = 'account-balance is-empty';
    refs.balance.setAttribute('aria-label', `刷新 ${a.name} 的余额，暂无记录`);
  }

  refs.upBtn.disabled = state.busy || accountFilter !== 'all' || index === 0;
  refs.upBtn.setAttribute('aria-label', `上移 ${a.name}`);
  refs.downBtn.disabled = state.busy || accountFilter !== 'all' || index === state.accounts.length - 1;
  refs.downBtn.setAttribute('aria-label', `下移 ${a.name}`);

  refs.openBtn.textContent = `打开 ${activeBrowserLabel(state)}`;
  refs.openBtn.disabled = accountBusy;
  refs.checkBtn.textContent = done ? '✓' : '签到';
  refs.checkBtn.className = `button secondary account-checkin${done ? ' checked-in' : ''}`;
  refs.checkBtn.disabled = done || accountBusy;
  refs.checkBtn.title = done ? '今日已签到' : '';
  refs.checkBtn.setAttribute('aria-label', done ? `今日已签到 ${a.name}` : `签到 ${a.name}`);
  refs.editBtn.disabled = accountBusy;
  refs.removeBtn.disabled = accountBusy;
  refs.removeBtn.setAttribute('aria-label', `移除 ${a.name}`);
}

function logInputFingerprint(logs, accountSiteById, filter) {
  const parts = [String(sitePresetsVersion), filter, String(logs.length)];
  for (const log of logs) {
    const siteUrl = logSiteUrlFor(log, accountSiteById);
    parts.push(
      `${log.id || ''}\x1f${log.accountId || ''}\x1f${log.name || ''}\x1f${siteUrl}\x1f${log.status || ''}\x1f${log.verificationRequired === true ? '1' : '0'}\x1f${log.message || ''}\x1f${log.at || ''}\x1f${log.operation || ''}`,
    );
  }
  return parts.join('\x1e');
}

function renderLogs(state) {
  const accountSiteById = state.logs.some((log) => !log?.siteUrl)
    ? new Map(state.accounts.map((a) => [a.id, a.siteUrl || '']))
    : null;
  const fingerprint = logInputFingerprint(state.logs, accountSiteById, logSiteFilter);
  if (renderedLogs === fingerprint) return;

  const resolvedLogs = state.logs.map((log) => {
    const siteUrl = logSiteUrlFor(log, accountSiteById);
    const meta = siteMeta(siteUrl);
    return {
      log,
      siteUrl,
      siteKey: meta.key,
      siteName: meta.name,
      siteClass: meta.className,
    };
  });
  const logSiteCounts = new Map();
  for (const item of resolvedLogs) {
    const existing = logSiteCounts.get(item.siteKey);
    if (existing) existing.count += 1;
    else
      logSiteCounts.set(item.siteKey, {
        key: item.siteKey,
        name: item.siteName,
        className: item.siteClass,
        count: 1,
      });
  }
  const presetOrder = new Map(sitePresets.map((preset, index) => [preset.origin, index]));
  const logSiteOptions = [...logSiteCounts.values()].sort((a, b) => {
    const orderA = presetOrder.has(a.key) ? presetOrder.get(a.key) : Number.MAX_SAFE_INTEGER;
    const orderB = presetOrder.has(b.key) ? presetOrder.get(b.key) : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  const filterReset = logSiteFilter !== 'all' && !logSiteCounts.has(logSiteFilter);
  if (filterReset) logSiteFilter = 'all';
  renderedLogs = filterReset ? logInputFingerprint(state.logs, accountSiteById, logSiteFilter) : fingerprint;

  const validLogIds = new Set(state.logs.map((log) => log.id).filter(Boolean));
  for (const id of [...expandedLogIds]) if (!validLogIds.has(id)) expandedLogIds.delete(id);
  const heading = $('logPanelHeading');
  const filterContainer = $('logSiteFilters');
  heading.classList.toggle('hidden', resolvedLogs.length === 0);
  filterContainer.replaceChildren();
  if (resolvedLogs.length > 0) {
    const makeFilterButton = (key, label, count, extraClass = '') => {
      const active = logSiteFilter === key;
      const btn = el(
        'button',
        `filter-tab log-filter-tab${extraClass ? ` ${extraClass}` : ''}${active ? ' active' : ''}`,
      );
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('data-site-filter', key);
      if (key !== 'all') btn.append(el('span', 'log-filter-dot'));
      btn.append(el('span', 'log-filter-label', label), el('span', 'filter-count', String(count)));
      btn.onclick = () => {
        if (logSiteFilter === key) return;
        logSiteFilter = key;
        if (currentState) renderLogs(currentState);
      };
      return btn;
    };
    filterContainer.append(makeFilterButton('all', '全部', resolvedLogs.length));
    for (const option of logSiteOptions) {
      filterContainer.append(makeFilterButton(option.key, option.name, option.count, option.className));
    }
  }
  const logs = $('logsList');
  logs.replaceChildren();
  const visibleLogs =
    logSiteFilter === 'all' ? resolvedLogs : resolvedLogs.filter((item) => item.siteKey === logSiteFilter);
  if (!visibleLogs.length) logs.append(el('div', 'log-empty', '暂无签到记录。'));
  for (let i = visibleLogs.length - 1; i >= 0; i--) {
    const item = visibleLogs[i];
    const { log } = item;
    const row = el('div', `log-row ${item.siteClass}`),
      detail = el('div', 'log-detail'),
      logStatus = badgeStatusFor(log),
      badge = el(
        'span',
        `badge ${logStatus}`,
        log.operation === 'open' ? '浏览器打开失败' : state.labels[logStatus] || logStatus,
      );
    detail.append(el('strong', 'log-name', log.name), el('span', 'log-site', item.siteName));
    const detailMessage = !['success', 'already'].includes(log.status) && log.message ? String(log.message) : '';
    if (detailMessage) {
      row.classList.add('is-expandable');
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      let messageNode = null;
      const setExpanded = (expanded) => {
        row.classList.toggle('is-expanded', expanded);
        row.setAttribute('aria-expanded', String(expanded));
        if (expanded) {
          if (log.id) expandedLogIds.add(log.id);
          if (!messageNode) {
            messageNode = el('div', 'log-message', detailMessage);
            detail.append(messageNode);
          }
        } else {
          if (log.id) expandedLogIds.delete(log.id);
          if (messageNode) {
            detail.removeChild(messageNode);
            messageNode = null;
          }
        }
      };
      setExpanded(Boolean(log.id && expandedLogIds.has(log.id)));
      const toggle = () => setExpanded(!row.classList.contains('is-expanded'));
      bindActivate(row, toggle);
    }
    row.append(el('time', '', timeText(log.at)), detail, badge);
    logs.append(row);
  }
}

function render(state) {
  currentState = state;
  if (Array.isArray(state.sites) && state.sites.length) {
    const nextPresetsSignature = JSON.stringify(state.sites);
    if (nextPresetsSignature !== sitePresetsSignature) {
      sitePresets = state.sites;
      sitePresetsSignature = nextPresetsSignature;
      sitePresetsVersion++;
      siteMetaCache.clear();
    }
  }
  $('addAccount').disabled = $('emptyAdd').disabled = !!state.adding;
  if ($('importConfig')) $('importConfig').disabled = !!state.busy;
  $('date').textContent = state.today.replaceAll('-', ' / ');
  const versionNode = $('appVersion');
  if (versionNode) {
    const version = typeof state.version === 'string' && state.version ? `v${state.version}` : '';
    const update = state.update && typeof state.update === 'object' ? state.update : {};
    const updateVersion = update.available && typeof update.version === 'string' ? update.version : '';
    const updateStatus = typeof update.status === 'string' ? update.status : 'idle';
    const isUpdating = updateStatus !== 'idle';
    let label = version;
    let tooltip = '点击检查更新';
    if (updateStatus === 'downloading') {
      label = typeof update.progress === 'number' ? `更新中 ${update.progress}%` : '正在下载…';
      tooltip =
        typeof update.progress === 'number'
          ? `正在下载 v${updateVersion}（${update.progress}%）`
          : `正在下载 v${updateVersion}…`;
    } else if (updateStatus === 'verifying') {
      label = '正在校验…';
      tooltip = `正在校验 v${updateVersion} 安装包…`;
    } else if (updateStatus === 'installing') {
      label = '正在重启…';
      tooltip = `正在安装 v${updateVersion} 并重启…`;
    } else if (updateVersion) {
      tooltip = `发现新版本 v${updateVersion}，点击更新`;
    }
    versionNode.textContent = label;
    versionNode.setAttribute?.('data-tooltip', tooltip);
    versionNode.setAttribute?.('aria-label', tooltip);
    versionNode.classList.toggle('hidden', !version);
    versionNode.classList.toggle('has-update', Boolean(updateVersion) && !isUpdating);
    versionNode.classList.toggle('is-updating', isUpdating);
    if (isUpdating) versionNode.disabled = true;
  }
  $('warning').classList.toggle('hidden', !state.warning);
  $('warning').textContent = state.warning || '';
  const completed = state.accounts.filter((a) => a.lastSuccessDay === state.today).length;
  const pending = state.accounts.length - completed;
  const attentionAccounts = state.accounts.filter((a) => isAttentionAccount(a, state.today));
  const attentionCount = attentionAccounts.length;
  if (attentionCount === 0 && accountFilter === 'attention') accountFilter = 'all';
  $('total').textContent = state.accounts.length;
  $('todayTotal').textContent = state.accounts.length;
  $('completed').textContent = completed;
  const ring = $('completedRing');
  if (ring?.style) {
    const ratio = state.accounts.length ? completed / state.accounts.length : 0;
    ring.style.strokeDashoffset = (37.7 * (1 - ratio)).toFixed(2);
  }
  $('todayProgress').classList.toggle('hidden', state.accounts.length === 0);
  $('todayProgress').classList.toggle('is-empty', completed === 0);
  $('todayProgress').classList.toggle('is-done', state.accounts.length > 0 && completed === state.accounts.length);
  let totalBalanceCents = null;
  for (const a of state.accounts) {
    if (!isValidBalance(a.balance)) continue;
    totalBalanceCents = (totalBalanceCents ?? 0) + Math.round(a.balance * 100);
  }
  const refreshing = state.refreshingBalances;
  const totalBalanceNode = $('totalBalance');
  totalBalanceNode.classList.toggle('hidden', state.accounts.length === 0);
  const refreshingAll = isBatchBalanceRefresh(state);
  totalBalanceNode.setAttribute('aria-busy', String(refreshingAll));
  totalBalanceNode.disabled = state.busy;
  const totalText = totalBalanceCents === null ? '—' : formatBalance(totalBalanceCents / 100);
  $('totalBalanceValue').textContent = totalText;
  totalBalanceNode.setAttribute(
    'aria-label',
    refreshingAll
      ? `正在刷新全部余额（${refreshing.done}/${refreshing.total}），合计 ${totalText}`
      : `刷新全部余额，合计 ${totalText}`,
  );
  $('attention').textContent = attentionCount;
  $('accountFilters').classList.toggle('has-attention', attentionCount > 0);
  $('filterAttention').classList.toggle('hidden', attentionCount === 0);
  $('filterAll').classList.toggle('active', accountFilter === 'all');
  $('filterAll').setAttribute('aria-selected', String(accountFilter === 'all'));
  $('filterAttention').classList.toggle('active', accountFilter === 'attention');
  $('filterAttention').setAttribute('aria-selected', String(accountFilter === 'attention'));
  $('empty').classList.toggle('hidden', state.accounts.length > 0);
  const hasStopAction = !!(state.batch?.active || refreshing);
  const refreshOnly = refreshing && !state.batch?.active;
  const stopping = refreshOnly ? refreshing.stopping : state.batch?.stopRequested;
  $('checkAll').disabled = !pending || state.busy;
  $('checkAll').textContent = state.busy
    ? '处理中…'
    : !pending && state.accounts.length
      ? '今日全部完成'
      : '↻ 全部签到';
  $('checkAll').classList.toggle('hidden', hasStopAction);
  $('stopBatch').classList.toggle('hidden', !hasStopAction);
  $('stopBatch').disabled = !!stopping;
  $('stopBatch').textContent = stopping
    ? '正在停止…'
    : refreshOnly
      ? refreshingAll
        ? `停止刷新 (${refreshing.done}/${refreshing.total})`
        : '停止刷新'
      : '停止签到';
  updateScheduleSummary(state);
  const list = $('accountList');
  list.classList.toggle('is-filtered', accountFilter !== 'all');
  const visibleAccounts = accountFilter === 'attention' ? attentionAccounts : state.accounts;
  const rows = [];
  const previousNodes = new Map(accountNodes);
  accountNodes.clear();
  const validAccountIds = new Set(state.accounts.map((a) => a.id));
  for (const id of [...expandedAccountIds]) if (!validAccountIds.has(id)) expandedAccountIds.delete(id);
  for (const [index, a] of visibleAccounts.entries()) {
    const signature = JSON.stringify([
      a,
      state.today,
      !!state.adding,
      refreshingAll,
      state.busy,
      isAccountRefreshingBalance(state, a.id),
      expandedAccountIds.has(a.id),
      index,
      state.accounts.length,
      accountFilter,
      activeBrowserLabel(state),
    ]);
    let entry = previousNodes.get(a.id);
    if (!entry) entry = createAccountRow(a.id);
    if (entry.signature !== signature) {
      updateAccountRow(entry, a, state, index);
      entry.signature = signature;
    }
    accountNodes.set(a.id, entry);
    rows.push(entry.row);
  }
  const wanted = new Set(rows);
  for (const child of [...list.children]) if (!wanted.has(child)) list.removeChild(child);
  for (let index = 0; index < rows.length; index++) {
    if (list.children[index] !== rows[index]) list.insertBefore(rows[index], list.children[index] || null);
  }
  renderLogs(state);
  if (!settingsSaving && !settingsQueued && !dailyTimeSaveTimer) fillSettings(state.settings);
  if (state.pendingAdd && !dialogState.editingId) {
    const draft = state.pendingAdd;
    if (!dialogState.handledOutcomes.has(draft.id)) {
      dialogState.pendingAddId = draft.id;
      dialogState.submitting = true;
      if (!$('accountDialog').open) {
        populateAccountDialog({
          title: '添加账号',
          name: draft.name,
          siteUrl: draft.siteUrl,
          checkinMode: draft.checkinMode || 'api',
          editing: false,
        });
        $('accountDialog').showModal();
      }
      showAddProgress(draft);
    }
  }
  applyAddOutcome(state.addOutcome);
}

let selectedTheme = 'system';
let selectedBrowser = 'chrome';
const darkThemeQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

function applyBrowserSelection(browser) {
  const valid = browser === 'edge' ? 'edge' : 'chrome';
  selectedBrowser = valid;
  document.querySelectorAll('[data-browser-value]').forEach((button) => {
    const active = button.dataset.browserValue === valid;
    button.classList.toggle('active', active);
    button.setAttribute('aria-checked', String(active));
  });
}

function applyTheme(theme) {
  const valid = ['system', 'light', 'dark'].includes(theme) ? theme : 'system';
  selectedTheme = valid;
  const resolvedDark = valid === 'dark' || (valid === 'system' && Boolean(darkThemeQuery?.matches));
  if (document.documentElement?.dataset) {
    document.documentElement.dataset.theme = valid;
    document.documentElement.dataset.resolvedTheme = resolvedDark ? 'dark' : 'light';
  }
  document.querySelectorAll('[data-theme-value]').forEach((button) => {
    const active = button.dataset.themeValue === valid;
    button.classList.toggle('active', active);
    button.setAttribute('aria-checked', String(active));
  });
}

darkThemeQuery?.addEventListener?.('change', () => {
  if (selectedTheme === 'system') applyTheme('system');
});

function updateDailyTimeAppearance() {
  const input = $('dailyTime');
  if (input) input.classList.toggle('is-dimmed', !$('dailyEnabled').checked);
}

function fillSettings(s) {
  $('dailyEnabled').checked = s.dailyEnabled;
  if ($('dailyTime').value !== s.dailyTime) $('dailyTime').value = s.dailyTime;
  $('startupEnabled').checked = s.startupEnabled;
  $('notificationsEnabled').checked = s.notificationsEnabled !== false;
  if ($('autoLaunchEnabled')) $('autoLaunchEnabled').checked = s.autoLaunchEnabled === true;
  applyBrowserSelection(s.browser);
  applyTheme(s.theme);
  updateDailyTimeAppearance();
}

function switchTab(tab) {
  activeTab = tab;
  for (const name of ['accounts', 'logs', 'settings']) $(`${name}View`).classList.toggle('hidden', name !== tab);
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $('pageName').textContent = {
    accounts: '我的账号',
    logs: '签到记录',
    settings: '设置',
  }[tab];
  updateScheduleSummary(currentState);
}

function setAccountError(message) {
  $('accountError').textContent = message || '';
  $('accountError').classList.toggle('hidden', !message);
}

function setAccountProgress(message) {
  $('accountProgress').textContent = message || '';
  $('accountProgress').classList.toggle('hidden', !message);
}

function resetAccountDialog() {
  dialogState.editingId = null;
  dialogState.pendingAddId = null;
  dialogState.submitting = false;
  dialogState.cancelling = false;
  setAccountProgress('');
  setAccountError('');
  $('accountDialog').close();
}

function populateAccountDialog({ title, name, siteUrl, checkinMode, editing }) {
  $('accountDialog').setAttribute('aria-label', title);
  $('accountTitle').textContent = title;
  setAccountError('');
  $('accountName').value = name || '';
  const initialSite = siteUrl || sitePresets[0]?.origin || 'https://anyrouter.top';
  fillAccountSite(initialSite);
  $('accountCheckinMode').value = checkinMode || sitePresetFor(initialSite)?.defaultMode || 'api';
  $('siteFields').classList.toggle('hidden', editing);
}

function openDialog(account) {
  if (dialogState.submitting) return;
  dialogState.editingId = account?.id || null;
  dialogState.pendingAddId = null;
  dialogState.cancelling = false;
  const editing = !!dialogState.editingId;
  setAccountProgress('');
  populateAccountDialog({
    title: editing ? '编辑账号' : '添加账号',
    name: account?.name,
    siteUrl: account?.siteUrl,
    checkinMode: account?.checkinMode,
    editing,
  });
  dialogState.checkinModeEdited = false;
  updateAccountControls();
  $('accountDialog').showModal();
  $('accountName').focus();
}

function updateAccountControls() {
  const editing = !!dialogState.editingId;
  const submitting = dialogState.submitting;
  $('accountName').disabled = submitting;
  const custom = $('accountSitePreset').value === 'custom';
  $('customSiteField').classList.toggle('hidden', !custom);
  $('accountSiteLabel').setAttribute('for', custom ? 'accountSite' : 'accountSitePreset');
  $('accountSite').required = custom;
  $('accountSite').disabled = submitting || editing || !custom;
  $('accountSitePreset').disabled = $('accountCheckinMode').disabled = submitting || editing;
  const preset = sitePresetFor(accountSiteUrl());
  const profileSite = preset?.forcedMode === 'profile';
  if (profileSite) $('accountCheckinMode').value = 'profile';
  else if (!custom && $('accountCheckinMode').value === 'profile')
    $('accountCheckinMode').value = preset?.defaultMode || 'api';
  $('checkinModeField').classList.toggle('hidden', !custom || profileSite);
  $('submitAccount').disabled = submitting;
  $('cancelDialog').disabled = $('closeDialog').disabled =
    dialogState.cancelling || (submitting && !dialogState.pendingAddId);
  if (!submitting) $('submitAccount').textContent = editing ? '保存' : `打开 ${activeBrowserLabel()} 登录`;
}

function showAddProgress(draft) {
  const stage = draft?.stage || 'login';
  const label = draft?.browser === 'edge' ? 'Edge' : draft?.browser === 'chrome' ? 'Chrome' : activeBrowserLabel();
  const buttonText =
    stage === 'opening' ? `正在打开 ${label}…` : stage === 'verifying' ? '正在确认登录…' : '等待官网登录…';
  const progressText =
    draft?.message || (stage === 'login' ? `请在 ${label} 完成登录。` : '');
  const showProgress = !!progressText && progressText !== buttonText;
  setAccountProgress(showProgress ? progressText : '');
  $('submitAccount').textContent = buttonText;
  updateAccountControls();
}

function applyAddOutcome(outcome) {
  if (!outcome || outcome.id !== dialogState.pendingAddId || dialogState.handledOutcomes.has(outcome.id)) return false;
  dialogState.handledOutcomes.add(outcome.id);
  dialogState.pendingAddId = null;
  dialogState.submitting = false;
  setAccountProgress('');
  if (outcome.ok) {
    $('accountDialog').close();
    toast(outcome.message || '账号已添加。');
  } else if (dialogState.cancelling) {
    $('accountDialog').close();
    toast(outcome.message || '已取消添加。');
  } else {
    setAccountError(outcome.message || '登录未确认，本次未添加账号。');
  }
  updateAccountControls();
  return true;
}

async function cancelAccountDialog() {
  if (!dialogState.submitting) {
    $('accountDialog').close();
    return;
  }
  if (!dialogState.pendingAddId || dialogState.cancelling) return;
  const id = dialogState.pendingAddId;
  dialogState.cancelling = true;
  updateAccountControls();
  try {
    await call('cancelAdd', { id });
    if (dialogState.pendingAddId === id) {
      dialogState.handledOutcomes.add(id);
      dialogState.pendingAddId = null;
      dialogState.submitting = false;
      setAccountProgress('');
      $('accountDialog').close();
      toast('已取消添加。');
    }
  } catch (error) {
    if (dialogState.pendingAddId === id) setAccountError(error.message || '取消失败，请重试。');
  } finally {
    dialogState.cancelling = false;
    updateAccountControls();
  }
}

document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
$('addAccount').onclick = $('emptyAdd').onclick = () => openDialog();
$('closeDialog').onclick = $('cancelDialog').onclick = () => cancelAccountDialog();
$('accountDialog').addEventListener('cancel', (event) => {
  if (dialogState.submitting) {
    event.preventDefault();
    void cancelAccountDialog();
  }
});
$('accountForm').onsubmit = async (event) => {
  event.preventDefault();
  if (dialogState.submitting) return;
  const requestGeneration = ++dialogState.requestGeneration;
  dialogState.submitting = true;
  dialogState.pendingAddId = null;
  updateAccountControls();
  $('submitAccount').textContent = dialogState.editingId ? '正在保存…' : `正在打开 ${activeBrowserLabel()}…`;
  setAccountError('');
  try {
    if (dialogState.editingId) {
      await call('edit', {
        id: dialogState.editingId,
        name: $('accountName').value,
      });
      dialogState.submitting = false;
      $('accountDialog').close();
      toast('备注已保存');
    } else {
      const result = await call('add', {
        name: $('accountName').value,
        siteUrl: accountSiteUrl(),
        checkinMode: $('accountCheckinMode').value,
      });
      if (requestGeneration !== dialogState.requestGeneration) return;
      if (dialogState.handledOutcomes.has(result?.id)) return;
      if (!result?.id || result.pending !== true) throw new Error('尚未收到登录确认，本次未添加账号。');
      dialogState.pendingAddId = result.id;
      if (!applyAddOutcome(currentState?.addOutcome))
        showAddProgress(currentState?.pendingAdd?.id === result.id ? currentState.pendingAdd : null);
    }
  } catch (error) {
    if (requestGeneration === dialogState.requestGeneration && dialogState.submitting) {
      dialogState.submitting = false;
      dialogState.pendingAddId = null;
      setAccountProgress('');
      setAccountError(error.message || '操作未完成，请重试。');
    }
  } finally {
    updateAccountControls();
  }
};
function accountSiteUrl() {
  return $('accountSitePreset').value === 'custom' ? $('accountSite').value : $('accountSitePreset').value;
}
function fillAccountSite(value) {
  const preset = sitePresets.some((item) => item.origin === value);
  $('accountSitePreset').value = preset ? value : 'custom';
  $('accountSite').value = value;
  dialogState.customSiteValue = preset ? '' : value;
}
function suggestCheckinMode() {
  if (dialogState.checkinModeEdited) return;
  const preset = sitePresetFor(accountSiteUrl());
  $('accountCheckinMode').value = preset?.defaultMode || 'api';
}
$('accountCheckinMode').onchange = () => {
  dialogState.checkinModeEdited = true;
  updateAccountControls();
};
$('accountSitePreset').onchange = () => {
  const custom = $('accountSitePreset').value === 'custom';
  $('accountSite').value = custom ? dialogState.customSiteValue : $('accountSitePreset').value;
  suggestCheckinMode();
  updateAccountControls();
  if (custom) $('accountSite').focus();
};
$('accountSite').oninput = () => {
  dialogState.customSiteValue = $('accountSite').value;
  suggestCheckinMode();
  updateAccountControls();
};
$('cancelRemove').onclick = () => {
  if (!removingSubmitting) $('removeDialog').close();
};
$('confirmRemove').onclick = async () => {
  if (removingSubmitting) return;
  removingSubmitting = true;
  $('confirmRemove').disabled = $('cancelRemove').disabled = true;
  try {
    await call('remove', { id: removingId });
    $('removeDialog').close();
    toast('已移除本地账号');
  } catch {
  } finally {
    removingSubmitting = false;
    $('confirmRemove').disabled = $('cancelRemove').disabled = false;
  }
};
$('filterAll').onclick = () => {
  if (accountFilter === 'all') return;
  accountFilter = 'all';
  if (currentState) render(currentState);
};
$('filterAttention').onclick = () => {
  accountFilter = accountFilter === 'attention' ? 'all' : 'attention';
  if (currentState) render(currentState);
};
$('checkAll').onclick = () =>
  call('checkAll')
    .then((result) => {
      if (result?.queued === 0 && result?.skipped > 0) toast('今日已全部完成。');
    })
    .catch(() => {});
$('totalBalance').onclick = () =>
  call('refreshBalances')
    .then((result) => {
      if (!result || result.busy || result.stopped || result.updated === result.total) return;
      if (result.updated > 0) toast(`已刷新 ${result.updated}/${result.total} 个账号余额，其余保留上次记录。`);
      else if (result.total > 0) toast('暂未获取到新余额，已保留上次记录。');
    })
    .catch(() => {});
$('stopBatch').onclick = () => call('stopBatch').catch(() => {});
function clearDailyTimeSaveTimer() {
  if (!dailyTimeSaveTimer) return;
  clearTimeout(dailyTimeSaveTimer);
  dailyTimeSaveTimer = null;
}
function currentSettingsPayload() {
  const rawDailyTime = String($('dailyTime')?.value || '');
  const dailyTime = DAILY_TIME_RE.test(rawDailyTime)
    ? rawDailyTime
    : currentState?.settings?.dailyTime || '17:00';
  return {
    proxyMode: 'system',
    proxyServer: '',
    dailyEnabled: Boolean($('dailyEnabled')?.checked),
    dailyTime,
    startupEnabled: Boolean($('startupEnabled')?.checked),
    notificationsEnabled: Boolean($('notificationsEnabled')?.checked),
    autoLaunchEnabled: Boolean($('autoLaunchEnabled')?.checked),
    browser: selectedBrowser,
    theme: selectedTheme,
  };
}
function sameSettings(a, b) {
  if (!a || !b) return false;
  return (
    a.dailyEnabled === Boolean(b.dailyEnabled) &&
    a.dailyTime === String(b.dailyTime || '') &&
    a.startupEnabled === (b.startupEnabled !== false) &&
    a.notificationsEnabled === (b.notificationsEnabled !== false) &&
    a.autoLaunchEnabled === (b.autoLaunchEnabled === true) &&
    a.browser === (b.browser === 'edge' ? 'edge' : 'chrome') &&
    a.theme === (['system', 'light', 'dark'].includes(b.theme) ? b.theme : 'system')
  );
}
async function persistSettings({ force = false } = {}) {
  if (settingsSaving) {
    settingsQueued = true;
    return null;
  }
  settingsSaving = true;
  let lastSaved = null;
  let failed = false;
  try {
    do {
      settingsQueued = false;
      const payload = currentSettingsPayload();
      if (!force && currentState?.settings && sameSettings(payload, currentState.settings)) break;
      force = false;
      lastSaved = await call('settings', payload);
      if (currentState) currentState = { ...currentState, settings: lastSaved };
    } while (settingsQueued);
  } catch {
    failed = true;
    settingsQueued = false;
    if (currentState?.settings) fillSettings(currentState.settings);
  } finally {
    settingsSaving = false;
  }
  if (!failed && lastSaved && !dailyTimeSaveTimer) {
    fillSettings(lastSaved);
  }
  return lastSaved;
}
function scheduleDailyTimeSave() {
  clearDailyTimeSaveTimer();
  const value = String($('dailyTime')?.value || '');
  if (!DAILY_TIME_RE.test(value)) return;
  if (currentState?.settings && value === currentState.settings.dailyTime) return;
  dailyTimeSaveTimer = setTimeout(() => {
    dailyTimeSaveTimer = null;
    void persistSettings();
  }, DAILY_TIME_SAVE_DELAY_MS);
}
function flushPendingSettings({ force = false } = {}) {
  const hadPendingDailyTime = Boolean(dailyTimeSaveTimer);
  clearDailyTimeSaveTimer();
  if (!hadPendingDailyTime && !force) return Promise.resolve(null);
  return persistSettings({ force });
}
$('settingsForm').addEventListener('input', (event) => {
  updateDailyTimeAppearance();
  if (event?.target === $('dailyTime')) scheduleDailyTimeSave();
});
$('settingsForm').addEventListener('change', (event) => {
  updateDailyTimeAppearance();
  if (event?.target === $('dailyTime')) {
    scheduleDailyTimeSave();
    return;
  }
  clearDailyTimeSaveTimer();
  void persistSettings();
});
$('dailyTime')?.addEventListener?.('blur', () => {
  if (dailyTimeSaveTimer) {
    void flushPendingSettings();
    return;
  }
  const value = String($('dailyTime')?.value || '');
  if (!DAILY_TIME_RE.test(value) && currentState?.settings?.dailyTime) {
    $('dailyTime').value = currentState.settings.dailyTime;
  }
});
window.addEventListener?.('blur', () => {
  void flushPendingSettings();
});
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden) void flushPendingSettings();
});
document.querySelectorAll('[data-browser-value]').forEach((button) => {
  button.addEventListener('click', () => {
    const browser = button.dataset.browserValue;
    if (browser === selectedBrowser) return;
    applyBrowserSelection(browser);
    clearDailyTimeSaveTimer();
    void persistSettings();
  });
});
document.querySelectorAll('[data-theme-value]').forEach((button) => {
  button.addEventListener('click', () => {
    const theme = button.dataset.themeValue;
    if (theme === selectedTheme) return;
    applyTheme(theme);
    clearDailyTimeSaveTimer();
    void persistSettings();
  });
});
$('settingsForm').onsubmit = async (event) => {
  event.preventDefault();
  await flushPendingSettings({ force: true });
};
$('dataDir').onclick = () => call('dataDir').catch(() => {});
$('quit').onclick = () => call('quit').catch(() => {});
function bindAsyncButton(node, handler, { getDisabled = () => false } = {}) {
  if (!node) return;
  let running = false;
  node.onclick = async () => {
    if (running) return;
    running = true;
    node.disabled = true;
    try {
      await handler();
    } catch {
    } finally {
      running = false;
      node.disabled = Boolean(getDisabled());
    }
  };
}
bindAsyncButton($('exportConfig'), async () => {
  const result = await call('exportConfig');
  if (result && !result.canceled) {
    toast(result.accounts > 0 ? `配置已导出（${result.accounts} 个账号）。` : '配置已导出。');
  }
});
bindAsyncButton(
  $('importConfig'),
  async () => {
    const result = await call('importConfig');
    if (result && !result.canceled) {
      clearDailyTimeSaveTimer();
      settingsQueued = false;
      if (result.settings) fillSettings(result.settings);
      toast(result.accounts > 0 ? `已导入 ${result.accounts} 个账号和设置。` : '配置已导入。');
    }
  },
  { getDisabled: () => !!currentState?.busy },
);
bindAsyncButton(
  $('appVersion'),
  async () => {
    const update = currentState?.update;
    if (update?.available && update.version) {
      await call('installUpdate');
      return;
    }
    const result = await call('checkUpdate');
    if (result?.available && result.version) {
      toast(`发现新版本 v${result.version}，再次点击版本号即可自动更新。`);
    } else if (result?.checked) {
      toast('当前已是最新版本。');
    } else {
      toast('暂无法连接 GitHub 检查更新，请稍后重试。');
    }
  },
  { getDisabled: () => Boolean(currentState?.update?.status && currentState.update.status !== 'idle') },
);
applyBrowserSelection(selectedBrowser);
applyTheme(selectedTheme);
window.helper.onState(render);
call('state')
  .then(render)
  .catch(() => {});
