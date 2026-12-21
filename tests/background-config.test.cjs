const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { CdpConnection, loadLoginConfigInBackground } = require('../app/chrome.cjs');
const { SITE } = require('../app/core.cjs');

function fixture({
  body = JSON.stringify({ success: true, data: { linuxdo_oauth: true } }),
  redirectOrigin = '',
  attachError = null,
} = {}) {
  const commands = [],
    evaluations = [],
    storage = new Map([['user', 'fixture-login-state']]);
  const model = { url: 'about:blank', timeOrigin: 1, text: '' };
  let closed = false;
  const browser = {
    call: async (method, params, _timeout, sessionId) => {
      commands.push({ method, params, sessionId });
      if (method === 'Target.createTarget') return { targetId: 'hidden-public-config' };
      if (method === 'Target.attachToTarget') {
        if (attachError) throw attachError;
        return { sessionId: 'hidden-public-session' };
      }
      if (method === 'Page.navigate') {
        assert.equal(sessionId, 'hidden-public-session');
        model.url = redirectOrigin || params.url;
        model.timeOrigin++;
        model.text = body;
      }
      return {};
    },
    evaluate: async (expression, sessionId) => {
      assert.equal(sessionId, 'hidden-public-session');
      evaluations.push(sessionId);
      return vm.runInNewContext(expression, {
        location: new URL(model.url),
        performance: { timeOrigin: model.timeOrigin },
        document: { readyState: 'complete', body: { innerText: model.text } },
        localStorage: { setItem: (key, value) => storage.set(key, value) },
      });
    },
    close() {
      closed = true;
    },
  };
  const runtime = {
    browserUrl: 'ws://127.0.0.1:43210/devtools/browser/fixture',
    port: 43210,
    targetId: 'active-login',
  };
  const page = {
    runtime,
    info: { id: 'active-login' },
    connection: {
      call: () => assert.fail('the foreground page must not navigate to public config'),
      evaluate: () => assert.fail('background config must not evaluate the foreground login page'),
    },
  };
  const connect = async (url, port) => {
    assert.equal(url, runtime.browserUrl);
    assert.equal(port, runtime.port);
    return browser;
  };
  return {
    commands,
    evaluations,
    storage,
    page,
    connect,
    get closed() {
      return closed;
    },
  };
}

test('public config loads only in a hidden attached target and primes the shared same-origin cache', async () => {
  const h = fixture();
  const status = await loadLoginConfigInBackground(h.page, SITE, 100, h.connect);
  assert.equal(status, h.storage.get('status'));
  const created = h.commands.find((command) => command.method === 'Target.createTarget');
  assert.deepEqual(created.params, {
    url: 'about:blank',
    background: true,
    hidden: true,
  });
  assert.equal(
    Object.hasOwn(created.params, 'newWindow'),
    false,
    'Chrome 156 rejects even an explicit false for hidden targets',
  );
  assert.deepEqual(h.commands.find((command) => command.method === 'Target.attachToTarget').params, {
    targetId: 'hidden-public-config',
    flatten: true,
  });
  const navigation = h.commands.find((command) => command.method === 'Page.navigate');
  assert.equal(navigation.params.url, `${SITE}/api/status`);
  assert.equal(navigation.sessionId, 'hidden-public-session');
  assert.equal(JSON.parse(h.storage.get('status')).linuxdo_oauth, true);
  assert.equal(h.storage.get('user'), 'fixture-login-state');
  assert.equal(h.page.runtime.targetId, 'active-login');
  assert.ok(h.evaluations.length > 0);
  assert.deepEqual(h.commands.at(-1), {
    method: 'Target.closeTarget',
    params: { targetId: 'hidden-public-config' },
    sessionId: undefined,
  });
  assert.equal(h.closed, true);
});

test('hidden config failures and rate limiting close the target while leaving login identity untouched', async () => {
  for (const [options, code] of [
    [{ body: '403 Sorry, you have been blocked. Denied by http_ratelimit' }, 'RATE_LIMITED'],
    [{ body: JSON.stringify({ success: false, data: {} }) }, 'LOGIN_CONFIG_UNAVAILABLE'],
    [{ redirectOrigin: 'https://connect.linux.do/api/status' }, 'LOGIN_CONFIG_UNAVAILABLE'],
  ]) {
    const h = fixture(options);
    await assert.rejects(loadLoginConfigInBackground(h.page, SITE, 10, h.connect), (error) => error.code === code);
    assert.equal(h.storage.has('status'), false);
    assert.equal(h.storage.get('user'), 'fixture-login-state');
    assert.equal(h.commands.at(-1).method, 'Target.closeTarget');
    assert.equal(h.commands.at(-1).params.targetId, 'hidden-public-config');
    assert.equal(h.page.runtime.targetId, 'active-login');
    assert.equal(h.closed, true);
  }
});

test('an attach failure still disposes the created hidden target and browser connection', async () => {
  const h = fixture({ attachError: new Error('fixture attach failed') });
  await assert.rejects(loadLoginConfigInBackground(h.page, SITE, 10, h.connect), /fixture attach failed/);
  assert.deepEqual(
    h.commands.map((command) => command.method),
    ['Target.createTarget', 'Target.attachToTarget', 'Target.closeTarget'],
  );
  assert.equal(h.evaluations.length, 0);
  assert.equal(h.closed, true);
});

test('flattened CDP calls route sessionId at the top level while browser-wide calls stay unscoped', async () => {
  const listeners = new Map(),
    sent = [];
  const socket = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    send: (raw) => {
      const message = JSON.parse(raw);
      sent.push(message);
      listeners.get('message')({
        data: JSON.stringify({
          id: message.id,
          result: message.method === 'Runtime.evaluate' ? { result: { value: 'fixture-value' } } : { ok: true },
        }),
      });
    },
    close() {},
  };
  const connection = new CdpConnection(socket);
  await connection.call('Page.navigate', { url: `${SITE}/api/status` }, 100, 'hidden-session');
  assert.equal(sent[0].sessionId, 'hidden-session');
  assert.equal('sessionId' in sent[0].params, false);
  await connection.call('Target.closeTarget', { targetId: 'hidden-target' });
  assert.equal('sessionId' in sent[1], false);
  assert.equal(await connection.evaluate('fixture expression', 'hidden-session'), 'fixture-value');
  assert.equal(sent[2].method, 'Runtime.evaluate');
  assert.equal(sent[2].sessionId, 'hidden-session');
  assert.equal(sent[2].params.awaitPromise, true);
  assert.equal(sent[2].params.returnByValue, true);
  connection.close();
});

test('CDP failures identify the rejected operation and protocol code', async () => {
  const listeners = new Map();
  const socket = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    send: (raw) => {
      const message = JSON.parse(raw);
      listeners.get('message')({
        data: JSON.stringify({
          id: message.id,
          error: {
            code: -32602,
            message: 'Hidden target cannot be created in a new window',
          },
        }),
      });
    },
    close() {},
  };
  const connection = new CdpConnection(socket);
  await assert.rejects(
    connection.call('Target.createTarget', { hidden: true }),
    (error) =>
      error.method === 'Target.createTarget' && error.protocolCode === -32602 && /Hidden target/.test(error.message),
  );
  connection.close();
});
