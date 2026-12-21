const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { ChromeProfiles, waitForConsolePage } = require('../app/chrome.cjs');
const SITE = 'https://agentrouter.org';
const account = { id: 'fixture', siteUrl: SITE };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture(navigationError = '', windowState = 'normal', autoNavigate = false) {
  const model = {
    url: `${SITE}/`,
    timeOrigin: 1,
    text: 'Any Router 首页',
    ready: true,
  };
  const methods = [],
    commands = [],
    backgroundCommands = [],
    requests = [],
    storage = new Map();
  let closed = false,
    backgroundClosed = false;
  const config = { data: { linuxdo_oauth: true }, error: null };
  const self = { status: 200, contentType: 'application/json', body: { success: true, data: { id: 7, username: 'fixture-user' } } };
  const hidden = { url: 'about:blank', timeOrigin: 1, text: '', ready: true };
  const background = {
    call: async (method, params, _timeout, sessionId) => {
      backgroundCommands.push({ method, params, sessionId });
      if (method === 'Target.createTarget') {
        hidden.url = 'about:blank';
        hidden.text = '';
        hidden.timeOrigin++;
        return { targetId: 'hidden-config' };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'hidden-session' };
      if (method === 'Page.navigate') {
        assert.equal(sessionId, 'hidden-session');
        if (config.error) throw config.error;
        hidden.url = params.url;
        hidden.timeOrigin++;
        hidden.text = JSON.stringify({ success: true, data: config.data });
      }
      return {};
    },
    evaluate: async (expression, sessionId) => {
      assert.equal(sessionId, 'hidden-session');
      return vm.runInNewContext(expression, {
        location: new URL(hidden.url),
        performance: { timeOrigin: hidden.timeOrigin },
        document: { readyState: 'complete', body: { innerText: hidden.text } },
        localStorage: { setItem: (key, value) => storage.set(key, value) },
      });
    },
    close() {
      backgroundClosed = true;
    },
  };
  const connection = {
    evaluate: (expression) =>
      Promise.resolve(
        vm.runInNewContext(expression, {
          location: new URL(model.url),
          performance: { timeOrigin: model.timeOrigin },
          document: {
            readyState: model.ready ? 'complete' : 'loading',
            body: { innerText: model.text },
            querySelector: (selector) => (selector.includes('challenge') ? null : model.ready ? {} : null),
          },
          localStorage: {
            setItem: (key, value) => storage.set(key, value),
            getItem: (key) => storage.get(key) ?? null,
          },
          AbortSignal,
          fetch: async (endpoint, options) => {
            requests.push({ endpoint, method: options.method });
            return {
              status: self.status,
              headers: { get: (key) => key === 'retry-after' ? self.retryAfter || '' : self.contentType },
              text: async () => typeof self.body === 'string' ? self.body : JSON.stringify(self.body),
            };
          },
        }),
      ),
    call: async (method, params) => {
      methods.push(method);
      commands.push({ method, params });
      if (method === 'Page.navigate' && autoNavigate && !navigationError) {
        model.url = params.url;
        model.timeOrigin++;
        model.text = 'Any Router 控制台';
      }
      return method === 'Page.navigate'
        ? { errorText: navigationError }
        : method === 'Browser.getWindowForTarget'
          ? { windowId: 19, bounds: { windowState } }
          : {};
    },
    close() {
      closed = true;
    },
  };
  const runtime = {
    browserUrl: 'ws://127.0.0.1:43210/devtools/browser/fixture',
    port: 43210,
    targetId: 'fixture-target',
  };
  const page = { connection, info: { id: 'fixture-target' }, runtime };
  const profiles = Object.create(ChromeProfiles.prototype);
  profiles.page = async () => page;
  // These navigation fixtures model the selected document. Target isolation and
  // headless launch behavior are covered separately in background-checkin.test.
  profiles.hiddenPage = async () => page;
  profiles.connectBrowser = async (url, port) => {
    assert.equal(url, runtime.browserUrl);
    assert.equal(port, runtime.port);
    return background;
  };
  return {
    profiles,
    page,
    model,
    config,
    self,
    methods,
    commands,
    backgroundCommands,
    requests,
    storage,
    runtime,
    get closed() {
      return closed;
    },
    get backgroundClosed() {
      return backgroundClosed;
    },
  };
}

