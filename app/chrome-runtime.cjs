'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const { SITE, siteFor, consoleRoutesFor, partitionFor } = require('./core.cjs');
const { WebsiteLoginCapture } = require('./website-login-capture.cjs');
const { CdpConnection, createHiddenTarget } = require('./chrome-connection.cjs');
const {
  coerceBrowserId,
  findChrome,
  resolveBrowser,
  browserSpec,
  browserIdFromExecutable,
  missingBrowserError,
  browserUserAgent,
} = require('./browser-discovery.cjs');

const BROWSER_INFO_CACHE_TTL_MS = 5000;
const { abortError, throwIfAborted, normalUserAgent, proxyKey, waitForRetry } = require('./network.cjs');
const { atomicWriteFile } = require('./atomic-file.cjs');
const { pruneProfileCache } = require('./profile-cache-cleanup.cjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function profilePath(root, id) {
  partitionFor(id);
  const base = path.resolve(root),
    dir = path.resolve(base, id);
  if (path.dirname(dir) !== base) throw new Error('无效的浏览器目录。');
  return dir;
}

function chromeArguments(dir, port, settings, url = `${SITE}/`, background = false, userAgent = '', browserId = 'chrome') {
  const args = [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    ...(browserId === 'edge' ? ['--disable-background-mode', '--edge-skip-compat-layer-relaunch'] : []),
    ...(background
      ? [
          '--headless=new',
          '--disable-extensions',
          '--disable-component-update',
          '--disable-sync',
          '--metrics-recording-only',
          '--no-pings',
        ]
      : ['--start-maximized']),
  ];
  if (background && userAgent) args.push(`--user-agent=${normalUserAgent(userAgent)}`);
  if (settings.proxyMode === 'custom') args.push(`--proxy-server=${settings.proxyServer}`);
  if (settings.proxyMode === 'direct') args.push('--no-proxy-server');
  if (!background) args.push('--new-window');
  args.push(background ? 'about:blank' : url);
  return args;
}

