'use strict';
const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  Tray,
  Menu,
  nativeImage,
  nativeTheme,
  dialog,
  session,
  safeStorage,
  Notification,
  powerMonitor,
  net,
} = require('electron');
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const {
  LABELS,
  SITE_PRESETS,
  siteFor,
  checkinModeFor,
  usesProfileCheckin,
  classifyResponse,
  supportsPasswordLogin,
  queueTimingForSite,
  beijingClock,
  safeMessage,
  checkinMessage,
  normalizeSettings,
  adaptBrowserMessage,
  dueAccounts,
  startupAccounts,
  completedToday,
  accountForToday,
  RequestGuard,
  SerialQueue,
} = require('./core.cjs');
const { ChromeProfiles, findChrome, resolveBrowser } = require('./chrome.cjs');
const { coerceBrowserId, browserSpec } = require('./browser-discovery.cjs');
const { ApiSessions } = require('./api-session.cjs');
const { CheckinService } = require('./checkin.cjs');
const { StateStore, resolveDataDir } = require('./state-store.cjs');
const { LoginCredentials } = require('./login-credentials.cjs');
const { createAccountEnrollment } = require('./account-enrollment.cjs');
const { createTaskScheduler } = require('./task-scheduler.cjs');
const { createSiteProtection } = require('./site-protection.cjs');
const { createChromeWatcher } = require('./chrome-watcher.cjs');
const { createBalanceRefresh, balanceQueueKey } = require('./balance-refresh.cjs');
const { pruneDataDirStorage } = require('./profile-cache-cleanup.cjs');
const { normalizeBalance } = require('./balance.cjs');
const { isAllowedVerificationEndpoint } = require('./login-reward.cjs');
const { networkFailure } = require('./network.cjs');
const { DiagnosticLog } = require('./diagnostic-log.cjs');
const { createAccountRecords } = require('./account-records.cjs');
const { createUpdateChecker } = require('./update-checker.cjs');
const {
  downloadAndVerifyUpdate,
  launchUpdateInstaller,
  isInstalledApp,
} = require('./update-installer.cjs');
const { atomicWriteFile } = require('./atomic-file.cjs');
const {
  MAX_BACKUP_BYTES,
  defaultBackupFilename,
  createConfigBackup,
  parseConfigBackup,
} = require('./config-backup.cjs');

app.setName('签到助手');
const smoke = process.argv.includes('--smoke-test'),
  offlineSmoke = smoke && process.argv.includes('--offline'),
  startHidden = !smoke && process.argv.includes('--hidden');
const dataDir = smoke
  ? path.join(app.getPath('temp'), `checkin-helper-smoke-${process.pid}`)
  : resolveDataDir(app.getPath('appData'), fs);
app.setPath('userData', dataDir);
app.setAppUserModelId('local.checkin.helper');
const configFile = path.join(dataDir, 'settings.json'),
  uiUrl = pathToFileURL(path.join(__dirname, 'index.html')).href;
const defaults = {
  version: 2,
  settings: {
    proxyMode: 'system',
    proxyServer: '',
    dailyEnabled: false,
    dailyTime: '17:00',
    startupEnabled: true,
    notificationsEnabled: true,
    autoLaunchEnabled: false,
    theme: 'system',
    browser: 'chrome',
  },
  accounts: [],
  logs: [],
  siteProtection: {},
  sitePacing: {},
};
let state = structuredClone(defaults),
  mainWindow,
  tray,
  quitting = false,
  timer,
  chromeTimer,
  startupTimer,
  updateTimer,
  updateInterval,
  loadWarning = '',
  exitCleanup = false,
  resumeTimer,
  cacheMaintenanceRunning = false,
  lastCacheCleanupAt = 0,
  dataDirEnsured = false,
  lastPublishedPayload = '';
const CACHE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 800;
const UPDATE_CHECK_DELAY_MS = 4000;
const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const loadingWindows = new Set(),
  removingAccounts = new Set(),
  chromeLoginWatches = new Map(),
  notifications = new Set();