test('inspection brings a stale blocked page forward and reloads it without automated login requests', async () => {
  const h = fixture();
  h.model.text = 'Sorry, you have been blocked. Denied by http_ratelimit';
  await h.profiles.open(account, undefined, { inspectOnly: true });
  assert.ok(h.methods.includes('Page.bringToFront'));
  assert.equal(h.commands.find((command) => command.method === 'Page.navigate').params.url, `${SITE}/console`);
  assert.equal(h.backgroundCommands.length, 0);
  assert.equal(h.requests.length, 0);
  assert.equal(h.closed, true);
});

test('completed-account synchronization exposes the official verification page instead of silently leaving the login page', async () => {
  const h = fixture('', 'normal', true);
  h.self.contentType = 'text/html';
  h.self.body = '<html>AliyunCaptcha</html>';
  await assert.rejects(
    h.profiles.open({ ...account, siteUserId: 7 }, undefined, { inspectOnly: true, syncSession: true }),
    (error) => error.code === 'WEBSITE_SESSION_UNAVAILABLE' && error.status === 'challenge',
  );
  assert.equal(h.model.url, `${SITE}/api/user/self`);
  assert.equal(h.storage.has('user'), false);
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
  assert.equal(h.closed, true);
});

test('completed-account synchronization propagates API restrictions without additional navigation or login requests', async () => {
  const h = fixture('', 'normal', true);
  h.self.status = 429;
  h.self.body = '';
  h.self.retryAfter = '900';
  await assert.rejects(
    h.profiles.open({ ...account, siteUserId: 7 }, undefined, { inspectOnly: true, syncSession: true }),
    (error) => error.status === 'rateLimited' && error.retryAfter === '900',
  );
  assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.storage.has('user'), false);
  assert.equal(h.closed, true);
});

test('Chrome opening waits for the new login document before bringing it forward or reporting success', async () => {
  const h = fixture();
  let resolved = false;
  const opening = h.profiles.open(account).then(() => {
    resolved = true;
  });
  await settle();
  assert.ok(h.methods.includes('Page.navigate'));
  assert.equal(resolved, false);
  assert.ok(!h.methods.includes('Page.bringToFront'));
  h.model.url = `${SITE}/login`;
  h.model.timeOrigin++;
  h.model.text = 'Any Router 登录';
  await opening;
  assert.equal(resolved, true);
  assert.equal(h.closed, true);
  assert.ok(h.methods.includes('Page.bringToFront'));
  assert.deepEqual(
    h.commands.filter((command) => command.method === 'Page.navigate').map((command) => command.params.url),
    [`${SITE}/console`],
  );
  assert.equal(h.backgroundClosed, true);
  assert.equal(h.runtime.targetId, 'fixture-target');
  assert.equal(JSON.parse(h.storage.get('status')).linuxdo_oauth, true);
  assert.deepEqual(
    h.commands.filter((command) => command.method.startsWith('Browser.')),
    [
      {
        method: 'Browser.getWindowForTarget',
        params: { targetId: 'fixture-target' },
      },
      {
        method: 'Browser.setWindowBounds',
        params: { windowId: 19, bounds: { windowState: 'maximized' } },
      },
    ],
  );
});

test('opening an existing console maximizes the owned Chrome window without navigating again', async () => {
  const h = fixture();
  h.model.url = `${SITE}/console`;
  h.model.text = 'Any Router 控制台';
  await h.profiles.open(account);
  assert.ok(!h.methods.includes('Page.navigate'));
  assert.deepEqual(
    h.commands.map((command) => command.method),
    ['Browser.getWindowForTarget', 'Browser.setWindowBounds', 'Page.bringToFront'],
  );
  assert.equal(h.commands[1].params.bounds.windowState, 'maximized');
  assert.equal(h.backgroundCommands.length, 0, 'the existing console needs no background configuration request');
});