function readEndpoint(port, endpoint) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: endpoint, timeout: 1200 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2000000) request.destroy(new Error('浏览器返回异常'));
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('无法连接此账号的 Chrome'));
        }
      });
    });
    request.on('timeout', () =>
      request.destroy(
        Object.assign(new Error('浏览器暂时没有响应，请稍候。'), {
          code: 'BROWSER_UNRESPONSIVE',
        }),
      ),
    );
    request.on('error', reject);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function matchesBackgroundChromeCommandLine(commandLine, profileDir) {
  if (typeof commandLine !== 'string' || !commandLine.trim() || typeof profileDir !== 'string' || !profileDir.trim())
    return false;
  const normalizedCmd = commandLine.replaceAll('/', '\\').toLowerCase();
  if (!/(?:^|\s)--headless(?:=\S+)?(?:\s|$)/.test(normalizedCmd)) return false;
  const expectedDir = path.resolve(profileDir).replace(/[\\]+$/, '').toLowerCase();
  const escapedDir = expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|\\s)"?--user-data-dir=(?:"${escapedDir}"|${escapedDir})(?:"|\\s|$)`);
  return pattern.test(normalizedCmd);
}

async function terminateVerifiedBackgroundProcess(pid, profileDir, { runFile = execute, platform = process.platform } = {}) {
  if (platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return false;
  let commandLine = '';
  try {
    const { stdout } = await runFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$p = Get-CimInstance Win32_Process -Filter ("ProcessId = " + [int]$env:CHECKIN_TARGET_PID) -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine) { [Console]::Out.Write($p.CommandLine) }',
      ],
      {
        env: { ...process.env, CHECKIN_TARGET_PID: String(pid) },
        windowsHide: true,
        timeout: 4000,
      },
    );
    commandLine = String(stdout || '').trim();
  } catch {
    return false;
  }
  if (!commandLine) return true;
  if (!matchesBackgroundChromeCommandLine(commandLine, profileDir)) return false;
  try {
    await runFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    // Process may have already exited between inspection and taskkill.
  }
  return true;
}

class ChromeRuntime {
  constructor(
    dataDir,
    getSettings,
    chromeExecutable = undefined,
    launchProcess = spawn,
    connectBrowser = CdpConnection.connect,
  ) {
    this.dataDir = dataDir;
    this.root = path.join(dataDir, 'chrome-profiles');
    this.edgeRoot = path.join(dataDir, 'edge-profiles');
    this.getSettings = getSettings;
    this.discoverExecutable = chromeExecutable === undefined;
    this.findExecutable = findChrome;
    this.resolveBrowserImpl = resolveBrowser;
    this.executable = chromeExecutable;
    this.explicitBrowserId = chromeExecutable ? browserIdFromExecutable(chromeExecutable) : '';
    this.browserInfoCache = new Map();
    this.readUserAgent = browserUserAgent;
    this.readEndpoint = readEndpoint;
    this.launchProcess = launchProcess;
    this.terminateBackgroundProcess = terminateVerifiedBackgroundProcess;
    this.runtimes = new Map();
    this.starting = new Map();
    this.connectBrowser = connectBrowser;
    this.hiddenTargets = new Set();
    this.loginCaptures = new Map();
    this.closing = new Map();
    this.pruning = new Map();
    this.savedConnections = new Map();
  }
  profileRoot(browserId = 'chrome') {
    return coerceBrowserId(browserId) === 'edge' ? this.edgeRoot : this.root;
  }
  runtimeKey(id, browserId = 'chrome') {
    return coerceBrowserId(browserId) === 'edge' ? `edge:${id}` : id;
  }
  getRuntime(id, browserId = this.activeBrowserId()) {
    const targetBrowser = coerceBrowserId(browserId);
    const key = this.runtimeKey(id, targetBrowser);
    const direct = this.runtimes.get(key);
    if (direct && (!direct.browser || coerceBrowserId(direct.browser) === targetBrowser)) return direct;
    if (key !== id) {
      const legacy = this.runtimes.get(id);
      if (legacy && coerceBrowserId(legacy.browser) === targetBrowser) return legacy;
    }
    return null;
  }
  setRuntime(id, runtime, browserId = runtime?.browser) {
    this.runtimes.set(this.runtimeKey(id, browserId), runtime);
  }
  deleteRuntime(id, runtime = null, browserId = runtime?.browser) {
    const targetBrowser = coerceBrowserId(browserId);
    const key = this.runtimeKey(id, targetBrowser);
    if (!runtime || this.runtimes.get(key) === runtime) this.runtimes.delete(key);
    if (key !== id) {
      const legacy = this.runtimes.get(id);
      if (legacy && (runtime ? legacy === runtime : coerceBrowserId(legacy.browser) === targetBrowser)) {
        this.runtimes.delete(id);
      }
    }
  }
  resolveTargetBrowser(settings = this.getSettings?.()) {
    if (!this.discoverExecutable) {
      if (!this.executable) return null;
      const id = browserIdFromExecutable(this.executable);
      return { ...browserSpec(id), executable: this.executable };
    }
    const preference = coerceBrowserId(settings?.browser);
    if (this.findExecutable !== findChrome) {
      const executable = this.findExecutable(preference);
      if (!executable) return null;
      const id = browserIdFromExecutable(executable);
      return { ...browserSpec(id), executable };
    }
    return this.resolveBrowserImpl(preference);
  }
  activeBrowserId(settings = this.getSettings?.()) {
    if (!this.discoverExecutable) {
      return this.executable ? browserIdFromExecutable(this.executable) : coerceBrowserId(settings?.browser);
    }
    if (this.findExecutable === findChrome) return coerceBrowserId(settings?.browser);
    const target = this.resolveTargetBrowser(settings);
    return target ? target.id : coerceBrowserId(settings?.browser);
  }
  browserLabel(settings = this.getSettings?.()) {
    return browserSpec(this.activeBrowserId(settings)).label;
  }
  browserInfo(settings = this.getSettings?.()) {
    const preference = coerceBrowserId(settings?.browser);
    const canCache =
      this.discoverExecutable &&
      this.findExecutable === findChrome &&
      this.resolveBrowserImpl === resolveBrowser;
    const now = Date.now();
    if (canCache) {
      const cached = this.browserInfoCache.get(preference);
      if (cached && now - cached.at < BROWSER_INFO_CACHE_TTL_MS) return cached.info;
    }
    const target = this.resolveTargetBrowser(settings);
    const spec = target || browserSpec(preference);
    const info = {
      preference,
      id: spec.id,
      label: spec.label,
      fullName: spec.fullName,
      available: Boolean(target?.executable),
    };
    if (canCache) this.browserInfoCache.set(preference, { at: now, info });
    return info;
  }
  readSavedRuntime(id, browserId = this.activeBrowserId()) {
    const dir = profilePath(this.profileRoot(browserId), id);
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'connection.json'), 'utf8'));
      return saved && typeof saved === 'object' ? saved : null;
    } catch {
      return null;
    }
  }
  async current(id, { includeClosing = false, browserId } = {}) {
    if (!includeClosing && this.closing.has(id)) return null;
    const targetBrowser = coerceBrowserId(browserId || this.activeBrowserId());
    const runtime = this.getRuntime(id, targetBrowser) || this.readSavedRuntime(id, targetBrowser);
    if (
      !runtime ||
      !Number.isInteger(runtime.port) ||
      runtime.port < 1024 ||
      runtime.port > 65535 ||
      typeof runtime.browserPath !== 'string'
    )
      return null;
    try {
      const version = await this.readEndpoint(runtime.port, '/json/version');
      if (new URL(version.webSocketDebuggerUrl).pathname !== runtime.browserPath) return null;
      runtime.browserUrl = version.webSocketDebuggerUrl;
      this.setRuntime(id, runtime, targetBrowser);
      return runtime;
    } catch (error) {
      if (error.code === 'ECONNREFUSED') {
        this.deleteRuntime(id, runtime, targetBrowser);
        return null;
      }
      error.code = 'BROWSER_UNRESPONSIVE';
      throw error;
    }
  }
  async waitUntilClosed(id, timeoutMs, intervalMs = 100, browserId = undefined) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (!(await this.current(id, { includeClosing: true, browserId }))) return true;
      } catch (error) {
        // After Browser.close, the debug socket may reset before its port closes.
        // Do not declare the profile closed until the next probe verifies it.
        if (error.code !== 'BROWSER_UNRESPONSIVE') throw error;
      }
      await delay(intervalMs);
    }
    return false;
  }
  async ensure(account, options = {}) {
    const inflight = this.starting.get(account.id);
    if (inflight) {
      if (inflight.background === !!options.background) return inflight.promise;
      await inflight.promise.catch(() => {});
      return this.ensure(account, options);
    }
    const promise = this.start(account, options);
    this.starting.set(account.id, { background: !!options.background, promise });
    try {
      return await promise;
    } finally {
      if (this.starting.get(account.id)?.promise === promise) this.starting.delete(account.id);
    }
  }
  async waitForPendingMaintenance(id) {
    const pendingClose = this.closing.get(id);
    if (pendingClose) await pendingClose.catch(() => {});
    const pendingPrune = this.pruning.get(id);
    if (pendingPrune) await pendingPrune.catch(() => {});
  }
  async start(account, { background = false, signal } = {}) {
    await this.waitForPendingMaintenance(account.id);
    throwIfAborted(signal);
    const origin = siteFor(account);
    const settings = this.getSettings(),
      key = proxyKey(settings);
    const target = this.resolveTargetBrowser(settings);
    const preference = coerceBrowserId(settings?.browser);
    const browserId = target?.id || preference;
    const browserName = target?.label || browserSpec(browserId).label;
    let existing;
    try {
      existing = await this.current(account.id, { browserId });
    } catch (error) {
      if (error.code === 'BROWSER_UNRESPONSIVE') {
        const stale = this.getRuntime(account.id, browserId) || this.readSavedRuntime(account.id, browserId);
        if (stale?.background && (await this.forceTerminateBackground(account.id, stale))) {
          this.deleteRuntime(account.id, stale, browserId);
          existing = null;
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
    if (existing) {
      if ((existing.siteUrl || SITE) !== origin) throw new Error('这个账号的站点已改变，请按新网址重新添加账号。');
      if (existing.proxyKey !== key)
        throw new Error(`代理设置已改变，请先关闭此账号的 ${browserName} 窗口，再点打开 / 登录。`);
      if (existing.background && !background) await this.closeBackground(account);
      else return existing;
    }
    if (this.discoverExecutable) this.executable = target?.executable || undefined;
    if (!target?.executable) throw new Error(missingBrowserError(preference));
    const dir = profilePath(this.profileRoot(target.id), account.id);
    fs.mkdirSync(dir, { recursive: true });
    const userAgent = background ? await this.readUserAgent(target.executable, { browserId: target.id }) : '';
    throwIfAborted(signal);
    const port = await freePort();
    const child = this.launchProcess(
      target.executable,
      chromeArguments(dir, port, settings, `${origin}/`, background, userAgent, target.id),
      { detached: true, stdio: 'ignore', windowsHide: background },
    );
    const pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : undefined;
    let launchError,
      exited = false;
    child.on('error', (error) => {
      launchError = error;
    });
    child.on('exit', () => {
      exited = true;
    });
    child.unref();
    const terminateFailedBackground = () => {
      if (!background) return;
      try {
        child.kill();
      } catch {}
      if (pid && !exited) {
        void this.terminateBackgroundProcess(pid, dir).catch(() => {});
      }
    };
    for (let attempt = 0; attempt < 200; attempt++) {
      if (signal?.aborted) {
        terminateFailedBackground();
        throw abortError();
      }
      if (launchError) throw new Error(`无法启动 ${target.label}，请检查安装。`);
      try {
        const version = await this.readEndpoint(port, '/json/version');
        const browserPath = new URL(version.webSocketDebuggerUrl).pathname;
        const runtime = {
          port,
          browserPath,
          browser: target.id,
          proxyKey: key,
          browserUrl: version.webSocketDebuggerUrl,
          background,
          siteUrl: origin,
          ...(pid ? { pid } : {}),
        };
        this.setRuntime(account.id, runtime, target.id);
        this.save(account.id, runtime);
        return runtime;
      } catch {
        if (exited) break;
        try {
          await waitForRetry(60, signal);
        } catch (error) {
          terminateFailedBackground();
          throw error;
        }
      }
    }
    terminateFailedBackground();
    throw new Error(`${target.label} 未能启动。如果此账号旧窗口仍在运行，请关闭它后重试。`);
  }
  save(id, runtime) {
    const browserId = coerceBrowserId(runtime.browser);
    const payload = JSON.stringify({
      port: runtime.port,
      browserPath: runtime.browserPath,
      browser: browserId,
      proxyKey: runtime.proxyKey,
      targetId: runtime.targetId,
      background: !!runtime.background,
      siteUrl: runtime.siteUrl,
      ...(Number.isInteger(runtime.pid) && runtime.pid > 0 ? { pid: runtime.pid } : {}),
    });
    const cacheKey = `${browserId}:${id}`;
    if (this.savedConnections.get(cacheKey) === payload) return;
    atomicWriteFile(path.join(profilePath(this.profileRoot(browserId), id), 'connection.json'), payload, fs);
    this.savedConnections.set(cacheKey, payload);
  }
  async page(account, launch = true, options = {}) {
    const origin = siteFor(account);
    const policy = consoleRoutesFor(account);
    const runtime = launch ? await this.ensure(account, options) : await this.current(account.id);
    if (!runtime) return null;
    let pages = (await this.readEndpoint(runtime.port, '/json/list')).filter(
      (page) => page.type === 'page' && !this.hiddenTargets?.has(page.id),
    );
    // OAuth can return to a new tab while the original login tab stays open.
    // Login checks follow the official console within this account's profile;
    // its cached user is only a hint, and /self still confirms the identity.
    const consolePages = options.preferConsole
      ? pages.filter((page) => {
          try {
            const url = new URL(page.url);
            return url.origin === origin && policy.consoleRoute.test(url.pathname) && !url.username && !url.password;
          } catch {
            return false;
          }
        })
      : [];
    let page =
      consolePages.find((page) => page.id === runtime.targetId) ||
      consolePages[0] ||
      (options.preferConsole &&
        policy.secondaryConsoleRoute &&
        pages.find((p) => {
          try {
            const u = new URL(p.url);
            return u.origin === origin && policy.secondaryConsoleRoute.test(u.pathname);
          } catch {
            return false;
          }
        })) ||
      pages.find((page) => page.id === runtime.targetId) ||
      pages.find((page) => {
        try {
          return new URL(page.url).origin === origin;
        } catch {
          return false;
        }
      }) ||
      pages.find((page) => !page.url.startsWith('devtools://'));
    if (!page && launch) {
      const browser = await this.connectBrowser(runtime.browserUrl, runtime.port);
      try {
        const created = await browser.call('Target.createTarget', {
          url: options.background ? 'about:blank' : `${origin}/`,
        });
        runtime.targetId = created.targetId;
      } finally {
        browser.close();
      }
      pages = (await this.readEndpoint(runtime.port, '/json/list')).filter((page) => !this.hiddenTargets?.has(page.id));
      page = pages.find((page) => page.id === runtime.targetId);
    }
    if (!page) return null;
    runtime.targetId = page.id;
    this.save(account.id, runtime);
    const connection = await this.connectBrowser(page.webSocketDebuggerUrl, runtime.port);
    connection.signal = options.signal;
    return { runtime, signal: options.signal, info: page, connection };
  }
  async prewarm(account, { signal } = {}) {
    throwIfAborted(signal);
    await this.ensure(account, { background: true, signal });
  }
  async hiddenPage(account, { signal, renderIfHeadless = false, detachClose = false } = {}) {
    throwIfAborted(signal);
    const runtime = await this.ensure(account, { background: true, signal });
    let target, closing;
    const close = () => {
      closing ??= (async () => {
        try {
          await target?.connection.close();
        } finally {
          if (runtime.background)
            await this.closeBackground(account, { asyncPrune: true, asyncClose: detachClose, runtime });
        }
      })();
      return closing;
    };
    try {
      target = await createHiddenTarget(runtime, {
        connect: this.connectBrowser,
        hiddenTargets: this.hiddenTargets,
        signal,
        label: '后台签到页面',
        renderIfHeadless,
      });
      return {
        runtime,
        signal,
        info: { id: target.id },
        connection: { ...target.connection, close },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }
  async startRememberingLogin(account, page) {
    this.stopRememberingLogin(account);
    const connection = await this.connectBrowser(page.info.webSocketDebuggerUrl, page.runtime.port);
    const capture = await WebsiteLoginCapture.start(connection, account, {
      enabled: true,
    });
    this.loginCaptures.set(account.id, capture);
  }
  stopRememberingLogin(account) {
    this.loginCaptures?.get(account.id)?.stop();
    this.loginCaptures?.delete(account.id);
  }
  async takeRememberedLogin(account, userId) {
    const capture = this.loginCaptures?.get(account.id);
    if (!capture) return null;
    try {
      return await capture.take(userId);
    } finally {
      if (this.loginCaptures.get(account.id) === capture) this.loginCaptures.delete(account.id);
    }
  }
  async pruneCache(id) {
    if (this.starting.has(id) || this.closing.has(id)) return { removed: 0, skipped: 0 };
    const summary = { removed: 0, skipped: 0 };
    for (const browserId of ['chrome', 'edge']) {
      if (this.getRuntime(id, browserId)) continue;
      const dir = profilePath(this.profileRoot(browserId), id);
      try {
        if (await this.current(id, { browserId })) continue;
      } catch {
        continue;
      }
      const res = await pruneProfileCache(dir);
      summary.removed += res.removed;
      summary.skipped += res.skipped;
    }
    return summary;
  }
  async forceTerminateBackground(id, runtime) {
    if (!runtime?.background || !Number.isInteger(runtime.pid) || runtime.pid <= 0) return false;
    const browserId = coerceBrowserId(runtime.browser);
    const terminated = await this.terminateBackgroundProcess(
      runtime.pid,
      profilePath(this.profileRoot(browserId), id),
    ).catch(() => false);
    if (!terminated) {
      this.onDiagnostic?.('warn', 'chrome.force-terminate.skipped', '后台浏览器进程未通过安全校验或终止失败', {
        account: id.slice(0, 8),
        browser: browserId,
        pid: runtime.pid,
      });
      return false;
    }
    const closed = await this.waitUntilClosed(id, 3000, 50, browserId).catch(() => false);
    this.onDiagnostic?.(
      'warn',
      'chrome.force-terminate',
      closed ? '已兜底终止无响应的后台浏览器' : '已发送终止信号但端口尚未释放',
      {
        account: id.slice(0, 8),
        browser: browserId,
        pid: runtime.pid,
        closed,
      },
    );
    return closed;
  }
  async sendBrowserClose(runtime, callTimeout) {
    const browser = await this.connectBrowser(runtime.browserUrl, runtime.port);
    try {
      await browser.call('Browser.close', {}, callTimeout).catch(() => {});
    } finally {
      browser.close();
    }
  }
  async closeRuntime(id, runtime, { callTimeout, waitTimeout, intervalMs, errorMessage, allowForceKill = false }) {
    const browserId = coerceBrowserId(runtime?.browser);
    let connectError = null;
    try {
      await this.sendBrowserClose(runtime, callTimeout);
    } catch (error) {
      connectError = error;
    }
    if (!connectError && (await this.waitUntilClosed(id, waitTimeout, intervalMs, browserId))) {
      this.deleteRuntime(id, runtime, browserId);
      return;
    }
    if (allowForceKill && (await this.forceTerminateBackground(id, runtime))) {
      this.deleteRuntime(id, runtime, browserId);
      return;
    }
    if (connectError) throw connectError;
    throw new Error(errorMessage);
  }
  schedulePruneCache(id) {
    const previous = this.pruning.get(id);
    if (previous) return previous;
    const task = this.pruneCache(id)
      .catch(() => ({ removed: 0, skipped: 0 }))
      .finally(() => {
        if (this.pruning.get(id) === task) this.pruning.delete(id);
      });
    this.pruning.set(id, task);
    return task;
  }
  async waitForMaintenance() {
    while (this.closing.size || this.pruning.size) {
      await Promise.allSettled([...this.closing.values(), ...this.pruning.values()]);
    }
  }
  async closeBackground(account, { asyncPrune = false, asyncClose = false, runtime: knownRuntime = null } = {}) {
    if (this.closing.has(account.id)) {
      if (!asyncClose) await this.closing.get(account.id);
      return;
    }
    const runtime = knownRuntime?.background && knownRuntime.browserUrl ? knownRuntime : await this.current(account.id);
    if (!runtime?.background) return;
    const browserId = coerceBrowserId(runtime.browser);
    const browserLabelText = browserSpec(browserId).label;
    const finalizeClosed = () => {
      this.deleteRuntime(account.id, runtime, browserId);
      return this.schedulePruneCache(account.id);
    };
    if (asyncClose) {
      try {
        await this.sendBrowserClose(runtime, 4000);
      } catch (error) {
        if (
          (knownRuntime && !(await this.current(account.id, { browserId }).catch(() => null))) ||
          (await this.forceTerminateBackground(account.id, runtime))
        ) {
          finalizeClosed();
          return;
        }
        throw error;
      }
      const finishClose = (async () => {
        try {
          const closed = await this.waitUntilClosed(account.id, 8000, 50, browserId).catch(() => false);
          if (!closed) await this.forceTerminateBackground(account.id, runtime);
        } finally {
          if (this.closing.get(account.id) === finishClose) this.closing.delete(account.id);
          finalizeClosed();
        }
      })();
      this.closing.set(account.id, finishClose);
      return;
    }
    try {
      await this.closeRuntime(account.id, runtime, {
        callTimeout: 4000,
        waitTimeout: 8000,
        intervalMs: 50,
        errorMessage: `后台 ${browserLabelText} 尚未退出，请稍后重试。`,
        allowForceKill: true,
      });
    } catch (error) {
      if (knownRuntime && !(await this.current(account.id, { browserId }).catch(() => null))) {
        this.deleteRuntime(account.id, runtime, browserId);
      } else {
        throw error;
      }
    }
    const prune = this.schedulePruneCache(account.id);
    if (!asyncPrune) await prune;
  }
  async remove(account) {
    this.stopRememberingLogin(account);
    await this.waitForPendingMaintenance(account.id);
    for (const browserId of ['chrome', 'edge']) {
      const dir = profilePath(this.profileRoot(browserId), account.id);
      const runtime = await this.current(account.id, { browserId });
      if (runtime) {
        await this.closeRuntime(account.id, runtime, {
          callTimeout: 3000,
          waitTimeout: 3000,
          intervalMs: 150,
          errorMessage: `请先关闭此账号的 ${browserSpec(browserId).label} 窗口，再移除账号。`,
          allowForceKill: !!runtime.background,
        });
      }
      // profilePath checks the resolved parent and validated account id before recursive removal.
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 15,
        retryDelay: 150,
      });
      this.deleteRuntime(account.id, null, browserId);
      this.savedConnections.delete(`${browserId}:${account.id}`);
    }
  }
}

module.exports = {
  ChromeRuntime,
  profilePath,
  chromeArguments,
  readEndpoint,
  matchesBackgroundChromeCommandLine,
  terminateVerifiedBackgroundProcess,
};