const stateStore = new StateStore(configFile, defaults, fs);
const diagnosticLog = new DiagnosticLog(dataDir, { enabled: !smoke, fileSystem: fs });
const updateFetchImpl = typeof net?.fetch === 'function' ? (url, options) => net.fetch(url, options) : null;
const updateChecker = createUpdateChecker({
  currentVersion: typeof app.getVersion === 'function' ? app.getVersion() : '',
  fetchImpl: updateFetchImpl,
  installImpl:
    process.platform === 'win32' && updateFetchImpl
      ? async ({ version, currentVersion, signal, onProgress }) => {
          const downloaded = await downloadAndVerifyUpdate({
            version,
            currentVersion,
            fetchImpl: updateFetchImpl,
            tempDir: app.getPath('temp'),
            signal,
            onProgress,
            fileSystem: fs,
          });
          if (quitting) throw new Error('软件正在退出，已取消更新。');
          onProgress({ stage: 'installing', progress: 100 });
          const launched = launchUpdateInstaller({
            installerPath: downloaded.installerPath,
            execPath: process.execPath,
            pid: process.pid,
            tempDir: app.getPath('temp'),
            silent: isInstalledApp(process.execPath, fs),
            fileSystem: fs,
          });
          diagnosticLog.info('update.install.launched', `v${version}`, { silent: launched.silent });
          setTimeout(() => {
            if (!quitting) app.quit();
          }, 150);
          return { silent: launched.silent };
        }
      : null,
  onChange: () => publish(),
});
const queue = new SerialQueue({
  minIntervalMs: 3000,
  intervalFrom: 'start',
  timingForGroup: queueTimingForSite,
  pacingOffsetForGroup: (site) => protection.pacingOffset(site),
  shouldWait: () => !quitting,
});
const openQueueKey = (id) => `open:${id}`;
const isOpeningAccount = (id) => loadingWindows.has(id) || queue.pending.has(openQueueKey(id));
const isAccountBusy = (id) =>
  queue.pending.has(id) ||
  queue.pending.has(balanceQueueKey(id)) ||
  isOpeningAccount(id) ||
  removingAccounts.has(id) ||
  balanceRefresher.isRefreshing(id);
const isGlobalBusy = () =>
  queue.pending.size > 0 ||
  loadingWindows.size > 0 ||
  removingAccounts.size > 0 ||
  draftAccounts.size > 0 ||
  balanceRefresher.active;

const chromeProfiles = new ChromeProfiles(dataDir, () => state.settings);
chromeProfiles.onDiagnostic = (level, event, detail, fields) => diagnosticLog.write(level, event, detail, fields);
const apiSessions = new ApiSessions(
  dataDir,
  () => state.settings,
  (partition) => session.fromPartition(partition),
  safeStorage,
);
const loginCredentials = new LoginCredentials(dataDir, safeStorage);
const checkinService = new CheckinService(apiSessions, chromeProfiles, {
  now: () => new Date(),
  getCredentials: (account) => loginCredentials.read(account),
});
const sharedDeps = {
  getState: () => state,
  isQuitting: () => quitting,
  Date,
  siteFor,
  beijingClock,
  completedToday,
  saveState,
  publish,
};
const protection = createSiteProtection({
  ...sharedDeps,
  queueTimingForSite,
  RequestGuard,
  isAccountBusy,
  getDraftAccounts: () => enrollment.draftAccounts,
});
const { cooling, autoPaused, pauseRequests, prepareManualRetry } = protection;
const { record, appendLog, errorResult } = createAccountRecords({
  ...sharedDeps,
  crypto,
  safeMessage,
  checkinMessage,
  normalizeBalance,
  isAllowedVerificationEndpoint,
  networkFailure,
  protection,
  diagnosticLog,
});

const enrollment = createAccountEnrollment({
  ...sharedDeps,
  now: () => Date.now(),
  chromeProfiles,
  loginCredentials,
  queue,
  chromeLoginWatches,
  findChrome,
  resolveBrowser,
  prepareManualRetry,
  cooling,
  pauseRequests,
  errorResult,
});
const { draftAccounts, draftOpenTasks, failDraft } = enrollment;
const balanceRefresher = createBalanceRefresh({
  ...sharedDeps,
  queue,
  canStart: () => {
    if (queue.pending.size || loadingWindows.size || removingAccounts.size || balanceRefresher.active)
      throw new Error('请等当前签到任务完成后再刷新余额。');
  },
  canStartAccount: (account) => {
    if (isAccountBusy(account.id)) throw new Error('请等此账号当前任务完成后再刷新余额。');
  },
  apiSessions,
  chromeProfiles,
  checkinModeFor,
  classifyResponse,
  cooling,
  pauseRequests,
  recordRiskSignal: (account) => protection.recordRiskSignal(account),
});
const scheduler = createTaskScheduler({
  ...sharedDeps,
  isSmoke: () => smoke,
  dueAccounts,
  startupAccounts,
  queue,
  draftAccounts,
  loadingWindows,
  isOpening: (id) => isOpeningAccount(id) || removingAccounts.has(id) || balanceRefresher.isRefreshing(id),
  chromeLoginWatches,
  chromeProfiles,
  checkinService,
  apiSessions,
  getAccount,
  cooling,
  autoPaused,
  record,
  recordSmoothRun: (site) => protection.recordSmoothRun(site),
  prepareManualRetry,
  notifyResult,
  errorResult,
});
const {
  activeRuns,
  batchState,
  nextRunText,
  enqueueCheck,
  stopBatch,
  scheduleTick,
  startupTick,
  resumeTick,
  clearAccount,
} = scheduler;
const { watchChromeLogin } = createChromeWatcher({
  ...sharedDeps,
  chromeProfiles,
  loginCredentials,
  enrollment,
  queue,
  isAccountBusy,
  chromeLoginWatches,
  apiSessions,
  isProfileCheckin: usesProfileCheckin,
  supportsPasswordLogin,
  cooling,
  autoPaused,
  enqueueCheck,
  safeMessage,
});