test('reopening a ready login page reuses verified public config without refreshing or authenticating', async () => {
  const h = fixture('', 'normal', true),
    progress = [];
  await h.profiles.open(account, (message) => progress.push(message));
  assert.equal(progress.length, 3);
  h.model.url = `${SITE}/login`;
  h.model.text = 'Any Router 登录';
  const navigations = h.commands.filter((c) => c.method === 'Page.navigate').length;
  const backgroundCount = h.backgroundCommands.length;
  await h.profiles.open(account);
  assert.equal(h.backgroundCommands.length, backgroundCount);
  assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, navigations);
  assert.equal(h.commands.at(-1).method, 'Page.bringToFront');
  assert.equal(h.requests.length, 0, 'config readiness never authenticates the account');
});

test('expired config refreshes before rendering login and can remove a disabled login provider', async () => {
  const h = fixture('', 'normal', true);
  await h.profiles.open(account);
  h.model.url = `${SITE}/login`;
  h.runtime.loginConfig.loadedAt -= 5 * 60 * 1000;
  h.config.data = { linuxdo_oauth: false };
  await h.profiles.open(account);
  assert.equal(h.backgroundCommands.filter((c) => c.method === 'Page.navigate').length, 2);
  assert.equal(
    h.commands.filter((c) => c.method === 'Page.navigate').length,
    2,
    'updated config requires a new app document',
  );
  assert.equal(JSON.parse(h.storage.get('status')).linuxdo_oauth, false);
});

test('changed storage, browser, proxy, clock, or a new runtime invalidates config reuse', async () => {
  for (const change of [
    (h) => h.storage.delete('status'),
    (h) => h.storage.set('status', JSON.stringify({ linuxdo_oauth: false })),
    (h) => {
      h.runtime.browserPath = '/devtools/browser/restarted';
    },
    (h) => {
      h.runtime.proxyKey = 'changed-proxy';
    },
    (h) => {
      h.runtime.loginConfig.loadedAt = Date.now() + 60000;
    },
    (h) => {
      const { loginConfig, ...fresh } = h.runtime;
      h.page.runtime = fresh;
    },
  ]) {
    const h = fixture('', 'normal', true);
    await h.profiles.open(account);
    h.model.url = `${SITE}/login`;
    change(h);
    await h.profiles.open(account);
    assert.equal(h.backgroundCommands.filter((c) => c.method === 'Page.navigate').length, 2);
    assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, 2);
  }
});

test('unverified local config cannot skip preparation and failed refreshes cannot use stale readiness', async () => {
  const h = fixture('', 'normal', true);
  h.model.url = `${SITE}/login`;
  h.storage.set('status', JSON.stringify({ linuxdo_oauth: true }));
  await h.profiles.open(account);
  assert.equal(h.backgroundCommands.filter((c) => c.method === 'Page.navigate').length, 1);
  assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, 1);
  h.model.url = `${SITE}/login`;
  h.runtime.loginConfig.loadedAt -= 5 * 60 * 1000;
  h.config.error = Object.assign(new Error('fixture rate limit'), {
    code: 'RATE_LIMITED',
  });
  await assert.rejects(h.profiles.open(account), (error) => error.code === 'RATE_LIMITED');
  assert.equal(h.runtime.loginConfig, undefined);
  assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, 1);
  assert.equal(h.backgroundClosed, true);
  h.config.error = null;
  await h.profiles.open(account);
  assert.equal(h.backgroundCommands.filter((c) => c.method === 'Page.navigate').length, 3);
  assert.equal(h.commands.filter((c) => c.method === 'Page.navigate').length, 2);
});

test('a check reuses fresh config after opening but still asks the official endpoint for identity', async () => {
  const h = fixture('', 'normal', true);
  await h.profiles.open(account);
  h.model.url = `${SITE}/`;
  const result = await h.profiles.check(account);
  assert.equal(h.backgroundCommands.filter((c) => c.method === 'Page.navigate').length, 1);
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
  await result.close();
});

test('AgentRouter startup checks load /api/status directly without booting the full SPA twice', async () => {
  const h = fixture('', 'normal', true);
  const result = await h.profiles.check(account);
  assert.deepEqual(
    h.commands.filter((command) => command.method === 'Page.navigate').map((command) => command.params.url),
    [`${SITE}/api/status`],
  );
  assert.equal(h.backgroundCommands.filter((command) => command.method === 'Page.navigate').length, 0);
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
  assert.equal(h.runtime.targetId, 'fixture-target');
  assert.equal(h.methods.includes('Page.bringToFront'), false);
  await result.close();
  assert.equal(h.closed, true);
});

test('a cold Chrome blank/loading page stays in the same check until the official document is ready', async () => {
  const h = fixture('', 'normal', true);
  h.model.url = 'about:blank';
  h.model.ready = false;
  let finished = false;
  const task = h.profiles.check(account).then((value) => {
    finished = true;
    return value;
  });
  await settle();
  assert.equal(finished, false);
  assert.equal(h.requests.length, 0);
  h.model.url = `${SITE}/console`;
  h.model.ready = true;
  const result = await task;
  assert.equal(result.needsLogin, undefined);
  assert.equal(JSON.parse(result.self.body).data.id, 7);
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
  await result.close();
});

test('a Chrome window left fullscreen by the previous version is restored before maximization', async () => {
  const h = fixture('', 'fullscreen');
  h.model.url = `${SITE}/console`;
  h.model.text = 'Any Router 控制台';
  await h.profiles.open(account);
  assert.deepEqual(
    h.commands
      .filter((command) => command.method === 'Browser.setWindowBounds')
      .map((command) => command.params.bounds.windowState),
    ['normal', 'maximized'],
  );
  assert.ok(!h.methods.includes('Page.navigate'));
});

test('a Chrome navigation error is surfaced immediately instead of being counted as opened', async () => {
  const h = fixture('net::ERR_PROXY_CONNECTION_FAILED');
  await assert.rejects(h.profiles.open(account), /ERR_PROXY_CONNECTION_FAILED/);
  assert.ok(!h.methods.includes('Page.bringToFront'));
  assert.equal(h.closed, true);
});

test('blank, provider, and verification documents cannot confirm that the official login page opened', async () => {
  for (const [url, text, challenge] of [
    [`${SITE}/login`, '', false],
    ['https://connect.linux.do/login', 'Login', false],
    [`${SITE}/console`, 'Verify you are human', true],
  ]) {
    const connection = {
      evaluate: (expression) =>
        Promise.resolve(
          vm.runInNewContext(expression, {
            location: new URL(url),
            performance: { timeOrigin: 2 },
            document: {
              readyState: 'complete',
              body: { innerText: text },
              querySelector: (selector) => (selector.includes('challenge') ? (challenge ? {} : null) : {}),
            },
          }),
        ),
    };
    await assert.rejects(
      waitForConsolePage(connection, SITE, 1, 10),
      (error) => error.code === 'LOGIN_PAGE_UNAVAILABLE',
    );
  }
});