function readState() {
  const firstLaunch = !smoke && !fs.existsSync(configFile) && !fs.existsSync(`${configFile}.bak`);
  const freshDefaults =
    firstLaunch && !resolveBrowser('chrome') && resolveBrowser('edge') ? { browser: 'edge' } : undefined;
  const loaded = stateStore.load({ freshDefaults });
  state = loaded.state;
  loadWarning = loaded.warning;
  syncTheme(state.settings.theme);
  if (loadWarning) diagnosticLog.warn('state.load.warning', loadWarning);
}
async function runCacheMaintenance({ force = false } = {}) {
  if (smoke || quitting || cacheMaintenanceRunning) return;
  const now = Date.now();
  if (!force && now - lastCacheCleanupAt < CACHE_CLEANUP_INTERVAL_MS) return;
  cacheMaintenanceRunning = true;
  try {
    const activeAccountIds =
      !loadWarning && Array.isArray(state.accounts) && state.accounts.length
        ? state.accounts.map((a) => a.id)
        : null;
    await pruneDataDirStorage(dataDir, {
      activeAccountIds,
      isProfileActive: async (id, browserId) => {
        if (
          draftAccounts.has(id) ||
          draftOpenTasks.has(id) ||
          isAccountBusy(id) ||
          chromeProfiles.closing?.has(id)
        )
          return true;
        try {
          if (browserId) return Boolean(await chromeProfiles.current?.(id, { browserId }));
          return Boolean(
            (await chromeProfiles.current?.(id, { browserId: 'chrome' })) ||
              (await chromeProfiles.current?.(id, { browserId: 'edge' })),
          );
        } catch {
          return true;
        }
      },
    });
    lastCacheCleanupAt = Date.now();
  } catch (error) {
    // Best-effort maintenance; never disrupt check-in or UI.
    diagnosticLog.warn('cache.maintenance.failed', error?.message || 'cache maintenance failed');
  } finally {
    cacheMaintenanceRunning = false;
  }
}
function saveState() {
  if (!dataDirEnsured) {
    fs.mkdirSync(dataDir, { recursive: true });
    dataDirEnsured = true;
  }
  try {
    stateStore.save(state);
  } catch (error) {
    dataDirEnsured = false;
    throw error;
  }
}
function currentBrowserInfo(settings = state.settings) {
  if (typeof chromeProfiles.browserInfo === 'function') return chromeProfiles.browserInfo(settings);
  const preference = coerceBrowserId(settings?.browser);
  const spec = browserSpec(preference);
  const available = typeof resolveBrowser === 'function' ? Boolean(resolveBrowser(preference)) : Boolean(findChrome?.());
  return { preference, id: spec.id, label: spec.label, fullName: spec.fullName, available };
}
function currentBrowserLabel(settings = state.settings) {
  if (typeof chromeProfiles.browserLabel === 'function') return chromeProfiles.browserLabel(settings);
  return browserSpec(coerceBrowserId(settings?.browser)).label;
}
function publicState() {
  const today = beijingClock().day;
  const browserInfo = currentBrowserInfo();
  const label = browserInfo.label;
  const draft = draftAccounts.values().next().value;
  const accounts = state.accounts.map((a) => {
    const view = accountForToday(a, today);
    return {
      ...view,
      message: adaptBrowserMessage(view.message, label),
      coolingDown: cooling(a),
      autoPaused: autoPaused(a),
      passwordLoginEnabled: loginCredentials.has(a),
      busy: isAccountBusy(a.id),
    };
  });
  const logs =
    label === 'Chrome'
      ? state.logs
      : state.logs.map((log) => ({ ...log, message: adaptBrowserMessage(log.message, label) }));
  const rawOutcome = enrollment.outcome;
  const addOutcome =
    rawOutcome && label !== 'Chrome'
      ? { ...rawOutcome, message: adaptBrowserMessage(rawOutcome.message, label) }
      : rawOutcome;
  const pending = accounts.filter((a) => !completedToday(a, today));
  return {
    ...state,
    version: typeof app.getVersion === 'function' ? app.getVersion() : '',
    update: updateChecker.state(),
    browserInfo,
    accounts,
    logs,
    labels: LABELS,
    sites: SITE_PRESETS,
    today,
    coolingDown: pending.length > 0 && pending.every((a) => a.coolingDown),
    batch: batchState(),
    refreshingBalances: balanceRefresher.state(),
    nextRun: nextRunText(),
    busy: isGlobalBusy(),
    adding: draftAccounts.size > 0,
    warning: adaptBrowserMessage(loadWarning || '', label),
    pendingAdd: draft
      ? {
          id: draft.id,
          name: draft.name,
          siteUrl: draft.siteUrl,
          checkinMode: draft.checkinMode,
          browser: draft.browser || browserInfo.id,
          stage: draft.stage,
          message: adaptBrowserMessage(draft.message, browserSpec(draft.browser || browserInfo.id).label),
        }
      : null,
    addOutcome,
  };
}
function publish({ force = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const snapshot = publicState();
  const serialized = JSON.stringify(snapshot);
  if (!force && serialized === lastPublishedPayload) return;
  lastPublishedPayload = serialized;
  mainWindow.webContents.send('helper:state', snapshot);
}
function getAccount(id) {
  const a = state.accounts.find((a) => a.id === id);
  if (!a) throw new Error('未找到这个账号。');
  return a;
}
function isMainWindowActive() {
  return Boolean(
    mainWindow &&
      !mainWindow.isDestroyed?.() &&
      mainWindow.isVisible?.() &&
      !mainWindow.isMinimized?.() &&
      mainWindow.isFocused?.(),
  );
}
function notifyResult(title, body) {
  const suppressed = () =>
    smoke || quitting || state.settings.notificationsEnabled === false || isMainWindowActive();
  if (suppressed()) return;
  const text = adaptBrowserMessage(body, currentBrowserLabel());
  let balloonShown = false;
  const fallback = () => {
    if (balloonShown || suppressed()) return;
    balloonShown = true;
    try {
      tray?.displayBalloon?.({
        title,
        content: text,
        iconType: 'info',
        respectQuietTime: true,
      });
    } catch {}
  };
  if (!Notification?.isSupported()) {
    fallback();
    return;
  }
  try {
    const notification = new Notification({
      title,
      body: text,
      icon: path.join(__dirname, 'icon.ico'),
    });
    notifications.add(notification);
    notification.on('click', showNotificationResult);
    notification.on('failed', () => {
      notifications.delete(notification);
      fallback();
    });
    notification.on('close', () => notifications.delete(notification));
    notification.show();
  } catch {
    fallback();
  }
}
function showNotificationResult() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showWindow(mainWindow);
    publish();
  }
}
function showWindow(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function openAccount(id) {
  const account = getAccount(id);
  const task = queue.run(
    openQueueKey(id),
    async () => {
      if (quitting) throw new Error('软件正在退出，请重新打开后再试。');
      loadingWindows.add(id);
      publish();
      try {
        const restricted = cooling(account) || autoPaused(account);
        const completed = completedToday(account);
        const browserLabel = currentBrowserLabel();
        if (account.verificationEndpoint && !completed) {
          await chromeProfiles.open(account, undefined, { verificationEndpoint: account.verificationEndpoint });
          chromeLoginWatches.set(id, '');
          account.message = `请在 ${browserLabel} 完成网页验证。`;
        } else if (account.pendingRelogin && !restricted && !completed) {
          apiSessions.invalidate(account);
          const prompt = await chromeProfiles.relogin(account, {
            rememberPassword: supportsPasswordLogin(account),
          });
          chromeLoginWatches.set(id, prompt.marker || '');
          account.pendingRelogin = false;
          account.message = prompt.message;
        } else {
          const rememberPassword = !restricted && !completed && supportsPasswordLogin(account);
          await chromeProfiles.open(account, undefined, {
            inspectOnly: restricted || completed,
            syncSession: completed && !restricted,
            ...(rememberPassword ? { rememberPassword: true } : {}),
          });
          if (completed) chromeLoginWatches.delete(id);
          else {
            chromeLoginWatches.set(id, '');
            account.message = restricted
              ? `请在 ${browserLabel} 处理后返回点「签到」。`
              : usesProfileCheckin(account)
                ? account.uncertainSubmission
                  ? '正在核对上次签到状态…'
                  : '正在等待官网确认账号…'
                : `请在 ${browserLabel} 完成登录。`;
          }
        }
        saveState();
        return { opened: true };
      } catch (error) {
        const result = errorResult(error);
        if (['rateLimited', 'blocked'].includes(result.status)) pauseRequests(account, result.retryAfter);
        // Opening the website is not a check-in attempt and cannot replace its result.
        appendLog(account, result, new Date().toISOString(), 'open');
        throw error;
      } finally {
        loadingWindows.delete(id);
      }
    },
    { group: siteFor(account) },
  );
  publish();
  task.finally(() => publish()).catch(() => {});
  return task;
}
function scheduleStartupOnOpen() {
  if (smoke || quitting) return;
  clearTimeout(startupTimer);
  const protectionAtOpen = new Map(Object.entries(state.siteProtection));
  startupTimer = setTimeout(() => {
    startupTick(protectionAtOpen);
    scheduleTick();
  }, STARTUP_DELAY_MS);
}
function openMainWindow() {
  showWindow(mainWindow);
  publish();
  scheduleStartupOnOpen();
}
function resolveDarkTheme(theme = state?.settings?.theme) {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return Boolean(nativeTheme?.shouldUseDarkColors);
}
function windowTheme(theme = state?.settings?.theme) {
  return resolveDarkTheme(theme)
    ? { backgroundColor: '#101718', symbolColor: '#9eb2b4' }
    : { backgroundColor: '#f3f7f7', symbolColor: '#5c7274' };
}
function applyWindowTheme(theme = state?.settings?.theme) {
  if (!mainWindow || mainWindow.isDestroyed?.()) return;
  const palette = windowTheme(theme);
  mainWindow.setBackgroundColor?.(palette.backgroundColor);
  mainWindow.setTitleBarOverlay?.({ color: palette.backgroundColor, symbolColor: palette.symbolColor, height: 36 });
}
function syncTheme(theme) {
  const valid = ['system', 'light', 'dark'].includes(theme) ? theme : 'system';
  if (nativeTheme && 'themeSource' in nativeTheme) {
    try {
      nativeTheme.themeSource = valid;
    } catch {}
  }
  applyWindowTheme(valid);
}
function syncAutoLaunch(enabled) {
  if (smoke || process.platform !== 'win32' || typeof app.setLoginItemSettings !== 'function') return;
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      path: process.execPath,
      args: ['--hidden'],
    });
  } catch (error) {
    diagnosticLog.warn('autolaunch.sync.failed', error?.message || 'setLoginItemSettings failed');
    throw new Error('更新 Windows 开机自启设置失败，请检查系统权限或安全软件限制。');
  }
}
function commitSettingsChange({ apply, rollback, prevSettings, nextSettings }) {
  const prevAutoLaunch = Boolean(prevSettings.autoLaunchEnabled);
  const nextAutoLaunch = Boolean(nextSettings.autoLaunchEnabled);
  if (nextAutoLaunch !== prevAutoLaunch) syncAutoLaunch(nextAutoLaunch);
  apply();
  try {
    saveState();
  } catch (error) {
    rollback();
    if (nextAutoLaunch !== prevAutoLaunch) {
      try {
        syncAutoLaunch(prevAutoLaunch);
      } catch {}
    }
    syncTheme(prevSettings.theme);
    throw error;
  }
  syncTheme(nextSettings.theme);
}
function createMain() {
  const theme = windowTheme();
  mainWindow = new BrowserWindow({
    title: '签到助手',
    icon: path.join(__dirname, 'icon.png'),
    width: 1180,
    height: 850,
    minWidth: 900,
    minHeight: 660,
    backgroundColor: theme.backgroundColor,
    autoHideMenuBar: true,
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: theme.backgroundColor, symbolColor: theme.symbolColor, height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (process.platform === 'win32') {
    mainWindow.setAppDetails({
      appId: 'local.checkin.helper',
      // Use a separate Shell icon source so an old EXE icon cache is not reused.
      appIconPath: path.join(__dirname, 'taskbar.ico'),
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: '签到助手',
    });
  }
  // Windows must receive the taskbar identity before the window first appears.
  if (!smoke && !startHidden) mainWindow.on('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.on('close', (event) => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.loadURL(uiUrl);
}
async function handleAction(action, value) {
  switch (action) {
    case 'state':
      return publicState();
    case 'add':
      return enrollment.add(value);
    case 'cancelAdd':
      return enrollment.cancel(value?.id);
    case 'edit': {
      const a = getAccount(value?.id),
        name = safeMessage(value?.name, 40);
      if (!name) throw new Error('请输入账号备注。');
      if (draftAccounts.size || isAccountBusy(a.id) || balanceRefresher.batchActive)
        throw new Error('请等此账号任务完成后再编辑。');
      if (value?.credentials || value?.removePassword)
        throw new Error(`密码会在 ${currentBrowserLabel()} 官网登录时自动保存，无需在编辑中修改。`);
      const previousName = a.name,
        previousLogs = state.logs,
        nameChanged = previousName !== name;
      if (nameChanged) {
        a.name = name;
        state.logs = state.logs.map((log) => (log.accountId === a.id ? { ...log, name } : log));
        try {
          saveState();
        } catch (error) {
          a.name = previousName;
          state.logs = previousLogs;
          throw error;
        }
      }
      publish();
      return { saved: true };
    }
    case 'open':
      if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
      if (balanceRefresher.batchActive || balanceRefresher.isRefreshing(value?.id))
        throw new Error('请等余额刷新完成或停止后再打开。');
      if (removingAccounts.has(value?.id)) throw new Error('此账号正在移除中。');
      await openAccount(value?.id);
      return true;
    case 'check': {
      if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
      const account = getAccount(value?.id);
      if (balanceRefresher.batchActive || balanceRefresher.isRefreshing(account.id))
        throw new Error('请等余额刷新完成或停止后再签到。');
      if (removingAccounts.has(account.id)) throw new Error('此账号正在移除中。');
      prepareManualRetry([account]);
      void enqueueCheck(account.id);
      return true;
    }
    case 'checkAll': {
      if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
      if (balanceRefresher.active) throw new Error('请等余额刷新完成或停止后再签到。');
      let skipped = 0,
        queued = 0,
        paused = 0;
      prepareManualRetry(state.accounts);
      for (const a of state.accounts) {
        if (removingAccounts.has(a.id)) continue;
        if (completedToday(a)) {
          skipped++;
          continue;
        }
        if (cooling(a)) {
          paused++;
          continue;
        }
        if (!isOpeningAccount(a.id)) {
          void enqueueCheck(a.id);
          queued++;
        }
      }
      return { skipped, queued, paused };
    }
    case 'refreshBalance':
      if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
      return balanceRefresher.refresh(getAccount(value?.id));
    case 'refreshBalances':
      if (draftAccounts.size) throw new Error('请先完成或取消新账号登录。');
      return balanceRefresher.refresh();
    case 'stopBatch':
      if (balanceRefresher.active) {
        balanceRefresher.stop();
        if (!batchState()?.active) return { stopped: true };
      }
      return stopBatch();
    case 'moveAccount': {
      const account = getAccount(value?.id),
        direction = value?.direction;
      if (!['up', 'down'].includes(direction)) throw new Error('请选择上移或下移。');
      if (isGlobalBusy()) throw new Error('请等当前操作完成后再调整顺序。');
      const index = state.accounts.indexOf(account),
        target = index + (direction === 'up' ? -1 : 1);
      if (target < 0 || target >= state.accounts.length) return { moved: false };
      const previous = state.accounts,
        next = [...previous];
      [next[index], next[target]] = [next[target], next[index]];
      state.accounts = next;
      try {
        saveState();
      } catch (error) {
        state.accounts = previous;
        throw error;
      }
      publish();
      return { moved: true };
    }
    case 'remove': {
      const a = getAccount(value?.id);
      if (draftAccounts.size || isAccountBusy(a.id) || balanceRefresher.batchActive)
        throw new Error('请等当前操作完成后再移除。');
      removingAccounts.add(a.id);
      publish();
      try {
        await chromeProfiles.remove(a);
        await apiSessions.remove(a);
        loginCredentials.remove(a);
        chromeLoginWatches.delete(a.id);
        clearAccount(a.id);
        state.accounts = state.accounts.filter((item) => item.id !== a.id);
        state.logs = state.logs.filter((item) => item.accountId !== a.id);
        protection.pruneUnusedSites();
        saveState();
        return true;
      } finally {
        removingAccounts.delete(a.id);
        publish();
      }
    }
    case 'previewTheme': {
      const theme = value?.theme;
      if (!['system', 'light', 'dark'].includes(theme)) throw new Error('请选择有效的外观主题。');
      syncTheme(theme);
      return { theme };
    }
    case 'settings': {
      if (isGlobalBusy()) throw new Error('请先完成或取消当前操作，再保存设置。');
      const previous = state.settings;
      const next = normalizeSettings(value);
      commitSettingsChange({
        apply: () => {
          state.settings = next;
        },
        rollback: () => {
          state.settings = previous;
        },
        prevSettings: previous,
        nextSettings: next,
      });
      if (next.browser !== previous.browser) chromeLoginWatches.clear();
      publish();
      return state.settings;
    }
    case 'dataDir':
      await shell.openPath(dataDir);
      return true;
    case 'exportConfig': {
      const target = await dialog.showSaveDialog(mainWindow, {
        title: '导出配置备份',
        defaultPath: defaultBackupFilename(beijingClock().day),
        filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
      });
      if (target?.canceled || !target?.filePath) return { canceled: true };
      const payload = createConfigBackup(state, {
        appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '',
      });
      atomicWriteFile(target.filePath, JSON.stringify(payload, null, 2), fs);
      return {
        canceled: false,
        accounts: state.accounts.length,
        logs: state.logs.length,
      };
    }
    case 'importConfig': {
      if (isGlobalBusy()) throw new Error('请先完成或停止当前操作，再导入配置。');
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '导入配置备份',
        properties: ['openFile'],
        filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
      });
      if (picked?.canceled || !picked?.filePaths?.length) return { canceled: true };
      const filePath = picked.filePaths[0];
      if (typeof fs.statSync === 'function') {
        const stats = fs.statSync(filePath);
        if (stats.size > MAX_BACKUP_BYTES) throw new Error('所选备份文件过大，无法导入。');
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = parseConfigBackup(raw, defaults, beijingClock().day);
      const confirm = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['导入并覆盖', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: '确认导入配置',
        message: '导入将覆盖当前账号列表、设置和签到记录',
        detail: `备份包含 ${parsed.accountCount} 个账号、${parsed.logCount} 条签到记录。导入不包含登录会话和密码；换机导入后请点击各账号的「打开 ${currentBrowserLabel(parsed.state.settings)}」重新登录。`,
      });
      if (confirm?.response !== 0) return { canceled: true };
      if (isGlobalBusy()) throw new Error('请先完成或停止当前操作，再导入配置。');
      const previous = state;
      commitSettingsChange({
        apply: () => {
          state = parsed.state;
        },
        rollback: () => {
          state = previous;
        },
        prevSettings: previous.settings,
        nextSettings: parsed.state.settings,
      });
      chromeLoginWatches.clear();
      publish({ force: true });
      return {
        canceled: false,
        accounts: state.accounts.length,
        logs: state.logs.length,
        settings: state.settings,
        warnings: parsed.warnings,
      };
    }
    case 'checkUpdate':
      return updateChecker.check();
    case 'installUpdate':
      if (isGlobalBusy()) throw new Error('请等当前任务完成后再更新。');
      return updateChecker.install();
    case 'openRelease':
      await shell.openExternal(updateChecker.releaseUrl());
      return { opened: true };
    case 'quit':
      app.quit();
      return true;
    default:
      throw new Error('不支持的操作。');
  }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (mainWindow) openMainWindow();
  });
  app.on('before-quit', (event) => {
    quitting = true;
    clearInterval(timer);
    clearInterval(chromeTimer);
    clearTimeout(startupTimer);
    clearTimeout(resumeTimer);
    clearTimeout(updateTimer);
    clearInterval(updateInterval);
    updateChecker.abort();
    for (const id of activeRuns.keys()) activeRuns.cancel(id);
    const activeBalanceRefresh = balanceRefresher.settled;
    balanceRefresher.stop();
    const closing = new Map([...draftAccounts].map(([id, draft]) => [id, { draft, task: null }]));
    for (const [id, opening] of draftOpenTasks) closing.set(id, opening);
    const drafts = [...closing.values()];
    for (const { draft } of drafts) draft.cancelled = true;
    const runs = [...activeRuns.values()];
    const hasPendingMaintenance =
      chromeProfiles.closing?.size > 0 || chromeProfiles.pruning?.size > 0;
    if ((drafts.length || runs.length || activeBalanceRefresh || hasPendingMaintenance) && !exitCleanup) {
      exitCleanup = true;
      event?.preventDefault?.();
      void Promise.allSettled([
        ...runs.map((run) => run.done),
        ...(activeBalanceRefresh ? [activeBalanceRefresh] : []),
        ...drafts.map(async ({ draft, task }) => {
          if (task) await task.catch(() => {});
          if (draftAccounts.get(draft.id) === draft) await failDraft(draft, '软件已退出，登录未完成。');
          else if (!state.accounts.some((account) => account.id === draft.id)) await chromeProfiles.remove(draft);
        }),
      ])
        .then(() => chromeProfiles.waitForMaintenance?.())
        .catch(() => {})
        .then(() => app.quit());
    }
  });
  app.on('window-all-closed', () => {
    if (!tray || quitting) app.quit();
  });
  app.on('activate', () => {
    if (mainWindow) openMainWindow();
  });
  app
    .whenReady()
    .then(async () => {
      readState();
      if (offlineSmoke)
        state.accounts = Array.from({ length: 8 }, (_, i) => {
          const sampleBalances = [125.4, 48, 32.75, 19.2, 0, 86.15];
          const balance = i < sampleBalances.length ? sampleBalances[i] : undefined;
          return {
            id: crypto.randomUUID(),
            name: `账号 ${i + 1}`,
            siteUrl: i % 2 ? 'https://agentrouter.org' : 'https://anyrouter.top',
            browser: 'chrome',
            status: 'challenge',
            lastSuccessDay: beijingClock().day,
            ...(balance !== undefined ? { balance, balanceUpdatedAt: new Date().toISOString() } : {}),
          };
        });
      ipcMain.handle('helper:call', async (event, action, value) => {
        if (
          !mainWindow ||
          event.sender !== mainWindow.webContents ||
          event.senderFrame !== mainWindow.webContents.mainFrame ||
          event.senderFrame.url !== uiUrl
        )
          return { ok: false, error: '来源不受信任。' };
        try {
          return { ok: true, data: await handleAction(action, value) };
        } catch (error) {
          return { ok: false, error: adaptBrowserMessage(safeMessage(error.message), currentBrowserLabel()) };
        }
      });
      createMain();
      if (smoke) {
        require('./smoke-runner.cjs')({
          mainWindow,
          app,
          fs,
          path,
          process,
          offlineSmoke,
        });
      } else {
        try {
          const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.ico'));
          tray = new Tray(icon);
          tray.setToolTip('签到助手 · 双击打开');
          tray.setContextMenu(
            Menu.buildFromTemplate([
              { label: '打开签到助手', click: () => openMainWindow() },
              { type: 'separator' },
              { label: '退出', click: () => app.quit() },
            ]),
          );
          tray.on('double-click', () => openMainWindow());
          tray.on('balloon-click', showNotificationResult);
        } catch {
          loadWarning = '托盘不可用，关闭主窗口将退出软件。';
          if (startHidden && mainWindow && !mainWindow.isDestroyed?.()) showWindow(mainWindow);
        }
        nativeTheme?.on?.('updated', () => applyWindowTheme());
        timer = setInterval(() => {
          scheduleTick();
          void runCacheMaintenance();
        }, 30000);
        chromeTimer = setInterval(() => {
          void watchChromeLogin();
        }, 3000);
        powerMonitor?.on('resume', () => {
          clearTimeout(resumeTimer);
          resumeTimer = setTimeout(resumeTick, 5000);
        });
        void runCacheMaintenance({ force: true });
        scheduleStartupOnOpen();
        if (typeof net?.fetch === 'function') {
          updateTimer = setTimeout(() => {
            void updateChecker.check();
          }, UPDATE_CHECK_DELAY_MS);
          updateInterval = setInterval(() => {
            void updateChecker.check();
          }, UPDATE_CHECK_INTERVAL_MS);
        }
      }
    })
    .catch((e) => {
      diagnosticLog.error('app.startup.failed', e?.message || 'startup failed');
      if (smoke) {
        console.error(e.stack);
        app.exit(1);
        return;
      }
      dialog.showErrorBox('启动失败', safeMessage(e.message));
      app.quit();
    });
}