function authenticationFixture({
  url = `${SITE}/console`,
  user = { id: 7 },
  self = { success: true, data: { id: 7, username: 'fixture-user' } },
  status = 200,
  contentType = 'application/json',
  bodyText = '',
  pageExists = true,
} = {}) {
  const requests = [],
    launchModes = [],
    storage = new Map([['user', JSON.stringify(user)]]);
  const model = { url, timeOrigin: 10, bodyText };
  let closed = false;
  const connection = {
    evaluate: (expression) =>
      Promise.resolve(
        vm.runInNewContext(expression, {
          location: new URL(model.url),
          performance: { timeOrigin: model.timeOrigin },
          document: {
            readyState: 'complete',
            body: { innerText: model.bodyText },
          },
          localStorage: { getItem: (key) => storage.get(key) ?? null },
          AbortSignal,
          fetch: async (endpoint, options) => {
            requests.push({ endpoint, method: options.method });
            return {
              status,
              headers: {
                get: (key) =>
                  key.toLowerCase() === 'content-type'
                    ? contentType
                    : key.toLowerCase() === 'retry-after'
                      ? '1800'
                      : null,
              },
              text: async () => (typeof self === 'string' ? self : JSON.stringify(self)),
            };
          },
        }),
      ),
    close() {
      closed = true;
    },
  };
  const profiles = Object.create(ChromeProfiles.prototype);
  profiles.page = async (_account, launch) => {
    launchModes.push(launch);
    return pageExists ? { connection } : null;
  };
  return {
    profiles,
    requests,
    launchModes,
    model,
    storage,
    get closed() {
      return closed;
    },
  };
}

test('a login page, provider page, absent window or lookalike console cannot authenticate or issue API requests', async () => {
  for (const options of [
    { url: `${SITE}/login` },
    { url: 'https://connect.linux.do/console' },
    { url: `${SITE}/console-fake` },
    { pageExists: false },
  ]) {
    const h = authenticationFixture(options),
      result = await h.profiles.verifyLogin(account);
    assert.equal(result.status, 'login');
    assert.equal(h.requests.length, 0);
    assert.deepEqual(h.launchModes, [false]);
  }
});

test('a local cached user id is a passive login hint and cannot authenticate when the official self endpoint rejects it', async () => {
  const h = authenticationFixture({
    user: { id: 999 },
    self: { success: false, message: '未登录或登录已过期' },
    status: 401,
  });
  const hint = await h.profiles.loginStatus(account);
  assert.equal(hint.ready, true);
  assert.equal(hint.marker, '999:10');
  const result = await h.profiles.verifyLogin(account);
  assert.equal(result.status, 'login');
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
});

test('verified identity comes from the official GET response and never submits a check-in', async () => {
  const h = authenticationFixture({
    user: { id: 999 },
    self: { success: true, data: { id: 7, username: 'fixture-user' } },
  });
  const result = await h.profiles.verifyLogin(account);
  assert.equal(result.status, 'authenticated');
  assert.equal(result.userId, 7);
  assert.equal(result.username, 'fixture-user');
  assert.deepEqual(h.requests, [{ endpoint: '/api/user/self', method: 'GET' }]);
  assert.deepEqual(h.launchModes, [false]);
  assert.equal(h.closed, true);
});

test('identity confirmation preserves API rate limits and does not treat verification HTML as authentication', async () => {
  const limited = authenticationFixture({ self: '', status: 429 });
  const result = await limited.profiles.verifyLogin(account);
  assert.equal(result.status, 'rateLimited');
  assert.equal(result.retryAfter, '1800');
  const challenge = authenticationFixture({
    self: '<html>Verify you are human</html>',
    contentType: 'text/html',
  });
  assert.equal((await challenge.profiles.verifyLogin(account)).status, 'challenge');
  const blocked = authenticationFixture({
    bodyText: '403 Denied by http_ratelimit',
  });
  assert.equal((await blocked.profiles.verifyLogin(account)).status, 'rateLimited');
  assert.equal(blocked.requests.length, 0);
});

test('passive markers change after a new document and exclude unready or external login states', async () => {
  const h = authenticationFixture();
  assert.equal((await h.profiles.loginStatus(account)).marker, '7:10');
  h.model.timeOrigin = 11;
  assert.equal((await h.profiles.loginStatus(account)).marker, '7:11');
  h.storage.set('user', '{}');
  assert.equal((await h.profiles.loginStatus(account)).ready, false);
  h.model.url = 'https://connect.linux.do/console';
  assert.equal((await h.profiles.loginStatus(account)).marker, '');
});
